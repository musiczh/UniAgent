import assert from 'node:assert/strict'
import { UIEventBatcher } from '../src/main/uiEventBatcher'
import type { UAEvent } from '../src/shared/types'

const event = (seq: number, sessionId = 's', type: UAEvent['type'] = 'agent_message', state: UAEvent['state'] = 'running'): UAEvent =>
  ({ sessionId, seq, ts: seq, type, state, payload: { id: 'same-id', turnId: 'same-turn', text: String(seq) } })
const seqs = (batch: UAEvent[] | undefined): Array<[string, number]> => (batch || []).map(e => [e.sessionId, e.seq])
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

// --- bounded streaming snapshots, session isolation, immediate semantic frames ---
const batches: UAEvent[][] = []
const batcher = new UIEventBatcher(events => batches.push(events), 5)
for (let i = 0; i < 20_000; i++) batcher.push(event(i))
assert.equal(batches.length, 0)
assert.equal(batcher.stats().uiPendingSnapshots, 1)
batcher.push(event(20_000, 'other'))
batcher.push(event(20_001, 's', 'approval_request', 'pending'))
assert.deepEqual(batches.map(seqs), [[['s', 19_999]], [['s', 20_001]]], 'an approval flushes only its own session and arrives immediately')
assert.equal(batcher.stats().uiPendingSnapshots, 1, 'the other session keeps its own window')
await sleep(20)
assert.deepEqual(seqs(batches.at(-1)), [['other', 20_000]], 'the untouched session flushes on its own timer')
batcher.push(event(20_002))
batcher.push(event(20_003, 's', 'agent_message', 'success'))
assert.equal(batches.at(-2)![0].seq, 20_002)
assert.equal(batches.at(-1)![0].state, 'success', 'flush pending text before its terminal event')
batcher.push(event(20_004))
await sleep(20)
assert.equal(batches.at(-1)![0].seq, 20_004, 'a running reply is delivered without waiting for a terminal event')
batcher.push({ ...event(20_005), payload: { id: 'large', text: 'x'.repeat(150_000) } })
assert.equal(batcher.stats().uiPendingSnapshots, 0, 'large snapshots are flushed immediately')
batcher.flush()
assert.equal(batcher.stats().uiPendingBytes, 0)
console.log('ui-event-batcher: bounded snapshots, session isolation, immediate approvals and terminal ordering passed')

// ---------------------------------------------------------------------------
// Async questions are streamed agent messages: they must never be coalesced away
// by the text frame the App Server sends afterwards under the same id.
const interactionBatches: UAEvent[][] = []
const interaction = new UIEventBatcher(events => interactionBatches.push(events), 5, {
  isVisible: sessionId => sessionId === 'visible',
  backgroundIntervalMs: 40
})
const question: UAEvent = { ...event(1, 'background'), payload: {
  id: 'q-item', turnId: 'q-turn', delivery: 'async',
  questions: [{ id: 'one', question: '继续吗？', options: [{ label: '继续' }, { label: '停止' }] }]
} }
interaction.push(question)
assert.equal(interactionBatches.length, 1, 'an async question is delivered immediately for a background session')
assert.deepEqual((interactionBatches[0][0].payload.questions || []).length, 1, 'its questions survive the batching path')
assert.equal(interactionBatches[0][0].payload.delivery, 'async')
interaction.push({ ...event(2, 'background'), payload: { id: 'q-item', turnId: 'q-turn', text: 'later text frame' } })
assert.equal(interactionBatches.length, 1, 'the later text frame is still coalesced by the background window')
await sleep(70)
assert.equal(interactionBatches.at(-1)![0].payload.text, 'later text frame')
assert.equal(interactionBatches.at(-1)![0].payload.questions, undefined, 'the question itself was never replaced or dropped')
const answered: UAEvent = { ...event(3, 'background', 'agent_message', 'success'), payload: {
  id: 'q-item', turnId: 'q-turn', delivery: 'async', questions: [{ id: 'one', question: '继续吗？' }], submittedAnswer: '继续'
} }
interaction.push(answered)
assert.equal(interactionBatches.at(-1)![0].payload.submittedAnswer, '继续', 'answers are delivered immediately too')
console.log('ui-event-batcher: async questions and answers bypass coalescing')

