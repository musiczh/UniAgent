import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import TOML from '@iarna/toml'
import { AppServerRunner, configureCodexAppServerArgsProvider } from '../src/main/appServerAdapter'
import type { AppServerRpc } from '../src/main/appServerTransport'
import { Orchestrator } from '../src/main/orchestrator'
import { SessionStore } from '../src/main/sessionStore'
import { codexModelKey, codexProviderChanged, codexSessionProvider } from '../src/shared/codexModelIdentity'
import type { AgentDef, Session, SessionConfig, UAEvent } from '../src/shared/types'

const native: SessionConfig = { agentId: 'codex', model: 'gpt-6.1-sol', modelSource: { kind: 'native' }, permissionMode: 'read-only', workdir: tmpdir() }
const openAiSse = 'uniagent-openai-sse'
const kimi: SessionConfig = { ...native, model: codexModelKey('k3-256k', { kind: 'third-party', sourceId: 'kimi' }), modelSource: { kind: 'third-party', sourceId: 'kimi' } }
const deepseek: SessionConfig = { ...native, model: codexModelKey('deepseek-flash', { kind: 'third-party', sourceId: 'deepseek' }), modelSource: { kind: 'third-party', sourceId: 'deepseek' } }
const agent: AgentDef = {
  id: 'codex', name: 'Codex', adapter: 'codex', bin: '/usr/bin/true', builtin: true, icon: '', models: [
    { id: kimi.model!, label: 'k3-256k', efforts: ['high'], contextWindow: 262144 },
    { id: deepseek.model!, label: 'DeepSeek Flash', efforts: ['high'], contextWindow: 1048576 },
    { id: 'gpt-small', label: 'GPT Small', efforts: ['high'], contextWindow: 200000 },
    { id: codexModelKey('k3', kimi.modelSource!), label: 'k3', efforts: ['high'], contextWindow: 1048576 }
  ],
  capabilities: { modelSelect: true, reasoningEffort: false, streaming: true, permissionModes: [{ id: 'read-only', label: '只读', hint: '' }] }
}

assert.equal(codexProviderChanged(native, { ...native, model: 'gpt-other', modelSource: undefined }), false)
assert.equal(codexProviderChanged(native, kimi), true)
assert.equal(codexProviderChanged(kimi, { ...kimi, model: 'k3', modelSource: kimi.modelSource }), false)
assert.equal(codexProviderChanged(kimi, { ...kimi, modelSource: { kind: 'third-party', sourceId: 'deepseek' } }), true)
assert.equal(codexProviderChanged(native, { ...kimi, modelSource: undefined }), true, 'encoded selector carries provider identity')

class Transport extends EventEmitter implements AppServerRpc {
  requests: Array<{ method: string; params: any }> = []
  compactStarted!: () => void
  resumeUsage?: any
  historyPath?: string
  configOverrides: Record<string, unknown> = {}
  mcpPages: any[] = [{ data: [] }]
  async start(): Promise<void> {}
  notify(): void {}
  respond(): void {}
  interrupt(): void {}
  async dispose(): Promise<void> {}
  async request<T>(method: string, params: any): Promise<T> {
    this.requests.push({ method, params })
    if (method === 'config/read') return { config: { model_provider: 'openai', ...this.configOverrides } } as T
    if (method === 'mcpServerStatus/list') return this.mcpPages.shift() as T
    if (method === 'thread/resume') {
      if (this.resumeUsage) this.emit('notification', 'thread/tokenUsage/updated', { threadId: params.threadId, tokenUsage: this.resumeUsage })
      return { thread: { id: params.threadId }, model: params.model, modelProvider: params.modelProvider } as T
    }
    if (method === 'thread/goal/get') return { goal: null } as T
    if (method === 'thread/fork') return { thread: { id: `${params.threadId}-provider`, model: params.model, modelProvider: params.modelProvider } } as T
    if (method === 'turn/start') return { turn: { id: 'native-next-turn' } } as T
    if (method === 'thread/read') return { thread: { id: params.threadId, path: this.historyPath } } as T
    if (method === 'thread/compact/start') {
      this.emit('notification', 'turn/started', { threadId: params.threadId, turn: { id: 'compact-turn' } })
      this.emit('notification', 'item/started', { threadId: params.threadId, turnId: 'compact-turn', item: { id: 'compact-item', type: 'contextCompaction' } })
      this.compactStarted()
    }
    return {} as T
  }
}

configureCodexAppServerArgsProvider(config => config.modelSource?.kind === 'third-party'
  ? ['-c', `model_provider=${JSON.stringify(codexSessionProvider(config.modelSource))}`] : [])

