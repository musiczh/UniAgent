import assert from 'node:assert/strict'
import { isDeferrableTranscriptBatch } from '../src/renderer/transcriptBatch'
import type { UAEvent } from '../src/shared/types'

const event = (type: UAEvent['type'], state: UAEvent['state'], payload: UAEvent['payload'] = {}): UAEvent =>
  ({ sessionId: 's', seq: 1, ts: 1, type, state, payload: { id: 'item', ...payload } })

// Pure streaming text may commit after a keystroke.
for (const type of ['agent_message', 'reasoning', 'command_exec', 'diff_update', 'plan_update'] as const) {
  assert.equal(isDeferrableTranscriptBatch([event(type, 'running', { text: 'x' })]), true, `${type} running snapshot can defer`)
}
assert.equal(isDeferrableTranscriptBatch([]), true, 'an empty batch is trivially deferrable (flush returns early)')

// Anything that ends/opens/changes a turn must commit synchronously.
assert.equal(isDeferrableTranscriptBatch([event('turn_completed', 'success')]), false)
assert.equal(isDeferrableTranscriptBatch([event('turn_started', 'running')]), false, 'turn_started is semantic despite running state')
assert.equal(isDeferrableTranscriptBatch([event('error', 'failed')]), false)
assert.equal(isDeferrableTranscriptBatch([event('user_message', 'success')]), false)
assert.equal(isDeferrableTranscriptBatch([event('approval_request', 'pending', { requestId: 'r1' })]), false)
assert.equal(isDeferrableTranscriptBatch([event('system_notice', 'success', { kind: 'warning', text: 'x' })]), false)

// A streamed item that carries interaction semantics is never downgraded.
assert.equal(isDeferrableTranscriptBatch([event('agent_message', 'running', { delivery: 'async', questions: [{ id: 'q' }] }) ]), false)
assert.equal(isDeferrableTranscriptBatch([event('agent_message', 'running', { submittedAnswer: 'ok' })]), false)
assert.equal(isDeferrableTranscriptBatch([event('agent_message', 'running', { interactionExpired: true })]), false)
assert.equal(isDeferrableTranscriptBatch([event('agent_message', 'running', { taskResponseState: 'answered' })]), false)
assert.equal(isDeferrableTranscriptBatch([event('agent_message', 'running', { method: 'local/plan' })]), false)
assert.equal(isDeferrableTranscriptBatch([event('agent_message', 'running', { requestId: 'r1' })]), false)
// Snapshots without an item id cannot be merged, so they keep the urgent path.
assert.equal(isDeferrableTranscriptBatch([{ sessionId: 's', seq: 1, ts: 1, type: 'agent_message', state: 'running', payload: { text: 'x' } }]), false)

// One semantic frame in the batch keeps the whole batch (and its order) urgent.
assert.equal(isDeferrableTranscriptBatch([
  event('agent_message', 'running', { text: 'partial' }),
  event('turn_completed', 'success')
]), false)
console.log('transcript-batch: only pure streaming snapshots defer; semantic frames stay urgent')
