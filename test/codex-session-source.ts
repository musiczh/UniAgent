import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { AppServerRunner, configureCodexAppServerArgsProvider } from '../src/main/appServerAdapter'
import type { AppServerRpc } from '../src/main/appServerTransport'
import type { AgentDef, SessionConfig } from '../src/shared/types'
import { codexModelKey, codexSessionProvider } from '../src/shared/codexModelIdentity'

let forkSerial = 0
class Transport extends EventEmitter implements AppServerRpc {
  requests: Array<{ method: string; params: any }> = []
  disposed = false
  async start(): Promise<void> {}
  notify(): void {}
  respond(): void {}
  interrupt(): void {}
  async dispose(): Promise<void> { this.disposed = true }
  async request<T>(method: string, params: any): Promise<T> {
    this.requests.push({ method, params })
    if (method === 'config/read') return { config: { model_provider: 'user-native-provider' } } as T
    if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: params.threadId || 'thread' }, model: params.model, modelProvider: params.modelProvider } as T
    if (method === 'thread/fork') return { thread: { id: `forked-${++forkSerial}` }, model: params.model, modelProvider: params.modelProvider } as T
    if (method === 'thread/goal/get') return { goal: null } as T
    if (method === 'turn/start') return { turn: { id: 'turn' } } as T
    return {} as T
  }
}

const agent: AgentDef = {
  id: 'codex', name: 'Codex', adapter: 'codex', bin: '/usr/bin/true', builtin: true, icon: '', models: [],
  capabilities: { modelSelect: true, reasoningEffort: false, streaming: true, permissionModes: [{ id: 'read-only', label: '只读', hint: '' }] }
}
const local = { kind: 'local' as const, sourceId: 'bonsai' }
const third = { kind: 'third-party' as const, sourceId: 'kimi' }
let revision = 0
configureCodexAppServerArgsProvider(config => config.modelSource?.kind === 'native' ? []
  : ['-c', `model_provider="${codexSessionProvider(config.modelSource)}"`, '-c', `source_revision=${revision}`,
    '-c', `model_catalog_json=${JSON.stringify(`/catalog/${config.modelSource?.kind}-${config.modelSource?.sourceId}.json`)}`])
const transports: Transport[] = []
const launches: string[][] = []
const config: SessionConfig = { agentId: 'codex', workdir: '/repo', additionalDirectories: ['/repo/extra'], permissionMode: 'read-only', model: codexModelKey('same-model', local), modelSource: local }
const runner = new AppServerRunner('source-resume', { n: 0 }, agent, config, 'existing-thread', undefined, options => {
  launches.push(options.args)
  const transport = new Transport()
  transports.push(transport)
  return transport
})
const side = new AppServerRunner('source-side', { n: 0 }, agent, config, 'side-thread')
try {
  await runner.forkBeforeTurn('before')
  assert.equal(transports[0].requests.find(request => request.method === 'initialize')?.params.clientInfo.name, 'uniagent_codex',
    '实际会话与模型发现须使用同一 Codex 客户端标识，网关才能返回 Codex 模型目录')
  const initial = transports[0].requests.find(request => request.method === 'thread/resume')!.params
  assert.equal(initial.model, 'same-model')
  assert.equal(initial.modelProvider, 'uniagent-local')
  assert.equal(initial.config.model_provider, 'uniagent-local')
  assert.ok(launches[0].includes('model_catalog_json="/catalog/local-bonsai.json"'),
    '模型目录必须在进程启动时加载，按 thread 传入不会更新 Codex 模型管理器')
  assert.deepEqual(initial.config['sandbox_workspace_write.writable_roots'], ['/repo/extra'])
  assert.equal(transports[0].requests.find(request => request.method === 'thread/fork')?.params.modelProvider, 'uniagent-local')
  side.shareConnectionWith(runner)
  await side.ensureThreadReady()
  assert.equal(transports.length, 1, '同一目录的主会话和侧边会话继续共享进程')
  revision++
  runner.updateConfig(config)
  await runner.forkBeforeTurn('before')
  assert.equal(transports.length, 2, '实际启动参数快照变化必须重建进程，不能重算旧配置掩盖变化')
  assert.equal(transports[0].disposed, false, '主会话更新目录不能结束仍被侧边会话使用的进程')
  await runner.applyProviderConfig({ ...config, model: codexModelKey('same-model', third), modelSource: third })
  await runner.forkBeforeTurn('before')
  assert.equal(transports[2].requests.find(request => request.method === 'thread/fork')?.params.modelProvider, 'uniagent-kimi', '跨 Provider 必须使用官方 fork')
  await runner.applyProviderConfig({ ...config, model: 'same-model', modelSource: { kind: 'native' } })
  await runner.forkBeforeTurn('before')
  const official = transports[3].requests.find(request => request.method === 'thread/fork')!.params
  assert.equal(official.modelProvider, 'user-native-provider', '恢复官方会话采用原始配置，不继承旧第三方线程 provider')
  assert.equal(official.model, 'same-model')
  assert.ok(!launches[3].some(arg => arg.includes('model_provider=')), '官方启动不追加来源覆盖')
  assert.deepEqual(launches[2], ['app-server', '-c', 'model_provider="uniagent-kimi"', '-c', 'source_revision=1', '-c', 'model_catalog_json="/catalog/third-party-kimi.json"', '-c', 'thread_unload_delay_secs=0'])
  assert.deepEqual(launches[3], ['app-server', '-c', 'thread_unload_delay_secs=0'], '原生来源继续使用用户原始模型目录')
  runner.updateConfig({ ...config, model: 'ferry-gpt-6-1-sol', modelSource: { kind: 'native' } })
  await runner.forkBeforeTurn('before')
  assert.equal(transports.length, 4, '同一网关中的原生与 Ferry 模型切换不重建第三方进程')
  const ferry = transports[3].requests.filter(request => request.method === 'thread/fork').at(-1)!.params
  assert.equal(ferry.model, 'ferry-gpt-6-1-sol')
  assert.equal(ferry.modelProvider, 'user-native-provider')
  for (const args of launches) assert.ok(!args.some(arg => /^mcp_servers\./.test(arg)), 'MCP 配置继续按 Thread 隔离')
} finally {
  side.dispose()
  runner.dispose()
  configureCodexAppServerArgsProvider()
}