const inputIdRejection = { codexErrorInfo: 'other', message: JSON.stringify({ status: 400, type: 'error', error: {
  code: 'unsupported_parameter', param: 'input', message: 'This request does not support user-supplied input item IDs.'
} }) }
for (const scenario of ['retry', 'success', 'after-output', 'after-tool', 'after-reasoning', 'after-approval', 'other-error', 'third-party'] as const) {
  const wire = new class extends Transport {
    override async request<T>(method: string, params: any): Promise<T> {
      if (method !== 'turn/start') return super.request(method, params)
      this.requests.push({ method, params })
      return { turn: { id: 'turn-' + this.requests.filter(row => row.method === method).length } } as T
    }
  }()
  const runner = new AppServerRunner('input-id-' + scenario, { n: 0 }, agent, scenario === 'third-party' ? kimi : native, 'original-thread', undefined, () => wire)
  runner.enableCodexInputIdRecovery()
  const rebound: string[] = [], finished: Array<{ failed?: boolean }> = []
  runner.on('nativeThreadRebound', id => rebound.push(id))
  runner.on('done', done => finished.push(done))
  const notify = (method: string, extra: object) => wire.emit('notification', method, { threadId: runner.nativeThreadId(), turnId: 'turn-1', ...extra })
  try {
    await runner.startTurn('原问题', [{ kind: 'image', name: 'fixture.png', path: '/fixture.png' }])
    if (scenario === 'after-output') notify('item/agentMessage/delta', { itemId: 'message', delta: '可见输出' })
    if (scenario === 'after-tool') notify('item/started', { item: { type: 'commandExecution', id: 'call', command: 'true' } })
    if (scenario === 'after-reasoning') notify('item/reasoning/textDelta', { itemId: 'reasoning', delta: '开始分析' })
    if (scenario === 'after-approval') wire.emit('serverRequest', { id: 10, method: 'item/tool/requestUserInput', params: { threadId: runner.nativeThreadId(), questions: [] } })
    const error = scenario === 'other-error' ? { message: 'invalid input value' } : inputIdRejection
    notify('error', { error })
    notify('turn/completed', { turn: { id: 'turn-1', status: 'failed', error } })
    for (let i = 0; i < 80 && !finished.length && wire.requests.filter(row => row.method === 'turn/start').length < 2; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    const forks = wire.requests.filter(row => row.method === 'thread/fork')
    const turns = wire.requests.filter(row => row.method === 'turn/start')
    const recovered = scenario === 'retry' || scenario === 'success'
    assert.equal(turns.length, recovered ? 2 : 1, scenario)
    assert.equal(forks.length, recovered ? 1 : 0, scenario)
    if (recovered) {
      assert.equal(forks[0].params.threadId, 'original-thread')
      assert.equal(forks[0].params.modelProvider, openAiSse)
      assert.equal(forks[0].params.config[`model_providers.${openAiSse}.supports_websockets`], false)
      assert.deepEqual(rebound, ['original-thread-provider'])
      assert.deepEqual(turns[1].params.input, [], 'reuse the input and attachment already saved in native history')
      if (scenario === 'success') {
        notify('turn/completed', { turn: { id: 'turn-2', status: 'completed' } })
      } else {
        notify('error', { turnId: 'turn-2', error: inputIdRejection })
        notify('turn/completed', { turn: { id: 'turn-2', status: 'failed', error: inputIdRejection } })
      }
      assert.equal(wire.requests.filter(row => row.method === 'thread/fork').length, 1)
    }
    assert.equal(finished.length, 1)
    assert.equal(finished[0].failed, scenario === 'success' ? undefined : true)
    if (scenario === 'success') {
      await runner.startTurn('接下来继续')
      const next = wire.requests.filter(row => row.method === 'turn/start').at(-1)!
      assert.equal(next.params.threadId, 'original-thread-provider')
      assert.equal(next.params.input[0].text, '接下来继续')
      assert.equal(wire.requests.filter(row => row.method === 'thread/fork').length, 1)
    }
  } finally { runner.dispose() }
}

for (const failure of ['persist', 'cancel'] as const) {
  let finishFork!: () => void
  const wire = new class extends Transport {
    override async request<T>(method: string, params: any): Promise<T> {
      if (method === 'thread/fork') await new Promise<void>(resolve => { finishFork = resolve })
      return super.request(method, params)
    }
  }()
  const runner = new AppServerRunner('recover-' + failure, { n: 0 }, agent, native, 'original-thread', undefined, () => wire)
  runner.enableCodexInputIdRecovery()
  const finished: any[] = []
  runner.on('done', done => finished.push(done))
  if (failure === 'persist') runner.on('nativeThreadRebound', () => { throw Error('fixture persistence failed') })
  await runner.startTurn('原问题')
  wire.emit('notification', 'turn/completed', { threadId: 'original-thread', turn: { id: 'native-next-turn', status: 'failed', error: inputIdRejection } })
  assert.ok(finishFork)
  if (failure === 'cancel') runner.interrupt()
  finishFork()
  for (let i = 0; i < 80 && !finished.length; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(wire.requests.filter(row => row.method === 'turn/start').length, 1)
  assert.equal(finished.length, 1)
  assert.equal(finished[0].interrupted, failure === 'cancel')
  assert.equal(runner.nativeThreadId(), failure === 'persist' ? 'original-thread' : 'original-thread-provider')
  runner.dispose()
}

{
  const wire = new class extends Transport {
    override async request<T>(method: string, params: any): Promise<T> {
      if (method === 'thread/resume' && params.modelProvider !== openAiSse) {
        const message = `This chat uses model provider “${openAiSse}”, which is no longer configured. Restore this provider’s configuration to continue.`
        throw Object.assign(new Error(message), { code: -32600, data: { type: 'modelProviderNotConfigured', modelProvider: openAiSse } })
      }
      return super.request(method, params)
    }
  }()
  const runner = new AppServerRunner('reopen-sse', { n: 0 }, agent, native, 'recovered-thread', undefined, () => wire)
  runner.enableCodexInputIdRecovery()
  try {
    await runner.ensureThreadReady()
    assert.equal(runner.nativeThreadId(), 'recovered-thread')
    const resume = wire.requests.filter(row => row.method === 'thread/resume').at(-1)!
    assert.equal(resume.params.modelProvider, openAiSse)
    assert.equal(resume.params.config[`model_providers.${openAiSse}.supports_websockets`], false)
    assert.ok(!wire.requests.some(row => row.method === 'thread/fork'), 'restore the actual recovered thread after restart')
  } finally { runner.dispose() }
}

for (const data of [
  { type: 'modelProviderNotConfigured', modelProvider: 'another-provider' },
  { type: 'modelProviderPolicyConflict', modelProvider: openAiSse, requiredModelProvider: 'required-provider' },
  undefined
]) {
  const wire = new class extends Transport {
    override async request<T>(method: string, params: any): Promise<T> {
      if (method === 'thread/resume') {
        this.requests.push({ method, params })
        throw Object.assign(new Error('provider unavailable'), { code: -32600, data })
      }
      return super.request(method, params)
    }
  }()
  const runner = new AppServerRunner('unrelated-provider-error', { n: 0 }, agent, native, 'original-thread', undefined, () => wire)
  runner.enableCodexInputIdRecovery()
  try {
    await assert.rejects(runner.ensureThreadReady(), /provider unavailable/)
    assert.equal(wire.requests.filter(row => row.method === 'thread/resume').length, 1)
    assert.equal(runner.nativeThreadId(), 'original-thread')
  } finally { runner.dispose() }
}

async function exportCompactionCase(failed: boolean): Promise<void> {
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  const wire = new Transport(); wire.compactStarted = started
  const runner = new AppServerRunner('export-native', { n: 0 }, agent, native, 'source-copy', undefined, () => wire)
  try {
    let settled = false
    const operation = runner.compactForExport().finally(() => { settled = true })
    const result = failed ? assert.rejects(operation) : operation
    await ready
    const resume = wire.requests.find(request => request.method === 'thread/resume')!.params
    assert.equal(resume.modelProvider, 'openai', 'export uses source provider without portable/provider-switch overrides')
    assert.equal(resume.config['model_providers.uniagent-portable-openai.capabilities.remote_compaction'], undefined)
    wire.emit('notification', 'item/completed', { threadId: 'source-copy', turnId: 'compact-turn', item: { id: 'compact-item', type: 'contextCompaction' } })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(settled, false, 'item completion is insufficient without native turn terminal state')
    wire.emit('notification', 'turn/completed', { threadId: 'source-copy', turn: { id: 'compact-turn', status: failed ? 'failed' : 'completed' } })
    await result
  } finally { runner.dispose() }
}
await exportCompactionCase(false)
await exportCompactionCase(true)
const budgetCatalog = join(await mkdtemp(join(tmpdir(), 'fork-model-budget-')), 'catalog.json')
await writeFile(budgetCatalog, JSON.stringify({ models: [{ slug: native.model, context_window: 500000, supports_search_tool: false }] }))
for (const adapter of ['codex', 'traex'] as const) {
  const wire = new Transport()
  wire.configOverrides = { model_context_window: 200000, model_catalog_json: budgetCatalog }
  wire.mcpPages = [{ data: [{ tools: { first: { description: 'read' } } }], nextCursor: 'page2' }, { data: [{ tools: { second: { description: 'write' } } }] }]
  const runner = new AppServerRunner('fork-capacity', { n: 0 }, { ...agent, id: adapter, adapter }, { ...native, agentId: adapter }, 'target-copy', undefined, () => wire)
  try {
    const capacity = await runner.validateForkContext(10000, 500000)
    assert.equal(capacity.window, 200000, 'native runtime limits override larger model declarations')
    assert.equal(wire.requests.filter(row => row.method === 'mcpServerStatus/list').length, 2)
    assert.ok(!wire.requests.some(row => row.method === 'turn/start' || row.method === 'thread/compact/start'), 'validation does not generate a model turn or replay business work')
    wire.mcpPages = [{ data: [{ tools: { oversized: { description: 'x'.repeat(380000) } } }] }]
    await assert.rejects(runner.validateForkContext(10000, 500000), /超过/)
    wire.mcpPages = [{}]
    await assert.rejects(runner.validateForkContext(10000, 500000), /工具容量暂无法确认/)
    await writeFile(budgetCatalog, JSON.stringify({ models: [{ slug: native.model, context_window: 500000, supports_search_tool: true }] }))
    wire.mcpPages = [{ data: [{ tools: { deferred: { name: 'deferred', description: 'x'.repeat(380000), outputSchema: { description: 'output'.repeat(100000) } } } }] }]
    assert.equal((await runner.validateForkContext(10000, 500000)).overheadTokens, 50000, 'deferred schemas and output definitions are not eagerly injected input')
    await writeFile(budgetCatalog, JSON.stringify({ models: [{ slug: native.model, context_window: 500000, supports_search_tool: false }] }))
  } finally { runner.dispose() }
}
async function adapterCase(mode: 'success' | 'failed' | 'disconnect' | 'missing' | 'too-large' | 'item-then-failed', compactModel = native): Promise<void> {
  let started!: () => void
  const startedPromise = new Promise<void>(resolve => { started = resolve })
  const transports: Transport[] = []
  const runner = new AppServerRunner(`switch-${mode}`, { n: 0 }, agent, native, 'existing-thread', undefined, () => {
    const transport = new Transport()
    transport.compactStarted = started
    transports.push(transport)
    return transport
  })
  const events: any[] = []
  runner.on('event', event => events.push(event))
  try {
    assert.equal(await runner.getContextTokens(), undefined, '没有最近一次用量时不能假定上下文为空')
    let settled = false
    const operation = runner.compactForProviderSwitch(200000, compactModel).finally(() => { settled = true })
    const rejection = mode === 'success' ? undefined : assert.rejects(operation)
    await startedPromise
    const wire = transports.at(-1)!
    const resume = wire.requests.find(request => ['thread/resume', 'thread/fork'].includes(request.method))!.params
    const sourceProvider = compactModel === native ? 'openai' : 'uniagent-portable-openai'
    assert.equal(resume.model, native.model, '容量压缩必须由源模型执行')
    assert.equal(resume.modelProvider, sourceProvider, '跨 provider 压缩使用源 provider 的可读文本检查点')
    assert.equal(resume.config[`model_providers.${sourceProvider}.capabilities.remote_compaction`],
      compactModel === native ? undefined : 'unsupported', '跨 provider 使用 portable 文本压缩，不把源 provider 的加密摘要直接交给目标')
    const notify = (method: string, extra: any): void => { wire.emit('notification', method, { threadId: runner.nativeThreadId(), turnId: 'compact-turn', ...extra }) }
    if (mode === 'disconnect') {
      wire.emit('disconnect', 'connection lost')
    } else if (mode === 'failed') {
      notify('turn/completed', { turn: { id: 'compact-turn', status: 'failed', error: { message: 'usage limit' } } })
    } else if (mode === 'item-then-failed') {
      notify('item/completed', { item: { id: 'compact-item', type: 'contextCompaction' } })
      notify('turn/completed', { turn: { id: 'compact-turn', status: 'failed' } })
    } else if (mode === 'missing') {
      notify('turn/completed', { turn: { id: 'compact-turn', status: 'completed' } })
    } else {
      notify('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 0, totalTokens: mode === 'too-large' ? 300000 : 4000 }, total: {} } })
      notify('item/completed', { item: { id: 'compact-item', type: 'contextCompaction' } })
      await Promise.resolve()
      assert.equal(settled, false, 'item success alone cannot commit a provider switch')
      notify('turn/completed', { turn: { id: 'compact-turn', status: 'completed' } })
    }
    if (rejection) {
      await rejection
      if (compactModel !== native) {
        await runner.ensureThreadReady()
        const restored = transports.at(-1)!.requests.find(request => request.method === 'thread/resume')!.params
        assert.equal(restored.model, native.model, '源模型压缩失败后恢复原模型连接')
        assert.equal(restored.modelProvider, 'openai')
      }
    } else {
      await operation
      if (compactModel !== native) {
        const final = transports.at(-1)!.requests.filter(request => ['thread/resume', 'thread/fork'].includes(request.method)).at(-1)!.params
        assert.equal(final.model, 'k3-256k', '压缩成功后应用目标模型')
        assert.equal(final.modelProvider, 'uniagent-kimi')
      }
      await runner.applyProviderConfig(kimi, 262144)
      assert.equal(transports.at(-1)!.requests.find(request => ['thread/resume', 'thread/fork'].includes(request.method))!.params.modelProvider, 'uniagent-kimi')
      const occupancy = events.filter(event => event.payload?.kind === 'context').at(-1)!.payload.usage
      assert.equal(occupancy.contextWindow, 262144, '切换完成即发布目标窗口，不能等首条消息才更新')
      assert.equal(occupancy.contextTokens, 4000, '发布压缩后的占用，而非旧累计账单')
    }
    const compactions = events.filter(event => event.type === 'context_compaction')
    assert.ok(compactions.every(event => event.payload.reason === (compactModel === native ? undefined : 'provider-switch')),
      '只有跨 provider 切换主动压缩携带输入框提示来源，正常压缩及同来源压缩不能冒用')
    assert.equal(compactions.at(-1).state, ['success', 'too-large', 'item-then-failed'].includes(mode) ? 'success' : 'failed')
    const count = compactions.length
    ;(runner as any).onNotification('item/started', { threadId: 'existing-thread', turnId: 'compact-turn', item: { id: 'compact-item', type: 'contextCompaction' } })
    assert.equal(events.filter(event => event.type === 'context_compaction').length, count, 'late starts cannot revive a finished compaction')
  } finally { runner.dispose() }
}

async function contextUsageCase(): Promise<void> {
  const wire = new Transport()
  wire.resumeUsage = { last: { inputTokens: 20000, totalTokens: 30000 }, total: { totalTokens: 900000 } }
  const runner = new AppServerRunner('switch-usage', { n: 0 }, agent, native, 'existing-thread', undefined, () => wire)
  try {
    assert.equal(await runner.getContextTokens(), 30000, '恢复线程后读取最近一次用量，包含尚未计入下次输入的回复')
    const cases: Array<[any, number | undefined]> = [
      [{ last: { inputTokens: 0, totalTokens: 4000 } }, 4000],
      [{ last: { input_tokens: 20000, total_tokens: 30000 } }, 30000],
      [{ last: { inputTokens: 20000 } }, 20000],
      [{ last: { inputTokens: 0, totalTokens: 0 } }, 0],
      [{ last: { totalTokens: 0 }, total: { totalTokens: 262144, inputTokens: 0, outputTokens: 0 }, modelContextWindow: 262144 }, 262144],
      [{ total: { totalTokens: 900000 } }, undefined],
      [{ last: {} }, undefined],
      [{ last: { totalTokens: NaN } }, undefined],
      [{ last: { totalTokens: Infinity } }, undefined],
      [{ last: { totalTokens: -1 } }, undefined],
      [{ last: { totalTokens: '4000' } }, undefined]
    ]
    for (const [tokenUsage, expected] of cases) {
      wire.emit('notification', 'thread/tokenUsage/updated', { threadId: 'existing-thread', tokenUsage })
      assert.equal(await runner.getContextTokens(), expected)
    }
    assert.equal(wire.requests.filter(request => request.method === 'thread/resume').length, 1, '已连接线程无需重复恢复')
  } finally { runner.dispose() }
}

async function targetContextCase(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'uniagent-target-context-'))
  const wire = new Transport()
  wire.historyPath = join(root, 'rollout.jsonl')
  wire.resumeUsage = { last: { inputTokens: 97009, totalTokens: 97616 }, total: { totalTokens: 2331752 } }
  const runner = new AppServerRunner('target-context', { n: 0 }, agent, native, 'existing-thread', undefined, () => wire)
  const line = (type: string, payload: any): string => JSON.stringify({ type, payload }) + '\n'
  const image = { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + 'a'.repeat(595534) }] }
  const summary = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'summary' }] }
  try {
    await writeFile(wire.historyPath, line('session_meta', { base_instructions: { text: 'system' } }) + line('response_item', image))
    const budget = (await runner.getContextTokens(kimi))!
    assert.ok(budget > 262144, '跨来源的旧用量低于目标窗口，也必须把大图等原生历史纳入切换前预算')
    assert.ok(budget < 1048576, '更大的目标能容纳预算时仍可直接切换，不因包含图片就无条件压缩')
    assert.equal(await runner.getContextTokens({ ...native, model: 'gpt-small' }), 97616, '同来源沿用可比较的原生 token 用量')
    await writeFile(wire.historyPath, line('response_item', image) + line('compacted', { replacement_history: [summary] }))
    assert.equal(await runner.getContextTokens(kimi), 97616, '压缩后不再累计已被替换的旧图片历史，也不使用累计账单 2331752')
    await writeFile(wire.historyPath, line('response_item', image) + line('compacted', {}))
    assert.equal(await runner.getContextTokens(kimi), undefined, '无法重建的压缩历史不能按旧模型用量判定足够')
    await writeFile(wire.historyPath, 'broken json\n')
    assert.equal(await runner.getContextTokens(kimi), undefined, '损坏的原生历史不能误判为零上下文')
    await writeFile(wire.historyPath, line('response_item', image) + line('compacted', { replacement_history: [summary] }) + line('event_msg', { type: 'thread_rolled_back', num_turns: 1 }))
    assert.equal(await runner.getContextTokens(kimi), undefined, '跨压缩边界回退后无法重建时不能低估有效历史')
    wire.historyPath = undefined
    assert.equal(await runner.getContextTokens(kimi), undefined, '未提供原生历史时不能把旧模型用量当作目标预算')
  } finally { runner.dispose(); await rm(root, { recursive: true, force: true }) }
}

