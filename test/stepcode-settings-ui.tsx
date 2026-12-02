import assert from 'node:assert/strict'
import React, { type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SettingsPanel } from '../src/renderer/components/SettingsPanel'
import { StepCodeSettings } from '../src/renderer/components/StepCodeSettings'
import { agentQuotaConsole } from '../src/shared/agentQuota'
import type { StepCodeConnectionSnapshot } from '../src/shared/stepcode'
import type { AgentDef } from '../src/shared/types'

/**
 * Step Code (StepFun) setup page.
 *
 * Guards the onboarding contract in docs/agent-onboarding-product-spec.md:
 * an installed+connected program must land on the standard detail page (never
 * the two setup cards), a not-installed program must offer one-click install
 * with the prompt fallback collapsed, and both login paths must call the
 * preload bridge with the exact payload the main process expects.
 */

const notInstalledAgent: AgentDef = {
  id: 'stepcode', name: 'Step Code', bin: 'step', adapter: 'stepcode', icon: 'stepcode', builtin: true,
  installed: false, models: [],
  capabilities: { modelSelect: true, reasoningEffort: true, permissionModes: [] },
  lifecycle: {
    availability: 'not-installed', auth: 'unknown', health: 'unknown',
    selfUpdateSupported: true, updateStatus: 'idle', checkedAt: 1
  }
} as never

const installedAgent: AgentDef = {
  ...notInstalledAgent,
  installed: true, version: '1.4.0', bin: '/native/bin/step',
  stepcode: { region: 'cn', accessMode: 'step_plan', profile: 'step_plan' },
  lifecycle: {
    availability: 'available', auth: 'ok', health: 'ok', currentVersion: '1.4.0',
    selfUpdateSupported: true, updateStatus: 'idle', checkedAt: 1
  }
} as never

const missing: StepCodeConnectionSnapshot = {
  installed: false, version: '', dataDir: '/native/.stepcode', status: 'uninstalled', phase: 'idle',
  cancellable: false, region: 'cn', accessMode: 'platform', needsLogin: false
}
const needsAuth: StepCodeConnectionSnapshot = {
  ...missing, installed: true, bin: '/native/bin/step', version: '1.4.0', status: 'needs-auth', needsLogin: true
}
const ready: StepCodeConnectionSnapshot = {
  ...needsAuth, status: 'ready', needsLogin: false, accessMode: 'step_plan', profile: 'step_plan',
  account: 'step-user@example.com'
}

const dispatcherOf = () => (React as unknown as {
  __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED: { ReactCurrentDispatcher: { current: unknown } }
}).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher

const walk = (value: unknown, into: ReactElement<any>[]): void => {
  if (Array.isArray(value)) { value.forEach(item => walk(item, into)); return }
  if (!React.isValidElement(value)) return
  const element = value as ReactElement<any>
  into.push(element)
  walk(element.props.children, into)
  walk(element.props.control, into)
}

/**
 * Render the real Agent settings page without running effects, then open the
 * Step Code detail view through the list row exactly as a user would.
 */
function panelHarness(renderedAgent: AgentDef) {
  const values: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  globalThis.window = { uniagent: { getStepCodeConnection: async () => ready, openExternal: async () => {} } } as never
  const render = () => {
    const dispatcher = dispatcherOf()
    const previous = dispatcher.current
    let index = 0, refIndex = 0
    dispatcher.current = {
      useState(initial: unknown) {
        const key = index++
        // The first hook is the settings category; open the Agent page.
        if (key === 0 && values[0] === undefined) values[0] = 'agent'
        else if (!(key in values)) values[key] = typeof initial === 'function' ? (initial as () => unknown)() : initial
        return [values[key], (value: any) => { values[key] = typeof value === 'function' ? value(values[key]) : value }]
      },
      useRef(initial: unknown) { return refs[refIndex++] ||= { current: initial } },
      useEffect() {}
    }
    try {
      return SettingsPanel({
        agents: [renderedAgent], detecting: false, onRedetect: () => {},
        onInitialize: () => {}, onAgentsChanged: () => {}, onOpenSync: () => {}, onBack: () => {}
      })
    } finally { dispatcher.current = previous }
  }
  const elements = (): ReactElement<any>[] => { const found: ReactElement<any>[] = []; walk(render(), found); return found }
  return { markup: () => renderToStaticMarkup(render()), elements }
}

