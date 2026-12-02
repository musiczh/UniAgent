import assert from 'node:assert/strict'
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeepSeekEventStore } from '../src/main/deepseekEventStore'
import { Orchestrator } from '../src/main/orchestrator'
import { SessionStore } from '../src/main/sessionStore'
import type { AgentDef } from '../src/shared/types'

const directory = await mkdtemp(join(tmpdir(), 'ua-history-performance-'))
const store = new SessionStore(join(directory, 'sessions.json'))
const history = new DeepSeekEventStore(join(directory, 'deepseek', 'events'))
const host = new Orchestrator(() => undefined, store)
let timer: ReturnType<typeof setInterval> | undefined
try {
  // Exercise legacy, uncoalesced files. Fixture generation is outside the measured load.
  await history.replace('s_fixture', [])
  const file = await open(join(directory, 'deepseek', 'events', 's_fixture.jsonl'), 'a')
  try {
    for (let seq = 0; seq < 4096; seq++) await file.write(JSON.stringify({ sessionId: 's_fixture', seq, ts: seq,
      type: 'agent_message', state: 'running', payload: { id: 'reply', text: 'x'.repeat(8192) + seq } }) + '\n')
  } finally { await file.close() }
  let ticks = 0
  timer = setInterval(() => { ticks++ }, 1)
  const loaded = await history.load('s_fixture')
  clearInterval(timer)
  assert.ok(ticks > 0, 'legacy JSON parsing must allow the main event loop to keep responding')
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].seq, 4095)
  store.saveOrThrow([{ id: 's_fixture', title: 'fixture', config: { agentId: 'deepseek', workdir: directory },
    status: 'idle', createdAt: 1, updatedAt: 1, archived: true }])
  await host.loadPersisted()
  assert.deepEqual((host as any).events.get('s_fixture'), [], 'archived startup history is not retained in the main cache')
  assert.equal((host as any).seqRefs.get('s_fixture').n, 4096, 'discarding a cache must preserve the sequence watermark')
  assert.equal((await host.getEvents('s_fixture'))[0].seq, 4095)
  host.setArchived('s_fixture', true)
  await host.flushSessionLogs()
  assert.deepEqual((host as any).events.get('s_fixture'), [], 'archive releases only after pending persistence is flushed')
  host.setArchived('s_fixture', false)
  assert.equal((await host.getEvents('s_fixture'))[0].payload.text, loaded[0].payload.text)
  ;(host as any).record('s_fixture', { type: 'system_notice', payload: { text: 'after resume' } })
  assert.equal((await host.getEvents('s_fixture')).at(-1)!.seq, 4096)
  await host.flushSessionLogs()
  assert.equal((await history.load('s_fixture')).at(-1)!.payload.text, 'after resume')
  const cached = (host as any).events.get('s_fixture')
  host.setArchived('s_fixture', true)
  host.setArchived('s_fixture', false)
  await host.flushSessionLogs()
  assert.equal((host as any).events.get('s_fixture'), cached, 'a fast restore cancels the deferred archive eviction')
  host.setArchived('s_fixture', true)
  await host.flushSessionLogs()
  const reading = host.getEvents('s_fixture')
  await host.deleteSession('s_fixture')
  assert.deepEqual(await reading, [], 'a late history read cannot resurrect a deleted session')
  assert.equal((host as any).events.has('s_fixture'), false)

  // A brand new DeepSeek session cannot have a transcript on disk, so its first
  // read must not depend on history persistence; a restored one still must.
  const brokenRoot = join(directory, 'broken')
  await mkdir(brokenRoot, { recursive: true })
  await writeFile(join(brokenRoot, 'deepseek'), 'not a directory')
  const brokenSessions = new SessionStore(join(brokenRoot, 'sessions.json'))
  brokenSessions.saveOrThrow([{ id: 's_restored', title: 'restored', config: { agentId: 'deepseek', workdir: directory },
    status: 'idle', createdAt: 1, updatedAt: 1 }])
  const deepseekAgent: AgentDef = { id: 'deepseek', name: 'DeepSeek Harness', bin: 'dsh', adapter: 'deepseek', icon: '', installed: true,
    models: [], capabilities: { protocol: 'web', modelSelect: true, reasoningEffort: true, steer: false,
      permissionModes: [{ id: 'full-access', label: 'Full access' }, { id: 'read-only', label: 'Read only' }] } }
  const brokenHost = new Orchestrator(id => (id === 'deepseek' ? deepseekAgent : undefined),
    brokenSessions, join(brokenRoot, 'artifacts'), join(brokenRoot, 'logs'))
  try {
    await brokenHost.loadPersisted()
    await assert.rejects(brokenHost.getEvents('s_restored'), /ENOTDIR|not a directory/i,
      'a restored session still hydrates from disk and keeps its failure')
    const created = brokenHost.registerTaskSession({ agentId: 'deepseek', workdir: directory }, '新任务', 's_new_task',
      { requestId: 'req-new', inputId: 'input-new', phase: 'provisioning', delivery: 'registered', inputText: 'hello', events: [] })
    const brokenEvents = (brokenHost as any).deepseekEvents
    const loads: string[] = []
    const realLoad = brokenEvents.load.bind(brokenEvents)
    brokenEvents.load = (id: string) => { loads.push(id); return realLoad(id) }
    assert.deepEqual(await brokenHost.getEvents(created.id), [], 'a fresh session reads its empty in-memory history')
    assert.deepEqual(loads, [], 'a brand new DeepSeek session never reads a transcript that cannot exist')
    brokenHost.setArchived(created.id, true)
    await brokenHost.flushSessionLogs()
  } finally { await brokenHost.closeSessionLogs().catch(() => undefined) }

  // A session whose persistence broke holds the only remaining copy in memory:
  // neither the LRU nor archiving may discard it, and reads must still see it.
  const guardedSessions = new SessionStore(join(directory, 'guarded-sessions.json'))
  const guardedHost = new Orchestrator(id => (id === 'deepseek' ? deepseekAgent : undefined),
    guardedSessions, join(directory, 'guarded-artifacts'), join(directory, 'guarded-logs'))
  try {
    guardedHost.registerTaskSession({ agentId: 'deepseek', workdir: directory }, '守护会话', 's_guarded',
      { requestId: 'req-guarded', inputId: 'input-guarded', phase: 'provisioning', delivery: 'registered', inputText: 'guard', events: [] })
    ;(guardedHost as any).record('s_guarded', { type: 'agent_message', state: 'success', payload: { id: 'reply', text: 'only copy' } })
    const guardedEvents = (guardedHost as any).deepseekEvents
    assert.equal(guardedEvents.active?.sessionId, 's_guarded', 'the write is in flight when the worker dies')
    // Crash the worker mid-append: that write is lost, so memory is the only copy.
    await guardedEvents.worker.terminate()
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(guardedEvents.hasSessionFailure('s_guarded'), true, 'an append interrupted by a crash fails the session')
    await assert.rejects(guardedEvents.flush('s_guarded'), /history_worker_exited/, 'a failed session never reports a durable flush')
    ;(guardedHost as any).eventCacheLimits.maxEvents = 1
    assert.equal((guardedHost as any).isEventCacheEvictable('s_guarded'), false, 'a failed session is never LRU-evictable')
    ;(guardedHost as any).evictEventCache()
    assert.deepEqual(((guardedHost as any).events.get('s_guarded') as { payload: { text: string } }[]).map(e => e.payload.text),
      ['only copy'], 'the LRU keeps the only in-memory copy')
    guardedHost.setArchived('s_guarded', true)
    await new Promise(resolve => setTimeout(resolve, 10))
    await guardedHost.flushSessionLogs().catch(() => undefined)
    assert.deepEqual(((guardedHost as any).events.get('s_guarded') as { payload: { text: string } }[]).map(e => e.payload.text),
      ['only copy'], 'archiving keeps the only in-memory copy when its flush fails')
    assert.deepEqual((await guardedHost.getEvents('s_guarded')).map(e => e.payload.text), ['only copy'], 'and the events stay readable')
  } finally { await guardedHost.closeSessionLogs().catch(() => undefined) }
} finally {
  if (timer) clearInterval(timer)
  await Promise.allSettled([history.close(), host.closeSessionLogs()])
  await rm(directory, { recursive: true, force: true })
}
console.log('deepseek-history-performance: background legacy parsing, archived cache release and sequence-safe restore passed')