async function encryptedCompactionCase(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'uniagent-encrypted-switch-'))
  const file = join(root, 'rollout.jsonl')
  const providers: string[] = []
  let sequence = 0
  class CompactTransport extends Transport {
    async request<T>(method: string, params: any): Promise<T> {
      if (method !== 'thread/compact/start') return super.request(method, params)
      providers.push(this.requests.findLast(request => ['thread/resume', 'thread/fork'].includes(request.method))!.params.modelProvider)
      const turnId = `compact-${++sequence}`
      const item = { id: `${turnId}-item`, type: 'contextCompaction' }
      this.emit('notification', 'turn/started', { threadId: params.threadId, turn: { id: turnId } })
      this.emit('notification', 'item/started', { threadId: params.threadId, turnId, item })
      await writeFile(file, JSON.stringify({ type: 'compacted', payload: { replacement_history: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'portable summary' }] }
      ] } }) + '\n')
      this.emit('notification', 'thread/tokenUsage/updated', { threadId: params.threadId, tokenUsage: { last: { inputTokens: 0, totalTokens: 4000 }, total: {} } })
      this.emit('notification', 'item/completed', { threadId: params.threadId, turnId, item })
      this.emit('notification', 'turn/completed', { threadId: params.threadId, turn: { id: turnId, status: 'completed' } })
      return {} as T
    }
  }
  const runner = new AppServerRunner('encrypted-switch', { n: 0 }, agent, native, 'existing-thread', undefined, () => {
    const wire = new CompactTransport()
    wire.historyPath = file
    return wire
  })
  try {
    await writeFile(file, JSON.stringify({ type: 'compacted', payload: { replacement_history: [
      { type: 'compaction', encrypted_content: 'provider-bound-summary' }
    ] } }) + '\n')
    assert.equal(await runner.getContextTokens(kimi), undefined, '加密摘要不能只按字节小于窗口就交给另一个来源')
    await runner.compactForProviderSwitch(262144, kimi)
    assert.deepEqual(providers, ['uniagent-portable-openai'], '由源模型把加密摘要转换为可读文本，目标模型不再承担首次压缩')
    assert.equal(await runner.getContextTokens(kimi), 4000, '可读文本检查点替换加密摘要后可以确认目标容量')
  } finally { runner.dispose(); await rm(root, { recursive: true, force: true }) }
}

