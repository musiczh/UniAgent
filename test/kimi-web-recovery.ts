import assert from 'node:assert/strict'
import { KimiWebRunner } from '../src/main/kimiWebRunner.ts'
import { appendEventSnapshot } from '../src/shared/eventSnapshots.ts'
const runner: any = new KimiWebRunner('local', { n: 0 }, { id: 'kimi', adapter: 'kimi' } as any, { agentId: 'kimi', workdir: '/tmp' })
const events: any[] = [], done: any[] = []
let items: any[] = []
runner.runtime = { transcript: async () => ({ items }), getGoal: async () => null, closeAndWait: async () => {} }
runner.on('event', (event: any) => events.push(event)); runner.on('done', (event: any) => done.push(event))
await runner.onFrame({ type: 'turn.started', payload: { turnId: 1 } })
await runner.onFrame({ type: 'assistant.delta', payload: { turnId: 1, delta: 'Before ' } })
const firstId = events.find(event => event.type === 'agent_message').payload.id
const snapshot = { as_of_seq: 10, epoch: 'new', session: { last_turn_reason: 'completed' }, in_flight_turn: null, pending_approvals: [], pending_questions: [] }
await runner.recover(snapshot)
assert.equal(done.length, 0, 'empty snapshot and stale last_turn_reason do not prove completion')
items = [{ kind: 'turn', turnId: 't1', state: 'completed', origin: { kind: 'user' }, prompt: 'local input', steps: [
  { state: 'completed', frames: [{ kind: 'text', role: 'assistant', frameId: 'text-1', text: 'Before tool' }, { kind: 'tool', frameId: 'tool-1', toolCallId: 'read-1', name: 'Read', state: 'done', output: 'contents' }] },
  { state: 'completed', frames: [{ kind: 'text', role: 'assistant', frameId: 'text-2', text: 'After tool' }] }
] }]
await runner.recover(snapshot)
assert.equal(done.length, 1)
assert.equal(done[0].failed, false)
const latest = new Map(events.filter(event => event.type === 'agent_message').map(event => [event.payload.id, event.payload.text]))
assert.equal(latest.get(firstId), 'Before tool')
assert.deepEqual([...latest.values()], ['Before tool', 'After tool'])
assert.equal(events.filter(event => event.type === 'user_message').length, 0, 'outbox retains ownership of local user messages')
await runner.recover(snapshot)
assert.equal(done.length, 1, 'duplicate snapshot must not complete the turn twice')
await runner.onFrame({ type: 'turn.started', payload: { turnId: '2' } })
items.push({ kind: 'turn', turnId: '2', state: 'cancelled', steps: [] })
await runner.recover(snapshot)
assert.equal(done.at(-1).interrupted, true)
await runner.disposeAndWait()
// 运行中轮询重放：服务端 in_flight 旁白滞后于步骤推进（或夹在思考段之后）时，
// 必须按内容归并到既有段，不得新建同文本段——否则界面出现两条一模一样的步骤行。
const polling: any = new KimiWebRunner('polling', { n: 0 }, { id: 'kimi', adapter: 'kimi' } as any, { agentId: 'kimi', workdir: '/tmp' })
const pollEvents: any[] = []
polling.on('event', (event: any) => pollEvents.push(event))
const narration = '我来查这两个失败测试的实际状态和当前接入方式，确认是不是用例过期。'
polling.runtime = { transcript: async () => ({ items: [{ kind: 'turn', turnId: 't1', state: 'running', origin: { kind: 'user' }, prompt: 'task', steps: [
  { state: 'completed', frames: [{ kind: 'text', role: 'assistant', frameId: 'text-1', text: narration }, { kind: 'tool', frameId: 'tool-1', toolCallId: 'bash-1', name: 'Bash', state: 'done', output: 'ok' }] },
  { state: 'running', frames: [{ kind: 'thinking', frameId: 'think-1', text: 'Thinking' }] }
] }] }), getGoal: async () => null, closeAndWait: async () => {} }
await polling.onFrame({ type: 'turn.started', payload: { turnId: 't1' } })
await polling.onFrame({ type: 'assistant.delta', payload: { turnId: 't1', delta: narration } })
await polling.onFrame({ type: 'tool.call.started', payload: { turnId: 't1', toolCallId: 'bash-1', name: 'Bash', args: { command: 'ls' } } })
await polling.onFrame({ type: 'tool.result', payload: { turnId: 't1', toolCallId: 'bash-1', output: 'ok' } })
await polling.onFrame({ type: 'turn.step.started', payload: { turnId: 't1', step: 1 } })
await polling.onFrame({ type: 'thinking.delta', payload: { turnId: 't1', delta: 'Thinking' } })
const liveSnapshot = { as_of_seq: 11, epoch: 'new', session: {}, pending_approvals: [], pending_questions: [], in_flight_turn: { turn_id: 't1', assistant_text: narration, thinking_text: 'Thinking' } }
await polling.recover(liveSnapshot)
const narrations = () => [...new Map(pollEvents.filter(event => event.type === 'agent_message').map(event => [event.payload.id, event.payload.text])).values()]
assert.deepEqual(narrations(), [narration], '快照重放不得把同一段旁白重复成新事件')
await polling.recover(liveSnapshot)
assert.deepEqual(narrations(), [narration], '相同快照重复恢复仍不得产生重复旁白段')
await polling.onFrame({ type: 'assistant.delta', payload: { turnId: 't1', delta: '新步骤旁白' } })
assert.deepEqual(narrations(), [narration, '新步骤旁白'], '新步骤的新旁白仍应成为独立段')
await polling.disposeAndWait()
const reconnect: any = new KimiWebRunner('reconnect', { n: 0 }, { id: 'kimi', adapter: 'kimi' } as any, { agentId: 'kimi', workdir: '/tmp' })
let attempts = 0, tick: (() => void) | undefined
reconnect.running = true
reconnect.ensureReady = async () => { attempts++; reconnect.running = false }
const originalTimeout = globalThis.setTimeout
try {
  globalThis.setTimeout = ((callback: () => void) => { tick = callback; return { unref() {} } }) as any
  reconnect.scheduleRecovery()
} finally { globalThis.setTimeout = originalTimeout }
tick!()
await new Promise(resolve => setImmediate(resolve))
assert.equal(attempts, 1, 'retry reconnect even when the previous connection attempt left no runtime')
await reconnect.disposeAndWait()
for (const kind of ['recovery_limit', 'recovery_failed', 'shutdown_incomplete']) {
  const bounded: any = new KimiWebRunner('bounded-' + kind, { n: 0 }, { id: 'kimi', adapter: 'kimi' } as any, { agentId: 'kimi', workdir: '/tmp' })
  const { KimiWebError } = await import('../src/main/kimiWebTransport.ts')
  const errors: any[] = []
  bounded.running = true
  bounded.runtime = { snapshot: async () => { throw new KimiWebError(kind) }, closeAndWait: async () => {} }
  bounded.ensureReady = async () => { throw new KimiWebError(kind) }
  bounded.on('event', (event: any) => { if (event.type === 'error') errors.push(event) })
  try {
    globalThis.setTimeout = ((callback: () => void) => { tick = callback; return { unref() {} } }) as any
    bounded.scheduleRecovery()
  } finally { globalThis.setTimeout = originalTimeout }
  tick!(); await new Promise(resolve => setImmediate(resolve))
  assert.equal(bounded.isRunning(), false, kind + ': terminal recovery failures must stop polling')
  assert.equal(errors.length, 1)
  assert.ok(errors[0].payload.message.includes('未重发任务'))
  await bounded.disposeAndWait()
}
for (const state of ['missing', 'busy', 'active', 'queued']) {
  const resumed: any = new KimiWebRunner('resume-' + state, { n: 0 }, { id: 'kimi', adapter: 'kimi' } as any, { agentId: 'kimi', workdir: '/tmp' })
  const resumedEvents: any[] = []
  resumed.on('event', (event: any) => resumedEvents.push(event))
  await resumed.onFrame({ type: 'turn.started', payload: { turnId: 't1' } })
  await resumed.onFrame({ type: 'assistant.delta', payload: { turnId: 't1', delta: 'Saved partial result' } })
  const before = [...resumed.segments]
  resumed.runtime = { serviceReplaced: true, snapshot: async () => { throw new Error('old connection closed') }, closeAndWait: async () => {} }
  resumed.ensureReady = async () => { resumed.runtime = {
    status: async () => ({ busy: state === 'busy' }), prompts: async () => ({ active: state === 'active' ? {} : null, queued: state === 'queued' ? [{}] : [] }),
    transcript: async () => ({ items: [] }), closeAndWait: async () => {}
  } }
  try {
    globalThis.setTimeout = ((callback: () => void) => { tick = callback; return { unref() {} } }) as any
    resumed.scheduleRecovery()
  } finally { globalThis.setTimeout = originalTimeout }
  tick!(); await new Promise(resolve => setImmediate(resolve))
  assert.equal(resumed.isRunning(), state !== 'missing', 'only a verified idle host without the original turn is an unconfirmed result')
  assert.equal(resumedEvents.filter(event => event.payload.code === 'recovery_turn_unconfirmed').length, state === 'missing' ? 1 : 0)
  assert.deepEqual(resumed.segments, before, 'recovering an unconfirmed turn must retain its displayed partial result')
  await resumed.disposeAndWait()
}

