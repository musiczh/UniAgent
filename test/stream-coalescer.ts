import assert from 'node:assert/strict'
import { StreamCoalescer, type StreamTextEvent } from '../src/main/streamCoalescer'

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const snapshot = (id: string, text: string, type: StreamTextEvent['type'] = 'reasoning'): StreamTextEvent =>
  ({ type, state: 'running', payload: { id, text } })

// The first frame after an idle gap is immediate so a reply never waits for the window;
// the rest of a token burst collapses into one snapshot with the newest cumulative text.
const first: StreamTextEvent[] = []
const coalescer = new StreamCoalescer(event => first.push(event), 20)
coalescer.push(snapshot('reasoning:1', 'x'))
assert.equal(first.length, 1, 'the first streamed frame publishes immediately')
assert.equal(first[0].payload.text, 'x')
for (let i = 2; i <= 500; i++) coalescer.push(snapshot('reasoning:1', 'x'.repeat(i)))
assert.equal(first.length, 1, 'intermediate deltas are held')
assert.equal(coalescer.size, 1, 'only the latest text per streamed item is kept')
await sleep(40)
assert.equal(first.length, 2)
assert.equal(first[1].payload.text.length, 500, 'the latest cumulative text is published')
coalescer.flush()
assert.equal(first.length, 2, 'flush is idempotent')

// Separate streamed items keep their own snapshot in first-seen order.
const ordered: StreamTextEvent[] = []
const manual = new StreamCoalescer(event => ordered.push(event), 1_000)
manual.push(snapshot('reasoning:2', 'second'))
manual.push(snapshot('message:1', 'answer', 'agent_message'))
manual.push(snapshot('reasoning:2', 'second, updated'))
assert.equal(ordered.length, 1, 'the first item publishes immediately')
manual.flush()
assert.deepEqual(ordered.map(event => [event.type, event.payload.id, event.payload.text]), [
  ['reasoning', 'reasoning:2', 'second'],
  ['agent_message', 'message:1', 'answer'],
  ['reasoning', 'reasoning:2', 'second, updated']
], 'every streamed item is published with its newest text')

// Timer-driven listener failures are handed to the owner instead of escaping as
// uncaught exceptions while the runner still looks alive.
const failures: unknown[] = []
const failing = new StreamCoalescer(() => { throw new Error('listener exploded') }, 15, error => failures.push(error))
failing.push(snapshot('reasoning:1', 'boom'))
assert.equal(failures.length, 1, 'an immediate publish failure is reported to the owner')
failing.push(snapshot('reasoning:1', 'boom2'))
failing.push(snapshot('reasoning:1', 'boom3'))
await sleep(30)
assert.equal(failures.length, 2, 'a timer-driven publish failure is reported instead of escaping')
assert.equal((failures[0] as Error).message, 'listener exploded')

// dispose() drops anything still pending.
const dropped: StreamTextEvent[] = []
const disposed = new StreamCoalescer(event => dropped.push(event), 100)
disposed.push(snapshot('reasoning:3', 'first'))
disposed.push(snapshot('reasoning:3', 'dropped'))
disposed.dispose()
await sleep(30)
assert.equal(dropped.length, 1, 'pending snapshots are discarded after dispose')
assert.equal(disposed.size, 0)
console.log('stream-coalescer: bounded snapshots keep the newest cumulative text')
