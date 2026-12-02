/**
 * Step Code native credential handling.
 *
 * StepCode is a rebranded distribution of the `pi` agent: the product layer keeps
 * its credential at `<config-root>/auth.json` (normally `~/.stepcode/auth.json`)
 * in pi's per-provider shape, and the account session that `step login` also
 * redeems lives beside it in `step-login.json`. Both are `0600`; neither may be
 * redirected into a UniAgent-private directory, because the terminal CLI and the
 * desktop clients share this exact file.
 *
 * Everything here mirrors the official implementation
 * (`packages/coding-agent/src/step/{auth,login-state,environment}.ts`,
 * `packages/providers/src/step-provider/{login-client,login-polling}.ts`) so the
 * agent we launch reads the same bytes the CLI would have written.
 */

import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { access, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { ReasoningEffort } from '../../shared/types.ts'
import type { StepCodeProfileId, StepCodeRegion, StepCodeAccessMode } from '../../shared/stepcode.ts'

/** Step's provider id inside `auth.json`. */
export const STEPCODE_PROVIDER_ID = 'step'
/** A static API key never refreshes; Step marks it with this sentinel. */
export const STEPCODE_STATIC_REFRESH_TOKEN = 'step-static-credential'
/** Canonical product config directory name. */
const STEPCODE_CONFIG_DIR = '.stepcode'
const LOGIN_STATE_FILE_NAME = 'step-login.json'
const LOGIN_STATE_VERSION = 1

/** Step models whose `model_type` may serve a conversation. */
export const STEP_USABLE_MODEL_TYPES = new Set(['大语言模型', '路由模型'])

/** Reasoning levels Step exposes that UniAgent can represent verbatim. */
const STEP_THINKING_LEVELS: ReasoningEffort[] = ['off', 'low', 'medium', 'high', 'xhigh', 'max']

export interface StepCodeProfileEndpoints {
  id: StepCodeProfileId
  baseUrl: string
  authBaseUrl: string
  /** Model discovery URL: platform profiles already carry `/v1`, plan profiles add it. */
  modelsUrl: string
  keyPageUrl: string
  region: StepCodeRegion
  accessMode: StepCodeAccessMode
  /** Whether this profile is a browser (Coding Plan) profile. */
  browser: boolean
}

interface ProfileDefinition extends StepCodeProfileEndpoints {
  baseUrlEnv: string[]
  authBaseUrlEnv: string[]
}

const PROFILE_DEFINITIONS: Record<StepCodeProfileId, ProfileDefinition> = {
  step_plan: {
    id: 'step_plan', region: 'cn', accessMode: 'step_plan', browser: true,
    baseUrl: 'https://api.stepfun.com/step_plan',
    authBaseUrl: 'https://platform.stepfun.com',
    modelsUrl: 'https://api.stepfun.com/step_plan/v1/models',
    keyPageUrl: 'https://platform.stepfun.com/interface-key',
    baseUrlEnv: ['STEPCODE_STEP_PLAN_API_URL'],
    authBaseUrlEnv: ['STEPCODE_DEVCENTER_AUTH_CN_URL']
  },
  step_plan_oversea: {
    id: 'step_plan_oversea', region: 'global', accessMode: 'step_plan', browser: true,
    baseUrl: 'https://api.stepfun.ai/step_plan',
    authBaseUrl: 'https://platform.stepfun.ai',
    modelsUrl: 'https://api.stepfun.ai/step_plan/v1/models',
    keyPageUrl: 'https://platform.stepfun.ai/interface-key',
    baseUrlEnv: ['STEPCODE_STEP_PLAN_API_OVERSEA_URL'],
    authBaseUrlEnv: ['STEPCODE_DEVCENTER_AUTH_OVERSEA_URL']
  },
  platform_cn: {
    id: 'platform_cn', region: 'cn', accessMode: 'platform', browser: false,
    baseUrl: 'https://api.stepfun.com/v1',
    authBaseUrl: 'https://platform.stepfun.com',
    modelsUrl: 'https://api.stepfun.com/v1/models',
    keyPageUrl: 'https://platform.stepfun.com/interface-key',
    baseUrlEnv: ['STEPCODE_PLATFORM_API_URL'],
    authBaseUrlEnv: ['STEPCODE_PLATFORM_AUTH_URL']
  },
  platform_oversea: {
    id: 'platform_oversea', region: 'global', accessMode: 'platform', browser: false,
    baseUrl: 'https://api.stepfun.ai/v1',
    authBaseUrl: 'https://platform.stepfun.ai',
    modelsUrl: 'https://api.stepfun.ai/v1/models',
    keyPageUrl: 'https://platform.stepfun.ai/interface-key',
    baseUrlEnv: ['STEPCODE_PLATFORM_API_OVERSEA_URL'],
    authBaseUrlEnv: ['STEPCODE_DEVCENTER_AUTH_OVERSEA_URL']
  }
}

const trimEnd = (value: string): string => value.replace(/\/+$/u, '')

/** Resolve the four official profiles, honouring Step's endpoint overrides. */
export function stepCodeProfiles(env: NodeJS.ProcessEnv = process.env): Record<StepCodeProfileId, StepCodeProfileEndpoints> {
  const read = (names: string[], fallback: string): string => {
    for (const name of names) {
      const value = env[name]?.trim()
      if (value) return trimEnd(value)
    }
    return fallback
  }
  const entries = Object.entries(PROFILE_DEFINITIONS).map(([id, definition]) => {
    const baseUrl = read(definition.baseUrlEnv, definition.baseUrl)
    const authBaseUrl = read(definition.authBaseUrlEnv, definition.authBaseUrl)
    const modelsUrl = definition.accessMode === 'platform' ? `${baseUrl}/models` : `${baseUrl}/v1/models`
    return [id, { id: definition.id, region: definition.region, accessMode: definition.accessMode, browser: definition.browser,
      baseUrl, authBaseUrl, modelsUrl, keyPageUrl: definition.keyPageUrl } satisfies StepCodeProfileEndpoints]
  })
  return Object.fromEntries(entries) as Record<StepCodeProfileId, StepCodeProfileEndpoints>
}

/** Hosts that may serve a plain-http endpoint: loopback traffic never leaves the machine. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Validate an endpoint URL that is about to receive a credential.
 *
 * `STEPCODE_*_URL` overrides are user-controlled, so the URL must not be able to
 * smuggle credentials through userinfo, hide the real target behind a query or
 * fragment, or downgrade the transport off TLS. A loopback gateway is the only
 * plain-http exception, because that request cannot be intercepted on the wire.
 *
 * Shared with `quota.ts` so every Step endpoint goes through one rule set.
 */
export function stepCodeEndpointUrl(raw: string, label: string): URL {
  let url: URL
  try { url = new URL(raw) } catch { throw new Error(`${label}地址无效，请检查配置后重试`) }
  if (url.username || url.password) throw new Error(`${label}地址不能包含账号或密码`)
  if (url.search || url.hash) throw new Error(`${label}地址不能包含查询参数或片段`)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new Error(`${label}地址必须使用 https`)
  }
  return url
}