// 多步骤回合轮询重放：Step 0 已完成后，运行中多次 recover() 与滞后 in_flight_turn
// 不得重复发射已终结段，也不得把旧旁白覆盖到后续步骤或顶到缓冲末尾。
{
  const multi: any = new KimiWebRunner('multi-step-replay', { n: 0 }, { id: 'kimi', adapter: 'kimi' } as any, { agentId: 'kimi', workdir: '/tmp' })
  const emitted: any[] = []
  multi.on('event', (event: any) => emitted.push(event))
  let currentTranscript: any[] = []
  multi.runtime = {
    transcript: async () => ({ items: currentTranscript }),
    getGoal: async () => null,
    closeAndWait: async () => {}
  }

  await multi.onFrame({ type: 'turn.started', payload: { turnId: 't1' } })
  await multi.onFrame({ type: 'thinking.delta', payload: { turnId: 't1', delta: '第一步思考' } })
  await multi.onFrame({ type: 'assistant.delta', payload: { turnId: 't1', delta: '中间旁白' } })
  await multi.onFrame({ type: 'tool.call.started', payload: { turnId: 't1', toolCallId: 'read-0', name: 'Read', args: { path: 'a.ts' } } })
  await multi.onFrame({ type: 'tool.result', payload: { turnId: 't1', toolCallId: 'read-0', output: 'ok' } })
  await multi.onFrame({ type: 'turn.step.started', payload: { turnId: 't1', step: 1 } })
  await multi.onFrame({ type: 'thinking.delta', payload: { turnId: 't1', delta: '第二段思考完整内容' } })
  await multi.onFrame({ type: 'assistant.delta', payload: { turnId: 't1', delta: '最终完整结论：方案如下' } })

  // 轮询 1：Step 0 已完成，Step 1 仍在运行，且 in_flight_turn 滞后为 Step 0 文本与不完整思考前缀
  const countBeforePoll1 = emitted.length
  currentTranscript = [{
    kind: 'turn',
    turnId: 't1',
    state: 'running',
    origin: { kind: 'user' },
    prompt: 'check',
    steps: [
      {
        ordinal: 0,
        state: 'completed',
        frames: [
          { kind: 'thinking', frameId: 'think-0', text: '第一步思考' },
          { kind: 'text', role: 'assistant', frameId: 'text-0', text: '中间旁白' },
          { kind: 'tool', frameId: 'tool-0', toolCallId: 'read-0', name: 'Read', state: 'done', output: 'ok' }
        ]
      },
      {
        ordinal: 1,
        state: 'running',
        frames: [
          { kind: 'thinking', frameId: 'think-1', text: '第二段思考完整内容' },
          { kind: 'text', role: 'assistant', frameId: 'text-1', text: '最终完整结论：方案如下' }
        ]
      }
    ]
  }]
  await multi.recover({
    as_of_seq: 20,
    epoch: 'e1',
    session: {},
    pending_approvals: [],
    pending_questions: [],
    in_flight_turn: { turn_id: 't1', assistant_text: '中间旁白', thinking_text: '第二段' }
  })
  const countAfterPoll1 = emitted.length

  // 继续流式追加 Step 1 最终答复，随后轮询 2 收到相同已完成 Step 0 与滞后前缀的 in_flight_turn
  await multi.onFrame({ type: 'assistant.delta', payload: { turnId: 't1', delta: '，详情见下。' } })
  const countBeforePoll2 = emitted.length
  currentTranscript[0].steps[1].frames[1].text = '最终完整结论：方案如下，详情见下。'
  await multi.recover({
    as_of_seq: 21,
    epoch: 'e1',
    session: {},
    pending_approvals: [],
    pending_questions: [],
    in_flight_turn: { turn_id: 't1', assistant_text: '最终完整结论', thinking_text: '第二段思考完整内容' }
  })
  const poll2Events = emitted.slice(countBeforePoll2)

  // 回合完成：两个步骤均 completed
  const countBeforeFinal = emitted.length
  currentTranscript[0].state = 'completed'
  currentTranscript[0].steps[1].state = 'completed'
  await multi.recover({
    as_of_seq: 22,
    epoch: 'e1',
    session: {},
    pending_approvals: [],
    pending_questions: [],
    in_flight_turn: null
  })
  const finalEvents = emitted.slice(countBeforeFinal)

  const step0NarrationSuccess = emitted.filter(e => e.type === 'agent_message' && e.state === 'success' && e.payload?.text === '中间旁白')
  assert.equal(step0NarrationSuccess.length, 1, 'settled Step 0 agent_message must be emitted as success only once')
  const step0ReasoningSuccess = emitted.filter(e => e.type === 'reasoning' && e.state === 'success' && e.payload?.text === '第一步思考')
  assert.equal(step0ReasoningSuccess.length, 1, 'settled Step 0 reasoning must be emitted as success only once')
  const step0ToolSuccess = emitted.slice(countBeforePoll1).filter(e => e.type === 'tool_call' && e.payload?.id === 'read-0' && e.state === 'success')
  assert.equal(step0ToolSuccess.length, 1, 'settled Step 0 tool_call must not be re-emitted on later polls')
  const step0NarrationId = step0NarrationSuccess[0].payload.id
  assert.equal([...poll2Events, ...finalEvents].some(e => e.payload?.id === step0NarrationId || e.payload?.id === 'read-0'), false, 'Step 0 settled items must not re-emit in poll 2 or final recover')
  assert.equal(emitted.slice(countAfterPoll1).some(e => e.type === 'agent_message' && e.payload?.id === step0NarrationId && e.state === 'running'), false, 'lagging in_flight_turn must not revert settled narration to running')
  assert.equal(emitted.some(e => e.type === 'agent_message' && e.payload?.text === '最终完整结论'), false, 'lagging in_flight_turn must not truncate longer streamed Step 1 reply')

  const buffered: any[] = []
  for (const ev of emitted) appendEventSnapshot(buffered, ev)
  const bufferedMessages = buffered.filter(e => e.type === 'agent_message')
  assert.deepEqual(bufferedMessages.map(e => e.payload.text), ['中间旁白', '最终完整结论：方案如下，详情见下。'])
  assert.equal(bufferedMessages.filter(e => e.payload.text === '中间旁白').length, 1)
  await multi.disposeAndWait()
}
console.log('Kimi Web recovery: authoritative terminal, stable text identity, duplicate replay and cancellation passed')