async function overflowRecoveryCase(mode: 'success' | 'exhausted' | 'other' | 'interrupted' | 'compact-failed' | 'cancel-recovery' | 'completion-only' | 'remote-compact' | 'binding-failed', config = kimi, side = false): Promise<void> {
  let retryStarted!: () => void
  const retry = new Promise<void>(resolve => { retryStarted = resolve })
  class TurnTransport extends Transport {
    async request<T>(method: string, params: any): Promise<T> {
      if (method === 'thread/compact/start') {
        this.requests.push({ method, params })
        if (mode === 'compact-failed') throw new Error('compact quota exhausted')
        queueMicrotask(() => {
          const common = { threadId: params.threadId, turnId: 'compact-turn' }
          this.emit('notification', 'turn/started', { ...common, turn: { id: 'compact-turn' } })
          if (mode === 'cancel-recovery') runner.interrupt()
          this.emit('notification', 'item/started', { ...common, item: { id: 'compact-item', type: 'contextCompaction' } })
          this.emit('notification', 'thread/tokenUsage/updated', { ...common, tokenUsage: { last: { inputTokens: 0, totalTokens: 4000 } } })
          this.emit('notification', 'item/completed', { ...common, item: { id: 'compact-item', type: 'contextCompaction' } })
          this.emit('notification', 'turn/completed', { ...common, turn: { id: 'compact-turn', status: mode === 'cancel-recovery' ? 'interrupted' : 'completed' } })
        })
        return {} as T
      }
      if (method !== 'turn/start') return super.request(method, params)
      this.requests.push({ method, params })
      if (this.requests.filter(item => item.method === method).length === 2) retryStarted()
      return { turn: { id: `turn-${this.requests.filter(item => item.method === method).length}` } } as T
    }
  }
  const wire = new TurnTransport()
  const runner = new AppServerRunner('switch-overflow', { n: 0 }, agent, config, 'existing-thread', undefined, () => wire)
  const parent = side ? new AppServerRunner('switch-overflow', { n: 0 }, agent, native, 'parent-thread', undefined, () => wire) : undefined
  if (parent) runner.setForkPreparation(async () => { throw new Error('existing side must not fork again') }, parent)
  const events: any[] = [], done: any[] = []
  let ended!: () => void
  const terminal = new Promise<void>(resolve => { ended = resolve })
  runner.on('event', event => events.push(event))
  runner.on('done', result => { done.push(result); ended() })
  if (mode === 'binding-failed') runner.on('nativeThreadRebound', () => { throw new Error('binding write failed') })
  const error = mode === 'remote-compact'
    ? { message: 'Error running remote compact task: {"error":{"message":"Your input exceeds the context window of this model.","code":"context_length_exceeded"}}', codexErrorInfo: 'other' }
    : { message: mode === 'other' ? 'API key is invalid' : "Codex ran out of room in the model's context window.", codexErrorInfo: mode === 'other' ? 'other' : 'contextWindowExceeded' }
  const notify = (method: string, turnId: string, extra: any): void => { wire.emit('notification', method, { threadId: runner.nativeThreadId(), turnId, ...extra }) }
  try {
    await runner.startTurn('原始问题', [{ kind: 'image', name: 'fixture.png', path: '/fixture.png' }])
    if (mode === 'remote-compact') notify('item/started', 'turn-1', { item: { id: 'failed-auto-compact', type: 'contextCompaction' } })
    if (mode === 'interrupted') runner.interrupt()
    if (mode !== 'completion-only') notify('error', 'turn-1', { error })
    notify('turn/completed', 'turn-1', { turn: { id: 'turn-1', status: mode === 'interrupted' ? 'interrupted' : 'failed', error } })
    const recover = ['success', 'exhausted', 'completion-only', 'remote-compact'].includes(mode)
    const settled = recover ? retry : terminal
    await Promise.race([settled, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(JSON.stringify(events))), 2000)
      settled.finally(() => clearTimeout(timer))
    })])
    await new Promise(resolve => setImmediate(resolve))
    const starts = wire.requests.filter(item => item.method === 'turn/start')
    assert.ok(starts[0].params.input.some((item: any) => item.type === 'localImage' && item.path === '/fixture.png'))
    assert.equal(starts.length, recover ? 2 : 1, '仅明确超限且未中断时自动接续一次')
    if (recover) {
      const provider = config === native ? 'uniagent-portable-openai' : 'uniagent-kimi'
      const compactBinding = wire.requests.find(request => ['thread/resume', 'thread/fork'].includes(request.method) &&
        request.params.config?.[`model_providers.${provider}.capabilities.remote_compaction`] === 'unsupported'),
        binding = wire.requests.findLast(request => ['thread/resume', 'thread/fork'].includes(request.method))!.params
      assert.ok(compactBinding, 'side recovery must also enable local compaction on its own branch')
      assert.equal(compactBinding.params.threadId, 'existing-thread', 'recovery starts from its independent branch')
      assert.equal(binding.modelProvider, config === native ? 'openai' : 'uniagent-kimi', 'automatic retry returns to the normal Provider')
      assert.equal(binding.config?.[`model_providers.${provider}.capabilities.remote_compaction`], undefined, 'local compression override cannot leak into the retried business turn')
      assert.equal(wire.requests.filter(request => request.method === 'thread/fork').length, config === native ? 2 : 0)
      if (config === native) assert.ok(wire.requests.some(request => request.method === 'thread/archive' && request.params.threadId === 'existing-thread-provider'), 'completed temporary compression branch is archived')
      assert.deepEqual(starts[1].params.input, [], '接续原生历史中已保存的输入，不重复提交用户问题和附件')
      assert.equal(done.length, 0, '压缩接续期间不能提前结束逻辑回合或调度下一条消息')
      assert.equal(events.some(event => event.type === 'error'), false, '可恢复的首次超限显示等待提示')
      wire.emit('notification', 'error', { threadId: 'existing-thread', turnId: 'turn-1', error })
      assert.equal(events.some(event => event.type === 'error'), false, '迟到的旧错误不能破坏压缩接续')
      notify('item/started', 'turn-2', { item: { id: 'auto-compact', type: 'contextCompaction' } })
      notify('item/completed', 'turn-2', { item: { id: 'auto-compact', type: 'contextCompaction' } })
      if (mode === 'exhausted') notify('error', 'turn-2', { error })
      notify('turn/completed', 'turn-2', { turn: { id: 'turn-2', status: mode === 'exhausted' ? 'failed' : 'completed', error: mode === 'exhausted' ? error : null } })
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(wire.requests.filter(item => item.method === 'turn/start').length, 2, '第二次超限不再重试')
    }
    assert.equal(done.length, 1)
    const branchIds = new Set(['existing-thread', ...wire.requests.filter(request => request.method === 'thread/fork').map(request => `${request.params.threadId}-provider`)])
    assert.ok(wire.requests.filter(request => ['turn/start', 'thread/compact/start', 'turn/interrupt'].includes(request.method))
      .every(request => branchIds.has(request.params.threadId)), '恢复操作只能作用于当前分支及它的 fork，不能压缩或中断主会话')
    assert.equal(runner.nativeThreadId(), config === native && recover ? 'existing-thread-provider-provider' : 'existing-thread', 'failure or interruption retains the original binding')
    assert.ok(events.filter(event => event.type === 'context_compaction').every(event => event.payload.reason === undefined),
      '运行中超限恢复及 Codex 自发压缩都不能显示跨 provider 切换输入框提示')
    assert.equal(!!done[0].failed, ['exhausted', 'other', 'compact-failed', 'binding-failed'].includes(mode))
    if (mode === 'cancel-recovery') assert.equal(done[0].interrupted, true)
  } finally { runner.dispose(); parent?.dispose() }
}

