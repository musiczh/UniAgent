import assert from 'node:assert/strict'
import test from 'node:test'
import {
  installExternalNavigation,
  isAllowedSamePageReload,
  isTrustedExternalUrl
} from '../src/main/externalNavigation'

type OpenHandler = (details: { url: string }) => { action: 'deny' }
type NavigateHandler = (event: { preventDefault(): void }, url: string) => void

function harness(options?: { allowedReloadUrls?: string[]; currentUrl?: () => string }): {
  opened: string[]
  windowOpen: OpenHandler
  navigate: NavigateHandler
} {
  let windowOpen: OpenHandler | undefined
  let navigate: NavigateHandler | undefined
  const opened: string[] = []
  const webContents: {
    setWindowOpenHandler(handler: OpenHandler): void
    on(event: 'will-navigate', handler: NavigateHandler): void
    getURL?: () => string
  } = {
    setWindowOpenHandler(handler) { windowOpen = handler },
    on(_event, handler) { navigate = handler }
  }
  if (options?.currentUrl) webContents.getURL = options.currentUrl
  installExternalNavigation(webContents, (url) => { opened.push(url) },
    options?.allowedReloadUrls ? { allowedReloadUrls: options.allowedReloadUrls } : undefined)
  assert.ok(windowOpen, 'window-open handler was installed')
  assert.ok(navigate, 'will-navigate handler was installed')
  return { opened, windowOpen, navigate }
}

function navigatePrevented(navigate: NavigateHandler, url: string): boolean {
  let prevented = false
  navigate({ preventDefault: () => { prevented = true } }, url)
  return prevented
}

test('window.open and target=_blank are denied in-app and opened externally', () => {
  const h = harness()
  assert.deepEqual(h.windowOpen({ url: 'https://example.com/docs?q=1' }), { action: 'deny' })
  assert.deepEqual(h.opened, ['https://example.com/docs?q=1'])
})

test('same-window anchor navigation is prevented and opened externally', () => {
  const h = harness()
  assert.equal(navigatePrevented(h.navigate, 'http://example.com/readme'), true)
  assert.deepEqual(h.opened, ['http://example.com/readme'])
})

test('untrusted and malformed protocols are denied without invoking the OS', () => {
  const h = harness()
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'not a url']) {
    assert.deepEqual(h.windowOpen({ url }), { action: 'deny' })
    assert.equal(navigatePrevented(h.navigate, url), true)
  }
  assert.deepEqual(h.opened, [])
})

test('trusted external URL validation is exact and case-insensitive', () => {
  assert.equal(isTrustedExternalUrl('https://example.com'), true)
  assert.equal(isTrustedExternalUrl('HTTP://example.com'), true)
  assert.equal(isTrustedExternalUrl('httpsx://example.com'), false)
  assert.equal(isTrustedExternalUrl('mailto:user@example.com'), false)
})

const packagedIndex = 'file:///Applications/UniAgent.app/Contents/Resources/app.asar/out/renderer/index.html'
const devServer = 'http://localhost:5173/'

test('a packaged entry page may reload itself', () => {
  assert.equal(isAllowedSamePageReload(packagedIndex, packagedIndex, [packagedIndex]), true)
  // Query/hash survive a reload and are not part of the entry identity.
  assert.equal(isAllowedSamePageReload(`${packagedIndex}?v=2#L10`, packagedIndex, [packagedIndex]), true)
})

test('another file:// path or another page of the entry can never reload', () => {
  assert.equal(isAllowedSamePageReload('file:///Applications/UniAgent.app/Contents/Resources/app.asar/out/renderer/detail.html', packagedIndex, [packagedIndex]), false)
  assert.equal(isAllowedSamePageReload('file:///etc/passwd', packagedIndex, [packagedIndex]), false)
  // Current page differs from the candidate: the allowlist is not a free pass
  // to navigate to an entry URL from anywhere.
  assert.equal(isAllowedSamePageReload(packagedIndex, 'file:///Applications/UniAgent.app/Contents/Resources/app.asar/out/renderer/detail.html', [packagedIndex]), false)
  assert.equal(isAllowedSamePageReload(packagedIndex, 'https://example.com/', [packagedIndex]), false)
})

test('dev-server entry URLs match on origin and pathname only', () => {
  const allowed = [devServer, `${devServer}index.html`]
  assert.equal(isAllowedSamePageReload(devServer, devServer, allowed), true)
  assert.equal(isAllowedSamePageReload(`${devServer}index.html`, `${devServer}index.html`, allowed), true)
  assert.equal(isAllowedSamePageReload(`${devServer}index.html?session=s_1#top`, `${devServer}index.html`, allowed), true)
  // A reload must not turn into a route change inside the same dev origin.
  assert.equal(isAllowedSamePageReload(`${devServer}settings`, `${devServer}settings`, allowed), false)
  assert.equal(isAllowedSamePageReload('http://127.0.0.1:5173/', 'http://127.0.0.1:5173/', allowed), false)
  assert.equal(isAllowedSamePageReload('https://localhost:5173/', 'https://localhost:5173/', allowed), false)
  assert.equal(isAllowedSamePageReload('http://localhost:5174/', 'http://localhost:5174/', allowed), false)
})

test('malformed allowlists, malformed URLs and dangerous protocols never reload', () => {
  assert.equal(isAllowedSamePageReload(packagedIndex, packagedIndex, []), false)
  assert.equal(isAllowedSamePageReload(packagedIndex, packagedIndex, undefined), false)
  assert.equal(isAllowedSamePageReload('not a url', 'not a url', ['not a url']), false)
  assert.equal(isAllowedSamePageReload(packagedIndex, packagedIndex, ['also not a url']), false)
  // Even a mistaken allowlist entry cannot whitelist script or document URLs.
  for (const url of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'about:blank']) {
    assert.equal(isAllowedSamePageReload(url, url, [url]), false, url)
  }
})

test('will-navigate hands an allowed same-page reload to Electron', () => {
  const h = harness({ allowedReloadUrls: [packagedIndex], currentUrl: () => packagedIndex })
  assert.equal(navigatePrevented(h.navigate, packagedIndex), false, 'the reload must not be cancelled')
  assert.deepEqual(h.opened, [], 'a reload is never handed to the OS')
})

test('will-navigate still blocks every other navigation with an allowlist installed', () => {
  const h = harness({ allowedReloadUrls: [packagedIndex], currentUrl: () => packagedIndex })
  assert.equal(navigatePrevented(h.navigate, 'file:///Applications/UniAgent.app/Contents/Resources/app.asar/out/renderer/detail.html'), true)
  assert.equal(navigatePrevented(h.navigate, 'https://example.com/docs'), true)
  assert.equal(navigatePrevented(h.navigate, 'javascript:alert(1)'), true)
  assert.deepEqual(h.opened, ['https://example.com/docs'], 'only trusted web URLs reach the OS')
})

test('an allowed entry URL cannot be navigated to from a different page', () => {
  const h = harness({ allowedReloadUrls: [packagedIndex], currentUrl: () => `${packagedIndex.replace('index.html', 'detail.html')}` })
  assert.equal(navigatePrevented(h.navigate, packagedIndex), true)
  assert.deepEqual(h.opened, [])
})