/** `$HOME` first, like the CLI: an injected HOME must move the data directory too. */
function stepHomeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
}

/**
 * Directory that holds `config.toml`, `auth.json` and `step-login.json`.
 * `STEP_CODING_AGENT_DIR` points at the agent sub-directory, so its parent is the
 * config root — the same resolution the CLI performs.
 */
export function stepCodeDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const agentDir = env.STEP_CODING_AGENT_DIR?.trim()
  if (agentDir) {
    const resolved = resolve(agentDir)
    const parent = dirname(resolved)
    return parent === resolved ? resolved : parent
  }
  const configDir = env.STEPCODE_CONFIG_DIR?.trim() || STEPCODE_CONFIG_DIR
  return join(stepHomeDir(env), configDir)
}

/** `<config-root>/auth.json`, overridable exactly like the CLI. */
export function stepCodeAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.STEPCODE_AUTH_PATH?.trim()
  return explicit ? resolve(explicit) : join(stepCodeDataDir(env), 'auth.json')
}

/** `step-login.json` follows `auth.json` so an isolated credential stays isolated. */
export function stepCodeLoginStatePath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.STEPCODE_LOGIN_STATE_PATH?.trim()
  if (explicit) return resolve(explicit)
  return join(dirname(stepCodeAuthPath(env)), LOGIN_STATE_FILE_NAME)
}