async function orchestratorCase({ fail = false, applyFails = false, persistFails = false, previous = native, target = kimi, contextTokens, compact = true, afterCompact = 4000 }: {
  fail?: boolean; applyFails?: boolean; persistFails?: boolean; previous?: SessionConfig; target?: SessionConfig; contextTokens?: number; compact?: boolean; afterCompact?: number
} = {}): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'uniagent-provider-switch-'))
  const store = new SessionStore(join(root, 'sessions.json'))
  const session: Session = { id: 'session', title: 'session', config: previous, nativeSessionId: 'existing-thread', status: 'idle', createdAt: Date.now(), origin: 'created', readOnly: false }
  store.save([session])
  const orchestrator = new Orchestrator(() => agent, store, join(root, 'artifacts'), join(root, 'logs'))
  orchestrator.loadPersisted()
  const current = orchestrator.getSessionById('session')!
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const calls: string[] = []
  let didCompact = false
  let boundNativeId = 'existing-thread'
  const fake = {
    getContextTokens: async (config: SessionConfig): Promise<number | undefined> => { assert.equal(config.model, target.model); calls.push('usage'); await gate; return didCompact ? afterCompact : contextTokens },
    compactForProviderSwitch: async (limit: number, config: SessionConfig): Promise<void> => {
      assert.equal(config.model, target.model)
      assert.equal(limit, agent.models.find(model => model.id === target.model)!.contextWindow!,
        '切换容量必须采用目标模型的完整窗口')
      calls.push('compact'); await gate; if (fail) throw new Error('quota exhausted'); didCompact = true
    },
    applyProviderConfig: async (config: SessionConfig): Promise<void> => { calls.push('apply'); assert.equal(config.model, target.model); if (applyFails) throw new Error('provider unavailable'); boundNativeId = 'provider-fork' },
    nativeThreadId: () => boundNativeId,
    restoreProviderConfig: (_config: SessionConfig, id: string): void => { calls.push('restore'); boundNativeId = id }
  }
  ;(orchestrator as any).ensureStreamerForNativeAction = () => fake
  ;(orchestrator as any).assertSessionNotExternallyOccupied = async () => {}
  try {
    for (const status of ['running', 'queued', 'cancelling', 'awaiting-approval'] as const) {
      current.status = status
      await orchestrator.updateSessionConfig('session', target)
      assert.equal(current.config.model, previous.model, '运行及停止过程中不能替换当前模型')
      assert.equal(current.nativeSessionId, 'existing-thread')
      assert.equal(calls.length, 0, '忙碌时不得准备另一厂商的连接或压缩历史')
    }
    current.status = 'idle'
    if (persistFails) store.saveOrThrow = () => { throw new Error('disk write failed') }
    const switching = orchestrator.updateSessionConfig('session', target)
    const limit = agent.models.find(model => model.id === target.model)!.contextWindow!
    const expectedCompact = compact && contextTokens !== undefined && contextTokens > limit
    const tooLarge = expectedCompact && afterCompact > limit
    const unsuccessful = fail || applyFails || tooLarge || persistFails
    const rejected = unsuccessful ? assert.rejects(switching, /quota|provider|上下文|disk/) : undefined
    await Promise.resolve(); await Promise.resolve()
    assert.equal(current.config.model, previous.model)
    await assert.rejects(orchestrator.updateSessionConfig('session', { effort: 'high' }), /原生操作/)
    await assert.rejects(orchestrator.sendMessage('session', 'continue'), /native_action|原生操作/)
    release()
    if (rejected) await rejected
    else await switching
    assert.equal(current.config.model, unsuccessful ? previous.model : target.model)
    assert.equal(current.nativeSessionId, unsuccessful ? 'existing-thread' : 'provider-fork', 'successful provider switch commits the fork; failures retain the original binding')
    assert.deepEqual(calls, ['usage', ...(expectedCompact ? ['compact', ...(fail ? [] : ['usage'])] : []), ...(fail || tooLarge ? [] : ['apply']), ...(unsuccessful ? ['restore'] : [])])
    const events = await orchestrator.getEvents('session')
    assert.equal(events.filter(event => event.type === 'system_notice').some(event => String(event.payload?.text || '').includes('切换')), false,
      '切换过程与结果由卡片承载，不再发纯文本提示')
    const cards = events.filter(event => event.type === 'model_switch')
    assert.ok(cards.length > 0, '切换必须留下进度卡片')
    assert.equal(new Set(cards.map(event => event.payload.id)).size, 1, '一次切换全程共用一个卡片 id')
    const card = cards.at(-1)!
    assert.equal(card.payload.fromModel, previous.model)
    assert.equal(card.payload.toModel, target.model)
    assert.ok(card.payload.fromLabel && card.payload.toLabel, '卡片携带展示用模型名')
    assert.equal(typeof card.payload.startedAt, 'number')
    if (!unsuccessful) {
      assert.equal(card.state, 'success')
      assert.equal(card.payload.compacted, expectedCompact)
      assert.equal(card.payload.step, 'apply')
      assert.equal(typeof card.payload.endedAt, 'number')
    } else {
      assert.equal(card.state, 'failed')
      assert.ok(card.payload.error, '失败卡片必须给出原因')
    }
    assert.equal((orchestrator as any).nativeActionReservations.has('session'), false)
    const persisted = new SessionStore(join(root, 'sessions.json')).load()[0]
    assert.equal(persisted.config.model, unsuccessful ? previous.model : target.model)
    assert.equal(persisted.nativeSessionId, unsuccessful ? 'existing-thread' : 'provider-fork', 'the durable binding must agree with the confirmed config')
  } finally { await rm(root, { recursive: true, force: true }) }
}

