import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildDurableQueueItem, Orchestrator } from '../src/main/orchestrator'
import { SessionStore } from '../src/main/sessionStore'
import { AppServerRunner } from '../src/main/appServerAdapter'
import { TaskMetadataStore } from '../src/main/taskMetadataStore'
import { TaskTitleService } from '../src/main/taskTitleService'
import { TaskTitleIntegration } from '../src/main/taskTitleIntegration'
import type { AgentDef, UAEvent } from '../src/shared/types'

const root = await mkdtemp(join(tmpdir(), 'title-host-'))
const agent = { id: 'codex', name: 'Codex', adapter: 'codex', bin: '/usr/bin/true', builtin: true, installed: true,
  models: [{ id: 'small', label: 'Small', efforts: ['low'] }], capabilities: { startupSystemPrompt: true, streaming: true, modelSelect: true,
    permissionModes: [{ id: 'ask', label: '按需批准', hint: '' }] } } as AgentDef
const originalStart = AppServerRunner.prototype.startTurn
const runners: AppServerRunner[] = []
AppServerRunner.prototype.startTurn = async function() { runners.push(this) }
const disk = new SessionStore(join(root, 'sessions.json'))
const host = new Orchestrator(() => agent, disk, root, join(root, 'logs'))
let generated = 0, resolveTitle!: (text: string) => void
const titles = new TaskTitleService(new TaskMetadataStore(join(root, 'titles')), {
  session: id => host.getSessionById(id), agents: () => [agent], config: () => ({ enabled: true, agentId: 'codex', model: 'small' }),
  generate: async (_agent, config) => { generated++; assert.equal(config.model, 'small'); return new Promise(resolve => { resolveTitle = resolve }) },
  publish: session => host.publishTaskState(session)
}, { debounceMs: 0 })
const accepted: string[] = []
const bridge = new TaskTitleIntegration({ accepted: (id, text, identity) => { accepted.push(text); titles.accepted(id, text, identity) },
  responded: (id, text, inputId) => titles.responded(id, text, inputId), cancel: id => titles.cancel(id) }, id => host.getSessionById(id))
host.on('sessionCreated', session => titles.store.initialize(session, false))
host.on('taskTitleInputRecorded', event => bridge.observe(event))
host.on('event', event => bridge.observe(event))
host.on('taskInputAccepted', id => bridge.accepted(id))
host.on('sessionDeleted', id => bridge.remove(id))
const until = async (check: () => boolean) => { for (let n = 0; n < 200; n++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)) }; assert.fail('title host did not settle') }
try {
  const session = host.createSession({ agentId: 'codex', workdir: root }, '请帮我把图片修复一下')
  await until(() => runners.length === 1)
  assert.deepEqual(accepted, ['请帮我把图片修复一下'])
  assert.equal(generated, 0)
  let seq = 100
  const emit = (type: UAEvent['type'], payload: any) => runners.at(-1)!.emit('event', { sessionId: session.id, seq: seq++, ts: Date.now(), type, payload } satisfies UAEvent)
  emit('turn_started', { threadId: 'native' })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(generated, 0, 'connection alone cannot generate title')
  emit('turn_started', { threadId: 'native', turnId: 'first' })
  emit('agent_message', { id: 'reply-first', text: '主 AI 分析：图片来自任务历史，需要修复附件预览。', phase: 'final_answer', turnId: 'first' })
  await new Promise(resolve => setTimeout(resolve, 10))
  await until(() => generated === 1)
  await host.sendMessage(session.id, '队列里的下一条输入')
  assert.deepEqual(accepted, ['请帮我把图片修复一下'], 'queued input waits for dispatch')
  emit('turn_completed', { turnId: 'first' })
  await until(() => generated === 1)
  const before = { updatedAt: session.updatedAt, title: session.title, nativeId: session.nativeSessionId, config: structuredClone(session.config), taskState: structuredClone(session.taskState) }
  resolveTitle('{"title":"修复任务图片漏显","description":"任务描述夹具"}')
  await until(() => session.taskMetadata?.title === '修复任务图片漏显')
  assert.equal(session.title, before.title)
  assert.equal(session.updatedAt, before.updatedAt)
  assert.equal(session.nativeSessionId, before.nativeId)
  assert.deepEqual(session.config, before.config)
  assert.deepEqual(session.taskState, before.taskState)
  runners.at(-1)!.emit('done', { nativeSessionId: 'native', failed: false })
  await until(() => runners.length === 2)
  assert.equal(accepted.at(-1), '队列里的下一条输入', 'queue dispatch emits actual acceptance')
  emit('turn_started', { threadId: 'native', turnId: 'second' })
  await titles.store.flush()
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(generated, 1, 'stable title does not rename on continuation')
  for (const protocol of [false, true]) {
    const promoted = { id: `promoted-${protocol}`, title: '接入方案路径', status: 'running', createdAt: 1,
      config: { agentId: 'codex', workdir: root } } as any
    const internal = host as any
    internal.sessions.set(promoted.id, promoted)
    internal.events.set(promoted.id, [])
    internal.seqRefs.set(promoted.id, { n: 0 })
    titles.store.initialize(promoted, false)
    let acknowledge!: (receipt?: any) => void, rejectSteer!: (error: Error) => void
    const runner = { steer: () => new Promise((resolve, reject) => { acknowledge = resolve; rejectSteer = reject }),
      isRunning: () => true, interrupt() {}, dispose() {}, removeAllListeners() {} }
    agent.capabilities.steer = true
    const runners = protocol ? internal.protocolRunners : internal.streamers
    runners.set(promoted.id, runner)
    const record = (type: UAEvent['type'], payload: any) => internal.record(promoted.id, { type, payload })
    record('user_message', { text: '根据方案接入 Antigravity' })
    host.emit('taskInputAccepted', promoted.id)
    const item = buildDurableQueueItem('加速')
    internal.commitQueue(promoted, [item])
    host.promoteQueueItem(promoted.id, item.id)
    assert.equal(accepted.at(-1), '根据方案接入 Antigravity', 'unconfirmed steer cannot accept the queued input')
    if (!protocol) record('agent_message', { id: 'early-reply', text: '我会读取 Antigravity 接入方案。' })
    acknowledge({ appendedToTurn: true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(accepted.at(-1), '加速', 'queue promotion must emit title input acceptance')
    if (protocol) record('agent_message', { id: 'reply', text: '我会读取 Antigravity 接入方案。' })
    await until(() => generated === 2 + Number(protocol))
    resolveTitle('{"title":"接入 Antigravity","description":"根据实际协议接入 Antigravity。"}')
    await until(() => promoted.taskMetadata?.title === '接入 Antigravity')
    assert.ok(titles.store.current(promoted).seed?.primaryIntent.includes('根据方案接入 Antigravity'), 'steer retains the original goal')
    assert.equal(host.getQueue(promoted.id).length, 0)
    const failed = buildDurableQueueItem('不应命名的失败插话')
    internal.commitQueue(promoted, [failed])
    const acceptedCount = accepted.length
    host.promoteQueueItem(promoted.id, failed.id)
    rejectSteer(new Error('fixture rejected delivery'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(accepted.length, acceptedCount, 'failed steer cannot publish acceptance or reseed the title')
    runners.delete(promoted.id)
  }
  console.log('PASS task title through actual Orchestrator, first output gate, queue dispatch and activity/model/native/lifecycle preservation')
} finally {
  await titles.close()
  for (const session of host.listSessions()) host.interrupt(session.id)
  await host.closeSessionLogs()
  AppServerRunner.prototype.startTurn = originalStart
  await rm(root, { recursive: true, force: true })
}