export interface StepCodeCredential {
  access: string
  profile: StepCodeProfileId
  type: 'oauth' | 'api_key'
  uid?: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/**
 * Read the `step` provider entry.
 *
 * A *missing* file and a *malformed* file both read as "no credential": a corrupt
 * `auth.json` must never block the UI, and the writer refuses to clobber it. A
 * permission or IO failure is deliberately **not** swallowed — "cannot read" must
 * never be reported as "not logged in", so `inspect()` classifies it as `failed`.
 */
export async function readStepCodeCredential(env: NodeJS.ProcessEnv = process.env): Promise<StepCodeCredential | undefined> {
  let text: string
  try {
    text = await readFile(stepCodeAuthPath(env), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('无法读取 Step Code 凭据文件（auth.json），请检查访问权限后重新检测')
  }
  let parsed: unknown
  // Tolerated on purpose: unparseable content means "no usable credential" for the
  // reader, while `writeStepCodeCredential` refuses to overwrite such a file.
  try { parsed = JSON.parse(text) } catch { return undefined }
  const entry = asRecord(asRecord(parsed)?.[STEPCODE_PROVIDER_ID])
  if (!entry) return undefined
  const type = entry.type === 'api_key' ? 'api_key' as const : 'oauth' as const
  const access = nonEmpty(entry.access) || nonEmpty(entry.key)
  if (!access) return undefined
  const profile = nonEmpty(entry.profile)
  const known = Object.keys(PROFILE_DEFINITIONS) as StepCodeProfileId[]
  return { access, type, profile: known.includes(profile as StepCodeProfileId) ? profile as StepCodeProfileId : 'step_plan',
    ...(nonEmpty(entry.uid) ? { uid: nonEmpty(entry.uid)! } : {}) }
}

/**
 * Persist an API key as the native Step credential.
 *
 * Only the `step` entry is replaced: other providers in the same file belong to
 * the user's other pi/StepCode usage and must survive. The write is atomic and
 * `0600`, and any stale account session is removed so a previous identity cannot
 * contradict the new key.
 *
 * `uid` is the account id the browser login reported; when present it is stored
 * beside the key so the UI can name the account without a network round-trip.
 */
export async function writeStepCodeCredential(access: string, profile: StepCodeProfileId, env: NodeJS.ProcessEnv = process.env,
  uid?: string): Promise<void> {
  const key = access.trim()
  if (!key) throw new Error('Step API Key 不能为空')
  const path = stepCodeAuthPath(env)
  const dir = dirname(path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  let current: Record<string, unknown> = {}
  let existing: string | undefined
  try {
    existing = await readFile(path, 'utf8')
  } catch (error) {
    // Only a genuinely absent file may be created from scratch. A permission or
    // IO failure must never be mistaken for "no file yet": overwriting then would
    // silently drop every other provider stored in the same file.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('无法读取 Step Code 凭据文件（auth.json），请检查访问权限后重试')
    }
  }
  if (existing !== undefined) {
    let parsed: unknown
    try { parsed = JSON.parse(existing) } catch {
      throw new Error('Step Code 凭据文件（auth.json）格式已损坏，请先备份并修复后再保存')
    }
    const record = asRecord(parsed)
    // A readable file that is not an object cannot be merged, so refuse instead of
    // overwriting whatever it still holds.
    if (!record) throw new Error('Step Code 凭据文件（auth.json）格式已损坏，请先备份并修复后再保存')
    current = { ...record }
  }
  const account = uid?.trim()
  current[STEPCODE_PROVIDER_ID] = {
    type: 'oauth',
    access: key,
    refresh: STEPCODE_STATIC_REFRESH_TOKEN,
    expires: Number.MAX_SAFE_INTEGER,
    profile,
    ...(account ? { uid: account } : {}),
    obtainedAt: new Date().toISOString()
  }
  const temporary = join(dir, `.auth.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(temporary, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 })
    await chmod(temporary, 0o600)
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  await chmod(path, 0o600)
  // A different key means a different identity; a stale session must not linger.
  await rm(stepCodeLoginStatePath(env), { force: true })
}

export interface StepCodeLoginState {
  version: number
  profile: StepCodeProfileId
  appId: string
  deviceId: string
  accessToken: string
  refreshToken: string
  accessExpiresAt: number
  refreshExpiresAt?: number
}

/** Write the account session `step login` also redeems (best effort, `0600`). */
export async function writeStepCodeLoginState(profile: StepCodeProfileId, login: {
  accessToken: string
  refreshToken: string
  deviceId: string
  appId: string
  expiresIn?: number
}, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const path = stepCodeLoginStatePath(env)
  const dir = dirname(path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const lifetime = login.expiresIn && login.expiresIn > 0 ? login.expiresIn : 30 * 60
  const state: StepCodeLoginState = {
    version: LOGIN_STATE_VERSION,
    profile,
    appId: login.appId,
    deviceId: login.deviceId,
    accessToken: login.accessToken,
    refreshToken: login.refreshToken,
    accessExpiresAt: Math.floor(Date.now() / 1000) + lifetime
  }
  // The random suffix keeps two concurrent writers (CLI + desktop) from sharing
  // one temp path and renaming a half-written file into place.
  const temporary = join(dir, `.step-login.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    await chmod(temporary, 0o600)
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
  await chmod(path, 0o600)
}

export interface StepCodeModelInfo {
  id: string
  label: string
  contextWindow?: number
  efforts: ReasoningEffort[]
  imageInput: boolean
}

/** Map Step's thinking levels onto the UniAgent enum, dropping what it cannot express. */
function mapEfforts(model: Record<string, unknown>): ReasoningEffort[] {
  const enabled = model.enable_reason
  if (enabled === false) return []
  const raw = model.reasoning_effort_support_list
  const declared = Array.isArray(raw) ? raw.filter((value): value is string => typeof value === 'string') : []
  if (!declared.length) return enabled === true ? ['low', 'medium', 'high'] : []
  const mapped = new Set<ReasoningEffort>()
  for (const value of declared) {
    const level = value.trim().toLowerCase()
    // Step's `minimal` has no UniAgent equivalent; `low` is the closest legal tier.
    if (level === 'minimal') mapped.add('low')
    else if ((STEP_THINKING_LEVELS as string[]).includes(level)) mapped.add(level as ReasoningEffort)
  }
  return [...mapped].sort((a, b) => STEP_THINKING_LEVELS.indexOf(a) - STEP_THINKING_LEVELS.indexOf(b))
}

/** Keep only models that can actually serve a conversation. */
export function isStepCodeChatModel(model: unknown): boolean {
  const record = asRecord(model)
  if (!record) return false
  const type = nonEmpty(record.model_type) ?? nonEmpty(record.modelType)
  // Older gateways omit `model_type` entirely; those stay eligible.
  return type ? STEP_USABLE_MODEL_TYPES.has(type) : true
}

function projectModel(model: unknown): StepCodeModelInfo | undefined {
  const record = asRecord(model)
  const id = nonEmpty(record?.id)
  if (!record || !id) return undefined
  const contextWindow = typeof record.max_input_tokens === 'number' && Number.isFinite(record.max_input_tokens) && record.max_input_tokens > 0
    ? record.max_input_tokens : undefined
  return {
    id,
    label: nonEmpty(record.name) ?? id,
    ...(contextWindow ? { contextWindow } : {}),
    efforts: mapEfforts(record),
    imageInput: record.enable_vision_input === true
  }
}

export interface StepCodeModelCatalog {
  models: StepCodeModelInfo[]
  /** Raw payload, retained for diagnostics without exposing the key. */
  total: number
}

/** Zero-cost model discovery; a 200 with no chat model counts as a rejection. */
export async function fetchStepCodeModels(profile: StepCodeProfileId, access: string,
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<StepCodeModelCatalog> {
  const endpoints = stepCodeProfiles(options.env ?? process.env)[profile]
  if (!endpoints) throw new Error('Step Code 接入方式无效')
  // The key travels in this request, so the URL is validated before it is used.
  const modelsUrl = stepCodeEndpointUrl(endpoints.modelsUrl, 'Step 模型服务').toString()
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetch(modelsUrl, {
      method: 'GET',
      redirect: 'error',
      headers: { authorization: `Bearer ${access}`, accept: 'application/json' },
      signal
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new Error('无法连接 Step 模型服务，请检查网络后重试')
  }
  if (response.status === 401 || response.status === 403) {
    void response.body?.cancel().catch(() => {})
    throw new Error('Step API Key 无效或已过期，请检查后重试；原有配置仍保留')
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    throw new Error(`Step 模型服务返回 ${response.status}，请稍后重试`)
  }
  let body: unknown
  try { body = await response.json() } catch { throw new Error('Step 模型服务返回了无法解析的响应') }
  const data = asRecord(body)?.data
  if (!Array.isArray(data)) throw new Error('Step 模型服务未返回模型列表')
  const models = data.filter(isStepCodeChatModel).map(projectModel).filter((model): model is StepCodeModelInfo => !!model)
  if (!models.length) throw new Error('Step API Key 未返回可用的对话模型，请确认账号权限')
  return { models, total: data.length }
}

export type StepCodePlanStatus = 'active' | 'no-subscription' | 'unknown'

/**
 * Decide whether a Coding Plan credential really has a subscription.
 *
 * Model discovery answers 200 for a plan endpoint even without a subscription
 * (the account still sees the catalog), so the only honest check is the usage
 * endpoint. A network error, a 404 or an auth error stays `unknown` and must not
 * block the user — the official CLI is equally tolerant.
 */
export async function checkStepPlanSubscription(profile: StepCodeProfileId, access: string,
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<StepCodePlanStatus> {
  const endpoints = stepCodeProfiles(options.env ?? process.env)[profile]
  if (!endpoints || endpoints.accessMode !== 'step_plan') return 'unknown'
  let usageUrl: string
  // The credential travels in this request, so a tampered endpoint is "cannot
  // tell" (never a hard block), exactly like any other transport failure.
  try { usageUrl = stepCodeEndpointUrl(`${endpoints.baseUrl}/v1/usage`, 'Step Plan 额度服务').toString() } catch { return 'unknown' }
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 12_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetch(usageUrl, {
      method: 'GET', redirect: 'error', headers: { authorization: `Bearer ${access}`, accept: 'application/json' }, signal
    })
  } catch { return 'unknown' }
  if (!response.ok) { void response.body?.cancel().catch(() => {}); return 'unknown' }
  let body: unknown
  try { body = await response.json() } catch { return 'unknown' }
  const record = asRecord(body)
  const plan = asRecord(record?.plan)
  const quota = asRecord(record?.quota)
  if (!plan || !quota) return 'unknown'
  const buckets = Array.isArray(quota.credit_buckets) ? quota.credit_buckets : []
  if (plan.family === 'none' && quota.allowed === false && quota.reason === 'no_active_subscription' && buckets.length === 0) {
    return 'no-subscription'
  }
  return 'active'
}

// ---------------------------------------------------------------------------
// Browser (Coding Plan) login — the official cloud-polled CLI login protocol.
// ---------------------------------------------------------------------------

/** Route prefix served by the developer center. */
const CLI_LOGIN_PATH_PREFIX = '/api/stdhttp/v1/cli-login'
const CLI_LOGIN_AUTHORIZE_PATH = '/cli-login-remote'
const FLOW_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u
const MAX_POLL_INTERVAL_SEC = 60
const MIN_POLL_INTERVAL_MS = 1_000
const LOGIN_REQUEST_TIMEOUT_MS = 15_000

/** Only the two official developer centers may receive an authorization URL. */
const AUTHORIZE_HOSTS = new Set(['platform.stepfun.com', 'platform.stepfun.ai'])

export interface StepCodeLoginInit {
  flowId: string
  authorizationUrl: string
  pollIntervalSec: number
  /** Unix seconds. */
  expiresAt: number
  pollToken: string
}

export type StepCodeLoginPoll =
  | { state: 'pending' }
  | { state: 'ready'; apiKey: string; uid?: string; login?: {
      accessToken: string
      refreshToken: string
      deviceId: string
      appId: string
      expiresIn?: number
    } }
  | { state: 'failed'; reason: 'denied' | 'unknown' }

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((done, reject) => {
  if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); done() }, ms)
  const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error('aborted')) }
  signal?.addEventListener('abort', onAbort, { once: true })
})

