import assert from 'node:assert/strict'
import { interactionRequestKey, isPendingInteraction } from '../src/shared/interactionRequests'
import type { Session, UAEvent } from '../src/shared/types'
import {
  PENDING_STATUS_KEY,
  reconcileSidebarPending,
  scanSessionPendingEvents,
  SessionPendingScans,
  type PendingInteractionIds
} from '../src/renderer/sidebarPending'

type Hydrated = Record<string, boolean>
type Statuses = Record<string, Session['status']>

// The pre-optimization implementation, kept here as the behavior reference.
function reference(previous: PendingInteractionIds, eventsBySession: Record<string, UAEvent[]>, hydrated: Hydrated, statuses: Statuses) {
  let next = previous
  for (const [sessionId, events] of Object.entries(eventsBySession)) {
    const old = previous[sessionId] || []
    const keys = new Set(hydrated[sessionId] ? [] : old)
    for (const event of events) {
      const requestId = interactionRequestKey(event)
      if (!requestId) continue
      const key = `request:${requestId}`
      if (isPendingInteraction(event)) keys.add(key)
      else keys.delete(key)
    }
    if (hydrated[sessionId] && statuses[sessionId] === 'awaiting-approval') keys.add(PENDING_STATUS_KEY)
    const updated = [...keys]
    if (updated.length === old.length && updated.every((key, index) => key === old[index])) continue
    if (next === previous) next = { ...previous }
    if (updated.length) next[sessionId] = updated
    else delete next[sessionId]
  }
  const flagged = new Set(Object.entries(eventsBySession)
    .filter(([, events]) => events.some(event => isPendingInteraction(event) && !interactionRequestKey(event)))
    .map(([sessionId]) => sessionId))
  return { pending: next, flagged }
}

let seed = 20261130
const random = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
const pick = <T,>(values: T[]): T => values[Math.floor(random() * values.length)]!
const base = (sessionId: string, seq: number, type: UAEvent['type'], state: UAEvent['state'], payload: UAEvent['payload']): UAEvent =>
  ({ sessionId, seq, ts: seq, type, state, payload })

function randomEvents(sessionId: string): UAEvent[] {
  const events: UAEvent[] = []
  const count = Math.floor(random() * 12)
  for (let index = 0; index < count; index++) {
    const requestId = `r${Math.floor(random() * 3)}`
    const kind = pick(['approval-pending', 'approval-settled', 'approval-cancelled', 'async-question', 'async-answered', 'keyless-pending', 'chat'])
    if (kind === 'approval-pending') events.push(base(sessionId, index, 'approval_request', 'pending', { requestId, kind: 'question' }))
    else if (kind === 'approval-settled') events.push(base(sessionId, index, 'approval_request', 'success', { requestId, kind: 'question', submittedAnswer: 'ok' }))
    else if (kind === 'approval-cancelled') events.push(base(sessionId, index, 'approval_request', 'cancelled', { requestId, kind: 'question', interactionExpired: true }))
    else if (kind === 'async-question') events.push(base(sessionId, index, 'agent_message', 'running', { id: `q${index}`, delivery: 'async', questions: [{ id: 'one', question: '继续吗？' }] }))
    else if (kind === 'async-answered') events.push(base(sessionId, index, 'agent_message', 'success', { id: `q${index}`, delivery: 'async', questions: [{ id: 'one', question: '继续吗？' }], submittedAnswer: '继续' }))
    else if (kind === 'keyless-pending') events.push(base(sessionId, index, 'approval_request', 'pending', { kind: 'question' }))
    else events.push(base(sessionId, index, 'agent_message', 'success', { id: `m${index}`, text: '正文' }))
  }
  return events
}

const sorted = (map: PendingInteractionIds): PendingInteractionIds =>
  Object.fromEntries(Object.entries(map).map(([id, keys]) => [id, [...keys].sort()]))
const scans = new SessionPendingScans()
for (let trial = 0; trial < 60; trial++) {
  const eventsBySession: Record<string, UAEvent[]> = {}
  for (const id of ['a', 'b', 'c', 'd']) if (random() > 0.2) eventsBySession[id] = randomEvents(id)
  const hydrated: Hydrated = Object.fromEntries(Object.keys(eventsBySession).map(id => [id, random() > 0.5]))
  const statuses: Statuses = Object.fromEntries(Object.keys(eventsBySession).map(id => [id, pick(['idle', 'running', 'awaiting-approval'])]))
  const previous: PendingInteractionIds = random() > 0.5
    ? { a: ['request:r0', PENDING_STATUS_KEY], b: ['request:r2'], gone: ['request:r1'] }
    : {}
  const expected = reference(previous, eventsBySession, hydrated, statuses)
  const actual = reconcileSidebarPending(previous, eventsBySession, hydrated, statuses, scans)
  assert.deepEqual(sorted(actual.pending), sorted(expected.pending), `trial ${trial}: pending key sets match the reference`)
  assert.deepEqual([...actual.flagged].sort(), [...expected.flagged].sort(), `trial ${trial}: flagged sessions match the reference`)
  const again = reconcileSidebarPending(actual.pending, eventsBySession, hydrated, statuses, scans)
  assert.equal(again.pending, actual.pending, `trial ${trial}: an unchanged pass reuses the previous object`)
}

// Cache: unchanged arrays reuse the projection; a replaced array is rescanned.
const first = [base('s', 1, 'approval_request', 'pending', { requestId: 'r1' })]
const scanCache = new SessionPendingScans()
const projection = scanCache.scan('s', first)
assert.equal(scanCache.scan('s', first), projection, 'the same array reuses the cached projection')
const replaced = [...first]
const rescanned = scanCache.scan('s', replaced)
assert.notEqual(rescanned, projection, 'a replaced array is rescanned')
assert.deepEqual(rescanned.entries, projection.entries)
reconcileSidebarPending({}, {}, {}, {}, scanCache)
assert.notEqual(scanCache.scan('s', replaced), rescanned, 'reconciling without a session drops its cached projection')
scanCache.retain([])
assert.notEqual(scanCache.scan('s', replaced), rescanned, 'retain drops removed sessions')

// Direct projection: last event wins, matching a sequential add/delete walk.
const sequence = [
  base('s', 1, 'approval_request', 'pending', { requestId: 'r1' }),
  base('s', 2, 'approval_request', 'success', { requestId: 'r1', submittedAnswer: 'ok' }),
  base('s', 3, 'approval_request', 'pending', { requestId: 'r1' })
]
assert.deepEqual(scanSessionPendingEvents(sequence).entries, [['r1', true]], 'pending after the latest answer')
assert.equal(scanSessionPendingEvents([base('s', 1, 'approval_request', 'pending', { kind: 'question' })]).flagged, true,
  'a request without an id is still surfaced for the pending dot')
console.log('sidebar-pending-scan: reference parity, cache reuse and keyless requests passed')