async function warningFoldingCase(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'uniagent-switch-fold-'))
  const store = new SessionStore(join(root, 'sessions.json'))
  const session: Session = { id: 'fold', title: 'fold', config: native, nativeSessionId: 'existing-thread', status: 'idle', createdAt: Date.now(), origin: 'created', readOnly: false }
  store.save([session])
  const orchestrator = new Orchestrator(() => agent, store, join(root, 'artifacts'), join(root, 'logs'))
  orchestrator.loadPersisted()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const fake = {
    getContextTokens: async (): Promise<number> => { await gate; return 20000 },
    compactForProviderSwitch: async (): Promise<void> => {},
    applyProviderConfig: async (): Promise<void> => {},
    nativeThreadId: () => 'existing-thread',
    restoreProviderConfig: (): void => {},
    updateConfig: (): void => {}
  }
  ;(orchestrator as any).ensureStreamerForNativeAction = () => fake
  ;(orchestrator as any).assertSessionNotExternallyOccupied = async () => {}
  const warning = (recorded: string, resuming: string): UAEvent => ({
    sessionId: 'fold', seq: 0, ts: Date.now(), type: 'system_notice',
    payload: { kind: 'warning', text: `This session was recorded with model \`${recorded}\` but is resuming with \`${resuming}\`. Consider switching back to \`${recorded}\` as it may affect Codex performance.` }
  })
  const fold = (ev: UAEvent): boolean => (orchestrator as any).foldModelSwitchNotice(orchestrator.getSessionById('fold')!, ev)
  try {
    const switching = orchestrator.updateSessionConfig('fold', kimi)
    await Promise.resolve(); await Promise.resolve()
    assert.equal(fold(warning('gpt-6.1-sol', 'k3-256k')), true, '切换期间的正向不一致警告折叠进卡片')
    assert.equal(fold(warning('k3-256k', 'gpt-6.1-sol')), true, '切换期间的反向不一致警告同样折叠')
    release()
    await switching
    const events = await orchestrator.getEvents('fold')
    assert.equal(events.filter(event => event.type === 'system_notice' && String(event.payload?.text || '').includes('resuming with')).length, 0,
      '折叠后时间线不再留下散落的原始警告')
    const card = events.filter(event => event.type === 'model_switch').at(-1)!
    assert.equal(card.state, 'success')
    assert.equal(card.payload.hints.length, 2, '原始警告收进卡片 hints')
    assert.ok(card.payload.hints.every((text: string) => text.includes('resuming with')))
    assert.equal(fold(warning('gpt-6.1-sol', 'k3-256k')), true, '回合开始前的迟到警告仍按切换产物折叠')
    assert.equal(fold({ sessionId: 'fold', seq: 0, ts: Date.now(), type: 'turn_started', payload: { threadId: 'existing-thread' } }), false)
    assert.equal(fold(warning('gpt-6.1-sol', 'k3-256k')), false, '下一个回合开始后同类警告恢复为普通提示')
  } finally { await rm(root, { recursive: true, force: true }) }
}

async function nativeModelSwitchCase(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'uniagent-native-model-switch-'))
  const store = new SessionStore(join(root, 'sessions.json'))
  const session: Session = { id: 'native-switch', title: 'hi', config: native, nativeSessionId: 'existing-thread', status: 'idle', createdAt: Date.now(), origin: 'created', readOnly: false }
  store.save([session])
  const orchestrator = new Orchestrator(() => agent, store, join(root, 'artifacts'), join(root, 'logs'))
  orchestrator.loadPersisted()
  const applied: SessionConfig[] = []
  ;(orchestrator as any).streamers.set(session.id, { updateConfig: (config: SessionConfig) => { applied.push(config) } })
  ;(orchestrator as any).ensureStreamerForNativeAction = () => { assert.fail('官方 provider 内部模型切换不能进入压缩准备事务') }
  ;(orchestrator as any).assertSessionNotExternallyOccupied = async () => {}
  try {
    for (const model of ['gpt-small', native.model!]) {
      await orchestrator.updateSessionConfig(session.id, { model })
      assert.equal(orchestrator.getSessionById(session.id)!.config.model, model)
      assert.equal(applied.at(-1)?.model, model)
    }
    assert.equal((await orchestrator.getEvents(session.id)).some(event => event.type === 'context_compaction' || event.type === 'model_switch'), false)
    assert.equal(new SessionStore(join(root, 'sessions.json')).load()[0].config.model, native.model)
  } finally { await rm(root, { recursive: true, force: true }) }
}

async function nativeModelNextTurnCase(): Promise<void> {
  const wire = new Transport()
  const runner = new AppServerRunner('native-next-turn', { n: 0 }, agent, native, 'existing-thread', undefined, () => wire)
  try {
    await runner.ensureThreadReady()
    runner.updateConfig({ ...native, model: 'gpt-small' })
    await runner.startTurn('hi')
    const turn = wire.requests.find(request => request.method === 'turn/start')!.params
    assert.equal(turn.model, 'gpt-small', '直接切换后的首条自然对话使用目标模型')
    assert.equal(turn.collaborationMode, undefined, '普通对话不发送覆盖模型的模式配置')
    assert.deepEqual(turn.input, [
      { type: 'text', text: '<uniagent_channel_context>\n当前消息通道：UniAgent App\n</uniagent_channel_context>', text_elements: [] },
      { type: 'text', text: 'hi', text_elements: [] }
    ])
    assert.equal(wire.requests.filter(request => request.method === 'thread/resume').length, 1)
    assert.equal(wire.requests.some(request => request.method === 'thread/compact/start'), false)
  } finally { runner.dispose() }
}