/** Render StepCodeSettings itself so the returned elements stay inspectable. */
function harness(snapshot: StepCodeConnectionSnapshot, api: Record<string, unknown> = {}, agent = notInstalledAgent) {
  const values: unknown[] = [snapshot]
  const refs: Array<{ current: unknown }> = []
  let redetects = 0
  globalThis.window = { uniagent: { getStepCodeConnection: async () => snapshot, ...api } } as never
  const render = () => {
    const dispatcher = dispatcherOf()
    const previous = dispatcher.current
    let index = 0, refIndex = 0
    dispatcher.current = {
      useState(initial: unknown) {
        const key = index++
        if (!(key in values)) values[key] = typeof initial === 'function' ? (initial as () => unknown)() : initial
        return [values[key], (value: any) => { values[key] = typeof value === 'function' ? value(values[key]) : value }]
      },
      useRef(initial: unknown) { return refs[refIndex++] ||= { current: initial } },
      useEffect() {}
    }
    try {
      return StepCodeSettings({
        agent, onRedetect: () => { redetects++ },
        installation: <div>installation-details</div>, defaultParameters: <div>default-parameters</div>
      })
    } finally { dispatcher.current = previous }
  }
  const elements = (): ReactElement<any>[] => { const found: ReactElement<any>[] = []; walk(render(), found); return found }
  const button = (label: string) => elements().find(element => element.type === 'button' && element.props.children === label)
  const ariaButton = (fragment: string) => elements().find(element =>
    element.type === 'button' && typeof element.props['aria-label'] === 'string' && element.props['aria-label'].includes(fragment))
  const password = () => elements().find(element => element.type === 'input' && element.props.type === 'password')
  return {
    markup: () => renderToStaticMarkup(render()), elements, button, ariaButton, password,
    redetects: () => redetects, snapshot: (value: StepCodeConnectionSnapshot) => { values[0] = value }
  }
}

