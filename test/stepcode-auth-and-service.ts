/**
 * Offline unit tests for the Step Code credential, endpoint, login, install,
 * update and detection service, plus the shared agent lifecycle service.
 *
 * Everything runs against an isolated `HOME` and a fixture `step` wrapper on
 * `PATH`; nothing reaches the network (global fetch is stubbed) and no real
 * `~/.stepcode` file is read or written.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { AgentLifecycleService } from '../src/main/agentLifecycleService.ts'
import {
  STEPCODE_STATIC_REFRESH_TOKEN,
  beginStepCodeLogin,
  checkStepPlanSubscription,
  fetchStepCodeModels,
  isStepCodeChatModel,
  pollStepCodeLogin,
  readStepCodeCredential,
  stepCodeAuthPath,
  stepCodeAuthorizationUrl,
  stepCodeDataDir,
  stepCodeLoginStatePath,
  stepCodeProfiles,
  waitForStepCodeLogin,
  writeStepCodeCredential,
  writeStepCodeLoginState,
  type StepCodeLoginInit
} from '../src/main/stepcode/auth.ts'
import { fetchStepCodeQuota, projectStepCodeUsage, queryStepCodeQuota } from '../src/main/stepcode/quota.ts'
import {
  checkStepCodeConnection,
  detectStepCode,
  findStepCodeExecutable,
  installStepCode,
  latestStepCodeVersion,
  reopenStepCodeSignIn,
  signInStepCode,
  stepCodeSnapshot
} from '../src/main/stepcode/service.ts'
import type { AgentDef } from '../src/shared/types.ts'

const root = await mkdtemp(join(tmpdir(), 'uniagent-stepcode-service-'))
const home = join(root, 'home')
const binDir = join(root, 'bin')
await Promise.all([home, binDir].map(dir => mkdir(dir, { recursive: true })))

const keys = [
  'HOME', 'USERPROFILE', 'PATH',
  'STEPCODE_AUTH_PATH', 'STEPCODE_LOGIN_STATE_PATH', 'STEPCODE_CONFIG_DIR', 'STEP_CODING_AGENT_DIR',
  'STEP_INSTALL_DIR', 'STEP_API_KEY', 'STEPCODE_REGION',
  'STEPCODE_PLATFORM_API_URL', 'STEPCODE_STEP_PLAN_API_URL', 'STEPCODE_DEVCENTER_AUTH_CN_URL',
  'FAKE_STEPCODE_LOG', 'FAKE_STEPCODE_STATE', 'FAKE_STEPCODE_SCENARIO'
]
const original = Object.fromEntries(keys.map(key => [key, process.env[key]]))
const originalFetch = globalThis.fetch

const fixture = resolve('test/fixtures/fake-stepcode.cjs')
const wrapper = `#!${process.execPath}\nrequire(${JSON.stringify(fixture)})\n`
const bin = join(binDir, 'step')
const authPath = join(home, '.stepcode', 'auth.json')
const loginPath = join(home, '.stepcode', 'step-login.json')
const logPath = join(root, 'protocol.jsonl')

const agent: AgentDef = {
  id: 'stepcode', name: 'Step Code', adapter: 'stepcode', bin: 'step', icon: 'stepcode', builtin: true,
  models: [], capabilities: { protocol: 'step-rpc', modelSelect: true, reasoningEffort: true, permissionModes: [] }
}

/** Every request the production code makes, captured instead of sent. */
interface Captured { url: string; method: string; authorization: string; redirect?: string; body?: any }
const requests: Captured[] = []
type Handler = (url: string, request: Captured) => Response | Promise<Response>
let handle: Handler = () => { throw new Error(`unexpected fetch: ${requests.at(-1)?.url}`) }

globalThis.fetch = ((input: any, init: any = {}) => {
  const request: Captured = {
    url: typeof input === 'string' ? input : String(input?.url ?? input),
    method: String(init?.method ?? 'GET').toUpperCase(),
    authorization: String(init?.headers?.authorization ?? init?.headers?.Authorization ?? ''),
    ...(typeof init?.redirect === 'string' ? { redirect: init.redirect } : {}),
    ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {})
  }
  requests.push(request)
  return Promise.resolve(handle(request.url, request))
}) as typeof fetch

const json = (payload: unknown, status = 200): Response =>
  new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })

const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8'))
const mode = async (path: string) => (await stat(path)).mode & 0o777

/** Only the `step` provider entry is replaced; everything else survives. */
const otherProvider = { type: 'oauth', access: 'sk-openai-kept', refresh: 'openai-refresh' }

const modelCatalog = {
  data: [
    { id: 'chat-1', name: 'Chat One', model_type: '大语言模型', max_input_tokens: 131072, enable_vision_input: true,
      reasoning_effort_support_list: ['low', 'medium', 'high'] },
    { id: 'router-1', model_type: '路由模型', reasoning_effort_support_list: ['minimal'] },
    { id: 'legacy-1' },
    { id: 'noreason-1', model_type: '大语言模型', enable_reason: false, reasoning_effort_support_list: ['low', 'high'] },
    { id: 'embed-1', model_type: '嵌入模型' }
  ]
}

const noSubscription = {
  schema_version: 1,
  plan: { family: 'none' },
  quota: { allowed: false, reason: 'no_active_subscription', credit_buckets: [] }
}

const codingUsage = {
  schema_version: 1,
  plan: { family: 'coding', name: 'Step Plan' },
  quota: { allowed: true, windows: [
    { id: 'five_hour', used_percent: 12.5, resets_at_ms: 1_700_000_000_000 },
    { id: 'weekly', used_percent: 40, resets_at_ms: 1_700_500_000_000 }
  ] }
}