async function providerRoundTripCase(chain: SessionConfig[]): Promise<void> {
  const transports: Transport[] = [], events: UAEvent[] = []
  let turnNumber = 0
  class RoundTripTransport extends Transport {
    async request<T>(method: string, params: any): Promise<T> {
      if (method === 'thread/fork') {
        this.requests.push({ method, params })
        return { thread: { id: `${params.threadId}-fork-${transports.length}`, model: params.model, modelProvider: params.modelProvider } } as T
      }
      if (method === 'thread/resume') {
        assert.equal(params.threadId, 'roundtrip-thread', 'provider changes fork history instead of resuming another provider in place')
      }
      const result = await super.request<T>(method, params)
      return method === 'turn/start' ? { turn: { id: `roundtrip-${++turnNumber}` } } as T : result
    }
  }
  const runner = new AppServerRunner(`roundtrip-${chain.length}`, { n: 0 }, agent, chain[0], 'roundtrip-thread', undefined, () => {
    const wire = new RoundTripTransport()
    transports.push(wire)
    return wire
  })
  runner.on('event', event => events.push(event))
  try {
    let previousThreadId = runner.nativeThreadId()
    for (const [index, config] of chain.entries()) {
      await runner.applyProviderConfig(config)
      const threadId = runner.nativeThreadId()
      assert.equal(threadId === previousThreadId, index === 0, 'cross-provider changes use a new native thread while retaining the host runner')
      const wire = transports.at(-1)!
      const operation = wire.requests.find(request => request.method === (index === 0 ? 'thread/resume' : 'thread/fork'))!.params
      assert.equal(operation.threadId, index === 0 ? threadId : previousThreadId, 'fork references the complete previous history')
      const model = config === native ? native.model : config === kimi ? 'k3-256k' : 'deepseek-flash'
      assert.equal(operation.model, model)
      assert.equal(operation.modelProvider, config === native ? 'openai' : codexSessionProvider(config.modelSource!))
      const done = new Promise<any>(resolve => runner.once('done', resolve))
      await runner.startTurn(`message-${index}`)
      const start = wire.requests.find(request => request.method === 'turn/start')!.params
      assert.equal(start.model, model, '切换后新发送的消息必须使用目标模型')
      assert.deepEqual(start.input, [
        ...(index === 0 ? [{ type: 'text', text: '<uniagent_channel_context>\n当前消息通道：UniAgent App\n</uniagent_channel_context>', text_elements: [] }] : []),
        { type: 'text', text: `message-${index}`, text_elements: [] }
      ], 'the first input carries a separate host channel; provider switches preserve the confirmed same-channel input history')
      const turnId = `roundtrip-${turnNumber}`
      wire.emit('notification', 'item/completed', { threadId, turnId, item: { id: `reply-${index}`, type: 'agentMessage', text: `reply-${index}` } })
      wire.emit('notification', 'turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
      const result = await done
      assert.equal(!!result.failed, false)
      assert.equal(!!result.interrupted, false)
      assert.ok(events.some(event => event.type === 'agent_message' && event.payload.text === `reply-${index}`), '切换后必须完成真实消息事件链，不能只验证配置值')
      const followupDone = new Promise<any>(resolve => runner.once('done', resolve))
      await runner.startTurn(`followup-${index}`)
      const followup = wire.requests.findLast(request => request.method === 'turn/start')!.params
      assert.equal(followup.model, model)
      assert.deepEqual(followup.input, [{ type: 'text', text: `followup-${index}`, text_elements: [] }], 'a confirmed same-channel followup does not repeat host context')
      wire.emit('notification', 'turn/completed', { threadId, turn: { id: `roundtrip-${turnNumber}`, status: 'completed' } })
      assert.equal(!!(await followupDone).failed, false)
      previousThreadId = threadId
    }
    assert.equal(transports.length, chain.length, '每次跨来源都重新连接，切回官方时不得沿用第三方路由')
    assert.ok(transports.every(wire => !wire.requests.some(request => request.method === 'thread/start')), '往返过程中不能新建空白会话')
  } finally { runner.dispose() }
}

async function providerForkFailureCase(mode: 'remote' | 'identity' | 'model' | 'provider' | 'goal'): Promise<void> {
  const wires: Transport[] = [], events: UAEvent[] = []
  class ForkTransport extends Transport {
    async request<T>(method: string, params: any): Promise<T> {
      if (method === 'thread/fork') {
        this.requests.push({ method, params })
        if (mode === 'remote') throw new Error('fork rejected')
        return { thread: { id: mode === 'identity' ? params.threadId : 'new-provider-thread' },
          model: mode === 'model' ? 'wrong-model' : params.model,
          modelProvider: mode === 'provider' ? 'wrong-provider' : params.modelProvider } as T
      }
      if (method === 'thread/goal/get' && params.threadId === 'new-provider-thread' && mode === 'goal') throw new Error('goal check rejected')
      return super.request(method, params)
    }
  }
  const runner = new AppServerRunner('fork-failure', { n: 0 }, agent, deepseek, 'original-thread', undefined, () => {
    const wire = new ForkTransport(); wires.push(wire); return wire
  })
  runner.on('event', event => events.push(event))
  try {
    await runner.ensureThreadReady()
    await assert.rejects(runner.applyProviderConfig(kimi))
    assert.equal(runner.nativeThreadId(), 'original-thread', `${mode}: failed fork must retain the original binding`)
    await runner.ensureThreadReady()
    const restored = wires.at(-1)!.requests.find(row => row.method === 'thread/resume')!.params
    assert.equal(restored.modelProvider, 'uniagent-deepseek')
    assert.equal(restored.model, 'deepseek-flash')
    assert.equal(events.some(event => event.payload?.kind === 'model_provider_fork'), false, 'failed validation cannot announce a completed provider switch')
  } finally { runner.dispose() }
}

async function portableRoundTripCase(mode: 'success' | 'local-fork' | 'return-fork' | 'archive' | 'too-large'): Promise<void> {
  class PortableTransport extends Transport {
    async request<T>(method: string, params: any): Promise<T> {
      if (method === 'thread/fork' && (mode === 'local-fork' && params.modelProvider === 'uniagent-portable-openai' ||
        mode === 'return-fork' && params.modelProvider === 'openai')) throw new Error(mode)
      if (method === 'thread/archive' && mode === 'archive') throw new Error(mode)
      if (method !== 'thread/compact/start') return super.request(method, params)
      this.requests.push({ method, params })
      const common = { threadId: params.threadId, turnId: 'portable-compact' }
      this.emit('notification', 'turn/started', { ...common, turn: { id: common.turnId } })
      this.emit('notification', 'item/started', { ...common, item: { id: 'portable-item', type: 'contextCompaction' } })
      this.emit('notification', 'thread/tokenUsage/updated', { ...common, tokenUsage: { last: { totalTokens: mode === 'too-large' ? 200000 : 4000 } } })
      this.emit('notification', 'item/completed', { ...common, item: { id: 'portable-item', type: 'contextCompaction' } })
      this.emit('notification', 'turn/completed', { ...common, turn: { id: common.turnId, status: 'completed' } })
      return {} as T
    }
  }
  const wires: PortableTransport[] = []
  const spawnedArgs: string[][] = []
  const runner = new AppServerRunner('portable-roundtrip', { n: 0 }, agent, native, 'original-thread', undefined, options => {
    spawnedArgs.push(options.args)
    const wire = new PortableTransport(); wires.push(wire); return wire
  })
  try {
    const compact = (runner as any).runCompaction(true, 200000)
    if (mode === 'success') {
      await compact
      assert.equal(runner.nativeThreadId(), 'original-thread-provider-provider')
      const operations = wires.flatMap(wire => wire.requests)
      assert.deepEqual(operations.filter(request => request.method === 'thread/fork').map(request => request.params.modelProvider),
        ['uniagent-portable-openai', 'openai'])
      assert.equal(operations.find(request => request.method === 'thread/archive')!.params.threadId, 'original-thread-provider')
      const overrides = spawnedArgs.find(args => args.some(arg => arg.includes('uniagent-portable-openai')))!
        .filter(arg => arg.startsWith('model_providers.uniagent-portable-openai.'))
      const provider = (TOML.parse(overrides.join('\n')) as any).model_providers['uniagent-portable-openai']
      assert.deepEqual(provider.env_http_headers, { 'OpenAI-Organization': 'OPENAI_ORGANIZATION', 'OpenAI-Project': 'OPENAI_PROJECT' }, 'native CLI header overrides must be TOML maps')
      const id = runner.nativeThreadId()!
      ;(runner as any).invalidateReadyConnection(true)
      assert.equal(await runner.ensureThreadReady(), id, 'cold restore resumes the completed normal Provider branch')
      const restored = wires.at(-1)!.requests.find(request => request.method === 'thread/resume')!.params
      assert.equal(restored.modelProvider, 'openai')
      assert.equal(restored.config['model_providers.uniagent-portable-openai.capabilities.remote_compaction'], undefined)
    } else {
      await assert.rejects(compact, /fork|archive|超过/)
      assert.equal(runner.nativeThreadId(), 'original-thread', 'every failed portable stage keeps the original durable branch')
      await runner.ensureThreadReady()
      assert.equal(wires.at(-1)!.requests.find(request => request.method === 'thread/resume')!.params.modelProvider, 'openai')
    }
    assert.equal(wires.flatMap(wire => wire.requests).some(request => request.method === 'turn/start'), false, 'compression preparation cannot resend business input')
  } finally { runner.dispose() }
}

async function reboundPersistenceCase(side: boolean, fails: boolean): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'uniagent-compaction-binding-'))
  const store = new SessionStore(join(root, 'sessions.json'))
  const session: Session = { id: 'rebound', title: '保留原任务', config: native, nativeSessionId: 'main-thread', status: 'running', createdAt: Date.now(), origin: 'created', readOnly: false }
  store.save([session])
  store.saveSideChats([{ sessionId: session.id, config: native, nativeSessionId: 'side-thread', events: [], queue: [] }])
  const orchestrator = new Orchestrator(() => agent, store, join(root, 'artifacts'), join(root, 'logs'))
  orchestrator.loadPersisted()
  const wire = new Transport(), runner = new AppServerRunner(session.id, { n: 0 }, agent, native, side ? 'side-thread' : 'main-thread', undefined, () => wire)
  const current = orchestrator.getSessionById(session.id)!
  const owner = orchestrator as any
  const map = side ? owner.sideStreamers : owner.streamers
  map.set(session.id, runner)
  owner.bindAppServerDiagnostics(runner, session.id, side ? 'side' : 'main')
  const pending = [{ id: 'retained-queue', prompt: '下一条输入' }]
  ;(side ? owner.sideQueues : owner.queues).set(session.id, pending)
  const originalMainSave = store.saveOrThrow.bind(store), originalSideSave = store.saveSideChatsOrThrow.bind(store)
  if (fails) {
    if (side) store.saveSideChatsOrThrow = () => { throw new Error('side write failed') }
    else store.saveOrThrow = () => { throw new Error('main write failed') }
  }
  try {
    if (fails) assert.throws(() => runner.emit('nativeThreadRebound', 'returned-thread'), /write failed/)
    else runner.emit('nativeThreadRebound', 'returned-thread')
    assert.equal(current.nativeSessionId, !side && !fails ? 'returned-thread' : 'main-thread')
    assert.equal(owner.sideNativeSessionIds.get(session.id), side && !fails ? 'returned-thread' : 'side-thread')
    assert.equal((side ? owner.sideQueues : owner.queues).get(session.id), pending, 'rebinding preserves the pending queue')
    assert.equal(current.title, session.title)
    assert.deepEqual(current.config, native)
    const restoredStore = new SessionStore(join(root, 'sessions.json'))
    assert.equal(restoredStore.load()[0].nativeSessionId, !side && !fails ? 'returned-thread' : 'main-thread')
    assert.equal(restoredStore.loadSideChats()[0].nativeSessionId, side && !fails ? 'returned-thread' : 'side-thread')
    if (side && !fails) assert.deepEqual(restoredStore.loadSideChats()[0].queue, pending)
  } finally {
    store.saveOrThrow = originalMainSave; store.saveSideChatsOrThrow = originalSideSave
    runner.dispose(); await rm(root, { recursive: true, force: true })
  }
}

