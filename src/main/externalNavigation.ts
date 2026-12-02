/** Protocols that are safe to hand to the operating system's URL handler. */
const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:'])

export function isTrustedExternalUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl)
    return EXTERNAL_PROTOCOLS.has(url.protocol)
  } catch {
    return false
  }
}

interface NavigationEvent {
  preventDefault(): void
}

interface ExternalNavigationWebContents {
  setWindowOpenHandler(
    handler: (details: { url: string }) => { action: 'deny' }
  ): void
  on(event: 'will-navigate', listener: (event: NavigationEvent, url: string) => void): void
  /** Electron exposes the loaded URL on real webContents; fixtures may omit it. */
  getURL?: () => string
}

type ExternalOpener = (url: string) => void | Promise<unknown>

export interface ExternalNavigationOptions {
  /**
   * Entry URLs the renderer is allowed to reload in place. A same-page reload
   * is the only main-frame navigation UniAgent performs itself; a stale chunk
   * cannot be recovered when `will-navigate` cancels `window.location.reload()`.
   */
  allowedReloadUrls?: readonly string[]
}

function parseUrl(rawUrl: string): URL | null {
  try {
    return new URL(rawUrl)
  } catch {
    return null
  }
}

/**
 * `file:` URLs all report the opaque origin `null`, so the entry identity also
 * pins host and pathname. Web entries are pinned by origin + pathname (ignoring
 * query/hash, which a reload preserves).
 */
function isSameEntry(a: URL, b: URL): boolean {
  if (a.protocol !== b.protocol || a.origin !== b.origin) return false
  if (a.protocol === 'file:') return a.host === b.host && a.pathname === b.pathname
  return a.pathname === b.pathname
}

/**
 * True only for a reload of a trusted entry page. `currentUrl` (the URL the
 * webContents is still showing) must itself be the same entry, so an entry URL
 * can never be used to navigate from another page — or from another file path.
 */
export function isAllowedSamePageReload(
  targetUrl: string,
  currentUrl: string | undefined,
  allowedReloadUrls?: readonly string[]
): boolean {
  if (!allowedReloadUrls?.length) return false
  const target = parseUrl(targetUrl)
  // `javascript:`, `data:`, `about:` and anything else can never be a reload of
  // an application entry page, even if a caller mistakenly lists it.
  if (!target || (target.protocol !== 'file:' && !EXTERNAL_PROTOCOLS.has(target.protocol))) return false
  const allowed = allowedReloadUrls.some((entry) => {
    const allowedUrl = parseUrl(entry)
    return !!allowedUrl && isSameEntry(target, allowedUrl)
  })
  if (!allowed) return false
  if (currentUrl === undefined) return true
  const current = parseUrl(currentUrl)
  return !!current && isSameEntry(target, current)
}

/**
 * Keep every user-triggered navigation out of UniAgent. Both new-window links
 * (`window.open` / `target=_blank`) and same-window anchor navigation are
 * denied; trusted web URLs are handed to the system browser instead. The only
 * exception is a reload of one of `allowedReloadUrls`: it must be handed to
 * Electron, otherwise the renderer can never recover a stale chunk.
 */
export function installExternalNavigation(
  webContents: ExternalNavigationWebContents,
  openExternal: ExternalOpener,
  options: ExternalNavigationOptions = {}
): void {
  const openIfTrusted = (url: string): void => {
    if (!isTrustedExternalUrl(url)) return
    void Promise.resolve(openExternal(url)).catch((err) => {
      console.error('[open-external]', url, err)
    })
  }

  webContents.setWindowOpenHandler(({ url }) => {
    openIfTrusted(url)
    return { action: 'deny' }
  })

  webContents.on('will-navigate', (event, url) => {
    if (isAllowedSamePageReload(url, webContents.getURL?.(), options.allowedReloadUrls)) return
    event.preventDefault()
    openIfTrusted(url)
  })
}
