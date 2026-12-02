import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { cp, mkdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { KimiWebRunner } from '../src/main/kimiWebRunner.ts'
import { closeKimiWebServices } from '../src/main/kimiWebService.ts'
import { QoderSdkClient, qoderLaunch } from '../src/main/qoderSdk.ts'
import { ACPRunner } from '../src/main/acp/acpRunner.ts'
import { DeepSeekHostService } from '../src/main/deepseekHostService.ts'
import { DeepSeekHostRunner } from '../src/main/deepseekHostRunner.ts'
import { prepareDeepSeekHostContext } from '../src/main/deepseekHostContext.ts'
import { privateNodeBin } from '../src/main/deepseekNodeRuntime.ts'
import { Orchestrator } from '../src/main/orchestrator.ts'
import { SessionStore } from '../src/main/sessionStore.ts'
import { nativeCredentialEnv } from '../src/main/agentSetupCredentials.ts'
import { mcodeCustomModelValue, readMCodeCustomModelReasoning } from '../src/main/mcodeCatalog.ts'
import type { AgentDef } from '../src/shared/types.ts'

if (process.env.UNIAGENT_PROVIDER_SESSION_NATIVE !== '1') throw new Error('set UNIAGENT_PROVIDER_SESSION_NATIVE=1 for installed Agent verification')
const execFileP = promisify(execFile)

async function kimiCase(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'ua-provider-reuse-kimi-'))
  const source = join(root, 'source'), workdir = join(root, 'project'), home = join(root, 'home')
  for (const directory of [source, workdir, home]) mkdirSync(directory)
  const requests: Array<{ provider: string; body: any }> = []
  const marker = 'KIMI_PROVIDER_REUSE_MARKER_7f3a91'
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw || '{}')
    const provider = request.url?.startsWith('/a/') ? 'a' : request.url?.startsWith('/b/') ? 'b' : 'unknown'
    requests.push({ provider, body })
    response.setHeader('Content-Type', 'text/event-stream')
    const send = (delta: any, finishReason: string | null = null, usage?: any) => response.write('data: ' + JSON.stringify({
      id: 'chat-provider-reuse', object: 'chat.completion.chunk', created: 1, model: body.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }], ...(usage ? { usage } : {})
    }) + '\n\n')
    send({ role: 'assistant', content: marker })
    send({}, 'stop', { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 })
    response.end('data: [DONE]\n\n')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  writeFileSync(join(source, 'config.toml'), `default_model = "a"\n[models.a]\nprovider = "a"\nname = "fixture-a"\nmax_context_size = 8192\n[models.b]\nprovider = "b"\nname = "fixture-b"\nmax_context_size = 8192\n[providers.a]\ntype = "openai"\nbase_url = "http://127.0.0.1:${port}/a/v1"\napi_key = "fixture-a"\n[providers.b]\ntype = "openai"\nbase_url = "http://127.0.0.1:${port}/b/v1"\napi_key = "fixture-b"\n`)
  writeFileSync(join(source, 'mcp.json'), '{"mcpServers":{}}')
  writeFileSync(join(source, 'device_id'), 'uniagent-provider-session-reuse')
  const env = { HOME: home, KIMI_CODE_HOME: source, TMPDIR: root, XDG_CONFIG_HOME: join(root, 'config'), XDG_CACHE_HOME: join(root, 'cache'), XDG_DATA_HOME: join(root, 'data'), UNIAGENT_USER_DATA: join(root, 'userdata') }
  const agent: AgentDef = { id: 'kimi', name: 'Kimi Code', bin: process.env.UNIAGENT_KIMI_TEST_BIN || '/opt/homebrew/bin/kimi', adapter: 'kimi', icon: 'kimi', builtin: true,
    capabilities: { modelSelect: true, reasoningEffort: false, permissionModes: [], protocol: 'web' }, models: [
      { id: 'a', label: 'Provider A', efforts: [], contextWindow: 8192 },
      { id: 'b', label: 'Provider B', efforts: [], contextWindow: 8192 }
    ] }
  const config = { agentId: 'kimi', workdir, model: 'a', permissionMode: 'ask' as const }
  const runner = new KimiWebRunner('provider-reuse-kimi', { n: 0 }, agent, config, undefined, env)
  try {
    await runner.startTurn(`Remember ${marker}`)
    const nativeId = (runner as any).nativeSessionId
    assert.ok(nativeId, 'Kimi must create a native session')
    await runner.startTurn('/compact')
    assert.equal((runner as any).nativeSessionId, nativeId, 'native compaction must retain the source session')
    const requestsBeforeB = requests.length
    await runner.updateConfig({ ...config, model: 'b' })
    assert.equal((runner as any).nativeSessionId, nativeId, 'provider switch must retain the native session')
    await runner.startTurn('Recall the marker from the compacted history')
    const target = requests.slice(requestsBeforeB).filter(row => row.provider === 'b' && JSON.stringify(row.body.messages || []).includes('Recall the marker')).at(-1)
    assert.ok(target, 'provider B must receive the follow-up turn')
    assert.equal(target.body.model, 'fixture-b', 'the follow-up must use provider B\'s model')
    assert.ok(JSON.stringify(target.body.messages).includes(marker), 'provider B must receive the compacted source history')
    console.log('provider-session-reuse-native: Kimi source compaction and same-session provider switch passed')
  } finally {
    await runner.disposeAndWait()
    await closeKimiWebServices()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  }
}