function protocolError(phase: string, detail: string): Error {
  return new Error(`Step 登录${phase}响应不符合协议：${detail}`)
}

/**
 * Validate a developer-center base URL before it can receive the poll token.
 *
 * Called on init *and* on every poll: `STEPCODE_*_AUTH_*_URL` can change while a
 * flow is pending, and the token must never leave for a host that is not an
 * official developer center.
 */
function authorizationOrigin(authBaseUrl: string): URL {
  let base: URL
  try { base = new URL(authBaseUrl) } catch { throw new Error('Step 登录授权端点地址无效') }
  if (base.protocol !== 'https:') throw new Error('Step 登录授权端点必须使用 https')
  if (base.username || base.password) throw new Error('Step 登录授权端点不能包含凭据')
  if (!AUTHORIZE_HOSTS.has(base.hostname)) throw new Error('Step 登录授权端点不在官方白名单内')
  return base
}

/** Validate an authorization URL before it ever reaches a browser. */
export function stepCodeAuthorizationUrl(authBaseUrl: string, flowId: string): string {
  if (!FLOW_ID_PATTERN.test(flowId)) throw protocolError('初始化', 'flow_id 格式无效')
  const base = authorizationOrigin(authBaseUrl)
  const url = new URL(CLI_LOGIN_AUTHORIZE_PATH, `${base.origin}/`)
  url.searchParams.set('flow_id', flowId)
  if (!AUTHORIZE_HOSTS.has(url.hostname)) throw new Error('Step 登录授权地址不在官方白名单内')
  return url.toString()
}

