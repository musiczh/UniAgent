/**
 * Step Code install, connection and detection service.
 *
 * Follows the onboarding contract in `docs/agent-onboarding-product-spec.md`:
 * reuse the program and credential already on this machine, only install when it
 * is genuinely missing, only ask for a login when no valid connection exists, and
 * never report a network/protocol failure as "not installed".
 *
 * Every probe is free of model traffic: model discovery is a `/models` GET and
 * the protocol probe only performs the RPC handshake (`get_state` +
 * `get_available_models`). No conversation is ever sent from here.
 */

import { execFile, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { AgentDef, ModelDef, PermissionModeDef, ReasoningEffort, SessionAgentContract } from '../../shared/types.ts'
import {
  STEPCODE_BIN,
  STEPCODE_PERMISSION_MODES,
  stepCodeProfileId,
  stepCodeProfileSelection,
  type StepCodeAccessMode,
  type StepCodeConnectionInput,
  type StepCodeConnectionSnapshot,
  type StepCodeProfileId,
  type StepCodeRegion
} from '../../shared/stepcode.ts'
import {
  beginStepCodeLogin,
  checkStepPlanSubscription,
  fetchStepCodeModels,
  pollStepCodeLogin,
  readStepCodeCredential,
  stepCodeAuthPath,
  stepCodeDataDir,
  stepCodeLoginStatePath,
  stepCodeOfficialBinPath,
  stepCodeProfiles,
  waitForStepCodeLogin,
  writeStepCodeCredential,
  writeStepCodeLoginState,
  type StepCodeCredential,
  type StepCodeLoginInit
} from './auth.ts'
import { stepCodeRuntimeEnv, stepCodeSessionRuntimeEnv } from './env.ts'
import { StepRpcClient } from './protocol.ts'

export { stepCodeSessionRuntimeEnv, stepCodeRuntimeEnv }

const execFileP = promisify(execFile)
const RELEASE_BASE = 'https://static-openapi.stepfun.com/stepcode'
const INSTALL_SCRIPT_MAX_BYTES = 2 * 1024 * 1024
const INSTALL_TIMEOUT_MS = 600_000
const VERSION_TIMEOUT_MS = 20_000

const baseAgent: AgentDef = {
  id: 'stepcode', name: 'Step Code', adapter: 'stepcode', bin: STEPCODE_BIN, icon: 'stepcode', builtin: true,
  models: [], capabilities: { protocol: 'step-rpc', modelSelect: true, reasoningEffort: true, permissionModes: STEPCODE_PERMISSION_MODES }
}

const userHome = (): string => process.env.HOME || homedir()

/** Child environment: native Step config plus whatever the caller injected. */
function childEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, ...stepCodeRuntimeEnv(), ...overrides }
}

/**
 * Locate `step`: PATH first (so a Homebrew/npm install wins), then the official
 * `$STEP_INSTALL_DIR` / `~/.stepcode/bin` location.
 *
 * Only a genuinely absent candidate (`ENOENT`/`ENOTDIR`) moves on to the next
 * directory. A candidate that exists but cannot be examined (`EACCES`/`EPERM`, …)
 * is a permission problem, and reporting it as "not installed" would send the
 * user into a pointless reinstall.
 */
/**
 * A `step` candidate exists but cannot be examined.
 *
 * The candidate travels on the error so detection can still report the program as
 * installed — a permission problem must never be presented as "not installed".
 */
export class StepCodeExecutableAccessError extends Error {
  constructor(readonly candidate: string) {
    super('无法访问本机 Step Code 程序，请检查权限后重新检测')
    this.name = 'StepCodeExecutableAccessError'
  }
}

export async function findStepCodeExecutable(): Promise<string | undefined> {
  const name = process.platform === 'win32' ? `${STEPCODE_BIN}.exe` : STEPCODE_BIN
  const official = process.env.STEP_INSTALL_DIR?.trim()
    ? join(resolve(process.env.STEP_INSTALL_DIR.trim()), name)
    : stepCodeOfficialBinPath()
  const candidates = [
    ...(process.env.PATH || '').split(delimiter).filter(Boolean).map(directory => resolve(directory, name)),
    official
  ]
  for (const candidate of [...new Set(candidates)]) {
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      throw new StepCodeExecutableAccessError(candidate)
    }
  }
  return undefined
}