for (const resumed of [false, true]) {
  for (const outcome of ['success', 'nested-success', 'wrong-model', 'wrong-provider', 'missing-model', 'missing-provider', 'rejected', 'network'] as const) {
    const transport = new class extends Transport {
      override async request<T>(method: string, params: any): Promise<T> {
        const result: any = await super.request(method, params)
        if (method === 'thread/start' || method === 'thread/resume') {
          if (outcome === 'nested-success') {
            result.thread.model = result.model
            result.thread.modelProvider = result.modelProvider
            delete result.model; delete result.modelProvider
          }
          if (outcome === 'wrong-model') result.model = 'gpt-other'
          if (outcome === 'wrong-provider') result.modelProvider = 'another-provider'
          if (outcome === 'missing-model') delete result.model
          if (outcome === 'missing-provider') delete result.modelProvider
        }
        if (method === 'turn/start' && outcome === 'rejected') throw new Error('model_not_found: gpt-6.2-sol')
        if (method === 'turn/start' && outcome === 'network') throw new Error('network timeout')
        return result as T
      }
    }()
    const config: SessionConfig = { agentId: 'codex', model: 'gpt-6.2-sol', effort: 'xhigh', modelSource: { kind: 'native' }, permissionMode: 'read-only', workdir: '/repo' }
    const runner = new AppServerRunner(`unlisted-${resumed}-${outcome}`, { n: 0 }, agent, config,
      resumed ? 'existing-thread' : undefined, undefined, () => transport)
    const events: Array<{ type: string; payload?: any }> = []
    const finished: Array<{ failed?: boolean }> = []
    runner.on('event', event => events.push(event))
    runner.on('done', done => finished.push(done))
    try {
      await runner.startTurn('继续原模型任务')
      const connection = transport.requests.find(request => request.method === (resumed ? 'thread/resume' : 'thread/start'))!
      assert.equal(connection.params.model, 'gpt-6.2-sol')
      assert.equal(connection.params.modelProvider, 'user-native-provider')
      const turns = transport.requests.filter(request => request.method === 'turn/start')
      if (['wrong-model', 'wrong-provider', 'missing-model', 'missing-provider'].includes(outcome)) {
        assert.equal(turns.length, 0, 'a mismatched or unconfirmed model must not receive the user prompt')
        assert.match(events.find(event => event.type === 'error')?.payload?.message || '', /Codex 未应用所选模型或来源/)
      } else {
        assert.equal(turns.length, 1)
        assert.equal(turns[0].params.model, 'gpt-6.2-sol')
        assert.equal(turns[0].params.effort, 'xhigh')
        if (outcome === 'success' || outcome === 'nested-success') {
          assert.equal(finished.length, 0, 'accepting a turn is not successful completion')
          transport.emit('notification', 'turn/completed', { threadId: runner.nativeThreadId(), turn: { id: 'turn', status: 'completed' } })
        } else {
          assert.match(events.find(event => event.type === 'error')?.payload?.message || '',
            outcome === 'rejected' ? /model_not_found: gpt-6.2-sol/ : /network timeout/)
        }
      }
      assert.equal(finished.length, 1)
      assert.equal(finished[0].failed, outcome === 'success' || outcome === 'nested-success' ? undefined : true)
      assert.equal(config.model, 'gpt-6.2-sol', 'runtime failures preserve the requested model')
      assert.equal(config.effort, 'xhigh')
    } finally { runner.dispose() }
  }
}
console.log('codex session source: resume/fork isolation and runtime snapshots passed')