async function loginRequest(input: {
  phase: '初始化' | '轮询'
  url: string
  method: 'GET' | 'POST'
  pollToken: string
  body?: unknown
  signal?: AbortSignal
}): Promise<Record<string, unknown>> {
  const timeout = AbortSignal.timeout(LOGIN_REQUEST_TIMEOUT_MS)
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetch(input.url, {
      method: input.method,
      redirect: 'error',
      credentials: 'omit',
      signal,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${input.pollToken}`,
        ...(input.body === undefined ? {} : { 'content-type': 'application/json' })
      },
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) })
    })
  } catch (error) {
    if (input.signal?.aborted) throw error
    throw new Error(`Step 登录${input.phase}请求失败，请检查网络后重试`)
  }
  let text = ''
  try { text = await response.text() } catch { /* An error body is optional; status decides. */ }
  let parsed: unknown
  try { parsed = text.trim() ? JSON.parse(text) : undefined } catch {
    if (response.ok) throw protocolError(input.phase, '响应不是合法 JSON')
  }
  const record = asRecord(parsed)
  const detail = nonEmpty(record?.desc)
  if (!response.ok) {
    throw new Error(`Step 登录${input.phase}失败（HTTP ${response.status}）${detail ? `：${detail.slice(0, 240)}` : ''}`)
  }
  if (!record) throw protocolError(input.phase, '响应不是 JSON 对象')
  // The developer center uses a `status` envelope; anything non-zero is a rejection.
  if (record.status !== undefined && record.status !== 0) {
    throw new Error(`Step 登录被拒绝${detail ? `：${detail.slice(0, 240)}` : ''}`)
  }
  return record
}

/**
 * Start a login flow. `pollToken` is the only CLI-side credential: it appears in
 * the Authorization header and never in a URL, log or file.
 */
export async function beginStepCodeLogin(profile: StepCodeProfileId, clientVersion: string,
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}): Promise<StepCodeLoginInit> {
  const endpoints = stepCodeProfiles(options.env ?? process.env)[profile]
  if (!endpoints || !endpoints.browser) throw new Error('该接入方式不支持浏览器登录')
  const base = authorizationOrigin(endpoints.authBaseUrl)
  const pollToken = randomBytes(32).toString('hex')
  const payload = await loginRequest({
    phase: '初始化',
    url: `${base.origin}${CLI_LOGIN_PATH_PREFIX}/init`,
    method: 'POST',
    pollToken,
    body: {
      profile,
      origin: base.origin,
      client: { name: 'stepcode', version: clientVersion || '0.0.0', platform: `${process.platform}-${process.arch}` }
    },
    signal: options.signal
  })
  const flowId = nonEmpty(payload.flow_id)
  if (!flowId || !FLOW_ID_PATTERN.test(flowId)) throw protocolError('初始化', '缺少可用的 flow_id')
  const pollIntervalSec = typeof payload.poll_interval_sec === 'number' && Number.isFinite(payload.poll_interval_sec)
    ? payload.poll_interval_sec : undefined
  if (pollIntervalSec === undefined || pollIntervalSec < 1) throw protocolError('初始化', '缺少至少 1 秒的 poll_interval_sec')
  const expiresAt = typeof payload.expires_at === 'number' && Number.isFinite(payload.expires_at) ? payload.expires_at : undefined
  if (expiresAt === undefined || expiresAt <= 0) throw protocolError('初始化', '缺少 expires_at')
  return {
    flowId,
    authorizationUrl: stepCodeAuthorizationUrl(endpoints.authBaseUrl, flowId),
    pollIntervalSec: Math.min(pollIntervalSec, MAX_POLL_INTERVAL_SEC),
    expiresAt,
    pollToken
  }
}

/** Read the current state of a flow. A ready response normally deletes the flow. */
export async function pollStepCodeLogin(profile: StepCodeProfileId, flowId: string, pollToken: string,
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}): Promise<StepCodeLoginPoll> {
  const endpoints = stepCodeProfiles(options.env ?? process.env)[profile]
  if (!endpoints) throw new Error('Step Code 接入方式无效')
  if (!FLOW_ID_PATTERN.test(flowId)) throw protocolError('轮询', 'flow_id 格式无效')
  // Re-validate on every poll rather than trusting the value used at init time.
  const base = authorizationOrigin(endpoints.authBaseUrl)
  // Upstream puts `poll` before the id: /cli-login/poll/{flowId}.
  const payload = await loginRequest({
    phase: '轮询',
    url: `${base.origin}${CLI_LOGIN_PATH_PREFIX}/poll/${encodeURIComponent(flowId)}`,
    method: 'GET',
    pollToken,
    signal: options.signal
  })
  const state = nonEmpty(payload.state)
  if (state === 'pending') return { state: 'pending' }
  if (state === 'failed') return { state: 'failed', reason: payload.reason === 'denied' ? 'denied' : 'unknown' }
  if (state !== 'ready') throw protocolError('轮询', '未知状态')
  const credential = asRecord(payload.credential)
  const apiKey = nonEmpty(credential?.api_key)
  if (!credential || !apiKey) throw protocolError('轮询', '缺少 credential.api_key')
  const rawUid = nonEmpty(payload.uid)
  const uid = rawUid && rawUid.length <= 64 && /^[\w.@:-]+$/u.test(rawUid) ? rawUid : undefined
  const loginRecord = asRecord(credential.login)
  const accessToken = nonEmpty(loginRecord?.access_token)
  const refreshToken = nonEmpty(loginRecord?.refresh_token)
  const deviceId = nonEmpty(loginRecord?.device_id)
  const appId = nonEmpty(loginRecord?.app_id)
  const expiresIn = typeof loginRecord?.expires_in === 'number' && Number.isFinite(loginRecord.expires_in) && loginRecord.expires_in > 0
    ? loginRecord.expires_in : undefined
  return {
    state: 'ready',
    apiKey,
    ...(uid ? { uid } : {}),
    ...(accessToken && refreshToken && deviceId && appId
      ? { login: { accessToken, refreshToken, deviceId, appId, ...(expiresIn ? { expiresIn } : {}) } }
      : {})
  }
}

/**
 * Poll until the flow settles. Only the statuses the protocol defines as
 * transient are retried; a denial or a protocol violation stops immediately.
 */
export async function waitForStepCodeLogin(init: StepCodeLoginInit, profile: StepCodeProfileId,
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}): Promise<Extract<StepCodeLoginPoll, { state: 'ready' }>> {
  const deadline = init.expiresAt * 1000
  const interval = Math.min(MAX_POLL_INTERVAL_SEC * 1000, Math.max(MIN_POLL_INTERVAL_MS, init.pollIntervalSec * 1000))
  for (;;) {
    options.signal?.throwIfAborted()
    if (Date.now() >= deadline) throw new Error('Step 登录在浏览器确认前已超时，请重新发起登录')
    try {
      const result = await pollStepCodeLogin(profile, init.flowId, init.pollToken, options)
      options.signal?.throwIfAborted()
      if (result.state === 'ready') return result
      if (result.state === 'failed') {
        throw new Error(result.reason === 'denied' ? '浏览器中的 Step 登录已被拒绝' : '浏览器中的 Step 登录失败，请重试')
      }
    } catch (error) {
      options.signal?.throwIfAborted()
      // Transient transport/HTTP failures retry; protocol and denial errors do not.
      const message = error instanceof Error ? error.message : String(error)
      const retryable = /请求失败|HTTP (?:408|429|5\d\d)/.test(message)
      if (!retryable) throw error
    }
    await sleep(interval, options.signal)
  }
}

/** Stable, non-reversible identity for a credential, used to detect switches. */
export function stepCodeCredentialIdentity(access: string): string {
  return createHash('sha256').update(access).digest('hex').slice(0, 16)
}

/** `~/.stepcode/bin/step` (or `step.exe`), the official install location. */
export function stepCodeOfficialBinPath(env: NodeJS.ProcessEnv = process.env): string {
  const installDir = env.STEP_INSTALL_DIR?.trim() || join(stepHomeDir(env), STEPCODE_CONFIG_DIR, 'bin')
  return join(installDir, process.platform === 'win32' ? 'step.exe' : 'step')
}

/** True when the path exists and is executable. */
export async function isExecutable(path: string): Promise<boolean> {
  try { await access(path, constants.X_OK); return true } catch { return false }
}