async function qoderCase(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'ua-provider-reuse-qoder-'))
  const home = join(root, 'home'), workdir = join(root, 'project')
  mkdirSync(home); mkdirSync(workdir)
  await mkdir(join(home, '.qoder-cn'), { recursive: true })
  await cp(join(process.env.HOME || '', '.qoder-cn/.auth'), join(home, '.qoder-cn/.auth'), { recursive: true })
  const marker = 'QODER_PROVIDER_REUSE_MARKER_19bc72'
  const requests: Array<{ provider: string; body: any }> = []
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw || '{}')
    const provider = request.url?.startsWith('/a/') ? 'a' : request.url?.startsWith('/b/') ? 'b' : 'unknown'
    requests.push({ provider, body })
    if (request.url?.endsWith('/models')) {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ object: 'list', data: [{ id: `fixture-${provider}`, object: 'model' }] }))
      return
    }
    const usage = { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 }
    response.setHeader('Content-Type', 'text/event-stream')
    for (const value of [
      { id: 'qoder-provider-reuse', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: marker }, finish_reason: null }] },
      { id: 'qoder-provider-reuse', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }
    ]) response.write('data: ' + JSON.stringify(value) + '\n\n')
    response.end('data: [DONE]\n\n')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const cli = process.env.UNIAGENT_QODER_REAL_BIN || join(process.env.HOME || '', '.local/bin/qoderclicn')
  const config = { agentId: 'qoder', workdir, permissionMode: 'ask' as const }
  const openClient = (): QoderSdkClient => new QoderSdkClient(qoderLaunch(cli, config, 'Provider session reuse fixture.', {}, undefined,
    { ...nativeCredentialEnv('qoder-cn'), HOME: home, USERPROFILE: home, QODERCN_CONFIG_DIR: join(home, '.qoder-cn') }))
  let client = openClient()
  const providers = ['a', 'b'].map(id => ({ providerId: `uniagent-reuse-${id}`, displayName: `Reuse ${id}`, baseUrl: `http://127.0.0.1:${port}/${id}/v1`, apiKey: `fixture-${id}`, type: 'openai-compatible', protocol: 'openai', models: [{ model: `fixture-${id}`, displayName: `Fixture ${id}`, capabilities: { tools: true } }] }))
  const turn = async (content: string): Promise<any[]> => new Promise<any[]>((resolve, reject) => {
    const rows: any[] = []
    const timer = setTimeout(() => finish(new Error('Qoder provider reuse turn timed out')), 60000)
    const finish = (error?: Error): void => {
      clearTimeout(timer); client.off('message', message); client.off('failure', finish)
      error ? reject(error) : resolve(rows)
    }
    const message = (row: any): void => {
      rows.push(row)
      if (row.type === 'result') finish(row.is_error ? new Error((row.errors || []).join('; ') || 'Qoder turn failed') : undefined)
    }
    client.on('message', message); client.on('failure', finish)
    void client.request('send', { uuid: randomUUID(), content, waitForReplay: true }).catch(finish)
  })
  try {
    await client.ready
    for (const provider of providers) {
      await client.request('byok.check', provider)
      await client.request('byok.create', provider)
    }
    const stored = await client.request('byok.list')
    console.log('Qoder stored BYOK full:', JSON.stringify(stored.filter((row: any) => providers.some(provider => provider.providerId === row.providerId))))
    console.log('Qoder stored BYOK:', JSON.stringify(stored.filter((row: any) => providers.some(provider => provider.providerId === row.providerId))
      .map((row: any) => ({ providerId: row.providerId, enabled: row.enabled, isEnabled: row.isEnabled, models: row.models }))))
    await client.close()
    client = openClient()
    await client.ready
    const catalog = await client.request('models', { outerProviders: providers.map(provider => provider.providerId) })
    console.log('Qoder catalog sources:', JSON.stringify(catalog.reduce((acc: any, model: any) => { acc[model.source || 'none'] = (acc[model.source || 'none'] || 0) + 1; return acc }, {})))
    const byok = catalog.filter((model: any) => ['user', 'custom'].includes(model.source))
    console.log('Qoder BYOK catalog:', JSON.stringify(byok.map((model: any) => ({ value: model.value, modelId: model.modelId, displayName: model.displayName, source: model.source }))))
    const selected = providers.map(provider => byok.find((model: any) => model.displayName === provider.displayName))
    assert.ok(selected.every(model => model?.value), 'Qoder must expose both BYOK models')
    await client.request('setModel', selected[0].value)
    const first = await turn(`Remember ${marker}`)
    const nativeId = first.find(row => row.type === 'system' && row.subtype === 'init')?.session_id
    assert.ok(nativeId, 'Qoder must create a native session')
    await turn('/compact')
    await client.request('setModel', selected[1].value)
    const beforeB = requests.length
    const second = await turn('Recall the marker from the compacted history')
    assert.equal(second.find(row => row.type === 'system' && row.subtype === 'init')?.session_id || nativeId, nativeId)
    const target = requests.slice(beforeB).filter(row => row.provider === 'b').at(-1)
    assert.ok(target, 'provider B must receive the post-switch turn')
    assert.equal(target.body.model, 'fixture-b')
    assert.ok(JSON.stringify(target.body.messages || target.body.input || []).includes(marker), 'Qoder provider B must receive the compacted source history')
    console.log('provider-session-reuse-native: Qoder source compaction and same-session provider switch passed')
  } finally {
    for (const provider of providers) await client.request('byok.delete', { providerId: provider.providerId }).catch(() => {})
    await client.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  }
}