Object.assign(process.env, {
  HOME: home,
  PATH: binDir,
  FAKE_STEPCODE_LOG: logPath,
  FAKE_STEPCODE_STATE: join(root, 'fake-sessions.json'),
  FAKE_STEPCODE_SCENARIO: '{}'
})
for (const key of [
  'USERPROFILE', 'STEPCODE_AUTH_PATH', 'STEPCODE_LOGIN_STATE_PATH', 'STEPCODE_CONFIG_DIR', 'STEP_CODING_AGENT_DIR',
  'STEP_INSTALL_DIR', 'STEP_API_KEY', 'STEPCODE_REGION',
  'STEPCODE_PLATFORM_API_URL', 'STEPCODE_STEP_PLAN_API_URL', 'STEPCODE_DEVCENTER_AUTH_CN_URL'
]) delete process.env[key]

try {
  // ---------------------------------------------------------------------------
  // 1. The four official profiles and their model-discovery endpoints.
  // ---------------------------------------------------------------------------
  const profiles = stepCodeProfiles()
  assert.deepEqual(Object.keys(profiles).sort(), ['platform_cn', 'platform_oversea', 'step_plan', 'step_plan_oversea'])
  assert.deepEqual(
    Object.fromEntries(Object.entries(profiles).map(([id, profile]) => [id, profile.baseUrl])),
    {
      step_plan: 'https://api.stepfun.com/step_plan',
      step_plan_oversea: 'https://api.stepfun.ai/step_plan',
      platform_cn: 'https://api.stepfun.com/v1',
      platform_oversea: 'https://api.stepfun.ai/v1'
    }
  )
  assert.deepEqual(
    Object.fromEntries(Object.entries(profiles).map(([id, profile]) => [id, profile.modelsUrl])),
    {
      step_plan: 'https://api.stepfun.com/step_plan/v1/models',
      step_plan_oversea: 'https://api.stepfun.ai/step_plan/v1/models',
      platform_cn: 'https://api.stepfun.com/v1/models',
      platform_oversea: 'https://api.stepfun.ai/v1/models'
    }
  )
  assert.equal(profiles.step_plan.accessMode, 'step_plan')
  assert.equal(profiles.step_plan.browser, true)
  assert.equal(profiles.platform_cn.accessMode, 'platform')
  assert.equal(profiles.platform_cn.browser, false)

  process.env.STEPCODE_PLATFORM_API_URL = 'https://gateway.example.com/step/v1///'
  const overridden = stepCodeProfiles().platform_cn
  assert.equal(overridden.baseUrl, 'https://gateway.example.com/step/v1', 'trailing slashes must be trimmed')
  assert.equal(overridden.modelsUrl, 'https://gateway.example.com/step/v1/models')
  assert.equal(stepCodeProfiles().platform_oversea.baseUrl, 'https://api.stepfun.ai/v1', 'other profiles keep their default')
  delete process.env.STEPCODE_PLATFORM_API_URL
  assert.equal(stepCodeProfiles().platform_cn.baseUrl, 'https://api.stepfun.com/v1')

  // ---------------------------------------------------------------------------
  // 2. Credential paths follow the CLI, including both config-root overrides.
  // ---------------------------------------------------------------------------
  assert.equal(stepCodeDataDir(), join(home, '.stepcode'))
  assert.equal(stepCodeAuthPath(), join(home, '.stepcode', 'auth.json'))
  assert.equal(stepCodeLoginStatePath(), join(home, '.stepcode', 'step-login.json'))

  process.env.STEPCODE_AUTH_PATH = join(root, 'explicit', 'auth.json')
  assert.equal(stepCodeAuthPath(), join(root, 'explicit', 'auth.json'))
  assert.equal(stepCodeLoginStatePath(), join(root, 'explicit', 'step-login.json'), 'login state follows auth.json')
  delete process.env.STEPCODE_AUTH_PATH

  process.env.STEPCODE_CONFIG_DIR = '.stepcode-work'
  assert.equal(stepCodeDataDir(), join(home, '.stepcode-work'))
  assert.equal(stepCodeAuthPath(), join(home, '.stepcode-work', 'auth.json'))
  delete process.env.STEPCODE_CONFIG_DIR

  // `STEP_CODING_AGENT_DIR` points at the agent sub-directory: its parent is the root.
  process.env.STEP_CODING_AGENT_DIR = join(root, 'custom-root', 'agent')
  assert.equal(stepCodeDataDir(), join(root, 'custom-root'))
  assert.equal(stepCodeAuthPath(), join(root, 'custom-root', 'auth.json'))
  assert.equal(stepCodeLoginStatePath(), join(root, 'custom-root', 'step-login.json'))
  // An explicit auth path still wins over the derived root.
  process.env.STEPCODE_AUTH_PATH = join(root, 'pinned', 'auth.json')
  assert.equal(stepCodeAuthPath(), join(root, 'pinned', 'auth.json'))
  delete process.env.STEPCODE_AUTH_PATH
  delete process.env.STEP_CODING_AGENT_DIR
  assert.equal(stepCodeAuthPath(), join(home, '.stepcode', 'auth.json'))

  // ---------------------------------------------------------------------------
  // 3. Writing a credential: exact shape, 0600, foreign entries kept, session dropped.
  // ---------------------------------------------------------------------------
  await mkdir(dirname(authPath), { recursive: true })
  await writeFile(authPath, JSON.stringify({ openai: otherProvider }, null, 2), { mode: 0o600 })
  await writeFile(loginPath, JSON.stringify({ version: 1, profile: 'step_plan', accessToken: 'stale' }), { mode: 0o600 })
  assert.equal(existsSync(loginPath), true)

  await writeStepCodeCredential('step-platform-key', 'platform_cn')
  const written = await readJson(authPath)
  assert.equal(written.step.type, 'oauth')
  assert.equal(written.step.access, 'step-platform-key')
  assert.equal(written.step.refresh, STEPCODE_STATIC_REFRESH_TOKEN)
  assert.equal(written.step.refresh, 'step-static-credential')
  assert.equal(written.step.expires, Number.MAX_SAFE_INTEGER)
  assert.equal(written.step.profile, 'platform_cn')
  assert.deepEqual(written.openai, otherProvider, 'another provider in the same file must survive')
  assert.equal(await mode(authPath), 0o600, 'the native credential file is owner-only')
  assert.equal(existsSync(loginPath), false, 'a stale account session must not outlive a new key')

  const stored = await readStepCodeCredential()
  assert.deepEqual(stored, { access: 'step-platform-key', type: 'oauth', profile: 'platform_cn' })

  // A blank key is refused before anything is written.
  await assert.rejects(() => writeStepCodeCredential('   ', 'platform_cn'), /不能为空/)
  assert.equal((await readJson(authPath)).step.access, 'step-platform-key')

  // ---------------------------------------------------------------------------
  // 4. Reading tolerates a missing file, malformed JSON and an unknown profile.
  // ---------------------------------------------------------------------------
  await rm(authPath)
  assert.equal(await readStepCodeCredential(), undefined, 'missing file reads as no credential')
  await writeFile(authPath, '{ not json')
  assert.equal(await readStepCodeCredential(), undefined, 'malformed JSON reads as no credential')
  await writeFile(authPath, JSON.stringify({ step: { access: 'k', profile: 'retired_profile' } }))
  assert.deepEqual(await readStepCodeCredential(), { access: 'k', type: 'oauth', profile: 'step_plan' })
  await writeFile(authPath, JSON.stringify({ step: { access: '  ', key: 'fallback-key', profile: 'platform_oversea' } }))
  assert.deepEqual(await readStepCodeCredential(), { access: 'fallback-key', type: 'oauth', profile: 'platform_oversea' })
  await writeFile(authPath, JSON.stringify({ step: { access: 'k', type: 'api_key', uid: '42' } }))
  assert.deepEqual(await readStepCodeCredential(), { access: 'k', type: 'api_key', profile: 'step_plan', uid: '42' })

  // ---------------------------------------------------------------------------
  // 5. Model discovery keeps chat models only and maps the fields UniAgent uses.
  // ---------------------------------------------------------------------------
  assert.equal(isStepCodeChatModel({ model_type: '嵌入模型' }), false)
  assert.equal(isStepCodeChatModel({ model_type: '路由模型' }), true)
  assert.equal(isStepCodeChatModel({}), true, 'an omitted model_type stays eligible')

  requests.length = 0
  handle = () => json(modelCatalog)
  const catalog = await fetchStepCodeModels('platform_cn', 'model-key')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://api.stepfun.com/v1/models')
  assert.equal(requests[0].authorization, 'Bearer model-key')
  assert.equal(catalog.total, 5, 'the raw payload size is reported')
  assert.deepEqual(catalog.models.map(model => model.id), ['chat-1', 'router-1', 'legacy-1', 'noreason-1'])

  const [chat, router, legacy, noreason] = catalog.models
  assert.deepEqual(chat, {
    id: 'chat-1', label: 'Chat One', contextWindow: 131072, efforts: ['low', 'medium', 'high'], imageInput: true
  })
  assert.deepEqual(router.efforts, ['low'], '`minimal` collapses onto the closest legal tier')
  assert.equal(router.imageInput, false)
  assert.equal(router.label, 'router-1', 'a model without a name falls back to its id')
  assert.equal(router.contextWindow, undefined)
  assert.deepEqual(legacy.efforts, [], 'no reasoning declaration means no effort control')
  assert.deepEqual(noreason.efforts, [], 'enable_reason:false wins over a declared list')

  // ---------------------------------------------------------------------------
  // 6. A rejected key must leave the stored credential byte-for-byte intact.
  // ---------------------------------------------------------------------------
  await writeFile(bin, wrapper, { mode: 0o700 })
  await writeStepCodeCredential('good-platform-key', 'platform_cn')
  const preserved = await readFile(authPath, 'utf8')
  handle = () => new Response('unauthorized', { status: 401 })
  await assert.rejects(() => checkStepCodeConnection({ apiKey: 'bad' }), /Step API Key 无效或已过期/)
  assert.equal(await readFile(authPath, 'utf8'), preserved, 'a failed validation must not rewrite auth.json')

  // ---------------------------------------------------------------------------
  // 7. The Step Plan subscription gate: only `no_active_subscription` blocks.
  // ---------------------------------------------------------------------------
  await writeFile(authPath, JSON.stringify({ step: { type: 'oauth', access: 'existing-platform', profile: 'platform_cn' } }, null, 2))
  const platformBytes = await readFile(authPath, 'utf8')
  requests.length = 0
  handle = url => url.endsWith('/usage') ? json(noSubscription) : json(modelCatalog)
  await assert.rejects(
    () => checkStepCodeConnection({ apiKey: 'plan-key', accessMode: 'step_plan', region: 'cn' }),
    error => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /订阅/, `expected the no-subscription message, got: ${error.message}`)
      return true
    }
  )
  assert.ok(requests.some(request => request.url === 'https://api.stepfun.com/step_plan/v1/models'))
  assert.ok(requests.some(request => request.url === 'https://api.stepfun.com/step_plan/v1/usage'))
  assert.equal(await readFile(authPath, 'utf8'), platformBytes, 'a gated plan credential must not replace the working config')

  // A 404 on the usage endpoint is "cannot tell" and must not block the user.
  requests.length = 0
  handle = url => url.endsWith('/usage') ? new Response('not found', { status: 404 }) : json(modelCatalog)
  const accepted = await checkStepCodeConnection({ apiKey: 'plan-key', accessMode: 'step_plan', region: 'cn' })
  assert.equal(accepted.status, 'ready', `a tolerant 404 must still connect: ${JSON.stringify(accepted)}`)
  assert.equal(accepted.accessMode, 'step_plan')
  assert.equal(accepted.profile, 'step_plan')
  const planCredential = await readJson(authPath)
  assert.equal(planCredential.step.access, 'plan-key')
  assert.equal(planCredential.step.profile, 'step_plan')
  assert.equal(await mode(authPath), 0o600)

  // ---------------------------------------------------------------------------
  // 8. Browser login: init → poll → ready, then the session file is persisted.
  // ---------------------------------------------------------------------------
  const flowId = 'abc-123'
  const expiresAt = Math.floor(Date.now() / 1000) + 30
  const readyPoll = {
    state: 'ready',
    uid: '42',
    credential: {
      api_key: 'k',
      login: { access_token: 'a', refresh_token: 'r', device_id: 'd', app_id: 'p', expires_in: 600 }
    }
  }
  let polls = 0
  requests.length = 0
  handle = (url, request) => {
    if (url.endsWith('/cli-login/init')) return json({ flow_id: flowId, poll_interval_sec: 1, expires_at: expiresAt })
    if (url.includes(`/cli-login/poll/${flowId}`)) {
      polls++
      return json(polls === 1 ? { state: 'pending' } : readyPoll)
    }
    throw new Error(`unexpected login request: ${url}`)
  }
  const init: StepCodeLoginInit = await beginStepCodeLogin('step_plan', '0.1.8')
  assert.equal(init.flowId, flowId)
  assert.equal(init.pollIntervalSec, 1)
  assert.equal(init.expiresAt, expiresAt)
  assert.equal(init.authorizationUrl, 'https://platform.stepfun.com/cli-login-remote?flow_id=abc-123')

  const initRequest = requests.find(request => request.url.endsWith('/cli-login/init'))!
  assert.equal(initRequest.method, 'POST')
  assert.equal(initRequest.url, 'https://platform.stepfun.com/api/stdhttp/v1/cli-login/init')
  assert.match(initRequest.authorization, /^Bearer [0-9a-f]{64}$/u, 'the poll token is a 64-char hex bearer')
  assert.deepEqual(initRequest.body, {
    profile: 'step_plan',
    origin: 'https://platform.stepfun.com',
    client: { name: 'stepcode', version: '0.1.8', platform: `${process.platform}-${process.arch}` }
  })

  const ready = await waitForStepCodeLogin(init, 'step_plan')
  assert.equal(ready.state, 'ready')
  assert.equal(ready.apiKey, 'k')
  assert.equal(ready.uid, '42')
  assert.deepEqual(ready.login, { accessToken: 'a', refreshToken: 'r', deviceId: 'd', appId: 'p', expiresIn: 600 })
  assert.equal(polls, 2, 'a pending poll is retried once the interval elapses')
  const pollRequest = requests.find(request => request.url.includes('/cli-login/poll/'))!
  assert.equal(pollRequest.method, 'GET')
  assert.equal(pollRequest.url, `https://platform.stepfun.com/api/stdhttp/v1/cli-login/poll/${flowId}`)
  assert.equal(pollRequest.authorization, initRequest.authorization, 'the same poll token authenticates every poll')

  await writeStepCodeLoginState('step_plan', ready.login!)
  assert.equal(existsSync(loginPath), true)
  assert.equal(await mode(loginPath), 0o600)
  const loginState = await readJson(loginPath)
  assert.equal(loginState.version, 1)
  assert.equal(loginState.profile, 'step_plan')
  assert.equal(loginState.appId, 'p')
  assert.equal(loginState.deviceId, 'd')
  assert.equal(loginState.accessToken, 'a')
  assert.equal(loginState.refreshToken, 'r')
  assert.ok(loginState.accessExpiresAt > Math.floor(Date.now() / 1000), `accessExpiresAt must be in the future: ${loginState.accessExpiresAt}`)
  assert.ok(loginState.accessExpiresAt <= Math.floor(Date.now() / 1000) + 600)

  // ---------------------------------------------------------------------------
  // 9. A denied flow and a non-official authorization host are both refused.
  // ---------------------------------------------------------------------------
  handle = url => {
    if (url.endsWith('/cli-login/init')) return json({ flow_id: 'deny-1', poll_interval_sec: 1, expires_at: Math.floor(Date.now() / 1000) + 30 })
    if (url.includes('/cli-login/poll/deny-1')) return json({ state: 'failed', reason: 'denied' })
    throw new Error(`unexpected login request: ${url}`)
  }
  const denied = await beginStepCodeLogin('step_plan', '0.1.8')
  await assert.rejects(
    () => waitForStepCodeLogin(denied, 'step_plan'),
    error => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /拒绝/, `expected a denial message, got: ${error.message}`)
      return true
    }
  )
  // `pollStepCodeLogin` reports the denial without throwing, so the caller owns the wording.
  assert.deepEqual(await pollStepCodeLogin('step_plan', 'deny-1', 'f'.repeat(64)), { state: 'failed', reason: 'denied' })

  assert.throws(() => stepCodeAuthorizationUrl('https://evil.example.com', 'x'), /不在官方白名单内/)
  assert.throws(() => stepCodeAuthorizationUrl('https://platform.stepfun.com', 'a/b'), /flow_id 格式无效/)
  assert.throws(() => stepCodeAuthorizationUrl('http://platform.stepfun.com', 'x'), /必须使用 https/)
  assert.equal(
    stepCodeAuthorizationUrl('https://platform.stepfun.ai', 'flow_1.ok-2'),
    'https://platform.stepfun.ai/cli-login-remote?flow_id=flow_1.ok-2'
  )
  // A non-official auth base URL is rejected before any request is made.
  process.env.STEPCODE_DEVCENTER_AUTH_CN_URL = 'https://evil.example.com'
  requests.length = 0
  await assert.rejects(() => beginStepCodeLogin('step_plan', '0.1.8'), /不在官方白名单内/)
  assert.equal(requests.length, 0, 'an unlisted developer center must never receive the poll token')
  delete process.env.STEPCODE_DEVCENTER_AUTH_CN_URL

  // ---------------------------------------------------------------------------
  // 10. Quota projection: coding windows, credit buckets, and the null cases.
  // ---------------------------------------------------------------------------
  const coding = projectStepCodeUsage(codingUsage, 1_600_000_000_000)
  assert.ok(coding)
  assert.equal(coding!.status, 'ready')
  assert.equal(coding!.kind, 'windows')
  assert.equal(coding!.planType, 'Step Plan')
  assert.equal(coding!.capturedAt, 1_600_000_000_000)
  assert.deepEqual(coding!.windows!.map(window => window.label), ['5 小时限额', '周限额'])
  assert.deepEqual(coding!.windows!.map(window => window.windowMinutes), [300, 10_080])
  assert.deepEqual(coding!.windows!.map(window => window.usedPercent), [12.5, 40])
  assert.deepEqual(coding!.windows!.map(window => window.resetsAt), [1_700_000_000_000, 1_700_500_000_000])

  const token = projectStepCodeUsage({
    schema_version: 1,
    plan: { family: 'token' },
    quota: { credit_buckets: [
      { type: 'topup', used_percent: 55, expires_at_ms: 1_800_000_000_000 },
      { type: 'subscription', used_percent: 10 }
    ] }
  })
  assert.ok(token)
  assert.equal(token!.kind, 'windows')
  assert.deepEqual(token!.windows!.map(window => window.label), ['套餐 Credits', '加购 Credits'])
  assert.deepEqual(token!.windows!.map(window => window.usedPercent), [10, 55])
  assert.deepEqual(token!.windows!.map(window => window.resetsAt), [undefined, 1_800_000_000_000])

  assert.equal(projectStepCodeUsage({ schema_version: 1, plan: { family: 'none' }, quota: {} }), null)
  assert.equal(projectStepCodeUsage({ schema_version: 2, plan: { family: 'coding' }, quota: { windows: codingUsage.quota.windows } }), null,
    'only schema_version 1 is understood')
  assert.equal(projectStepCodeUsage({ schema_version: 1, plan: { family: 'coding' }, quota: { windows: [] } }), null)
  assert.equal(projectStepCodeUsage(null), null)

  // ---------------------------------------------------------------------------
  // 11. Quota is only reported for a personal Plan credential.
  // ---------------------------------------------------------------------------
  await writeStepCodeCredential('platform-key', 'platform_cn')
  assert.equal(await queryStepCodeQuota(), null, 'a pay-as-you-go platform key has no plan to report')

  await writeStepCodeCredential('plan-key', 'step_plan')
  process.env.STEP_API_KEY = 'env-gateway-key'
  assert.equal(await queryStepCodeQuota(), null, 'an explicit STEP_API_KEY overrides the stored credential')
  delete process.env.STEP_API_KEY

  requests.length = 0
  handle = url => {
    assert.equal(url, 'https://api.stepfun.com/step_plan/v1/usage')
    return json(codingUsage)
  }
  const queried = await queryStepCodeQuota()
  assert.ok(queried, 'a step_plan credential reports usage')
  assert.equal(queried!.kind, 'windows')
  assert.deepEqual(queried!.windows!.map(window => window.label), ['5 小时限额', '周限额'])
  assert.equal(requests[0].authorization, 'Bearer plan-key')

  // A non-Plan profile short-circuits before any request.
  requests.length = 0
  assert.equal(await fetchStepCodeQuota({ profile: 'platform_cn', access: 'platform-key' }), null)
  assert.equal(requests.length, 0)
  // A 404 is reported as unsupported rather than as a hard failure.
  handle = () => new Response('nope', { status: 404 })
  const unsupportedQuota = await fetchStepCodeQuota({ profile: 'step_plan', access: 'plan-key' })
  assert.equal(unsupportedQuota!.status, 'unsupported')

  // ---------------------------------------------------------------------------
  // 12. Detection states: uninstalled / needs-auth / ready / failed.
  // ---------------------------------------------------------------------------
  await rm(bin, { force: true })
  await rm(authPath, { force: true })
  assert.equal((await stepCodeSnapshot()).status, 'uninstalled', 'no binary on PATH and no official install location')
  const uninstalled = await detectStepCode(agent)
  assert.equal(uninstalled.installed, false)

  await writeFile(bin, wrapper, { mode: 0o700 })
  const needsAuth = await stepCodeSnapshot()
  assert.equal(needsAuth.status, 'needs-auth')
  assert.equal(needsAuth.installed, true)
  assert.equal(needsAuth.needsLogin, true)
  assert.equal(needsAuth.version, '0.1.8', 'the version comes from `step --version`')
  assert.equal(needsAuth.bin, bin)
  assert.equal((await detectStepCode(agent)).authenticationRequired, true)

  await writeStepCodeCredential('ready-key', 'platform_cn')
  const readySnapshot = await stepCodeSnapshot()
  assert.equal(readySnapshot.status, 'ready', JSON.stringify(readySnapshot))
  assert.equal(readySnapshot.needsLogin, false)
  assert.equal(readySnapshot.profile, 'platform_cn')
  const detected = await detectStepCode(agent)
  assert.equal(detected.installed, true)
  assert.equal(detected.incompatible, false)
  assert.equal(detected.capabilities.protocol, 'step-rpc')
  assert.ok(detected.models.length > 0, 'models come from the live get_available_models handshake')
  assert.equal(detected.models[0].id, 'step-3.5-flash-2603')
  assert.deepEqual(detected.models[0].efforts, ['low', 'medium', 'high'])
  assert.equal(detected.defaultModel, 'step-3.5-flash-2603')
  assert.deepEqual(detected.stepcode, { region: 'cn', accessMode: 'platform', profile: 'platform_cn' })
  assert.ok(detected.capabilities.commands?.includes('usage'))

  // A binary that cannot even print its version is a failure, never "not installed".
  await rm(bin, { force: true })
  await writeFile(bin, `#!${process.execPath}\nprocess.exit(1)\n`, { mode: 0o700 })
  const failedSnapshot = await stepCodeSnapshot()
  assert.equal(failedSnapshot.status, 'failed', JSON.stringify(failedSnapshot))
  assert.equal(failedSnapshot.installed, true, 'a broken installed binary must not be reported as uninstalled')
  assert.equal(failedSnapshot.phase, 'failed')
  const failedDetection = await detectStepCode(agent)
  assert.equal(failedDetection.incompatible, true)
  assert.equal(failedDetection.lifecycle?.detectionStatus, 'failed')
  assert.equal(failedDetection.lifecycle?.health, 'unhealthy')

  // ---------------------------------------------------------------------------
  // 13. A program that exists but cannot be examined is a failure, not "missing".
  // ---------------------------------------------------------------------------
  await rm(bin, { force: true })
  await rm(authPath, { force: true })
  await writeFile(bin, wrapper, { mode: 0o700 })
  await chmod(bin, 0o000)
  try {
    await assert.rejects(() => findStepCodeExecutable(), /权限/u, 'an unreadable program must not read as "not installed"')
    const permissionSnapshot = await stepCodeSnapshot()
    assert.equal(permissionSnapshot.status, 'failed', JSON.stringify(permissionSnapshot))
    assert.notEqual(permissionSnapshot.status, 'uninstalled')
    assert.notEqual(permissionSnapshot.status, 'needs-auth')
    assert.equal(permissionSnapshot.needsLogin, false, 'a permission error is not a missing login')
    assert.match(permissionSnapshot.message ?? '', /权限/u, `expected a permission message, got: ${permissionSnapshot.message}`)
    // A `step` exists at the reported location; only its permission bits are wrong,
    // so the user must be told to fix access instead of reinstalling.
    assert.equal(permissionSnapshot.installed, true,
      `a program that exists but cannot be examined must stay "installed": ${JSON.stringify(permissionSnapshot)}`)
  } finally {
    await chmod(bin, 0o700)
  }

  // ---------------------------------------------------------------------------
  // 14. An unreadable auth.json is a failure, never a missing login.
  // ---------------------------------------------------------------------------
  await writeStepCodeCredential('locked-key', 'platform_cn')
  const lockedBytes = await readFile(authPath)
  await chmod(authPath, 0o000)
  try {
    const lockedSnapshot = await stepCodeSnapshot()
    assert.equal(lockedSnapshot.installed, true, 'the program itself is still installed')
    assert.equal(lockedSnapshot.status, 'failed', JSON.stringify(lockedSnapshot))
    assert.notEqual(lockedSnapshot.status, 'needs-auth')
    assert.equal(lockedSnapshot.needsLogin, false, 'an unreadable credential is not a missing login')
    assert.match(lockedSnapshot.message ?? '', /权限/u, `expected a permission message, got: ${lockedSnapshot.message}`)
    await assert.rejects(() => writeStepCodeCredential('replacement-key', 'platform_cn'), /权限/u,
      'an unreadable credential file must refuse the write instead of clobbering it')
  } finally {
    await chmod(authPath, 0o600)
  }
  assert.deepEqual(await readFile(authPath), lockedBytes, 'a refused write must leave auth.json byte-for-byte intact')
  assert.equal(await mode(authPath), 0o600)
  assert.equal((await readJson(authPath)).step.access, 'locked-key', 'the original credential survives the refused write')

  // ---------------------------------------------------------------------------
  // 15. The browser login survives a browser that will not open.
  // ---------------------------------------------------------------------------
  await assert.rejects(() => reopenStepCodeSignIn(), /尚未就绪/u,
    'there is no authorization URL before a login starts')

  const signInFlow = 'abc-123'
  const signInSession = {
    access_token: 'signin-access', refresh_token: 'signin-refresh',
    device_id: 'signin-device', app_id: 'signin-app', expires_in: 600
  }
  const signInReady = { state: 'ready', uid: '42', credential: { api_key: 'browser-key', login: signInSession } }
  let signInPolls = 0
  let firstPollSeen: () => void = () => {}
  const firstPoll = new Promise<void>(resolveFirstPoll => { firstPollSeen = resolveFirstPoll })
  requests.length = 0
  handle = url => {
    if (url.endsWith('/cli-login/init')) {
      return json({ flow_id: signInFlow, poll_interval_sec: 1, expires_at: Math.floor(Date.now() / 1000) + 30 })
    }
    if (url.includes(`/cli-login/poll/${signInFlow}`)) {
      signInPolls++
      if (signInPolls === 1) { firstPollSeen(); return json({ state: 'pending' }) }
      return json(signInReady)
    }
    if (url.endsWith('/step_plan/v1/usage')) return json(codingUsage)
    throw new Error(`unexpected sign-in request: ${url}`)
  }
  const openerCalls: string[] = []
  const refusingOpener = (url: string): Promise<unknown> => {
    openerCalls.push(url)
    return Promise.reject(new Error('no browser'))
  }
  const signingIn = signInStepCode('cn', refusingOpener)
  await firstPoll
  // The flow is live, so the recovery entry must hand the same URL to the browser again.
  await assert.rejects(() => reopenStepCodeSignIn(), /无法打开浏览器/u,
    'the recovery entry reports the opener failure instead of swallowing it')
  assert.equal(openerCalls.length, 2, '重新打开浏览器 must call the opener again while the login is in flight')
  assert.deepEqual(openerCalls, [
    'https://platform.stepfun.com/cli-login-remote?flow_id=abc-123',
    'https://platform.stepfun.com/cli-login-remote?flow_id=abc-123'
  ])
  const signedIn = await signingIn
  assert.equal(signedIn.status, 'ready', `a browser that will not open must not abort polling: ${JSON.stringify(signedIn)}`)
  assert.equal(signedIn.installed, true)
  assert.equal(signedIn.profile, 'step_plan')
  assert.equal(signedIn.account, '42')
  assert.equal(signInPolls, 2, 'the pending poll was retried instead of aborting')
  const signedInAuth = await readJson(authPath)
  assert.equal(signedInAuth.step.uid, '42')
  assert.equal(signedInAuth.step.access, 'browser-key')
  assert.equal(signedInAuth.step.profile, 'step_plan')
  assert.equal(await mode(authPath), 0o600)
  assert.equal(existsSync(loginPath), true, 'the account session is persisted for the CLI')
  assert.equal(await mode(loginPath), 0o600, 'the native session file is owner-only')
  const signedInLoginState = await readJson(loginPath)
  assert.equal(signedInLoginState.accessToken, 'signin-access')
  assert.equal(signedInLoginState.refreshToken, 'signin-refresh')
  assert.equal(signedInLoginState.deviceId, 'signin-device')
  assert.equal(signedInLoginState.appId, 'signin-app')

  // ---------------------------------------------------------------------------
  // 16. The installer refuses redirects, oversized bodies and non-scripts.
  // ---------------------------------------------------------------------------
  await rm(bin, { force: true })
  requests.length = 0
  handle = async () => { throw new TypeError('fetch failed: redirect mode is set to error') }
  await assert.rejects(() => installStepCode(), error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /无法下载 Step Code 安装脚本/u)
    assert.match(error.message, /网络/u)
    assert.notEqual(error.message.trim(), 'download', 'a refused redirect must not surface as the bare word "download"')
    return true
  })

  const installChunkBytes = 1024 * 1024
  const installChunkCount = 8
  let installChunksRead = 0
  let installStreamCancelled = false
  const oversizedInstaller = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (installChunksRead >= installChunkCount) { controller.close(); return }
      installChunksRead++
      controller.enqueue(new Uint8Array(installChunkBytes))
    },
    cancel() { installStreamCancelled = true }
  }, { highWaterMark: 0 })
  handle = () => new Response(oversizedInstaller)
  await assert.rejects(() => installStepCode(), error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /2 MB/u)
    assert.match(error.message, /上限/u)
    return true
  })
  await new Promise(done => setImmediate(done))
  assert.equal(installStreamCancelled, true, 'an oversized download must be cancelled, not buffered')
  assert.ok(installChunksRead < installChunkCount,
    `the whole stream must not be consumed: ${installChunksRead}/${installChunkCount} chunks`)

  handle = () => new Response('echo install\n', { status: 200 })
  await assert.rejects(() => installStepCode(), error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /安装脚本格式无效/u, `expected a validation message, got: ${error.message}`)
    return true
  })

  const installerRequests = requests.filter(request => request.url === 'https://static-openapi.stepfun.com/stepcode/install.sh')
  assert.equal(installerRequests.length, 3, 'each refused attempt downloads the installer exactly once')
  assert.ok(installerRequests.every(request => request.redirect === 'error'), 'the installer download must refuse redirects')

  // The official installer is a script: run it for real and let it drop the
  // fixture wrapper into the shared install location.
  const installerScript = [
    '#!/bin/bash',
    'set -e',
    `/bin/mkdir -p ${JSON.stringify(binDir)}`,
    `/bin/cat > ${JSON.stringify(bin)} <<'UNIAGENT_STEP_EOF'`,
    wrapper.trimEnd(),
    'UNIAGENT_STEP_EOF',
    `/bin/chmod 700 ${JSON.stringify(bin)}`
  ].join('\n') + '\n'
  handle = url => {
    assert.equal(url, 'https://static-openapi.stepfun.com/stepcode/install.sh')
    return new Response(installerScript, { status: 200 })
  }
  await writeStepCodeCredential('installed-key', 'platform_cn')
  const installed = await installStepCode()
  assert.equal(installed.status, 'ready', `the installer must end on a usable connection: ${JSON.stringify(installed)}`)
  assert.equal(installed.installed, true)
  assert.equal(installed.version, '0.1.8')
  assert.equal(installed.bin, bin)
  assert.equal(existsSync(bin), true, 'the official installer created the shared program')
  assert.equal(await mode(bin), 0o700)
  assert.equal(requests.at(-1)!.redirect, 'error', 'the successful download refuses redirects too')

  // ---------------------------------------------------------------------------
  // 17. A non-official developer centre is refused before any request leaves.
  // ---------------------------------------------------------------------------
  process.env.STEPCODE_DEVCENTER_AUTH_CN_URL = 'https://evil.example.com'
  try {
    assert.equal(stepCodeProfiles().step_plan.authBaseUrl, 'https://evil.example.com', 'the override is what the code sees')
    requests.length = 0
    handle = () => { throw new Error(`a non-official developer centre must never be called: ${requests.at(-1)?.url}`) }
    await assert.rejects(() => beginStepCodeLogin('step_plan', '0.1.8'), /不在官方白名单内/u)
    await assert.rejects(() => pollStepCodeLogin('step_plan', 'abc-123', 'f'.repeat(64)), /不在官方白名单内/u)
    assert.equal(requests.length, 0, 'an unlisted developer centre must never receive the poll token')
  } finally {
    delete process.env.STEPCODE_DEVCENTER_AUTH_CN_URL
  }
  assert.equal(stepCodeProfiles().step_plan.authBaseUrl, 'https://platform.stepfun.com', 'the override is restored')

  // ---------------------------------------------------------------------------
  // 18. Latest-version lookup: a bad response is cancelled, a good one is used.
  // ---------------------------------------------------------------------------
  requests.length = 0
  let manifestCancelled = false
  const brokenManifest = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new TextEncoder().encode('{}')); controller.close() },
    cancel() { manifestCancelled = true }
  }, { highWaterMark: 0 })
  handle = () => new Response(brokenManifest, { status: 503 })
  await assert.rejects(() => latestStepCodeVersion(), /无法获取 Step Code 最新版本/u)
  await new Promise(done => setImmediate(done))
  assert.equal(manifestCancelled, true, 'a rejected manifest body must be cancelled')
  assert.equal(requests[0].url, 'https://static-openapi.stepfun.com/stepcode/latest.json')
  assert.equal(requests[0].redirect, 'error', 'a redirect could repoint the version manifest')

  requests.length = 0
  handle = () => json({ version: '9.9.9' })
  assert.equal(await latestStepCodeVersion(), '9.9.9')
  assert.equal(requests[0].url, 'https://static-openapi.stepfun.com/stepcode/latest.json')
  assert.equal(requests[0].redirect, 'error')

  // ---------------------------------------------------------------------------
  // 19. The shared lifecycle service drives StepCode through its own service.
  // ---------------------------------------------------------------------------
  const lifecycleAgent: AgentDef = {
    ...agent, installed: true, version: '0.1.8', bin,
    authenticationRequired: false, incompatible: false,
    stepcode: { region: 'cn', accessMode: 'platform', profile: 'platform_cn' }
  }
  const lifecycleService = (): AgentLifecycleService => new AgentLifecycleService({
    detect: async () => [lifecycleAgent],
    // StepCode has no CLI command table: any runner call would prove the wrong path.
    runner: async () => { throw new Error('StepCode must not be verified through a CLI command') }
  })

  const detectedService = lifecycleService()
  const [detectedStepCode] = await detectedService.detectAll(true)
  assert.equal(detectedStepCode.lifecycle?.availability, 'available', JSON.stringify(detectedStepCode.lifecycle))
  assert.ok(detectedStepCode.lifecycle?.currentVersion, 'the detected version must be reported')
  assert.equal(detectedStepCode.lifecycle?.currentVersion, '0.1.8')

  requests.length = 0
  handle = url => {
    assert.equal(url, 'https://static-openapi.stepfun.com/stepcode/latest.json')
    return json({ version: '9.9.9' })
  }
  const outdated = await detectedService.checkUpdate('stepcode')
  assert.equal(outdated.lifecycle?.updateStatus, 'available', JSON.stringify(outdated.lifecycle))
  assert.equal(outdated.lifecycle?.availableVersion, '9.9.9')
  assert.equal(requests.length, 1, 'the update check uses latestStepCodeVersion(), not a CLI command')

  // A fresh service per expectation: a settled check is cached for its detection generation.
  const currentService = lifecycleService()
  await currentService.detectAll(true)
  handle = url => {
    assert.equal(url, 'https://static-openapi.stepfun.com/stepcode/latest.json')
    return json({ version: '0.1.8' })
  }
  const upToDate = await currentService.checkUpdate('stepcode')
  assert.equal(upToDate.lifecycle?.updateStatus, 'current', JSON.stringify(upToDate.lifecycle))

  console.log('stepcode-auth-and-service: profiles, credential paths/round-trip, model validation, plan gate, OAuth login, quota projection, detection states, permission failures, browser-less sign-in, installer hardening, endpoint whitelist and lifecycle updates passed')
} finally {
  globalThis.fetch = originalFetch
  for (const key of keys) {
    if (original[key] === undefined) delete process.env[key]
    else process.env[key] = original[key]
  }
  await rm(root, { recursive: true, force: true })
}
