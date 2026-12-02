import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { TaskTitleService } from '../src/main/taskTitleService'
import { TaskMetadataStore } from '../src/main/taskMetadataStore'
import { taskTitleContextVersion } from '../src/shared/taskTitle'
import type { AgentDef, Session, UAEvent } from '../src/shared/types'

const root = await mkdtemp(join(tmpdir(), 'task-title-recovery-'))
const agent = { id: 'codex', name: 'Codex', bin: '/fixture', adapter: 'codex', installed: true,
  models: [{ id: 'small', efforts: ['low'], imageInput: true }], capabilities: { startupSystemPrompt: true } } as AgentDef
const sessions = new Map<string, Session>()
const history = new Map<string, UAEvent[]>()
const store = new TaskMetadataStore(root)
const services: TaskTitleService[] = []
const calls: Array<{ id: string; prompt: string }> = []
let reject = false
function service(metadataStore = store) {
  const value = new TaskTitleService(metadataStore, {
    session: id => sessions.get(id), agents: () => [agent], config: () => ({ enabled: true, agentId: 'codex', model: 'small' }),
    history: async id => history.get(id) || [], validateDescription: async () => {},
    generate: async (_agent, _config, prompt, _signal, _images, _context, _options, id) => {
      calls.push({ id: id!, prompt })
      if (reject) throw Object.assign(new Error('fixture unavailable'), { code: 'ECONNRESET' })
      return '{"title":"恢复任务标题","description":"根据已保存的真实回复恢复任务标题。"}'
    }
  }, { debounceMs: 0, retryBackoffMs: 1 })
  services.push(value)
  return value
}
async function session(id: string, state: 'pending' | 'deferred' | 'failed' | 'needs-context', response?: string) {
  const value = { id, title: '/original/plan.md', status: 'idle', createdAt: 1, config: { agentId: 'codex', workdir: root } } as Session
  sessions.set(id, value)
  store.initialize(value, false)
  await store.update(value, metadata => {
    metadata.seed = { primaryIntent: '按方案接入 Antigravity', inputId: `${id}:0:1`, assistantResponse: response }
    metadata.contextGeneration = 1
    metadata.contextVersion = taskTitleContextVersion(metadata.seed, 1)
    metadata.generationState = state
    metadata.attempts = state === 'failed' ? 2 : 0
    if (state === 'failed') metadata.lastErrorCode = 'task_title_failed'
  })
  return value
}
function event(id: string, seq: number, type: UAEvent['type'], payload: UAEvent['payload']): UAEvent {
  return { sessionId: id, seq, ts: seq + 1, type, payload, state: 'success' }
}
async function until(check: () => boolean) {
  for (let n = 0; n < 200; n++) {
    await store.flush()
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('title recovery did not settle')
}
try {
  const missed = await session('missed', 'deferred')
  history.set(missed.id, [
    event(missed.id, 0, 'user_message', { text: '按方案接入 Antigravity' }),
    event(missed.id, 1, 'user_message', { text: '增加额度查询', appendedToTurn: true }),
    event(missed.id, 2, 'agent_message', { text: '将依据协议接入并查询额度。', phase: 'commentary' }),
    event(missed.id, 3, 'agent_message', { text: '私有思考', kind: 'thinking' }),
    event(missed.id, 4, 'agent_message', { text: '接入方案与额度协议已核对。', phase: 'final_answer' })
  ])
  const pending = await session('pending', 'pending', '主 Agent 已输出。')
  const failed = await session('failed', 'failed', '主 Agent 已输出。')
  const needsContext = await session('needs-context', 'needs-context', '你好，郑焕。请问有什么需要我处理的？')
  await store.contexts.update(needsContext.id, context => {
    context.turns.push({ inputId: `${needsContext.id}:0:1`, input: 'hi', initialResponse: '你好，郑焕。请问有什么需要我处理的？', result: { title: null, description: null, needsClarification: true } as any })
  })
  const manual = await session('manual', 'failed', '主 Agent 已输出。')
  await store.update(manual, metadata => { metadata.title = '我的标题'; metadata.source = 'manual' })
  const archived = await session('archived', 'failed', '主 Agent 已输出。'); archived.archived = true
  const noResponse = await session('no-response', 'pending')
  history.set(noResponse.id, [
    event(noResponse.id, 0, 'user_message', { text: '按方案接入 Antigravity' }),
    event(noResponse.id, 1, 'agent_message', { text: '只有思考', kind: 'thinking' }),
    { ...event(noResponse.id, 2, 'agent_message', { text: '失败输出' }), state: 'failed' },
    event(noResponse.id, 3, 'agent_message', { text: '异步通知', delivery: 'async' })
  ])
  const stale = await session('stale', 'deferred')
  history.set(stale.id, [
    event(stale.id, 0, 'user_message', { text: '按方案接入 Antigravity' }),
    event(stale.id, 1, 'agent_message', { text: '前轮回复' }),
    event(stale.id, 2, 'user_message', { text: '尚未回复的新目标' })
  ])
  const first = service()
  await first.recover([...sessions.values()])
  await until(() => [missed, pending, failed, needsContext].every(s => store.current(s).generationState === 'ready'))
  assert.deepEqual(calls.map(c => c.id).sort(), ['failed', 'missed', 'needs-context', 'pending'])
  assert.doesNotMatch(calls.find(c => c.id === 'needs-context')!.prompt, /needsClarification/, 'legacy null clarification results are stripped from taskHistory')
  const payload = JSON.parse(calls.find(c => c.id === 'missed')!.prompt.split('\n').at(-1)!)
  assert.equal(payload.primaryIntent, '按方案接入 Antigravity')
  assert.equal(payload.currentInput, '增加额度查询')
  assert.equal(payload.assistantResponse, '将依据协议接入并查询额度。')
  assert.equal(payload.taskHistory.turns.at(-1).input, '增加额度查询')
  assert.equal(store.current(manual).title, '我的标题')
  assert.equal(store.current(noResponse).generationState, 'pending', 'thinking, failed and async messages do not count as a response')
  assert.equal(store.current(stale).generationState, 'deferred', 'an older response cannot activate the latest unanswered input')
  await first.close()
  const again = service()
  await again.recover([...sessions.values()])
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(calls.length, 4, 'completed titles never regenerate on restart')
  await again.close()

  const exhausted = await session('exhausted', 'failed', '已保存的主 Agent 回复。')
  reject = true
  const retry = service()
  await retry.recover([exhausted])
  await until(() => store.current(exhausted).generationState === 'failed')
  const count = calls.filter(c => c.id === exhausted.id).length
  assert.equal(count, 2, 'one repair batch retains the normal finite retry budget')
  await retry.close()
  const persisted = new TaskMetadataStore(root)
  await persisted.hydrate([exhausted])
  const retryAgain = service(persisted)
  await retryAgain.recover([exhausted])
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(calls.filter(c => c.id === exhausted.id).length, count, 'repeated restarts cannot reset a failed recovery budget')
  await retryAgain.close()
  reject = false
  const continued = service()
  continued.accepted(exhausted.id, '继续修复', { inputId: 'new-input' })
  continued.responded(exhausted.id, '将继续检查已修复的模型链路。', 'new-input')
  await until(() => store.current(exhausted).generationState === 'ready')
  assert.equal(store.current(exhausted).recoveryAttempted, undefined, 'a newly accepted input receives its own retry budget')
  console.log('PASS title recovery: missed steer responses, pending output, failed backfill, protected titles and bounded restart retries')
} finally {
  await Promise.all(services.map(value => value.close()))
  await rm(root, { recursive: true, force: true })
}