/** `step --version` prints the bare version on the first line. */
async function readVersion(bin: string): Promise<string> {
  const { stdout } = await execFileP(bin, ['--version'], { env: childEnv(), timeout: VERSION_TIMEOUT_MS, maxBuffer: 1024 * 1024 })
  const version = String(stdout).trim().split('\n')[0]?.trim() || ''
  if (!version) throw new Error('Step Code 未返回版本号')
  return version
}

function modelEfforts(model: any, available: string[]): ReasoningEffort[] {
  const order: ReasoningEffort[] = ['off', 'low', 'medium', 'high', 'xhigh', 'max']
  const map = model?.thinkingLevelMap
  const declared: ReasoningEffort[] = map
    ? order.filter(level => map[level] !== null && map[level] !== undefined)
    : order.filter(level => available.includes(level))
  return declared
}

/** Reject as soon as the caller aborts, instead of waiting out the RPC timeout. */
function abortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason instanceof Error ? signal.reason : new Error('Step Code 检测已取消'))
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) }
    )
  })
}

/**
 * Handshake-only protocol probe.
 *
 * Confirms the binary really speaks the RPC contract UniAgent drives, without
 * sending a prompt: `get_state` proves the session opens and `get_available_models`
 * proves the credential can list models.
 *
 * `options.signal` aborts the handshake immediately: `StepRpcClient` has no signal
 * of its own, so each request is raced against the abort and the child is closed
 * (which also rejects the in-flight request) the moment it fires.
 */
