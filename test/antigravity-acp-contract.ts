import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, writeFile, readFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { ACPRunner, loadAntigravityACPEvents } from '../src/main/acp/acpRunner.ts'
import { acpLaunchArgs, assertACPProviderConfig, projectACPContract } from '../src/main/acp/acpProvider.ts'
import { probeAntigravity, detectAntigravity, latestAntigravityVersion, authenticateAntigravity, summarizeAntigravityProbeLogs } from '../src/main/antigravityService.ts'
import { ACPConnection, ACPTimeoutError } from '../src/main/acp/acpConnection.ts'
import { ANTIGRAVITY_PERMISSION_MODES } from '../src/shared/antigravity.ts'
import { appendFeishuContext } from '../src/shared/feishuContext.ts'
import { withAssistantMessageSource } from '../src/main/assistant/context.ts'
import { bindTeamRuntime } from '../src/main/teamRuntime.ts'
import { agentForSession, type AgentDef, type Session, type SessionAgentContract, type SessionConfig } from '../src/shared/types.ts'

const home = await mkdtemp(join(tmpdir(), 'ua-agy-contract-'))
const bin = join(home, 'agy'), log = join(home, 'wire.jsonl')
const oldHome = process.env.HOME, oldData = process.env.UNIAGENT_USER_DATA
process.env.HOME = home; process.env.UNIAGENT_USER_DATA = join(home, 'ua')
const agent: AgentDef = { id: 'antigravity', name: 'Antigravity', bin, adapter: 'antigravity', icon: '', builtin: true,
  capabilities: { modelSelect: true, reasoningEffort: false, permissionModes: ANTIGRAVITY_PERMISSION_MODES }, models: [] }
const env = { ...process.env, HOME: home, FAKE_AGY_LOG: log }
const transportRequest = ACPConnection.prototype.request
const runtimeDeadlines: Array<{ method: string; timeout?: number }> = []
const frames = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
const wait = async (predicate: () => boolean) => {
  const until = Date.now() + 5000
  while (!predicate()) { if (Date.now() > until) throw new Error('fixture timeout'); await new Promise(done => setTimeout(done, 10)) }
}
const runner = (scenario = {}, config: Partial<SessionConfig> = {}, resume?: string) => new ACPRunner('agy-test', { n: 0 }, agent,
  { agentId: agent.id, workdir: home, permissionMode: 'ask', ...config }, resume, { ...env, FAKE_AGY_SCENARIO: JSON.stringify(scenario) })
