import { useEffect, useRef, useState, type ReactNode } from 'react'
import { agentQuotaConsole } from '@shared/agentQuota'
import type { StepCodeAccessMode, StepCodeConnectionSnapshot, StepCodeRegion } from '@shared/stepcode'
import type { AgentDef } from '@shared/types'
import { AgentInstallFallback } from './AgentInstallFallback'
import { RefreshIcon, UiIcon } from './Icons'
import { SetGroup, SetRow } from './SettingsPrimitives'

const REGION_LABEL: Record<StepCodeRegion, string> = { cn: '中国大陆', global: 'Global' }
const ACCESS_LABEL: Record<StepCodeAccessMode, string> = {
  platform: 'Step Platform API（按量）',
  step_plan: 'Step Plan（Coding Plan）'
}

export function StepCodeSettings({ agent, onRedetect, installation, defaultParameters }: {
  agent: AgentDef
  onRedetect: () => unknown
  installation: ReactNode
  defaultParameters: ReactNode
}): JSX.Element {
  const [snapshot, setSnapshot] = useState<StepCodeConnectionSnapshot>()
  const [apiKey, setApiKey] = useState('')
  const [method, setMethod] = useState<'browser' | 'key'>('browser')
  const [region, setRegion] = useState<StepCodeRegion>('cn')
  const [accessMode, setAccessMode] = useState<StepCodeAccessMode>('platform')
  const [action, setAction] = useState<'install' | 'check' | 'browser' | 'key' | null>(null)
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const mounted = useRef(true)
  /** Region/access mode are seeded from the first snapshot only; see the loader below. */
  const seeded = useRef(false)
  const wasReady = useRef(agent.lifecycle?.availability === 'available')
  if (snapshot?.status === 'ready') wasReady.current = true
  else if (snapshot && snapshot.status !== 'failed') wasReady.current = false
  const needsLogin = agent.lifecycle?.availability === 'needs-auth' && agent.lifecycle.detectionStatus !== 'failed'
  const installed = needsLogin ? agent.installed === true : snapshot?.installed ?? agent.installed === true
  const busy = action !== null || snapshot?.cancellable === true
  // A re-authentication started from the detail page must not fall back to the
  // setup wizard: the working connection and the detail layout stay until a new
  // connection is actually confirmed.
  const ready = !needsLogin && (editing || snapshot?.status === 'ready' || wasReady.current && (!snapshot || snapshot.status === 'failed'))
  const detectionFailed = snapshot?.status === 'failed' && !needsLogin
  const installing = action === 'install' || snapshot?.phase === 'installing'
  const browser = action === 'browser' || snapshot?.phase === 'login'
  useEffect(() => {
    let current = true
    mounted.current = true
    void window.uniagent.getStepCodeConnection().then(value => {
      if (!current) return
      setSnapshot(value)
      // Seed the pickers once. `checkedAt` changes on every silent refresh, and
      // re-seeding would overwrite the region/access mode the user is choosing.
      if (seeded.current) return
      seeded.current = true
      setRegion(value.region)
      setAccessMode(value.accessMode)
    }).catch(() => { if (current) setError('配置状态读取失败，请重新检测') })
    return () => { current = false; mounted.current = false }
  }, [agent.bin, agent.lifecycle?.checkedAt])
  useEffect(() => {
    if (!busy) return
    let current = true
    const timer = setInterval(() => {
      void window.uniagent.getStepCodeConnection().then(value => {
        if (!current) return
        setSnapshot(value)
        if (!value.cancellable) { current = false; clearInterval(timer); if (action === null) void onRedetect() }
      }).catch(() => {})
    }, 1000)
    return () => { current = false; clearInterval(timer) }
  }, [busy, action])

  const perform = async (next: NonNullable<typeof action>): Promise<void> => {
    if (pending.current) return
    pending.current = true
    setAction(next); setError('')
    try {
      const value = next === 'install' ? await window.uniagent.installStepCode()
        : next === 'browser' ? await window.uniagent.signInStepCode(region)
        : next === 'key' ? await window.uniagent.checkStepCodeConnection({ apiKey: apiKey.trim(), region, accessMode })
        : await window.uniagent.getStepCodeConnection()
      if (mounted.current) {
        setSnapshot(value)
        if (next === 'key') setApiKey('')
        // Only a confirmed new connection leaves the re-authentication panel;
        // a failed or cancelled attempt keeps the previous one in place.
        if (value.status === 'ready') setEditing(false)
      }
      await onRedetect()
    } catch (cause) {
      if (mounted.current) {
        setError(cause instanceof Error ? cause.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '操作未完成，请重试')
        await window.uniagent.getStepCodeConnection().then(value => { if (mounted.current) setSnapshot(value) }).catch(() => {})
      }
    } finally {
      pending.current = false
      if (mounted.current) setAction(null)
    }
  }
  const cancel = async () => {
    try { await window.uniagent.cancelStepCodeOperation() }
    catch { if (mounted.current) setError('取消未完成，请重试') }
  }
  const reopen = async () => {
    try { await window.uniagent.reopenStepCodeSignIn(); if (mounted.current) setError('') }
    catch { if (mounted.current) setError('授权页面尚未就绪或浏览器未打开，请稍后重试') }
  }
  const failure = error || snapshot?.message || ''
  const status = (text: string, tone: 'ok' | 'warn' | 'off' = 'off') => <span className="status-pill"><span className={`dot ${tone}`} /><span className={`txt-${tone}`}>{text}</span></span>
  const checking = <button className="set-mini-btn" disabled={busy} onClick={() => void perform('check')}><RefreshIcon size={13} />重新检测</button>
  const failureBlock = failure && <p className="deepseek-setup-error" role="alert">{failure}</p>
  const regionSegments = <div className="mcode-segments" role="group" aria-label="Step 账号区域">
    <button aria-pressed={region === 'cn'} disabled={busy} onClick={() => setRegion('cn')}>中国大陆</button>
    <button aria-pressed={region === 'global'} disabled={busy} onClick={() => setRegion('global')}>Global</button>
  </div>
  const accessSegments = <div className="mcode-segments" role="group" aria-label="Step 接入方式">
    <button aria-pressed={accessMode === 'platform'} disabled={busy} onClick={() => setAccessMode('platform')}>Step Platform API（按量）</button>
    <button aria-pressed={accessMode === 'step_plan'} disabled={busy} onClick={() => setAccessMode('step_plan')}>Step Plan（Coding Plan）</button>
  </div>
  // Shared by the onboarding wizard and the ready-state re-authentication panel,
  // so both offer exactly the same login / API-key UI.
  const loginForm = <>
    <div className="mcode-segments" role="group" aria-label="登录方式">
      <button aria-pressed={method === 'browser'} disabled={busy} onClick={() => setMethod('browser')}>Step Plan 浏览器登录</button>
      <button aria-pressed={method === 'key'} disabled={busy} onClick={() => setMethod('key')}>API Key 登录</button>
    </div>
    {method === 'browser' ? <SetRow label="账号区域" control={regionSegments} /> : <>
      <SetRow label="Step API Key" control={<input className="set-fld-inp mcode-key" type="password" aria-label="Step API Key" placeholder="输入 API Key" autoComplete="off" spellCheck={false} disabled={busy} value={apiKey} onChange={event => { setApiKey(event.target.value); setError('') }} />} />
      <SetRow label="账号区域" control={regionSegments} />
      <SetRow label="接入方式" sub="零费用验证，不消耗模型额度" control={accessSegments} />
    </>}
    <div className="deepseek-connection-footer">
      <div className={failure ? 'deepseek-setup-error' : 'deepseek-step-sub'} role={failure ? 'alert' : 'status'}>{failure || (method === 'browser' ? '将打开 Step 官方页面，完成授权后自动检测。' : 'Key 仅保存在本机 Step 凭据中，验证通过后自动可用。')}</div>
      <button className="set-mini-btn primary" disabled={busy || method === 'key' && !apiKey.trim()} onClick={() => void perform(method === 'browser' ? 'browser' : 'key')}>{busy ? '验证中…' : method === 'browser' ? '一键登录' : '使用 API Key 登录'}</button>
    </div>
  </>
  const waitingForm = <>
    {failureBlock}
    <div className="mcode-actions"><button className="set-mini-btn primary" onClick={() => void reopen()}>重新打开浏览器</button><button className="set-mini-btn" onClick={() => void cancel()}>取消等待</button></div>
  </>
  if (ready) {
    const connectedRegion = snapshot?.region ?? agent.stepcode?.region ?? region
    const connectedAccess = snapshot?.accessMode ?? agent.stepcode?.accessMode ?? accessMode
    // Derive the console link from the live snapshot so it can never disagree
    // with the 接入方式 row above it after a credential switch.
    const consoleTarget = agentQuotaConsole({ ...agent, stepcode: { region: connectedRegion, accessMode: connectedAccess } })
    return <>
      {installation}
      <SetGroup title="Step 连接">
        <SetRow
          label="接入方式"
          sub={`${REGION_LABEL[connectedRegion]} · ${ACCESS_LABEL[connectedAccess]}`}
          control={<div className="mcode-actions">
            {status('已连接', 'ok')}
            <button className="set-mini-btn" disabled={busy} onClick={() => { setError(''); setEditing(true) }}>切换接入方式 / 重新登录</button>
          </div>}
        />
        {snapshot?.account && <SetRow label="当前账号" sub={<code className="set-code">{snapshot.account}</code>} />}
        <SetRow
          label="用量额度"
          sub="额度与账单以 Step 官方控制台为准"
          control={consoleTarget
            ? <button className="set-mini-btn" aria-label={consoleTarget.ariaLabel} onClick={() => void window.uniagent.openExternal(consoleTarget.url).catch(() => { if (mounted.current) setError('无法打开浏览器，请手动访问 Step 控制台') })}>{consoleTarget.label}<UiIcon name="external-link" size={11} /></button>
            : undefined}
        />
      </SetGroup>
      {editing && <SetGroup title="切换接入方式 / 重新登录">
        <div className="deepseek-connection-form">
          {browser ? waitingForm : loginForm}
          <div className="mcode-actions"><button className="set-mini-btn" disabled={busy} onClick={() => { setError(''); setEditing(false) }}>取消切换</button></div>
        </div>
      </SetGroup>}
      {!editing && failureBlock}
      {defaultParameters}
    </>
  }
  if (!snapshot && !error) return <SetGroup title="Step Code 配置"><SetRow label="正在检测本机程序与已有登录…" /></SetGroup>
  if (!snapshot || snapshot.status === 'failed' && !installed) return <SetGroup title="Step Code 检测"><SetRow label="检测未完成" sub={failure} control={checking} /></SetGroup>
  return <div className="deepseek-setup mcode-setup">
    <p className="deepseek-setup-lead">自动复用已有程序和登录，只完成尚未就绪的步骤。</p>
    <section className={`deepseek-step${installed ? ' complete' : ' current'}`} aria-label="第一步，安装 Step Code">
      <div className="deepseek-step-head">
        <span className="deepseek-step-number">{installed ? <UiIcon name="check" size={14} /> : '1'}</span>
        <div className="deepseek-step-main">
          <div className="deepseek-step-title">{installed ? 'Step Code 已安装' : installing ? '正在安装 Step Code' : '安装 Step Code'}</div>
          <div className="deepseek-step-sub">{installed ? (snapshot.version ? `${snapshot.version} · 已复用本机程序` : '已复用本机程序') : '未检测到本机 step。'}</div>
        </div>
        {installed ? status('已安装', 'ok') : <div className="mcode-actions">
          <button className="set-mini-btn primary" disabled={busy} onClick={() => void perform('install')}>{installing ? '安装中…' : failure ? '重试安装' : '一键安装'}</button>
          {busy ? snapshot.cancellable && <button className="set-mini-btn" onClick={() => void cancel()}>取消</button> : checking}
        </div>}
      </div>
      {installed ? <div className="deepseek-install-note"><code>{snapshot.bin || agent.bin}</code></div>
        : <div className="deepseek-install-note">
          {installing ? <><progress aria-label="Step Code 安装进度" className="deepseek-install-progress" /><span>正在安装官方程序，完成后自动检测登录状态。</span></> : <>
            {failureBlock}<p>安装后，终端与 UniAgent 共用同一份程序。</p>
            <AgentInstallFallback id="stepcode" name="Step Code" failure={failure} />
          </>}
        </div>}
    </section>
    <section className={`deepseek-step${installed ? ' current' : ' waiting'}`} aria-label="第二步，登录 Step Code">
      <div className="deepseek-step-head">
        <span className="deepseek-step-number">2</span>
        <div className="deepseek-step-main">
          <div className="deepseek-step-title">{browser ? '等待浏览器授权' : detectionFailed ? '连接检测未完成' : '登录 Step Code'}</div>
          <div className="deepseek-step-sub">{!installed ? '安装完成后，自动检查已有登录与模型配置。' : browser ? '请在 Step 官方页面完成登录，完成后自动检测。' : '选择一种登录方式，完成后即可使用。'}</div>
        </div>
        {status(!installed ? '等待安装' : browser ? '登录中' : action === 'key' ? '验证中' : detectionFailed ? '检测失败' : '待登录', detectionFailed ? 'warn' : 'off')}
      </div>
      {installed && <div className="deepseek-connection-form">
        {detectionFailed && !busy ? <>{failureBlock}{checking}</> : browser ? waitingForm : loginForm}
      </div>}
    </section>
  </div>
}