async function mcodeCase(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'ua-provider-reuse-mcode-'))
  const home = join(root, 'home'), workdir = join(root, 'project'), data = join(home, '.minimax')
  mkdirSync(home); mkdirSync(workdir)
  const marker = 'MCODE_PROVIDER_REUSE_MARKER_62ae10'
  const requests: Array<{ provider: string; body: any }> = []
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw || '{}')
    const provider = request.url?.startsWith('/a/') ? 'a' : request.url?.startsWith('/b/') ? 'b' : 'unknown'
    requests.push({ provider, body })
    if (!Array.isArray(body.messages)) {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ data: [{ id: `fixture-${provider}` }] }))
      return
    }
    const result = { id: `msg_mcode_${requests.length}`, type: 'message', role: 'assistant', model: body.model,
      content: [{ type: 'text', text: marker }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 32, output_tokens: 8 } }
    response.setHeader('Content-Type', 'text/event-stream')
    for (const frame of [
      { type: 'message_start', message: { ...result, content: [], stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: marker } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } },
      { type: 'message_stop' }
    ]) response.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
    response.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const bin = process.env.MCODE_LOCAL_CLI || '/opt/homebrew/bin/mcode'
  const env = { ...process.env, HOME: home, USERPROFILE: home, MINIMAX_DATA_DIR: data,
    MCODE_PROVIDER_API_KEY: 'ua-provider-reuse-credential', TMPDIR: root }
  let runner: ACPRunner | undefined
  try {
    await execFileP(bin, ['provider', 'set-minimax-key'], { env, cwd: workdir, timeout: 30000 })
    const nativeConfigFile = join(data, 'config.yaml')
    const nativeConfig = yaml.load(readFileSync(nativeConfigFile, 'utf8')) as any
    nativeConfig.minimax_api = { ...nativeConfig.minimax_api, baseURL: `http://127.0.0.1:${port}/a/anthropic`, apiKey: 'ua-provider-reuse-credential' }
    writeFileSync(nativeConfigFile, yaml.dump(nativeConfig), { mode: 0o600 })
    for (const id of ['a', 'b']) await execFileP(bin, ['provider', 'add', '--name', `uniagent-reuse-${id}`,
      '--base-url', `http://127.0.0.1:${port}/${id}/anthropic`, '--api-format', 'anthropic-messages',
      '--api-key-env', 'MCODE_PROVIDER_API_KEY', '--model', `fixture-${id}`, '--context-limit', '8192'], { env, cwd: workdir, timeout: 30000 })
    const listed = JSON.parse((await execFileP(bin, ['provider', 'list', '--json'], { env, timeout: 30000 })).stdout).providers
    const selected = ['a', 'b'].map(id => {
      const provider = listed.find((row: any) => row.name === `uniagent-reuse-${id}` || row.displayName === `uniagent-reuse-${id}`)
      assert.ok(provider?.providerId, `MiniMax Code provider ${id} must be registered`)
      return mcodeCustomModelValue(provider.providerId, `fixture-${id}`, readMCodeCustomModelReasoning(provider.providerId, `fixture-${id}`, nativeConfigFile))
    })
    assert.ok(selected.every(value => value.endsWith(':v:thinking')), 'MiniMax custom provider models must use the advertised thinking variant')
    const agent: AgentDef = { id: 'mcode', name: 'MiniMax Code', bin, adapter: 'mcode', icon: 'mcode', builtin: true,
      capabilities: { modelSelect: true, reasoningEffort: true, permissionModes: [
        { id: 'ask', label: '请求批准', hint: '' },
        { id: 'approve-for-me', label: '帮我批准', hint: '' },
        { id: 'full-access', label: '完全访问', hint: '' }
      ], protocol: 'acp' }, models: selected.map((id, index) => ({ id, label: `Provider ${index}`, efforts: [], contextWindow: 8192 })) }
    const config = { agentId: 'mcode', workdir, model: selected[0], permissionMode: 'full-access' as const }
    runner = new ACPRunner('provider-reuse-mcode', { n: 0 }, agent, config, undefined, env)
    const probe = await runner.probeSession(false)
    const nativeId = probe.nativeSessionId
    await runner.startTurn(`Remember ${marker}`)
    assert.equal((runner as any).nativeSessionId, nativeId)
    const compacted = runner.supportsCommand('compact')
    console.log(`MiniMax native compaction advertised: ${compacted}`)
    if (compacted) await runner.startTurn('/compact')
    await runner.updateConfig({ ...config, model: selected[1] })
    assert.equal((runner as any).nativeSessionId, nativeId, 'MiniMax provider switch must retain the native session')
    const beforeB = requests.length
    await runner.startTurn('Recall the marker from the native history')
    const target = requests.slice(beforeB).filter(row => row.provider === 'b').at(-1)
    assert.ok(target, 'MiniMax provider B must receive the post-switch turn')
    assert.ok(JSON.stringify(target.body.messages || []).includes(marker), 'MiniMax provider B must receive the source history')
    assert.equal((runner as any).nativeSessionId, nativeId, 'MiniMax provider switch must not create another native session')
    await runner.disposeAndWait()
    runner = undefined
    const previousDataDir = process.env.MINIMAX_DATA_DIR
    const previousProviderKey = process.env.MCODE_PROVIDER_API_KEY
    process.env.MINIMAX_DATA_DIR = data
    process.env.MCODE_PROVIDER_API_KEY = 'ua-provider-reuse-credential'
    const store = new SessionStore(join(root, 'sessions.json'))
    const sourceSession = { id: 'mcode-source', title: 'MiniMax source task', status: 'idle' as const, createdAt: Date.now(),
      nativeSessionId: nativeId, config: { ...config, model: selected[0] } }
    store.save([sourceSession])
    const orchestrator = new Orchestrator(() => agent, store, join(root, 'artifacts'), join(root, 'logs'))
    try {
      orchestrator.loadPersisted()
      const preflight = orchestrator.providerSwitchPreflight(sourceSession.id, { model: selected[1] })
      assert.equal(preflight.required, false, 'MiniMax provider switch must reuse the current native session')
      assert.equal(preflight.strategy, 'reuse-session')
      const created = (await orchestrator.updateSessionConfig(sourceSession.id, { model: selected[1] }))!
      assert.equal(created.id, sourceSession.id, 'provider switch keeps the same UniAgent session')
      assert.equal(created.config.model, selected[1], 'the same session uses the target provider model')
      assert.equal(created.nativeSessionId, nativeId, 'the native session is reused, not replaced')
      assert.equal(created.providerSwitchHandoff, undefined, 'a reusable provider switch needs no handoff summary')
      const beforeTarget = requests.length
      await orchestrator.sendMessage(created.id, 'Continue in the target provider')
      let followUp: { provider: string; body: any } | undefined
      const deadline = Date.now() + 30_000
      while (!followUp && Date.now() < deadline) {
        followUp = requests.slice(beforeTarget).filter(row => row.provider === 'b' && JSON.stringify(row.body.messages).includes('Continue in the target provider')).at(-1)
        if (!followUp) await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.ok(followUp, 'the next turn uses the target provider in the same native session')
      assert.ok(JSON.stringify(followUp.body.messages).includes(marker), 'the target provider receives the native history')
      console.log('provider-session-reuse-native: MiniMax source compaction and same-session provider switch passed')
    } finally {
      orchestrator.disposeAll()
      if (previousDataDir === undefined) delete process.env.MINIMAX_DATA_DIR
      else process.env.MINIMAX_DATA_DIR = previousDataDir
      if (previousProviderKey === undefined) delete process.env.MCODE_PROVIDER_API_KEY
      else process.env.MCODE_PROVIDER_API_KEY = previousProviderKey
    }
  } finally {
    await runner?.disposeAndWait()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

async function deepseekCase(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'ua-provider-reuse-deepseek-'))
  const home = join(root, 'home'), workdir = join(root, 'project')
  mkdirSync(home); mkdirSync(workdir)
  const marker = 'DEEPSEEK_PROVIDER_REUSE_MARKER_a81f40'
  const requests: Array<{ provider: string; body: any }> = []
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw || '{}')
    const provider = request.url?.startsWith('/a/') ? 'a' : request.url?.startsWith('/b/') ? 'b' : 'unknown'
    requests.push({ provider, body })
    if (request.url?.includes('count_tokens')) { response.end('{"input_tokens":32}'); return }
    const result = { id: `msg_deepseek_${requests.length}`, type: 'message', role: 'assistant', model: body.model || `fixture-${provider}`,
      content: [{ type: 'text', text: marker }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 32, output_tokens: 8 } }
    if (!body.stream) {
      response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(result)); return
    }
    response.setHeader('Content-Type', 'text/event-stream')
    for (const frame of [
      { type: 'message_start', message: { ...result, content: [], stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: marker } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } },
      { type: 'message_stop' }
    ]) response.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
    response.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const sourceRoot = join(process.env.HOME || '', 'Library/Application Support/UniAgent/deepseek')
  const active = JSON.parse(await readFile(join(sourceRoot, 'active-runtime.json'), 'utf8'))
  const bin = join(sourceRoot, active.directory, 'node_modules/.bin/dsh')
  // The installed DSH runtime reloads the profile through the root Include
  // entry; seed the profile patch up front instead of mutating settings live.
  const profile = join(home, 'profiles', 'web')
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, 'cordis.yml'), '[]\n')
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'dsh-profile-web', private: true, dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } }, null, 2) + '\n')
  writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
  writeFileSync(join(home, 'cordis.patch.yml'), '[]\n')
  const providerPatch = ['a', 'b'].map(id => ({ id: `uniagent-reuse-${id}`, displayName: `Reuse ${id}`, api: 'anthropic-messages',
    baseURL: `http://127.0.0.1:${port}/${id}/anthropic`, apiKeyEnv: `UNIAGENT_REUSE_${id.toUpperCase()}`,
    models: [{ id: `fixture-${id}`, name: `Fixture ${id}`, contextWindow: 8192, input: ['text'] }] }))
  writeFileSync(join(profile, 'cordis.patch.yml'), yaml.dump([{ id: 'llm-pi-ai', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: Object.fromEntries(providerPatch.map(provider => [provider.id, provider])) } }]))
  const patchFile = await prepareDeepSeekHostContext(home, { modelSources: true, multiProvider: true })
  const host = new DeepSeekHostService({ bin, home, cwd: root, patchFile, nodeBin: privateNodeBin(sourceRoot) })
  let runner: DeepSeekHostRunner | undefined
  try {
    const client = await host.start()
    for (const id of ['a', 'b']) await client.call('credentials/set', { ref: `UNIAGENT_REUSE_${id.toUpperCase()}`, value: `fixture-${id}` })
    const catalog = await client.call<any>('session/modelCatalog')
    const selected = ['a', 'b'].map(id => {
      const group = catalog.groups.find((row: any) => row.id === `uniagent-reuse-${id}`)
      assert.ok(group?.models.some((model: any) => model.id === `fixture-${id}`), `DeepSeek provider ${id} must be advertised`)
      return JSON.stringify([group.id, `fixture-${id}`])
    })
    const agent: AgentDef = { id: 'deepseek', name: 'DeepSeek Harness', bin, adapter: 'deepseek', icon: 'deepseek', builtin: true,
      capabilities: { modelSelect: true, reasoningEffort: true, permissionModes: [], protocol: 'web' }, models: [] }
    const config = { agentId: 'deepseek', workdir, model: selected[0], permissionMode: 'full-access' as const }
    runner = new DeepSeekHostRunner('provider-reuse-deepseek', { n: 0 }, agent, config, undefined, undefined, async () => client)
    await runner.startTurn(`Remember ${marker}`)
    const nativeId = (runner as any).nativeSessionId
    assert.ok(nativeId, 'DeepSeek must create a native session')
    const compacted = runner.supportsCommand('compact')
    if (compacted) await runner.startTurn('/compact')
    const beforeB = requests.length
    await runner.updateConfig({ ...config, model: selected[1] })
    assert.equal((runner as any).nativeSessionId, nativeId, 'DeepSeek provider switch must retain the native session')
    await runner.startTurn('Recall the marker from the source history')
    const target = requests.slice(beforeB).filter(row => row.provider === 'b' && JSON.stringify(row.body.messages || []).includes('Recall the marker')).at(-1)
    assert.ok(target, 'DeepSeek provider B must receive the follow-up turn')
    assert.ok(JSON.stringify(target.body.messages).includes(marker), 'DeepSeek provider B must receive source history')
    console.log(`provider-session-reuse-native: DeepSeek same-session provider switch passed; native compaction=${compacted}`)
  } finally {
    await runner?.disposeAndWait()
    await host.stop()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  }
}

const cases = new Set((process.env.UNIAGENT_PROVIDER_CASES || 'kimi,qoder,mcode,deepseek').split(','))
if (cases.has('kimi')) await kimiCase()
if (cases.has('qoder')) await qoderCase()
if (cases.has('mcode')) await mcodeCase()
if (cases.has('deepseek')) await deepseekCase()