const tick = () => new Promise(done => setTimeout(done, 0))
const originalWindow = globalThis.window
try {
  // 1. ready -> the standard Agent detail page: install info, default params,
  //    current access mode and the console entry. No setup wizard.
  const panel = panelHarness(installedAgent)
  const row = panel.elements().find(element =>
    typeof element.props.className === 'string' && element.props.className.includes('settings-agent-row'))
  assert.ok(row, 'the Agent list must expose a Step Code row that opens its detail view')
  assert.match(panel.markup(), /Step Code/)
  row!.props.onClick()
  const detail = panel.markup()
  assert.match(detail, /可执行路径/, 'install info shows the executable path row')
  assert.match(detail, /\/native\/bin\/step/, 'install info shows the detected binary')
  assert.match(detail, /版本/, 'install info shows the version row')
  assert.match(detail, /1\.4\.0/, 'install info shows the detected version')
  assert.match(detail, /运行状态/, 'install info shows the runtime status row')
  assert.match(detail, /<span class="txt-ok">可用<\/span>/, 'an available program reports the 可用 status pill')
  assert.match(detail, /更新状态/, 'install info shows the update status row')
  assert.match(detail, /<span class="txt-off">尚未检查<\/span>/, 'an unchecked program reports its update status pill')
  assert.match(detail, /该 Agent 默认参数/, 'the detail page keeps the default parameter group')
  assert.match(detail, /接入方式/, 'the connected account group shows the access mode')
  assert.match(detail, /中国大陆 · Step Plan（Coding Plan）/, 'the access mode reflects the stored Step Plan profile')
  assert.match(detail, /控制台/, 'the detail page links to the Step console')
  assert.doesNotMatch(detail, /deepseek-step/, 'a ready program must not fall back to the setup cards')
  assert.doesNotMatch(detail, /一键安装|一键登录|type="password"/, 'no install or login action is shown once ready')

  // The console entry must open the URL agentQuotaConsole derives for stepcode.
  const opened: string[] = []
  const readyPage = harness(ready, { openExternal: async (url: string) => { opened.push(url) } }, installedAgent)
  const consoleButton = readyPage.ariaButton('控制台')
  assert.ok(consoleButton, 'the ready page exposes the Step console button')
  assert.equal(consoleButton!.props['aria-label'], '打开 Step Code 控制台查看额度')
  consoleButton!.props.onClick()
  await tick()
  assert.equal(agentQuotaConsole(installedAgent)!.url, 'https://platform.stepfun.com/step-plan')
  assert.deepEqual(opened, ['https://platform.stepfun.com/step-plan'], 'CN + Step Plan opens the coding-plan console')

  // Pay-as-you-go keys use the interface-key page of the same region.
  const platformAgent = {
    ...installedAgent,
    stepcode: { region: 'cn', accessMode: 'platform', profile: 'platform_cn' }
  } as never
  const platformOpened: string[] = []
  const platformPage = harness(
    { ...ready, accessMode: 'platform', profile: 'platform_cn' },
    { openExternal: async (url: string) => { platformOpened.push(url) } },
    platformAgent
  )
  assert.match(platformPage.markup(), /中国大陆 · Step Platform API（按量）/, 'the access mode reflects the pay-as-you-go profile')
  const platformConsole = platformPage.ariaButton('控制台')
  assert.ok(platformConsole, 'the pay-as-you-go page exposes the console button')
  platformConsole!.props.onClick()
  await tick()
  assert.equal(agentQuotaConsole(platformAgent)!.url, 'https://platform.stepfun.com/interface-key')
  assert.deepEqual(platformOpened, ['https://platform.stepfun.com/interface-key'], 'CN + platform key opens the API key console')

  // 2. A later failed detection keeps the detail page and reports inline.
  const stale = harness(ready)
  assert.match(stale.markup(), /default-parameters/)
  stale.snapshot({ ...ready, status: 'failed', message: '连接检测超时' })
  assert.match(stale.markup(), /default-parameters/, 'a failed snapshot must not drop the detail page')
  assert.match(stale.markup(), /连接检测超时/, 'the failure reason is reported inline')
  assert.doesNotMatch(stale.markup(), /deepseek-step/, 'a failed snapshot must not fall back to the setup wizard')

  // 2b. A ready connection can switch access mode without losing the detail page,
  //     and a failed attempt must leave the working connection in place.
  {
    const switcher = harness(ready, {
      checkStepCodeConnection: async () => { throw new Error('新凭据验证失败') },
      signInStepCode: async () => { throw new Error('授权被拒绝') }
    }, installedAgent)
    assert.doesNotMatch(switcher.markup(), /deepseek-step/, 'the ready page starts on the detail layout')
    const open = switcher.button('切换接入方式 / 重新登录')
    assert.ok(open, 'a ready connection offers a way to switch access mode')
    open!.props.onClick()
    assert.match(switcher.markup(), /deepseek-step/, 'switching reveals the login panel')
    assert.match(switcher.markup(), /installation-details/, 'the detail layout is preserved while switching')
    assert.match(switcher.markup(), /default-parameters/, 'the default parameters stay visible while switching')

    const cancel = switcher.button('取消切换')
    assert.ok(cancel, 'the switch panel can be dismissed')
    cancel!.props.onClick()
    assert.doesNotMatch(switcher.markup(), /deepseek-step/, 'cancelling restores the detail layout')

    // A failed validation must not flip the page back to the wizard or claim success.
    const retry = switcher.button('切换接入方式 / 重新登录')
    retry!.props.onClick()
    const keyButton = switcher.button('API Key 登录')
    assert.ok(keyButton, 'the switch panel offers the API Key method')
    keyButton!.props.onClick()
    const password = switcher.password()
    assert.ok(password, 'the switch panel offers the password field')
    password!.props.onChange({ target: { value: 'sk-switch-failure' } })
    const submit = switcher.button('使用 API Key 登录')
    assert.ok(submit, 'the switch panel can submit the new key')
    submit!.props.onClick()
    await tick()
    assert.match(switcher.markup(), /新凭据验证失败/, 'a failed switch reports the reason inline')
    assert.match(switcher.markup(), /installation-details/, 'a failed switch keeps the working detail layout')
  }

  // 3. Not installed -> one-click install, a single re-detect entry, collapsed prompt.
  const absent = harness(missing)
  const absentMarkup = absent.markup()
  assert.match(absentMarkup, /一键安装/)
  assert.match(absentMarkup, /未检测到本机 step/)
  assert.doesNotMatch(absentMarkup, /type="password"/, 'login stays disabled until the program exists')
  assert.match(absentMarkup, /aria-expanded="false"/, 'the prompt fallback starts collapsed')
  assert.doesNotMatch(absentMarkup, /完整安装提示词/, 'the collapsed fallback hides the prompt text')
  assert.equal((absentMarkup.match(/>重新检测<\/button>/g) || []).length, 1, 'exactly one re-detect entry is offered')
  assert.doesNotMatch(absentMarkup, /安装完成，重新检测/, 'the fallback points at the existing re-detect instead of adding one')

  // 4. A failed install opens the prompt fallback with the official installer.
  const failedInstall = harness({ ...missing, message: '安装脚本下载失败' })
  const failedMarkup = failedInstall.markup()
  assert.match(failedMarkup, /aria-expanded="true"/, 'a failed install expands the prompt fallback')
  assert.match(failedMarkup, /完整安装提示词/)
  assert.match(failedMarkup, /复制安装提示词/)
  assert.match(failedMarkup, /安装脚本下载失败/, 'the real failure reason is kept')
  assert.match(
    failedMarkup,
    /https:\/\/static-openapi\.stepfun\.com\/stepcode\/install\.sh/,
    'the copied prompt carries the official Step Code installer URL'
  )
  assert.doesNotMatch(failedMarkup, /STEP_API_KEY=/, 'the prompt never carries credentials')
  assert.match(failedMarkup, /<textarea[^>]*readonly/, 'the prompt stays selectable but read-only')

  // 5. One-click install calls installStepCode exactly once, then opens login.
  let installs = 0
  const installer = harness(missing, { installStepCode: async () => { installs++; return needsAuth } })
  const installButton = installer.button('一键安装')
  assert.ok(installButton, 'the not-installed step offers 一键安装')
  installButton!.props.onClick()
  installButton!.props.onClick()
  await tick()
  assert.equal(installs, 1, 'a double click must not start two installs')
  const installedMarkup = installer.markup()
  assert.match(installedMarkup, /Step Code 已安装/)
  assert.match(installedMarkup, /1\.4\.0/)
  assert.match(installedMarkup, /\/native\/bin\/step/, 'the detected program path is reused')
  assert.match(installedMarkup, /一键登录/, 'the login step opens after a successful install')

  // 6. Browser login sends the segmented region.
  let chosenRegion = ''
  const browser = harness(needsAuth, { signInStepCode: async (region: string) => { chosenRegion = region; return ready } })
  assert.match(browser.markup(), /Step 账号区域/, 'the browser flow offers a region segment')
  assert.doesNotMatch(browser.markup(), /<select/, 'two exclusive options use segments, not a dropdown')
  assert.match(browser.markup(), /一键登录/)
  const globalButton = browser.button('Global')
  assert.ok(globalButton, 'the region segment exposes Global')
  globalButton!.props.onClick()
  browser.button('一键登录')!.props.onClick()
  await tick()
  assert.equal(chosenRegion, 'global', 'the chosen region is passed to the browser sign-in')
  assert.match(browser.markup(), /default-parameters/, 'a completed browser sign-in lands on the detail page')
  assert.equal(browser.redetects(), 1, 'signing in re-detects the connection')

  // 7. API Key login: password field, both segments, disabled while empty.
  let submitted: unknown
  const key = harness(needsAuth, { checkStepCodeConnection: async (input: unknown) => { submitted = input; return ready } })
  const keyMode = key.button('API Key 登录')
  assert.ok(keyMode, 'the login step offers API Key login')
  keyMode!.props.onClick()
  const keyMarkup = key.markup()
  assert.match(keyMarkup, /type="password"/, 'the key is entered in a password field')
  assert.match(keyMarkup, /Step 账号区域/, 'the key flow keeps the region segment')
  assert.match(keyMarkup, /Step 接入方式/, 'the key flow offers the access mode segment')
  assert.match(keyMarkup, /Step Platform API（按量）/)
  assert.match(keyMarkup, /Step Plan（Coding Plan）/)
  assert.match(keyMarkup, /零费用验证，不消耗模型额度/, 'the key flow states that verification is free')
  assert.equal(key.button('使用 API Key 登录')!.props.disabled, true, 'an empty key cannot be submitted')
  key.password()!.props.onChange({ target: { value: '   ' } })
  assert.equal(key.button('使用 API Key 登录')!.props.disabled, true, 'a whitespace-only key cannot be submitted')
  key.password()!.props.onChange({ target: { value: '  sk-step-fixture  ' } })
  assert.equal(key.button('使用 API Key 登录')!.props.disabled, false, 'a non-empty key can be submitted')
  key.button('Step Plan（Coding Plan）')!.props.onClick()
  key.button('使用 API Key 登录')!.props.onClick()
  await tick()
  assert.deepEqual(
    submitted,
    { apiKey: 'sk-step-fixture', region: 'cn', accessMode: 'step_plan' },
    'the key login sends the trimmed key, region and Step Plan access mode'
  )
  assert.match(key.markup(), /default-parameters/, 'a verified key lands on the detail page')

  // 8. Waiting for the browser exposes reopen and cancel against the bridge.
  let reopened = 0
  let cancelled = 0
  const waiting = harness({ ...needsAuth, phase: 'login', cancellable: true }, {
    reopenStepCodeSignIn: async () => { reopened++ },
    cancelStepCodeOperation: async () => { cancelled++ }
  })
  assert.match(waiting.markup(), /等待浏览器授权/)
  const reopenButton = waiting.button('重新打开浏览器')
  const cancelButton = waiting.button('取消等待')
  assert.ok(reopenButton, 'the waiting state can reopen the authorization page')
  assert.ok(cancelButton, 'the waiting state can cancel the wait')
  reopenButton!.props.onClick()
  await tick()
  cancelButton!.props.onClick()
  await tick()
  assert.equal(reopened, 1, 'reopen calls reopenStepCodeSignIn')
  assert.equal(cancelled, 1, 'cancel calls cancelStepCodeOperation')

  // 9. Confirmed missing auth overrides a stale ready snapshot.
  const expired = harness(ready, {}, {
    ...installedAgent,
    lifecycle: { ...installedAgent.lifecycle!, availability: 'needs-auth', lastReadyAt: 1 }
  } as never)
  const expiredMarkup = expired.markup()
  assert.match(expiredMarkup, /一键登录/, 'confirmed missing auth shows the login step')
  assert.doesNotMatch(expiredMarkup, /installation-details/, 'a stale ready snapshot must not hide the login step')

  console.log('stepcode-settings-ui: detail page, install fallback, browser/key login, waiting and stale-auth states passed')
} finally {
  globalThis.window = originalWindow
}