try {
  for (const mode of ['success', 'local-fork', 'return-fork', 'archive', 'too-large'] as const) await portableRoundTripCase(mode)
  for (const side of [false, true]) for (const fails of [false, true]) await reboundPersistenceCase(side, fails)
  for (const mode of ['remote', 'identity', 'model', 'provider', 'goal'] as const) await providerForkFailureCase(mode)
  await orchestratorCase({ persistFails: true })
  await providerRoundTripCase([kimi, deepseek, kimi])
  await providerRoundTripCase([native, kimi, deepseek, native])
  await nativeModelSwitchCase()
  await nativeModelNextTurnCase()
  for (const [previous, target] of [[deepseek, kimi], [kimi, deepseek]]) {
    await orchestratorCase({ previous, target, contextTokens: 20000, compact: false })
    await orchestratorCase({ previous, target, contextTokens: 20000, compact: false, applyFails: true })
    await orchestratorCase({ previous, target, fail: true, contextTokens: 1100000 })
  }
  for (const mode of ['success', 'exhausted', 'other', 'interrupted', 'compact-failed', 'cancel-recovery', 'completion-only'] as const) await overflowRecoveryCase(mode)
  for (const mode of ['success', 'exhausted', 'other', 'interrupted', 'compact-failed', 'cancel-recovery', 'completion-only', 'remote-compact', 'binding-failed'] as const) await overflowRecoveryCase(mode, native, true)
  await orchestratorCase({ contextTokens: 20000, compact: false })
  await targetContextCase()
  await encryptedCompactionCase()
  await contextUsageCase()
  for (const mode of ['success', 'failed', 'disconnect', 'missing', 'too-large', 'item-then-failed'] as const) await adapterCase(mode)
  await adapterCase('success', kimi)
  await adapterCase('failed', kimi)
  await orchestratorCase()
  await warningFoldingCase()
  await orchestratorCase({ fail: true, contextTokens: 1100000 })
  await orchestratorCase({ applyFails: true })
  await orchestratorCase({ applyFails: true, contextTokens: 20000, compact: false })
  await orchestratorCase({ target: { ...kimi, model: codexModelKey('k3', kimi.modelSource!) }, contextTokens: 700000, compact: false })
  await orchestratorCase({ contextTokens: 0, compact: false })
  const contextLimit = 262144
  await orchestratorCase({ contextTokens: contextLimit - 1, compact: false })
  await orchestratorCase({ contextTokens: contextLimit })
  await orchestratorCase({ contextTokens: contextLimit + 1 })
  await orchestratorCase({ contextTokens: contextLimit + 1, afterCompact: contextLimit + 1 })
  await orchestratorCase({ previous: { ...kimi, model: codexModelKey('k3', kimi.modelSource!) }, contextTokens: 700000 })
  await orchestratorCase({ previous: { ...kimi, model: codexModelKey('k3', kimi.modelSource!), modelSource: undefined }, target: { ...kimi, modelSource: undefined }, contextTokens: 700000 })
} finally { configureCodexAppServerArgsProvider() }
console.log('codex provider switch: ok')