try {
  const sessionContract = (currentModelId: string, efforts: string[]) => projectACPContract('antigravity',
    { protocolVersion: 1, agentCapabilities: {} }, { configOptions: [
      { id: 'model', type: 'select', category: 'model', currentValue: currentModelId,
        options: ['gemini', 'argon'].map(value => ({ value, name: value })) },
      { id: 'thought_level', type: 'select', category: 'thought_level', currentValue: efforts[0],
        options: efforts.map(value => ({ value, name: value })) }
    ] }, { agentId: 'antigravity', workdir: home, permissionMode: 'ask' })
  const sessionWithContract = (id: string, contract: SessionAgentContract): Session => ({
    id, title: id, status: 'idle', createdAt: 0,
    config: { agentId: 'antigravity', workdir: home, model: 'argon', permissionMode: 'ask' },
    agentContract: contract
  })
  const projectionBase: AgentDef = {
    ...agent, defaultModel: 'argon',
    capabilities: { ...agent.capabilities, modelSelect: true, reasoningEffort: false },
    models: [{ id: 'argon', label: 'Global Argon', efforts: ['medium'], defaultEffort: 'medium' }]
  }
  const advertisedContract = sessionContract('gemini', ['low', 'high'])
  const emptyContract = sessionContract('argon', [])
  const advertisedSession = sessionWithContract('agy-advertised-efforts', advertisedContract)
  const emptySession = sessionWithContract('agy-empty-efforts', emptyContract)
  const projectionCases: Array<[string, () => void]> = [
    ['projectACPContract keeps non-current model efforts empty', () => {
      assert.deepEqual(advertisedContract.models.find(model => model.id === 'gemini')?.efforts, ['low', 'high'])
      assert.deepEqual(advertisedContract.models.find(model => model.id === 'argon')?.efforts, [])
      assert.equal(advertisedContract.models.find(model => model.id === 'argon')?.defaultEffort, undefined)
      assert.ok(emptyContract.models.every(model => model.efforts.length === 0))
    }],
    ['agentForSession enables advertised current-model efforts despite base false', () => {
      const projected = agentForSession(projectionBase, advertisedSession)
      assert.equal(projected.defaultModel, 'gemini')
      assert.deepEqual(projected.models.find(model => model.id === 'gemini')?.efforts, ['low', 'high'])
      assert.equal(projected.capabilities.reasoningEffort, true, 'base false must not hide current-session low/high efforts')
    }],
    ['agentForSession disables empty current-model efforts despite base true and another model efforts', () => {
      const contract: SessionAgentContract = { ...emptyContract, models: emptyContract.models.map(model =>
        model.id === 'gemini' ? { ...model, efforts: ['low', 'high'] } : model) }
      const base = { ...projectionBase, capabilities: { ...projectionBase.capabilities, reasoningEffort: true } }
      const before = structuredClone({ base, contract })
      const projected = agentForSession(base, sessionWithContract('agy-empty-current-with-other-efforts', contract))
      assert.deepEqual({ base, contract }, before)
      assert.deepEqual(projected.models.find(model => model.id === 'argon')?.efforts, [])
      assert.deepEqual(projected.models.find(model => model.id === 'gemini')?.efforts, ['low', 'high'])
      assert.equal(projected.capabilities.reasoningEffort, false, 'base true and non-current efforts must not enable an empty current model')
    }],
    ['agentForSession keeps sibling session contracts independent', () => {
      const advertised = agentForSession(projectionBase, advertisedSession)
      const empty = agentForSession(projectionBase, emptySession)
      const advertisedAgain = agentForSession(projectionBase, advertisedSession)
      assert.notStrictEqual(advertised.capabilities, empty.capabilities)
      assert.equal(advertised.defaultModel, 'gemini')
      assert.equal(empty.defaultModel, 'argon')
      assert.deepEqual(advertised.models.find(model => model.id === 'gemini')?.efforts, ['low', 'high'])
      assert.ok(empty.models.every(model => model.efforts.length === 0))
      assert.deepEqual(advertisedAgain, advertised)
      assert.deepEqual([advertised.capabilities.reasoningEffort, empty.capabilities.reasoningEffort,
        advertisedAgain.capabilities.reasoningEffort], [true, false, true])
    }],
    ['agentForSession leaves the base agent and both session contracts unchanged', () => {
      const before = structuredClone({ base: projectionBase, advertisedSession, emptySession })
      agentForSession(projectionBase, advertisedSession)
      agentForSession(projectionBase, emptySession)
      agentForSession(projectionBase, advertisedSession)
      assert.deepEqual({ base: projectionBase, advertisedSession, emptySession }, before)
      assert.equal(projectionBase.capabilities.reasoningEffort, false)
      assert.deepEqual(projectionBase.models[0].efforts, ['medium'])
    }],
    ['agentForSession disables efforts when the current model is missing or unknown', () => {
      const base = { ...projectionBase, capabilities: { ...projectionBase.capabilities, reasoningEffort: true } }
      for (const currentModelId of [undefined, 'unknown-model']) {
        const contract = { ...advertisedContract, currentModelId }
        const session = sessionWithContract('agy-unresolved-current-model', contract)
        const before = structuredClone({ base, session })
        const projected = agentForSession(base, session)
        assert.equal(projected.capabilities.reasoningEffort, false)
        assert.deepEqual(projected.models.find(model => model.id === 'gemini')?.efforts, ['low', 'high'])
        assert.deepEqual({ base, session }, before)
      }
    }],
    ['agentForSession returns the original agent without a session contract', () => {
      const { agentContract: _contract, ...session } = advertisedSession
      const before = structuredClone({ base: projectionBase, session })
      for (const candidate of [undefined, null, session]) {
        assert.strictEqual(agentForSession(projectionBase, candidate), projectionBase)
      }
      assert.deepEqual({ base: projectionBase, session }, before)
    }]
  ]
  const projectionFailures: Error[] = []
  for (const [name, check] of projectionCases) {
    try { check(); console.log(`PASS: ${name}`) }
    catch (error) {
      console.error(`FAIL: ${name}`)
      console.error(error)
      projectionFailures.push(error as Error)
    }
  }
  if (projectionFailures.length) throw new AggregateError(projectionFailures, 'Antigravity session reasoning-effort projection regressions')

  assert.equal(await latestAntigravityVersion((async url => {
    assert.match(String(url), /\/manifests\/[a-z]+_(?:arm64|amd64)\.json$/)
    return new Response('{"version":"1.5.10"}')
  }) as typeof fetch), '1.5.10')
  await assert.rejects(latestAntigravityVersion((async () => new Response('{"version":null}')) as typeof fetch), /清单无效/)
  await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${resolve('test/fixtures/fake-antigravity.cjs')}" "$@"\n`, { mode: 0o700 })
  await mkdir(join(home, '.gemini/antigravity-cli'), { recursive: true })
  await writeFile(join(home, '.gemini/antigravity-cli/settings.json'), '{"provider":"existing-native"}')
  const contract = await probeAntigravity(bin, {
    ...env,
    FAKE_AGY_SCENARIO: JSON.stringify({
      availableCommands: [
        { name: 'plan', description: 'Plan carefully before executing a task.' },
        { name: 'compact', description: 'Compact the conversation now.' }
      ]
    })
  })
  assert.equal(contract.startupSystemPrompt, true)
  assert.deepEqual(contract.commands, ['plan', 'compact'])
  assert.deepEqual(contract.commandDetails, [
    { name: 'plan', description: 'Plan carefully before executing a task.' },
    { name: 'compact', description: 'Compact the conversation now.' }
  ])
  assert.deepEqual(contract.models.find(model => model.id === 'argon')?.efforts, ['low', 'medium', 'high'])
  assert.deepEqual(contract.models.find(model => model.id === 'gemini')?.efforts, ['low', 'high', 'xhigh', 'max'])
  assert.equal(contract.sessionFork, false); assert.equal(contract.sideChat, false)
  assert.ok((await frames()).some(frame => frame.copiedSettings === 'existing-native'))
  assert.equal((await frames()).some(frame => frame.method === 'session/prompt'), false, 'detection never consumes a model turn')
  const slow = await probeAntigravity(bin, { ...env, FAKE_AGY_SCENARIO: '{"sessionDelayMs":16000}' })
  assert.equal(slow.models.length, 2, 'Antigravity session startup may legitimately exceed the old 15 second limit')
  const rejected = await detectAntigravity(agent, { ...env, FAKE_AGY_SCENARIO: JSON.stringify({
    sessionError: { code: -32603, message: 'Failed to fetch model catalog: ECONNRESET' }
  }) })
  assert.equal(rejected.installed, true)
  assert.equal(rejected.authenticationRequired, false)
  assert.match(rejected.lifecycle?.detectionError || '', /session\/new.*code=-32603.*ECONNRESET/)
  assert.equal(rejected.lifecycle?.detectionErrorSummary, '创建会话失败')
  const secret = 'fixture-antigravity-private-key'
  const redacted = await detectAntigravity(agent, { ...env, GEMINI_API_KEY: secret, FAKE_AGY_SCENARIO: JSON.stringify({
    sessionError: { code: -32603, message: `Rejected ${secret}; api_key="other-fixture-secret" Bearer fixture-bearer-secret` }
  }) })
  assert.doesNotMatch(redacted.lifecycle?.detectionError || '', /fixture-antigravity-private-key|other-fixture-secret|fixture-bearer-secret/)
  assert.match(redacted.lifecycle?.detectionError || '', /code=-32603.*\[redacted\]/)
  const originalRequest = ACPConnection.prototype.request
  let startupTimeout: number | undefined
  ACPConnection.prototype.request = function (method, params, timeout) {
    if (method === 'session/new') {
      startupTimeout = timeout
      // Exercise the real transport timeout without making the regression wait a minute.
      return originalRequest.call(this, method, params, 30).catch(error => {
        assert.ok(error instanceof ACPTimeoutError)
        assert.equal(error.method, 'session/new')
        assert.equal(error.timeoutMs, 30)
        throw error
      })
    }
    return originalRequest.call(this, method, params, timeout)
  }
  try {
    const timedOut = await detectAntigravity(agent, { ...env, FAKE_AGY_SCENARIO: '{"sessionDelayMs":200}' })
    assert.equal(startupTimeout, 60_000)
    assert.match(timedOut.lifecycle?.detectionError || '', /session\/new 超时.*已等待 0.03 秒/)
    assert.equal(timedOut.lifecycle?.detectionErrorSummary, '创建会话超时 · 已等待 0.03 秒')

    const networkTimeoutLog = [
      'W1201 21:30:10.785000 10 defaults.go:713] failed to get cs path: cs path /usr/bin/cs invalid',
      'E1201 21:30:10.785639 61 errorreport.go:282] error getting token source: You are not logged into Antigravity.',
      'I1201 21:30:10.812671 1 auth.go:157] ChainedAuth: authenticated via keyring (effective: keyring)',
      'I1201 21:30:10.812680 1 server_oauth.go:221] applyAuthResult: email=leak-user@example.com, authMethod=consumer',
      'W1201 21:30:10.813000 99 cache.go:201] Failed to refresh cache in background: admin controls not applicable',
      'W1201 21:30:40.815262 263 cache.go:169] Cache(loadCodeAssistResponse): Singleflight refresh failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist?token=secret-query-tok": dial tcp 30.100.0.106:443: i/o timeout',
      'E1201 21:30:40.815364 263 errorreport.go:282] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist?token=secret-query-tok": dial tcp 30.100.0.106:443: i/o timeout',
      'W1201 21:30:40.815700 264 aicode_fallback.go:117] AICode request for fetch_config failed (failed to make AI Code FetchConfig request: Get "https://aicode.googleapis.com/v1alpha:fetchConfig": context deadline exceeded for leak-user@example.com); falling back to CCPA'
    ].join('\n')
    const timedOutWithCause = await detectAntigravity(agent, {
      ...env,
      FAKE_AGY_SCENARIO: JSON.stringify({ sessionDelayMs: 200, workerLog: networkTimeoutLog })
    })
    assert.equal(timedOutWithCause.lifecycle?.detectionErrorSummary, '创建会话超时（网络连接超时） · 已等待 0.03 秒')
    const causeDetail = timedOutWithCause.lifecycle?.detectionError || ''
    assert.match(causeDetail, /可能原因：连接 Google 接口超时/)
    assert.match(causeDetail, /dial tcp 30\.100\.0\.106:443: i\/o timeout/)
    assert.match(causeDetail, /context deadline exceeded/)
    assert.equal(causeDetail.match(/dial tcp 30\.100\.0\.106:443: i\/o timeout/g)?.length, 1, 'duplicate cache/errorreport lines are deduplicated')
    assert.doesNotMatch(causeDetail, /You are not logged into Antigravity|cs path|admin controls|leak-user@example\.com|secret-query-tok/)
    assert.match(causeDetail, /\[redacted-email\]/)
    assert.match(causeDetail, /token=\[redacted\]/)
  } finally { ACPConnection.prototype.request = originalRequest }
  const noModelsWithRefused = await detectAntigravity(agent, {
    ...env,
    FAKE_AGY_SCENARIO: JSON.stringify({
      noModels: true,
      workerLog: [
        'I1201 22:07:58.560194 45 auth.go:157] ChainedAuth: authenticated via keyring (effective: keyring)',
        'E1201 22:07:58.587737 45 errorreport.go:282] Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": dial tcp 127.0.0.1:1: connect: connection refused'
      ].join('\n')
    })
  })
  assert.equal(noModelsWithRefused.lifecycle?.detectionErrorSummary, 'Antigravity 检测失败（网络连接失败）')
  assert.match(noModelsWithRefused.lifecycle?.detectionError || '', /Antigravity 未提供可用模型[\s\S]*可能原因：无法连接 Google 接口[\s\S]*connect: connection refused/)

  // Unit coverage for worker/front log diagnostic classification and redaction boundaries
  {
    const region = summarizeAntigravityProbeLogs([{
      name: 'acp-worker-1.log',
      content: [
        'I1201 21:34:00.000000 1 auth.go:157] ChainedAuth: authenticated via keyring',
        'W1201 21:34:05.435303 4491 aicode_fallback.go:117] AICode request for fetch_config failed (failed to make AI Code FetchConfig request: PERMISSION_DENIED (code 403): Your location is not eligible for this service at this time. Detected location: CN.); falling back to CCPA'
      ].join('\n')
    }])
    assert.equal(region?.tag, '地区受限')
    assert.match(region?.hint || '', /CN/)
    assert.match(region?.evidence[0] || '', /Detected location: CN/)

    const unauth = summarizeAntigravityProbeLogs([{
      name: 'acp-worker-1.log',
      content: 'E1201 21:28:24.215586 91 errorreport.go:282] error getting token source: You are not logged into Antigravity.'
    }])
    assert.equal(unauth?.tag, '认证异常')
    assert.deepEqual(unauth?.evidence, ['You are not logged into Antigravity.'])

    const postAuthHang = summarizeAntigravityProbeLogs([{
      name: 'acp-worker-1.log',
      content: [
        'I1201 21:28:12.100000 1 server.go:230] ACP Request received: session/new',
        'I1201 21:28:12.200000 1 auth.go:157] ChainedAuth: authenticated via keyring'
      ].join('\n')
    }])
    assert.equal(postAuthHang?.tag, '等待远端响应超时')
    assert.deepEqual(postAuthHang?.evidence, [])

    const preAuthHang = summarizeAntigravityProbeLogs([{
      name: 'acp-worker-1.log',
      content: 'I1201 21:28:12.100000 1 server.go:230] ACP Request received: session/new'
    }])
    assert.equal(preAuthHang?.tag, '等待本机认证超时')

    const frontOnly = summarizeAntigravityProbeLogs([{
      name: 'acp-front-1.log',
      content: 'I1201 21:28:12.000000 1 router.go:352] front: session/new'
    }])
    assert.equal(frontOnly?.tag, '后台进程未就绪')

    const quota = summarizeAntigravityProbeLogs([{
      name: 'acp-worker-1.log',
      content: 'E1201 21:28:12.300000 1 errorreport.go:282] RESOURCE_EXHAUSTED (code 429) for /tmp/probe-secret-dir Bearer secret-tok'
    }], '/tmp/probe-secret-dir')
    assert.equal(quota?.tag, '限流或额度异常')
    assert.match(quota?.evidence[0] || '', /<probe-dir>/)
    assert.doesNotMatch(quota?.evidence[0] || '', /probe-secret-dir|secret-tok/)

    const noiseOnly = summarizeAntigravityProbeLogs([{
      name: 'acp-worker-1.log',
      content: [
        'I1201 21:28:12.200000 1 auth.go:157] ChainedAuth: authenticated via keyring',
        'W1201 21:28:12.210000 1 defaults.go:713] failed to get cs path: cs path /usr/bin/cs invalid',
        'I1201 21:28:12.300000 1 session_handlers.go:156] Advertising available models to client: current=gemini, count=2'
      ].join('\n')
    }])
    assert.equal(noiseOnly, undefined)
  }
  let authDiagnostic = ''
  await authenticateAntigravity(bin, 'enterprise', env, new AbortController().signal, chunk => { authDiagnostic += chunk })
  assert.match(authDiagnostic, /accounts.google.com/)
  assert.equal((await frames()).filter(frame => frame.method === 'authenticate').at(-1).params.methodId, 'oauth-business')
  await assert.rejects(probeAntigravity(bin, { ...env, FAKE_AGY_SCENARIO: '{"noModels":true}' }), /模型/)
  const needsAuth = await detectAntigravity(agent, { ...env, FAKE_AGY_SCENARIO: '{"authRequired":true}', GEMINI_API_KEY: '' })
  assert.equal(needsAuth.installed, true); assert.equal(needsAuth.authenticationRequired, true)
  ACPConnection.prototype.request = function (method, params, timeout) {
    runtimeDeadlines.push({ method, timeout })
    return transportRequest.call(this, method, params, timeout)
  }
  assert.deepEqual(acpLaunchArgs('antigravity', { permissionMode: 'full-access' } as SessionConfig), ['acp', '--process-per-session', '--dangerously-skip-permissions'])
  assert.ok(acpLaunchArgs('antigravity', { permissionMode: 'approve-for-me' } as SessionConfig).includes('--sandbox'))
  assert.throws(() => assertACPProviderConfig('antigravity', { permissionMode: 'read-only' } as SessionConfig))
  assert.throws(() => assertACPProviderConfig('antigravity', { roleSnapshot: { skills: [] } } as any), /白名单/)
  bindTeamRuntime('agy-test', true, 'Leader team-proof: dispatch_team_task')
  const resume = runner({}, { model: 'argon', effort: 'high', permissionMode: 'auto-edit', roleSnapshot: { instructions: 'role-proof' } as any }, 'agy-fixture-session')
  const events: any[] = []; resume.on('event', event => events.push(event))
  try {
    await resume.startTurn('hello')
    const received = await frames()
    const restore = received.find(frame => frame.method === 'session/resume')!
    assert.ok(restore.params._meta.antigravity.systemPrompt.append.includes('role-proof'))
    assert.ok(restore.params._meta.antigravity.systemPrompt.append.includes('Leader team-proof'))
    const teamServer = restore.params.mcpServers.find((server: any) => server.name === 'uniagent')
    assert.equal(teamServer.env.find((entry: any) => entry.name === 'UNIAGENT_CALLER_SESSION').value, 'agy-test')
    assert.equal(teamServer.env.find((entry: any) => entry.name === 'UNIAGENT_TEAM_LEADER').value, '1')
    assert.ok(teamServer.env.some((entry: any) => entry.name === 'UNIAGENT_TEAM_TOOLS' && entry.value))
    assert.equal(
      received.filter(frame => frame.method === 'session/prompt').at(-1).params.prompt[0].text,
      '<uniagent_channel_context>\n当前消息通道：UniAgent App\n</uniagent_channel_context>\n\nhello'
    )
    assert.ok(received.some(frame => frame.method === 'session/set_config_option' && frame.params.value === 'high'))
    assert.ok(received.some(frame => frame.method === 'session/set_config_option' && frame.params.configId === 'mode' && frame.params.value === 'accept-edits'))
    assert.ok(events.some(event => event.type === 'file_change'))
    assert.equal(events.find(event => event.payload.kind === 'usage')?.payload.usage.totalTokens, 35)
    for (const text of ['permission', 'question']) {
      events.length = 0
      const run = resume.startTurn(text)
      await wait(() => events.some(event => event.state === 'pending'))
      const pending = events.findLast(event => event.state === 'pending')
      resume.respondResult(pending.payload.requestId, text === 'permission' ? { outcome: { outcome: 'selected', optionId: 'deny' } } : { action: 'accept', content: { choice: 'A' } })
      await run
      events.length = 0
    }
    const run = resume.startTurn('hold')
    await wait(() => events.some(event => event.type === 'agent_message'))
    assert.deepEqual(await resume.steer('hold-steer'), { appendedToTurn: true })
    assert.equal(resume.isRunning(), true)
    assert.equal(events.some(event => event.payload?.backgroundUnconfirmed), false)
    assert.deepEqual(await resume.steer('change'), { appendedToTurn: true })
    await run
    assert.equal(events.findLast(event => event.payload.kind === 'usage')?.payload.usage.totalTokens, 105)
    events.length = 0
    const cancelled = resume.startTurn('hold')
    await wait(() => events.some(event => event.type === 'agent_message'))
    resume.interrupt(); await cancelled
    assert.equal(events.some(event => event.payload.text === 'late-after-cancel'), false)
  } finally { await resume.disposeAndWait() }
  bindTeamRuntime('agy-test', false, 'Member team-proof: report_team_task')
  const member = runner()
  try {
    const before = (await frames()).length
    await member.startTurn('member-input')
    const received = (await frames()).slice(before)
    const opened = received.find(frame => frame.method === 'session/new')!
    assert.ok(opened.params._meta.antigravity.systemPrompt.append.includes('Member team-proof'))
    const teamServer = opened.params.mcpServers.find((server: any) => server.name === 'uniagent')
    assert.equal(teamServer.env.find((entry: any) => entry.name === 'UNIAGENT_TEAM_LEADER').value, '0')
    const memberPrompt = received.find(frame => frame.method === 'session/prompt').params.prompt[0].text
    assert.equal(memberPrompt, '<uniagent_channel_context>\n当前消息通道：UniAgent App\n</uniagent_channel_context>\n\nmember-input')
    assert.doesNotMatch(memberPrompt, /Member team-proof|uniagent_initial_context/, 'team instructions stay in native system context')
  } finally { await member.disposeAndWait() }

  // Channel context pass-through on Antigravity ACP startTurn/steer & slash protection
  {
    const channelRunner = new ACPRunner('agy-channel-test', { n: 0 }, agent,
      { agentId: agent.id, workdir: home, permissionMode: 'ask' }, undefined,
      { ...env, FAKE_AGY_SCENARIO: JSON.stringify({ sessionId: 'agy-channel-session' }) })
    const channelEvents: any[] = []
    channelRunner.on('event', event => channelEvents.push(event))
    try {
      const promptTextsAfter = async (offset: number): Promise<string[]> =>
        (await frames()).slice(offset).filter(frame => frame.method === 'session/prompt').map(frame => frame.params.prompt[0].text)

      // 1. First turn from Feishu strips legacy <uniagent_feishu_context> and delivers <uniagent_channel_context>
      let offset = (await frames()).length
      await withAssistantMessageSource('agy-channel-test', 'feishu', () => channelRunner.startTurn(appendFeishuContext('飞书首条')))
      let sent = await promptTextsAfter(offset)
      assert.equal(sent.length, 1)
      assert.equal(sent[0], '<uniagent_channel_context>\n当前消息通道：飞书\n</uniagent_channel_context>\n\n飞书首条')
      assert.ok(!sent[0].includes('uniagent_feishu_context'))

      // 2. Follow-up in same Feishu channel does not repeat <uniagent_channel_context>
      offset = (await frames()).length
      await withAssistantMessageSource('agy-channel-test', 'feishu', () => channelRunner.startTurn(appendFeishuContext('飞书同通道')))
      sent = await promptTextsAfter(offset)
      assert.deepEqual(sent, ['飞书同通道'])

      // 3. Slash command across channel switch stays bare and defers channel transition to next business turn
      offset = (await frames()).length
      await withAssistantMessageSource('agy-channel-test', 'app', () => channelRunner.startTurn('/compact'))
      sent = await promptTextsAfter(offset)
      assert.deepEqual(sent, ['/compact'], 'slash command must not be prefixed with <uniagent_channel_context>')

      offset = (await frames()).length
      await withAssistantMessageSource('agy-channel-test', 'app', () => channelRunner.startTurn('桌面继续'))
      sent = await promptTextsAfter(offset)
      assert.deepEqual(sent, ['<uniagent_channel_context>\n当前消息通道：飞书 → UniAgent App\n</uniagent_channel_context>\n\n桌面继续'])

      // 4. Steer across channel switch (App -> Feishu) delivers <uniagent_channel_context>
      offset = (await frames()).length
      channelEvents.length = 0
      const activeTurn = withAssistantMessageSource('agy-channel-test', 'app', () => channelRunner.startTurn('hold'))
      await wait(() => channelEvents.some(event => event.type === 'agent_message'))
      await assert.rejects(
        withAssistantMessageSource('agy-channel-test', 'feishu', () => channelRunner.steer('')),
        /插话内容为空/
      )
      assert.deepEqual(
        await withAssistantMessageSource('agy-channel-test', 'feishu', () => channelRunner.steer(appendFeishuContext('change'))),
        { appendedToTurn: true }
      )
      await activeTurn
      sent = await promptTextsAfter(offset)
      assert.deepEqual(sent, [
        'hold',
        '<uniagent_channel_context>\n当前消息通道：UniAgent App → 飞书\n</uniagent_channel_context>\n\nchange'
      ])
    } finally { await channelRunner.disposeAndWait() }
  }
  for (const scenario of [{ rejectModel: true }, { noSystemPrompt: true }]) {
    const broken = runner(scenario, { model: 'argon', roleSnapshot: { instructions: 'must-apply' } as any })
    const failed: any[] = []; broken.on('event', event => failed.push(event))
    try { await broken.startTurn('must-not-submit'); assert.ok(failed.some(event => event.type === 'error')) }
    finally { await broken.disposeAndWait() }
  }
  const race = runner({ steerRace: true }); const messages: any[] = []; race.on('event', event => messages.push(event))
  try {
    const active = race.startTurn('hold'); await wait(() => messages.some(event => event.type === 'agent_message'))
    await assert.rejects(race.steer('race'), /归属未确认/)
    await active
  } finally { await race.disposeAndWait() }

  // Multi-root Antigravity directory compatibility & resume/load fallback regressions
  const Database = createRequire(import.meta.url)('better-sqlite3')
  const writeSummaryDb = (dir: string, id: string, title: string, modified: string) => {
    const db = new Database(join(dir, 'conversation_summaries.db'))
    db.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER)')
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, title, title, 3, modified, '[]', null, 0)
    db.close()
  }

  // 1. Desktop summary is newer, but `.db` entity lives in antigravity-cli -> single launch with antigravity-cli
  const cliOnlyId = 'session-cli-only'
  const cliDir = join(home, '.gemini/antigravity-cli')
  const deskDir = join(home, '.gemini/antigravity')
  const ideDir = join(home, '.gemini/antigravity-ide')
  await mkdir(join(cliDir, 'conversations'), { recursive: true })
  await mkdir(join(deskDir, 'conversations'), { recursive: true })
  await mkdir(join(ideDir, 'conversations'), { recursive: true })
  writeSummaryDb(cliDir, cliOnlyId, 'CLI', '2026-11-18T11:43:07Z')
  writeSummaryDb(deskDir, cliOnlyId, '', '2026-11-18T12:05:41Z')
  await writeFile(join(cliDir, 'conversations', `${cliOnlyId}.db`), 'db')
  const beforeCliResume = (await frames()).length
  const cliResumed = runner({ sessionId: cliOnlyId, requireAppDataDir: 'antigravity-cli' }, {}, cliOnlyId)
  try {
    await cliResumed.startTurn('hello')
    const delta = (await frames()).slice(beforeCliResume)
    const spawns = delta.filter(frame => Array.isArray(frame.args))
    assert.equal(spawns.length, 1)
    assert.equal(spawns[0].args[spawns[0].args.indexOf('--app-data-dir') + 1], 'antigravity-cli')
  } finally { await cliResumed.disposeAndWait() }

  // 2. Legacy `.pb` store in antigravity-ide -> launches with antigravity-ide
  const idePbId = 'session-ide-pb'
  await writeFile(join(ideDir, 'conversations', `${idePbId}.pb`), 'pb')
  const beforeIdeResume = (await frames()).length
  const ideResumed = runner({ sessionId: idePbId, requireAppDataDir: 'antigravity-ide' }, {}, idePbId)
  try {
    await ideResumed.startTurn('hello')
    const delta = (await frames()).slice(beforeIdeResume)
    const spawns = delta.filter(frame => Array.isArray(frame.args))
    assert.equal(spawns.length, 1)
    assert.equal(spawns[0].args[spawns[0].args.indexOf('--app-data-dir') + 1], 'antigravity-ide')
  } finally { await ideResumed.disposeAndWait() }

  // 3. Summary-only across multiple roots -> newer fails with -32603, retries next candidate & recovers; same for loadAntigravityACPEvents
  const fallbackId = 'session-summary-fallback'
  writeSummaryDb(cliDir, fallbackId, 'Old CLI', '2026-11-18T10:00:00Z')
  writeSummaryDb(deskDir, fallbackId, 'New Desk', '2026-11-18T12:00:00Z')
  const beforeFallbackResume = (await frames()).length
  const fallbackResumed = runner({ sessionId: fallbackId, requireAppDataDir: 'antigravity-cli' }, {}, fallbackId)
  try {
    await fallbackResumed.startTurn('hello')
    const delta = (await frames()).slice(beforeFallbackResume)
    const spawns = delta.filter(frame => Array.isArray(frame.args)).map(frame => frame.args[frame.args.indexOf('--app-data-dir') + 1])
    assert.deepEqual(spawns, ['antigravity', 'antigravity-cli'])
  } finally { await fallbackResumed.disposeAndWait() }
  const replayed = await loadAntigravityACPEvents(fallbackId, bin, home, { ...env, FAKE_AGY_SCENARIO: JSON.stringify({ sessionId: fallbackId, requireAppDataDir: 'antigravity-cli' }) })
  assert.deepEqual(replayed.events.filter(event => event.type === 'agent_message').map(event => event.payload.text), ['first', 'second'])

  // 4. `resumeNeedsLoad`: same connection falls back from session/resume to session/load without leaking replayed history into live turn
  const loadFallbackId = 'session-resume-load'
  await writeFile(join(cliDir, 'conversations', `${loadFallbackId}.db`), 'db')
  const beforeLoadFallback = (await frames()).length
  const loadResumed = runner({ sessionId: loadFallbackId, requireAppDataDir: 'antigravity-cli', resumeNeedsLoad: true }, {}, loadFallbackId)
  const loadEvents: any[] = []; loadResumed.on('event', event => loadEvents.push(event))
  try {
    await loadResumed.startTurn('hello')
    const delta = (await frames()).slice(beforeLoadFallback)
    assert.equal(delta.filter(frame => Array.isArray(frame.args)).length, 1)
    assert.ok(delta.some(frame => frame.method === 'session/resume'))
    assert.ok(delta.some(frame => frame.method === 'session/load'))
    assert.deepEqual(loadEvents.filter(event => event.type === 'agent_message' && event.state === 'success').map(event => event.payload.text), ['reply'])
  } finally { await loadResumed.disposeAndWait() }

  // 5. Fallback settings.json from `antigravity/` when `antigravity-cli/settings.json` is missing
  await rm(join(cliDir, 'settings.json'))
  await writeFile(join(deskDir, 'settings.json'), '{"provider":"desktop-native"}')
  const beforeProbe = (await frames()).length
  await probeAntigravity(bin, env)
  assert.ok((await frames()).slice(beforeProbe).some(frame => frame.copiedSettings === 'desktop-native'))
  for (const method of ['session/new', 'session/resume', 'session/load']) {
    const starts = runtimeDeadlines.filter(request => request.method === method)
    assert.ok(starts.length, `${method} exercised`)
    assert.ok(starts.every(request => request.timeout === 60_000), `${method} uses the Antigravity startup deadline`)
  }
  assert.ok(runtimeDeadlines.filter(request => request.method === 'session/set_config_option').every(request => request.timeout === undefined), 'model controls keep the transport default deadline')

  console.log('Antigravity ACP: native config reuse, detection, per-model efforts, resume, instructions, permissions, elicitation, usage, cancel and steer races passed')
} finally {
  ACPConnection.prototype.request = transportRequest
  if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome
  if (oldData === undefined) delete process.env.UNIAGENT_USER_DATA; else process.env.UNIAGENT_USER_DATA = oldData
  await rm(home, { recursive: true, force: true })
}