// ---------------------------------------------------------------------------
// Parallel tasks: only the visible transcript keeps the frame-rate window.
const seen: UAEvent[][] = []
let visibleSession = 'visible'
const background = new UIEventBatcher(events => seen.push(events), 5, {
  isVisible: sessionId => sessionId === visibleSession,
  backgroundIntervalMs: 60
})
background.push(event(1, 'background'))
await sleep(20)
assert.equal(seen.length, 0, 'a background snapshot stays inside its coarse window')
background.push(event(2, 'visible'))
await sleep(20)
assert.deepEqual(seqs(seen.at(-1)), [['visible', 2]], 'the visible session keeps the fast window')
await sleep(80)
assert.deepEqual(seqs(seen.at(-1)), [['background', 1]], 'the background snapshot arrives after its window')
assert.equal(seen.length, 2, 'background snaps are coalesced into one delivery')

// Repeated background deltas replace each other instead of piling up.
for (let seq = 3; seq < 9; seq++) background.push(event(seq, 'background'))
assert.equal(background.stats().uiPendingSnapshots, 1)
await sleep(90)
assert.deepEqual(seqs(seen.at(-1)), [['background', 8]], 'only the newest background snapshot is delivered')

// Opening the session publishes the held snapshot right away, then it is real-time.
background.push(event(9, 'background'))
visibleSession = 'background'
background.flush()
assert.deepEqual(seqs(seen.at(-1)), [['background', 9]], 'opening a session publishes its pending snapshot')
background.push(event(10, 'background'))
await sleep(20)
assert.deepEqual(seqs(seen.at(-1)), [['background', 10]], 'the opened session is now on the fast path')

// Terminal states and approvals never wait for the background window.
background.push(event(11, 'background'))
background.push(event(12, 'other', 'approval_request', 'pending'))
assert.equal(seen.at(-1)![0].type, 'approval_request', 'another session\'s approval is delivered immediately')
await sleep(20)
assert.deepEqual(seqs(seen.at(-1)), [['background', 11]], 'the visible session flushes on its own timer, not the approval')
const done: UAEvent = { ...event(13, 'background'), payload: { id: 'done', text: 'x' }, state: 'success' }
background.push(done)
assert.equal(seen.at(-1)![0].state, 'success', 'a background reply finishing is delivered immediately')
console.log('ui-event-batcher: background sessions are coalesced, visible sessions stay real-time, switching flushes')

// ---------------------------------------------------------------------------
// A different session's semantic traffic must not defeat the background throttle.
const mixed: UAEvent[][] = []
const mixedBatcher = new UIEventBatcher(events => mixed.push(events), 50, {
  isVisible: sessionId => sessionId === 'foreground',
  backgroundIntervalMs: 100
})
for (let i = 0; i < 30; i++) {
  mixedBatcher.push(event(100 + i, 'background'))
  mixedBatcher.push({ ...event(200 + i, 'foreground', 'tool_call', 'success'), payload: { id: 'tool-' + i } })
  await sleep(10)
}
// A session that never becomes visible still gets its approval immediately, with
// the held running frame delivered first (per-session ordering).
const hiddenBatches: UAEvent[][] = []
const hidden = new UIEventBatcher(events => hiddenBatches.push(events), 20, {
  isVisible: () => false,
  backgroundIntervalMs: 200
})
hidden.push(event(1, 'bg3'))
hidden.push({ ...event(2, 'bg3', 'approval_request', 'pending'), payload: { id: 'ask', requestId: 'ask-1' } })
assert.deepEqual(seqs(hiddenBatches[0]), [['bg3', 1]], 'the held background frame is flushed first')
assert.equal(hiddenBatches[1][0].type, 'approval_request', 'a background approval is delivered immediately')
// Same id finishing in the background: terminal frame is immediate, pending state flushed first.
hidden.push(event(3, 'bg3'))
const terminal: UAEvent = { ...event(4, 'bg3', 'command_exec', 'success'), payload: { id: 'same-id', turnId: 'same-turn', output: 'done' } }
hidden.push(terminal)
assert.equal(hiddenBatches.at(-1)![0].state, 'success', 'background terminal frames skip the coarse window')
assert.deepEqual(seqs(hiddenBatches.at(-2)), [['bg3', 3]], 'its pending running frame is delivered before the terminal one')
console.log('ui-event-batcher: background approvals and terminal frames stay immediate')

const backgroundBatches = mixed.filter(batch => batch.some(e => e.sessionId === 'background')).length
assert.ok(backgroundBatches <= 5, `background snapshots stay coalesced under mixed load (got ${backgroundBatches} deliveries in ~300ms)`)
assert.ok(mixed.some(batch => batch.some(e => e.sessionId === 'foreground')), 'foreground semantic frames still flow')
console.log('ui-event-batcher: mixed load keeps the background throttle')
