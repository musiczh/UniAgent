import assert from 'node:assert/strict'
import { KimiWebTranscriptState } from '../src/main/kimiWebTranscriptState.ts'

const state = new KimiWebTranscriptState('session')
state.reset('connection-1')
const frame = (type: string, payload: any) => ({ type, session_id: 'session', payload })
state.apply(frame('transcript.reset', { agent_id: 'main', seq: 3, snapshot: { items: [], interactions: [], attachments: [], prompts: [] } }))
const ops = (seq: number, operations: any[]) => state.apply(frame('transcript.ops', { agent_id: 'main', seq, ops: operations }))
ops(4, [{ op: 'turn.upsert', turn: { kind: 'turn', turnId: 't1', ordinal: 1, state: 'running', origin: { kind: 'user' }, prompt: 'hello' } },
  { op: 'step.upsert', turnId: 't1', step: { kind: 'step', stepId: 't1.0', ordinal: 0, state: 'running' } },
  { op: 'frame.upsert', turnId: 't1', stepId: 't1.0', frame: { kind: 'text', frameId: 'reply', role: 'assistant', text: 'hel' } }])
const append = { op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.0', frameId: 'reply' }, offset: 2, text: 'llo' }
ops(5, [append])
assert.equal((state.snapshot().transcript as any[])[0].steps[0].frames[0].text, 'hello')
assert.equal(ops(5, [append]), false, 'replayed sequences never duplicate text')
assert.throws(() => ops(6, [{ ...append, offset: 9 }]), /transcript_gap/)
assert.throws(() => ops(6, [{ ...append, offset: 1, text: 'different' }]), /transcript_gap/)
assert.equal((state.snapshot().transcript as any[])[0].steps[0].frames[0].text, 'hello', 'a gap never partially commits an op batch')
assert.equal(state.apply({ type: 'agent', session_id: 'other', agent_id: 'main', status: 'running' }), false)
state.apply({ type: 'agent', session_id: 'session', agent_id: 'main', status: 'running', model: 'local', plan_mode: true, thinking: 'low', permission_mode: 'manual' })
assert.equal(state.status().busy, true)
assert.equal(state.status().plan_mode, true)
assert.equal(state.status().thinking_level, 'low')
assert.equal(state.status().permission, 'manual')
state.apply({ type: 'interaction', session_id: 'session', interaction_id: 'approval', kind: 'approval', status: 'pending', request: { tool_name: 'Write' } })
assert.equal((state.snapshot().pending_approvals as any[])[0].approval_id, 'approval')
state.apply({ type: 'interaction', session_id: 'session', interaction_id: 'approval', kind: 'approval', status: 'ended' })
assert.deepEqual(state.snapshot().pending_approvals, [])
ops(6, [{ op: 'interaction.upsert', interaction: { interactionId: 'restored-question', interactionKind: 'question', state: 'pending', request: { title: 'Restored choice' } } }])
assert.equal((state.snapshot().pending_questions as any[])[0].question_id, 'restored-question', 'native transcript interactionKind restores a pending question without a live interaction frame')
ops(7, [{ op: 'interaction.upsert', interaction: { interactionId: 'restored-question', interactionKind: 'question', state: 'answered' } }])
assert.deepEqual(state.snapshot().pending_questions, [])
ops(8, [{ op: 'turn.upsert', turn: { turnId: 't1', state: 'completed' } }])
assert.equal(state.snapshot().in_flight_turn, null)
assert.equal((state.snapshot().messages as any).items.length, 2, 'completed snapshots preserve both the user input and assistant text')
state.reset('connection-2')
assert.equal(state.snapshot().epoch, 'connection-2')
assert.deepEqual(state.snapshot().transcript, [], 'reconnecting discards old sequence watermarks and requests a fresh native baseline')
state.apply(frame('transcript.reset', { agent_id: 'main', seq: 9, snapshot: { items: [], interactions: [
  { interactionId: 'restored-approval', interactionKind: 'approval', state: 'pending', toolCallId: 'write', request: { tool_name: 'Write' } }
] } }))
assert.equal((state.snapshot().pending_approvals as any[])[0].approval_id, 'restored-approval', 'reconnect baseline restores a pending native approval')
console.log('Kimi subscribe_v2 transcript state: streams, replay, gaps, isolation, interactions and completion passed')

const turns = new KimiWebTranscriptState('modern')
const modern = (type: string, fields: any) => ({ type, session_id: 'modern', agent_id: 'main', ...fields })
const time = '2026-11-15T00:00:00Z'
turns.apply(modern('turns', { turns: [{ turn_id: 'turn-1', ordinal: 1, kind: 'agent', status: 'running', started_at: time, steps: [], items: [
  { type: 'user_message', item_id: 'u1', placement: 'opener', origin: { kind: 'user' }, text: 'original input', attachments: [], status: 'ended', outcome: 'completed', created_at: time },
  { type: 'assistant_message', item_id: 'a1', text: 'hel', step_index: 1, status: 'running', created_at: time }
] }], has_more: false }))
assert.equal(turns.ready, true, 'the new native turns baseline makes the session readable')
turns.apply(modern('item.delta', { turn_id: 'turn-1', item_id: 'a1', field: 'text', delta: 'lo' }))
assert.equal((turns.snapshot().messages as any).items.at(-1).content[0].text, 'hello')
turns.apply(modern('item.ended', { turn_id: 'turn-1', item: { type: 'assistant_message', item_id: 'a1', text: 'hello!', step_index: 1, status: 'ended', outcome: 'completed', created_at: time } }))
assert.equal((turns.snapshot().messages as any).items.at(-1).content[0].text, 'hello!', 'authoritative item replacements supersede streamed deltas')
turns.apply(modern('turn.ended', { turn: { turn_id: 'turn-1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'interrupted', started_at: time, ended_at: time, steps: [] } }))
assert.equal(turns.snapshot().in_flight_turn, null)
assert.equal((turns.snapshot().transcript as any[])[0].state, 'cancelled')
assert.throws(() => turns.apply(modern('item.delta', { turn_id: 'turn-1', item_id: 'missing', field: 'text', delta: 'lost' })), /transcript_gap/)
assert.equal(turns.apply({ ...modern('item.removed', { turn_id: 'turn-1', item_id: 'a1' }), session_id: 'foreign' }), false)
turns.apply(modern('item.removed', { turn_id: 'turn-1', item_id: 'a1' }))
assert.equal((turns.snapshot().messages as any).items.length, 1)
turns.apply(modern('turns.removed', { turn_ids: ['turn-1'] }))
assert.deepEqual(turns.snapshot().transcript, [])
turns.apply(modern('turn.started', { turn: { turn_id: 'turn-task', ordinal: 2, kind: 'agent', status: 'running', started_at: time, steps: [] } }))
turns.apply(modern('item.ended', { turn_id: 'turn-task', item: { type: 'notification', item_id: 'task:bash-1:completed', task_id: 'bash-1', severity: 'info', body: 'Wall time: 1s\nbuild completed.', status: 'ended', outcome: 'completed', created_at: time } }))
const taskTurn = (turns.snapshot().transcript as any[])[0]
assert.deepEqual(taskTurn.origin, { kind: 'task', taskId: 'bash-1' }, 'notification-opened turns expose task origin for continuation merging')
assert.equal(taskTurn.steps[0].frames[0].notification, true)
assert.equal(taskTurn.steps[0].frames[0].taskId, 'bash-1')
turns.reset('next-connection')
assert.equal(turns.ready, false)
console.log('Kimi turns feed: baseline, deltas, replacements, interruption, gaps, isolation and removals passed')

// --- KAP 1.0.0 (Kimi 2.8.1): `context` frames and streamed goals ---
const kap = new KimiWebTranscriptState('kap')
kap.reset('conn-1')
const kapFrame = (type: string, extra: any = {}) => ({ type, session_id: 'kap', agent_id: 'main', ...extra })
kap.apply(kapFrame('transcript.reset', { payload: { agent_id: 'main', seq: 1, snapshot: { items: [], interactions: [], attachments: [], prompts: [] } } }))
assert.equal(kap.apply(kapFrame('context', { context_tokens: 1200, max_context_tokens: 256000 })), true, 'KAP renames the usage frame to context')
assert.equal(kap.snapshot().session.agent_config.context_tokens, 1200)
assert.equal(kap.snapshot().session.agent_config.max_context_tokens, 256000)
assert.equal(kap.apply(kapFrame('usage', { context_tokens: 1300, max_context_tokens: 256000 })), true, 'legacy usage frames still apply')
assert.equal(kap.snapshot().session.agent_config.context_tokens, 1300)
assert.equal(kap.goal(), null)

assert.equal(kap.apply(kapFrame('goal', { goal: { objective: 'ship 2.8.1', status: 'active', completion_criterion: 'tests green', turns_used: 2, tokens_used: 42, wall_clock_ms: 1000 } })), false, 'goal frames never trigger an extra snapshot broadcast')
const created = kap.goal()
assert.equal(created.objective, 'ship 2.8.1')
assert.equal(created.status, 'active')
assert.equal(created.completionCriterion, 'tests green')
assert.equal(created.turnsUsed, 2)
assert.equal(created.tokensUsed, 42)
assert.equal(created.wallClockMs, 1000)
assert.deepEqual(created.budget, {
  tokenBudget: null, turnBudget: null, wallClockBudgetMs: null,
  remainingTokens: null, remainingTurns: null, remainingWallClockMs: null,
  tokenBudgetReached: false, turnBudgetReached: false, wallClockBudgetReached: false, overBudget: false
}, 'a goal without budgets keeps the full default budget shape')

kap.apply(kapFrame('goal', { goal: { objective: 'ship 2.8.1', status: 'paused', turns_used: 3, tokens_used: 60 } }))
assert.equal(kap.goal().status, 'paused')
assert.equal(kap.goal().turnsUsed, 3)

kap.apply(kapFrame('goal', { goal: { objective: 'still pending' } }))
assert.equal(kap.goal(), null, 'a goal missing status is never promoted to active')

kap.apply(kapFrame('goal', { goal: { objective: 'bad', status: 'unknown' } }))
assert.equal(kap.goal(), null, 'a goal with an unrecognized status is rejected')

kap.apply(kapFrame('goal', { goal: { goalId: 'g-1', objective: 'camel goal', status: 'complete', turnsUsed: 1, tokensUsed: 2, wallClockMs: 3, budget: { tokenBudget: 10, overBudget: true } } }))
assert.equal(kap.goal().goalId, 'g-1')
assert.equal(kap.goal().objective, 'camel goal')
assert.equal(kap.goal().budget.tokenBudget, 10)
assert.equal(kap.goal().budget.overBudget, true)

kap.apply(kapFrame('goal', { goal: null }))
assert.equal(kap.goal(), null, 'a null goal clears the tracked goal')

kap.apply(kapFrame('goal', { agent_id: 'worker', goal: { objective: 'other agent', status: 'active' } }))
assert.equal(kap.goal(), null, 'only the main agent owns the session goal')

kap.reset('conn-2')
assert.equal(kap.goal(), null)
console.log('Kimi KAP 1.0.0 transcript feed: context frames, streamed goals, status validation and reset passed')