export async function probeStepCodeContract(bin: string, options: { signal?: AbortSignal; workdir?: string } = {}): Promise<SessionAgentContract> {
  const { signal } = options
  signal?.throwIfAborted()
  const workdir = options.workdir ?? await mkdtemp(join(tmpdir(), 'uniagent-stepcode-probe-'))
  const ownsWorkdir = !options.workdir
  const client = new StepRpcClient({
    bin,
    args: ['--mode', 'rpc', '--no-session', '--no-update-check', '--cwd', workdir],
    cwd: workdir,
    env: childEnv(),
    requestTimeoutMs: 45_000
  })
  const abort = (): void => { void client.close().catch(() => {}) }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    client.start()
    await abortable(client.request({ type: 'get_state' }, 45_000), signal)
    const models = await abortable(client.request<any>({ type: 'get_available_models' }, 45_000), signal)
    const levels = await abortable(client.request<any>({ type: 'get_available_thinking_levels' }, 45_000).catch(() => ({ levels: [] })), signal)
    const commands = await abortable(client.request<any>({ type: 'get_commands' }, 45_000).catch(() => ({ commands: [] })), signal)
    const available: string[] = Array.isArray(levels?.levels) ? levels.levels.filter((level: unknown): level is string => typeof level === 'string') : []
    const list: ModelDef[] = (Array.isArray(models?.models) ? models.models : [])
      .filter((model: any) => typeof model?.id === 'string')
      .map((model: any) => ({
        id: model.id,
        label: typeof model.name === 'string' && model.name ? model.name : model.id,
        efforts: modelEfforts(model, available),
        ...(typeof model.contextWindow === 'number' && model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
        ...(Array.isArray(model.input) && model.input.includes('image') ? { imageInput: true } : {})
      }))
    if (!list.length) throw new Error('Step Code 未返回可用模型')
    const commandNames: string[] = (Array.isArray(commands?.commands) ? commands.commands : [])
      .filter((command: any) => typeof command?.name === 'string')
      .map((command: any) => command.name as string)
    const permissionModes: PermissionModeDef[] = STEPCODE_PERMISSION_MODES
    return {
      models: list,
      permissionModes,
      currentPermissionMode: 'ask',
      // Step accepts images only when the active model advertises that input;
      // the probe has no session model yet, so any capable model unlocks the gate
      // and the runner narrows it once `get_state` reports the live model.
      imageAttachments: list.some(model => model.imageInput === true),
      fileAttachments: false,
      sessionList: false,
      sessionLoad: true,
      sessionResume: true,
      steer: true,
      followup: true,
      sessionFork: false,
      startupSystemPrompt: true,
      commands: commandNames
    }
  } finally {
    signal?.removeEventListener('abort', abort)
    await client.close()
    if (ownsWorkdir) await rm(workdir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
}

interface Inspection {
  snapshot: StepCodeConnectionSnapshot
  contract?: SessionAgentContract
}

let state: StepCodeConnectionSnapshot = {
  installed: false, version: '', dataDir: '', status: 'uninstalled', phase: 'idle', cancellable: false,
  region: 'cn', accessMode: 'platform', needsLogin: false
}
let inspection: Promise<Inspection> | undefined
let operation: { controller: AbortController; flight: Promise<StepCodeConnectionSnapshot> } | undefined
let authorization: StepCodeLoginInit | undefined
let browserOpener: ((url: string) => Promise<unknown>) | undefined

/** Credential-derived selection, defaulting to the CN pay-as-you-go profile. */
function selectionFrom(profile: StepCodeProfileId | undefined, env: NodeJS.ProcessEnv = process.env): {
  region: StepCodeRegion
  accessMode: StepCodeAccessMode
  profile: StepCodeProfileId
} {
  if (profile) {
    const selection = stepCodeProfileSelection(profile)
    if (selection) return { ...selection, profile }
  }
  const region: StepCodeRegion = env.STEPCODE_REGION === 'global' ? 'global' : 'cn'
  return { region, accessMode: 'platform', profile: stepCodeProfileId(region, 'platform') }
}

function inspect(): Promise<Inspection> {
  if (inspection) return inspection
  inspection = (async () => {
    let bin: string | undefined
    let version = ''
    let credential: StepCodeCredential | undefined
    const root = stepCodeDataDir()
    // The default selection is used until the credential (if readable) refines it.
    let selection = selectionFrom(undefined)
    const publish = (status: StepCodeConnectionSnapshot['status'], message?: string, contract?: SessionAgentContract): Inspection => {
      const snapshot: StepCodeConnectionSnapshot = {
        installed: !!bin, ...(bin ? { bin } : {}), version, dataDir: root, status,
        phase: status === 'failed' ? 'failed' : 'idle', cancellable: false,
        region: selection.region, accessMode: selection.accessMode, profile: selection.profile,
        needsLogin: status === 'needs-auth',
        loginMethod: credential ? (credential.profile.startsWith('step_plan') ? credential.profile as 'step_plan' | 'step_plan_oversea' : 'api_key') : null,
        ...(credential?.uid ? { account: credential.uid } : {}),
        ...(message ? { message } : {})
      }
      // While an install/login/verify operation is in flight it owns the shared
      // state: a background probe must never overwrite its phase or message. The
      // operation publishes its own result when it settles (see `perform`).
      if (!operation) state = snapshot
      return { snapshot, ...(contract ? { contract } : {}) }
    }
    try {
      // The program is looked up first so an unreadable credential is still
      // reported against an installed binary, never as "not installed".
      bin = await findStepCodeExecutable()
      // A permission or IO failure here throws, and the catch below reports it as
      // `failed` with the real reason instead of "needs-auth".
      credential = await readStepCodeCredential()
      selection = selectionFrom(credential?.profile)
      if (!bin) return publish('uninstalled')
      version = await readVersion(bin)
      // No credential and no env key means we cannot even handshake usefully.
      if (!credential && !process.env.STEP_API_KEY?.trim()) return publish('needs-auth')
      const contract = await probeStepCodeContract(bin)
      return publish('ready', undefined, contract)
    } catch (error) {
      // An unreadable candidate still proves the program exists, so `installed`
      // stays true and the failure is reported as a permission problem.
      if (error instanceof StepCodeExecutableAccessError) bin = error.candidate
      const detail = error instanceof Error ? error.message : ''
      // `\b` keeps an unrelated number (a port, a token count, a model id) from
      // being read as an HTTP auth status.
      if (/not authenticated|unauthori[sz]ed|login required|no credential|\b(?:401|403)\b/iu.test(detail)) return publish('needs-auth')
      return publish('failed', /timeout|timed out|超时/iu.test(detail)
        ? 'Step Code 检测超时，请检查服务状态后重新检测'
        : detail || 'Step Code 检测失败，请检查程序版本、配置与访问权限后重试')
    }
  })().finally(() => { inspection = undefined })
  return inspection
}

export async function stepCodeSnapshot(): Promise<StepCodeConnectionSnapshot> {
  if (operation) return { ...state }
  return (await inspect()).snapshot
}

/** Project the probe result onto the `AgentDef` the orchestrator will run. */
export async function detectStepCode(agent: AgentDef): Promise<AgentDef> {
  const { snapshot, contract } = await inspect()
  const detected: AgentDef = {
    ...agent,
    bin: snapshot.bin || STEPCODE_BIN,
    installed: snapshot.installed,
    version: snapshot.version,
    stepcode: { region: snapshot.region, accessMode: snapshot.accessMode, ...(snapshot.profile ? { profile: snapshot.profile } : {}) },
    authenticationRequired: snapshot.needsLogin,
    incompatible: snapshot.status === 'failed',
    unavailableReason: snapshot.needsLogin
      ? '请登录 Step Code 或配置 Step API Key'
      : snapshot.message
  }
  if (snapshot.status === 'failed') {
    return {
      ...detected,
      lifecycle: {
        availability: 'unhealthy',
        auth: 'unknown', health: 'unhealthy', updateStatus: 'idle', checkedAt: Date.now(),
        detectionStatus: 'failed', detectionError: snapshot.message
      }
    }
  }
  if (!contract) return detected
  const { models, ...capabilities } = contract
  return {
    ...detected,
    models,
    defaultModel: models[0]?.id,
    capabilities: {
      ...agent.capabilities,
      ...capabilities,
      modelSelect: models.length > 0,
      reasoningEffort: models.some(model => model.efforts.length > 0)
    }
  }
}

function perform(phase: StepCodeConnectionSnapshot['phase'], run: (signal: AbortSignal) => Promise<void>): Promise<StepCodeConnectionSnapshot> {
  if (operation) return Promise.reject(new Error('Step Code 正在安装、登录或检测，请稍后重试'))
  const controller = new AbortController()
  state = { ...state, phase, cancellable: true, message: undefined }
  const flight = (async () => {
    try {
      await run(controller.signal)
      controller.signal.throwIfAborted()
      const snapshot = (await inspect()).snapshot
      controller.signal.throwIfAborted()
      // `inspect()` deliberately does not publish while an operation is in flight,
      // so the operation itself is the only writer of the settled state.
      state = { ...snapshot, cancellable: false }
      return { ...state }
    } catch (error) {
      const message = controller.signal.aborted ? '操作已取消，可重新检测或重试' : error instanceof Error ? error.message : 'Step Code 操作未完成，请重试'
      state = { ...state, phase: controller.signal.aborted ? 'cancelled' : 'failed', cancellable: false, message }
      throw new Error(message)
    } finally {
      operation = undefined
      authorization = undefined
      browserOpener = undefined
    }
  })()
  operation = { controller, flight }
  return flight
}

/** Run the official installer in its own process group so cancel can reach it. */
async function runInstaller(script: string, signal: AbortSignal): Promise<void> {
  const windows = process.platform === 'win32'
  const child = spawn(windows ? 'powershell.exe' : '/bin/bash', windows
    ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script] : [script],
  { env: childEnv(), detached: !windows, stdio: 'ignore' })
  let stopping: Promise<void> | undefined
  let timedOut = false
  const send = (kind: NodeJS.Signals): void => {
    if (!child.pid) return
    try { if (windows) child.kill(kind); else process.kill(-child.pid, kind) } catch { /* this owned installer may already have exited */ }
  }
  const stop = (): Promise<void> => {
    stopping ||= (async () => { send('SIGTERM'); await new Promise(done => setTimeout(done, 150)); send('SIGKILL') })()
    return stopping
  }
  const abort = (): void => { void stop() }
  const timer = setTimeout(() => { timedOut = true; void stop() }, INSTALL_TIMEOUT_MS)
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try {
    await new Promise<void>((done, reject) => {
      child.once('error', () => reject(new Error('安装程序未启动')))
      child.once('close', code => code === 0 && !timedOut && !signal.aborted ? done() : reject(new Error('安装程序未完成')))
    })
  } catch (error) { await stop(); throw error }
  finally { clearTimeout(timer); signal.removeEventListener('abort', abort); await stopping }
}

/**
 * Read a response body incrementally and stop the moment it exceeds `limit`.
 *
 * `content-length` is not trusted: it may be absent, and a hostile or broken
 * server can understate it. Buffering with `response.text()` would let an
 * unbounded body exhaust memory before the cap could ever be checked.
 */
async function readBoundedBody(response: Response, limit: number, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Step Code 安装脚本内容为空，请稍后重试')
  const chunks: Uint8Array[] = []
  let total = 0
  const cancel = (): void => { void reader.cancel().catch(() => {}) }
  const onAbort = (): void => cancel()
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value?.byteLength) continue
      total += value.byteLength
      if (total > limit) {
        cancel()
        throw new Error(`Step Code 安装脚本超过 ${Math.round(limit / 1024 / 1024)} MB 上限，已停止下载`)
      }
      chunks.push(value)
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

/** Download and verify the official installer before executing it. */
async function downloadInstaller(signal: AbortSignal): Promise<{ script: string; directory: string }> {
  const windows = process.platform === 'win32'
  const directory = await mkdtemp(join(tmpdir(), 'uniagent-stepcode-install-'))
  const path = join(directory, windows ? 'install.ps1' : 'install.sh')
  try {
    let response: Response
    try {
      response = await fetch(`${RELEASE_BASE}/install.${windows ? 'ps1' : 'sh'}`, {
        // A redirect would let the release host point the installer elsewhere.
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)])
      })
    } catch (error) {
      if (signal.aborted) throw error
      throw new Error('无法下载 Step Code 安装脚本，请检查网络后重试')
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      throw new Error(`Step Code 安装脚本下载失败（HTTP ${response.status}），请稍后重试`)
    }
    const body = await readBoundedBody(response, INSTALL_SCRIPT_MAX_BYTES, signal)
    if (!body.trim()) throw new Error('Step Code 安装脚本内容为空，请稍后重试')
    // A POSIX script must be executable through its shebang; PowerShell does not
    // need one, so the check only applies off Windows.
    if (!windows && !body.startsWith('#!')) throw new Error('Step Code 安装脚本格式无效，请稍后重试')
    try {
      await writeFile(path, body, { mode: 0o700 })
      await chmod(path, 0o700)
    } catch {
      throw new Error('无法写入 Step Code 安装脚本，请检查临时目录权限后重试')
    }
    return { script: path, directory }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

/** Install through the official script; the result is shared with the terminal CLI. */
export function installStepCode(): Promise<StepCodeConnectionSnapshot> {
  return perform('installing', async signal => {
    if (await findStepCodeExecutable()) return
    const { script, directory } = await downloadInstaller(signal)
    try {
      // Another installer may have finished while we were downloading.
      if (await findStepCodeExecutable()) return
      try {
        await runInstaller(script, signal)
      } catch (error) {
        if (signal.aborted) throw error
        throw new Error('Step Code 安装程序未完成，请重试或使用提示词安装')
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
    if (!await findStepCodeExecutable()) throw new Error('安装程序已结束，但未检测到 step，请使用提示词安装排查')
  })
}

/** Message used when a Coding Plan credential has no subscription to bill. */
const NO_SUBSCRIPTION_MESSAGE = '该凭据没有生效的 Step Plan 订阅（可用模型列表存在，但无法发起对话）。请先在控制台开通 Step Plan，或改选「Step Platform API（按量）」接入；原有配置未改动。'

/**
 * Keep a specific credential-file diagnosis (unreadable or corrupt `auth.json`)
 * instead of flattening every save failure into a permission hint.
 */
function credentialWriteFailure(error: unknown, fallback: string): Error {
  const detail = error instanceof Error ? error.message : ''
  return new Error(/凭据文件/u.test(detail) ? detail : fallback)
}

/**
 * Validate and persist a credential.
 *
 * Validation is free: a `/models` GET proves the key, and for Coding Plan
 * profiles the `/step_plan/v1/usage` snapshot must also show a subscription —
 * a plan endpoint answers `/models` even without one. Network or 404 failures
 * stay tolerant, so an offline user is never blocked by the extra check.
 */
export function checkStepCodeConnection(input: StepCodeConnectionInput = {}): Promise<StepCodeConnectionSnapshot> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return Promise.reject(new Error('Step Code 连接参数无效'))
  if (input.region !== undefined && !['cn', 'global'].includes(input.region)) return Promise.reject(new Error('Step 账号区域无效'))
  if (input.accessMode !== undefined && !['step_plan', 'platform'].includes(input.accessMode)) return Promise.reject(new Error('Step 接入方式无效'))
  if (input.apiKey === undefined) return stepCodeSnapshot()
  if (typeof input.apiKey !== 'string' || !input.apiKey.trim()) return Promise.reject(new Error('请填写 Step API Key'))
  const apiKey = input.apiKey.trim()
  const region: StepCodeRegion = input.region ?? 'cn'
  const accessMode: StepCodeAccessMode = input.accessMode ?? 'platform'
  const profile = stepCodeProfileId(region, accessMode)
  return perform('verifying', async signal => {
    if (!await findStepCodeExecutable()) throw new Error('请先安装 Step Code')
    await fetchStepCodeModels(profile, apiKey, { signal })
    signal.throwIfAborted()
    if (accessMode === 'step_plan' && await checkStepPlanSubscription(profile, apiKey, { signal }) === 'no-subscription') {
      throw new Error(NO_SUBSCRIPTION_MESSAGE)
    }
    signal.throwIfAborted()
    try {
      await writeStepCodeCredential(apiKey, profile)
    } catch (error) {
      throw credentialWriteFailure(error, 'Step API Key 校验通过，但保存凭据未完成，请检查 ~/.stepcode 权限后重试')
    }
  })
}

/**
 * Official browser login for a Coding Plan profile.
 *
 * `step login` refuses to run without a TTY, so UniAgent speaks the same public
 * HTTP polling protocol directly: init → open browser → poll until ready.
 */
export function signInStepCode(region: StepCodeRegion, openBrowser: (url: string) => Promise<unknown>): Promise<StepCodeConnectionSnapshot> {
  if (!['cn', 'global'].includes(region)) return Promise.reject(new Error('Step 账号区域无效'))
  const profile: StepCodeProfileId = region === 'global' ? 'step_plan_oversea' : 'step_plan'
  return perform('login', async signal => {
    const bin = await findStepCodeExecutable()
    if (!bin) throw new Error('请先安装 Step Code')
    const version = await readVersion(bin).catch(() => '0.0.0')
    const init = await beginStepCodeLogin(profile, version, { signal })
    authorization = init
    browserOpener = openBrowser
    state = { ...state, phase: 'login', cancellable: true, region, accessMode: 'step_plan', profile }
    // A browser that refuses to open must not end the flow: the authorization is
    // already live, so polling continues and "重新打开浏览器" can recover.
    void openBrowser(init.authorizationUrl).catch(() => {
      if (operation?.controller.signal === signal && !signal.aborted) {
        state = { ...state, message: '浏览器未打开，请点击“重新打开浏览器”' }
      }
    })
    const result = await waitForStepCodeLogin(init, profile, { signal })
    signal.throwIfAborted()
    if (await checkStepPlanSubscription(profile, result.apiKey, { signal }) === 'no-subscription') {
      throw new Error(NO_SUBSCRIPTION_MESSAGE)
    }
    signal.throwIfAborted()
    try {
      await writeStepCodeCredential(result.apiKey, profile, undefined, result.uid)
      if (result.login) await writeStepCodeLoginState(profile, result.login).catch(() => { /* session is optional */ })
    } catch (error) {
      throw credentialWriteFailure(error, 'Step 登录已完成，但保存凭据未完成，请检查 ~/.stepcode 权限后重试')
    }
  })
}

export async function reopenStepCodeSignIn(): Promise<void> {
  if (!authorization || !browserOpener) throw new Error('授权页面尚未就绪，请稍后重试')
  try { await browserOpener(authorization.authorizationUrl) } catch { throw new Error('无法打开浏览器，请检查默认浏览器后重试') }
}

export async function cancelStepCodeOperation(): Promise<void> {
  operation?.controller.abort()
  await operation?.flight.catch(() => {})
}

/** Latest published release, used by the update check. */
export async function latestStepCodeVersion(): Promise<string> {
  const response = await fetch(`${RELEASE_BASE}/latest.json`, {
    // The manifest decides which version is "latest"; a redirect could repoint it.
    redirect: 'error',
    signal: AbortSignal.timeout(15_000)
  })
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    throw new Error('无法获取 Step Code 最新版本')
  }
  const body = await response.json() as { version?: unknown }
  const version = typeof body?.version === 'string' ? body.version.trim() : ''
  if (!version) throw new Error('Step Code 版本清单格式无效')
  return version
}

/** `step update` upgrades the shared native installation in place. */
export async function updateStepCode(): Promise<string> {
  const bin = await findStepCodeExecutable()
  if (!bin) throw new Error('请先安装 Step Code')
  await execFileP(bin, ['update'], { env: childEnv(), timeout: 300_000, maxBuffer: 4 * 1024 * 1024 })
  return readVersion(bin)
}

/** Paths the UI may show; never includes credential contents. */
export function stepCodePaths(): { dataDir: string; authPath: string; loginStatePath: string } {
  return { dataDir: stepCodeDataDir(), authPath: stepCodeAuthPath(), loginStatePath: stepCodeLoginStatePath() }
}

export { baseAgent as stepCodeBaseAgent, stepCodeProfiles }
export type { StepCodeConnectionSnapshot }
