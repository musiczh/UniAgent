import assert from 'node:assert/strict'
import { existsSync, statSync } from 'node:fs'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeepSeekEventStore } from '../src/main/deepseekEventStore.ts'
const dir = await mkdtemp(join(tmpdir(), 'ua-dsh-events-'))
const stores: DeepSeekEventStore[] = []
const open = (directory = dir, limit?: number, timeoutMs?: number) => {
  const store = new DeepSeekEventStore(directory, undefined, limit, timeoutMs)
  stores.push(store)
  return store
}
const snapshot = (sessionId: string, seq: number, text: string, type = 'reasoning', state = 'running'): any =>
  ({ sessionId, seq, ts: seq, type, state, payload: { id: 'thinking', text } })
try {
  const store = open()
  const base:any = { sessionId:'s_fixture', seq:1, ts:1, type:'agent_message', state:'running', payload:{id:'reply',text:'part'} }
  store.append('s_fixture',base)
  store.append('s_fixture',{...base,seq:2,state:'success',payload:{id:'reply',text:'complete'}})
  store.append('s_fixture',{...base,seq:3,type:'user_message',payload:{id:'question',text:'next'}})
  store.append('s_fixture',{...base,seq:4,type:'approval_request',state:'pending',payload:{requestId:'approval',kind:'command',params:{rawInput:{command:'pwd'}}}})
  store.append('s_fixture',{...base,seq:5,type:'approval_request',state:'success',payload:{requestId:'approval',resolved:true,submittedAnswer:{optionId:'allow-once'}}})
  store.append('s_fixture',{...base,seq:6,type:'approval_request',state:'pending',payload:{requestId:'orphan',kind:'command'}})
  await store.flush()
  await appendFile(join(dir,'s_fixture.jsonl'), 'null\n{"truncated":\n')
  const restored = await open().load('s_fixture')
  assert.deepEqual(restored.filter(e=>e.type!=='approval_request').map(e=>e.payload.text),['complete','next'])
  const approval = restored.find(e=>e.type==='approval_request')!
  assert.equal(approval.payload.kind,'command')
  assert.equal(approval.payload.params.rawInput.command,'pwd')
  assert.equal(approval.payload.submittedAnswer.optionId,'allow-once')
  const orphan = restored.find(e=>e.payload.requestId==='orphan')!
  assert.equal(orphan.state,'cancelled')
  assert.equal(orphan.payload.interactionExpired,true)
  await store.delete('s_fixture'); assert.deepEqual(await store.load('s_fixture'),[])
  for (let seq = 0; seq < 20_000; seq++) store.append('s_fixture', { ...base, seq, payload: { id: 'reply', text: 'x'.repeat(1000) + seq } })
  assert.ok(store.stats().historyQueuedBytes < 64 * 1024, 'pending cumulative snapshots stay bounded')
  const completed = await store.load('s_fixture')
  assert.equal(completed.length, 1)
  assert.equal(completed[0].seq, 19_999, 'disk snapshots retain the latest sequence watermark')
  assert.ok(completed[0].payload.text.endsWith('19999'))
  // A replace/delete is ordered after every pending append; old writes cannot resurrect history.
  store.append('s_fixture', base)
  await store.replace('s_fixture', [{ ...base, seq: 100, payload: { id: 'replacement', text: 'replaced' } }])
  assert.deepEqual((await store.load('s_fixture')).map(e => e.payload.text), ['replaced'])
  store.append('s_fixture', base)
  await store.delete('s_fixture')
  assert.deepEqual(await store.load('s_fixture'), [])
  assert.throws(() => store.append('../escape', base), /invalid_session_id/)
  const saturated = open(join(dir, 'saturated'), 100)
  saturated.append('s_fixture', base)
  await assert.rejects(saturated.flush(), /history_write_queue_full/)
  assert.equal(saturated.stats().historyQueuedBytes, 0, 'failed queues release retained data and surface failure')
  const blocked = join(dir,'blocked')
  await writeFile(blocked,'not a directory')
  const unavailable = open(blocked)
  assert.doesNotThrow(()=>unavailable.append('s_fixture',base))
  await assert.rejects(unavailable.flush())
  await assert.rejects(unavailable.load('s_fixture'), 'a failed history must not be reported as empty')
  const closing = open(join(dir, 'closing'))
  closing.append('s_fixture', base)
  const closed = closing.close()
  closing.append('s_fixture', { ...base, payload: { id: 'late', text: 'must not enter a closing store' } })
  assert.equal(closing.close(), closed, 'concurrent closes join the same flush')
  await closed
  assert.deepEqual((await open(join(dir, 'closing')).load('s_fixture')).map(e => e.payload.text), ['part'])

  // Two DeepSeek sessions stream a large cumulative reasoning snapshot token by token.
  // Batching must stay per session, never let the queue approach the limit, and never
  // rewrite the whole snapshot to disk on every token.
  const streaming = open(join(dir, 'streaming'))
  const big = 'x'.repeat(100 * 1024)
  let maxQueued = 0
  for (let seq = 0; seq < 900; seq++) {
    streaming.append('s_a', snapshot('s_a', seq, big))
    streaming.append('s_b', snapshot('s_b', seq, big))
    maxQueued = Math.max(maxQueued, streaming.stats().historyQueuedBytes)
  }
  assert.ok(maxQueued < 2 * 1024 * 1024, 'interleaved sessions batch per session instead of queueing every token')
  assert.ok(maxQueued < 8 * 1024 * 1024, 'no history_write_queue_full pressure while streaming two sessions')
  assert.equal(streaming.hasSessionFailure('s_a'), false)
  assert.equal(streaming.hasSessionFailure('s_b'), false)
  const streamedA = await streaming.load('s_a')
  assert.equal(streamedA.length, 1)
  assert.equal(streamedA[0].seq, 899, 'the latest cumulative snapshot is what gets persisted')
  assert.equal(streamedA[0].payload.text.length, big.length)
  assert.equal((await streaming.load('s_b'))[0].seq, 899, 'the second interleaved session keeps its own latest snapshot')
  assert.ok(existsSync(join(dir, 'streaming', 's_a.jsonl')))
  assert.ok(statSync(join(dir, 'streaming', 's_a.jsonl')).size < 2 * 1024 * 1024, 'throttled snapshots do not grow the transcript per token')

  // One saturated session must not poison every session sharing the worker.
  const isolated = open(join(dir, 'isolated'), 4096)
  isolated.append('s_heavy', snapshot('s_heavy', 1, 'y'.repeat(64 * 1024)))
  assert.equal(isolated.hasSessionFailure('s_heavy'), true, 'only the oversized session fails')
  assert.equal(isolated.stats().historyQueuedBytes, 0, 'the failed queue releases its retained payload')
  await assert.rejects(isolated.load('s_heavy'), /history_write_queue_full/, 'a damaged transcript is never reported as empty')
  await assert.rejects(isolated.flush('s_heavy'), /history_write_queue_full/)
  await assert.rejects(isolated.flush(), /history_write_queue_full/, 'a global flush still surfaces the outstanding failure')
  isolated.append('s_healthy', { sessionId: 's_healthy', seq: 1, ts: 1, type: 'agent_message', state: 'success', payload: { id: 'reply', text: 'ok' } } as any)
  await isolated.flush('s_healthy')
  assert.deepEqual((await isolated.load('s_healthy')).map(e => e.payload.text), ['ok'], 'unrelated sessions keep reading and writing')
  assert.deepEqual(await isolated.load('s_fresh'), [], 'an untouched session still reads an honest empty history')
  await isolated.replace('s_heavy', [{ sessionId: 's_heavy', seq: 1, ts: 1, type: 'agent_message', state: 'success', payload: { id: 'reply', text: 'recovered' } } as any])
  assert.equal(isolated.hasSessionFailure('s_heavy'), false, 'replace rebuilds a clean transcript')
  assert.deepEqual((await isolated.load('s_heavy')).map(e => e.payload.text), ['recovered'])
  isolated.append('s_heavy', snapshot('s_heavy', 2, 'y'.repeat(64 * 1024)))
  assert.equal(isolated.hasSessionFailure('s_heavy'), true)
  await isolated.delete('s_heavy')
  assert.equal(isolated.hasSessionFailure('s_heavy'), false, 'delete also clears the failure')
  assert.deepEqual(await isolated.load('s_heavy'), [])

  // A throttled streaming snapshot must neither delay another session's immediate
  // write/read nor be flushed early by that other session's work.
  const scheduling = open(join(dir, 'scheduling'))
  const started = Date.now()
  scheduling.append('s_slow', snapshot('s_slow', 1, 'z'.repeat(300 * 1024)))
  scheduling.append('s_fast', { sessionId: 's_fast', seq: 1, ts: 1, type: 'agent_message', state: 'success', payload: { id: 'reply', text: 'written' } } as any)
  await scheduling.flush('s_fast')
  assert.equal(existsSync(join(dir, 'scheduling', 's_fast.jsonl')), true, 'another session writes immediately')
  assert.equal(scheduling.stats().historyPendingJobs, 1, 'the streaming snapshot stays queued for its own window')
  assert.equal(existsSync(join(dir, 'scheduling', 's_slow.jsonl')), false, 'a pending streaming snapshot is not flushed early')
  assert.deepEqual((await scheduling.load('s_fast')).map(e => e.payload.text), ['written'])
  assert.equal(existsSync(join(dir, 'scheduling', 's_slow.jsonl')), false, 'reading one session never materializes another')
  assert.ok(Date.now() - started < 1000, 'the non-blocking fixture must finish inside the streaming throttle window')
  const slowed = await scheduling.load('s_slow')
  assert.equal(slowed.length, 1)
  assert.equal(slowed[0].payload.text.length, 300 * 1024, 'an explicit read materializes the complete snapshot')

  // A worker that never answers must be bounded, terminated and rebuilt.
  const timedOut = open(join(dir, 'timeout'), undefined, 50)
  const createTimedOutWorker = (timedOut as any).createWorker.bind(timedOut)
  let workers = 0
  ;(timedOut as any).createWorker = () => {
    workers += 1
    if (workers > 1) return createTimedOutWorker()
    // Simulates a hung worker: accepts the request but never replies.
    const hung = { ref() {}, unref() {}, postMessage() {}, on() {}, terminate: async () => 0 }
    ;(timedOut as any).worker = hung
    return hung
  }
  // The request deadline is unref'd on purpose, so the test keeps the loop alive.
  const keepAlive = setInterval(() => {}, 100)
  try {
    await assert.rejects(timedOut.load('s_hung'), /history_worker_timeout/, 'a silent worker request times out')
  } finally { clearInterval(keepAlive) }
  assert.equal(workers, 1, 'the hung worker is not reused for the next request')
  timedOut.append('s_after_timeout', { sessionId: 's_after_timeout', seq: 1, ts: 1, type: 'agent_message', state: 'success', payload: { id: 'reply', text: 'rebuilt' } } as any)
  assert.deepEqual((await timedOut.load('s_after_timeout')).map(e => e.payload.text), ['rebuilt'], 'the rebuilt worker serves healthy sessions')

  // A worker crash during an append loses the write: the session must be failed,
  // never silently "flushed" and later read back as empty.
  const crashing = open(join(dir, 'crashing'))
  crashing.append('s_torn', { sessionId: 's_torn', seq: 1, ts: 1, type: 'agent_message', state: 'success', payload: { id: 'reply', text: 'only copy' } } as any)
  assert.ok((crashing as any).active?.sessionId === 's_torn', 'the append is in flight when the worker dies')
  await (crashing as any).worker.terminate()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(crashing.hasSessionFailure('s_torn'), true, 'an interrupted append fails its session')
  await assert.rejects(crashing.flush('s_torn'), /history_worker_exited/, 'flush never pretends the lost write is durable')
  await assert.rejects(crashing.load('s_torn'), /history_worker_exited/, 'a lost transcript is never reported as empty')
  crashing.append('s_safe', { sessionId: 's_safe', seq: 1, ts: 1, type: 'agent_message', state: 'success', payload: { id: 'reply', text: 'safe' } } as any)
  assert.deepEqual((await crashing.load('s_safe')).map(e => e.payload.text), ['safe'], 'healthy sessions use the rebuilt worker')

  // Three consecutive crashes are unrecoverable: later appends must also be marked.
  const crashOnce = async (sessionId: string) => {
    crashing.append(sessionId, { sessionId, seq: 1, ts: 1, type: 'agent_message', state: 'success', payload: { id: 'reply', text: 'lost ' + sessionId } } as any)
    const worker = (crashing as any).worker
    assert.ok(worker, 'each crash attempt owns a fresh worker')
    await worker.terminate()
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  await crashOnce('s_crash2')
  await crashOnce('s_crash3')
  assert.equal(crashing.hasSessionFailure('s_crash3'), true)
  assert.equal(crashing.hasSessionFailure('s_untouched'), false, 'two crashes are still recoverable')
  await crashOnce('s_crash4')
  assert.equal(crashing.hasSessionFailure('s_crash4'), true)
  assert.equal(crashing.hasSessionFailure('s_untouched'), true, 'a fatal worker invalidates every session')
  crashing.append('s_native', { sessionId: 's_native', seq: 1, ts: 1, type: 'agent_message', state: 'success', payload: { id: 'reply', text: 'after fatal' } } as any)
  assert.equal(crashing.hasSessionFailure('s_native'), true, 'appends after a fatal worker mark their session')
  assert.equal((crashing as any).sessionFailures.has('s_native'), true)
  await assert.rejects(crashing.flush('s_native'), /history_worker_exited/)
  await assert.rejects(crashing.load('s_native'), /history_worker_exited/)

  // Only pending append backlog counts against the quota: an in-flight heavy write
  // (or a queued large replace) must never fail another session's small append.
  const weighted = open(join(dir, 'weighted'), 4096)
  const heavyEvent = (sessionId: string, text: string): any =>
    ({ sessionId, seq: 1, ts: 1, type: 'agent_message', state: 'success', payload: { id: 'reply', text } })
  weighted.append('s_busy', heavyEvent('s_busy', 'h'.repeat(1700))) // ~3.7 KiB, in flight
  assert.ok((weighted as any).active?.sessionId === 's_busy', 'the heavy write is in flight, not queued')
  weighted.append('s_light', heavyEvent('s_light', 'l'.repeat(40))) // ~400 B
  assert.equal(weighted.hasSessionFailure('s_light'), false, 'an in-flight heavy write never fails a light session')
  await weighted.flush('s_light')
  assert.deepEqual((await weighted.load('s_light')).map(e => e.payload.text.length), [40], 'the light session still lands')
  await weighted.flush('s_busy')
  assert.deepEqual((await weighted.load('s_busy')).map(e => e.payload.text.length), [1700])
  // Same trap with a queued (not in-flight) large replace.
  weighted.append('s_busy2', heavyEvent('s_busy2', 'h'.repeat(1700)))
  assert.ok((weighted as any).active?.sessionId === 's_busy2')
  weighted.replace('s_heavy2', [heavyEvent('s_heavy2', 'r'.repeat(1700))])
  weighted.append('s_light2', heavyEvent('s_light2', 'l'.repeat(40)))
  assert.equal(weighted.hasSessionFailure('s_light2'), false, 'a queued heavy replace never fails a light session')
  assert.equal(weighted.hasSessionFailure('s_heavy2'), false)
  await weighted.flush()
  assert.deepEqual((await weighted.load('s_light2')).map(e => e.payload.text.length), [40])
  assert.deepEqual((await weighted.load('s_heavy2')).map(e => e.payload.text.length), [1700])

  // Repeated timeouts stay isolated from worker crash fatality: three timeouts
  // never permanently kill the shared store for healthy sessions.
  const multiTimeout = open(join(dir, 'multi-timeout'), undefined, 40)
  const realMultiCreate = (multiTimeout as any).createWorker.bind(multiTimeout)
  ;(multiTimeout as any).createWorker = () => {
    const worker = realMultiCreate()
    const realPost = worker.postMessage.bind(worker)
    worker.postMessage = (message: any) => {
      if (message.kind === 'load' && /^s_t\d+$/.test(String(message.sessionId || ''))) return
      realPost(message)
    }
    return worker
  }
  multiTimeout.append('s_healthy_disk', heavyEvent('s_healthy_disk', 'saved'))
  await multiTimeout.flush('s_healthy_disk')
  const keepAlive2 = setInterval(() => {}, 50)
  try {
    for (const sid of ['s_t1', 's_t2', 's_t3', 's_t4']) {
      await assert.rejects(multiTimeout.load(sid), /history_worker_timeout/)
    }
    assert.equal(multiTimeout.hasSessionFailure('s_healthy_disk'), false)
    assert.deepEqual((await multiTimeout.load('s_healthy_disk')).map(e => e.payload.text), ['saved'])
    multiTimeout.append('s_after_multi_timeout', heavyEvent('s_after_multi_timeout', 'fresh'))
    await multiTimeout.flush('s_after_multi_timeout')
    assert.deepEqual((await multiTimeout.load('s_after_multi_timeout')).map(e => e.payload.text), ['fresh'])
  } finally { clearInterval(keepAlive2) }

  // An earlier replace finishing after a newer append was dropped must not erase
  // the newer session failure; only a subsequent replace clears it.
  const ordered = open(join(dir, 'ordered-failures'), 4096)
  const realOrderedCreate = (ordered as any).createWorker.bind(ordered)
  let holdFirstReplace = true
  ;(ordered as any).createWorker = () => {
    const worker = realOrderedCreate()
    const realPost = worker.postMessage.bind(worker)
    worker.postMessage = (message: any) => {
      if (holdFirstReplace && message.kind === 'replace') {
        holdFirstReplace = false
        setTimeout(() => realPost(message), 25)
        return
      }
      realPost(message)
    }
    return worker
  }
  const firstReplace = ordered.replace('s_race', [heavyEvent('s_race', 'first')])
  assert.ok((ordered as any).active?.kind === 'replace', 'the earlier replace is in flight')
  ordered.append('s_race', { ...heavyEvent('s_race', 'y'.repeat(4000)), seq: 2 })
  assert.equal(ordered.hasSessionFailure('s_race'), true, 'newer append exceeded quota and failed the session')
  await firstReplace
  assert.equal(ordered.hasSessionFailure('s_race'), true, 'an older replace receipt must not clear a newer append drop')
  await assert.rejects(ordered.flush('s_race'), /history_write_queue_full/)
  await assert.rejects(ordered.load('s_race'), /history_write_queue_full/)
  await ordered.replace('s_race', [
    heavyEvent('s_race', 'first'),
    { sessionId: 's_race', seq: 2, ts: 2, type: 'agent_message', state: 'success', payload: { id: 'reply-2', text: 'second' } } as any
  ])
  assert.equal(ordered.hasSessionFailure('s_race'), false, 'a subsequent replace clears the older failure')
  assert.deepEqual((await ordered.load('s_race')).map(e => e.payload.text), ['first', 'second'])

  // Same race when the session is ALREADY failed before replace starts: a dropped
  // append during the in-flight replace must advance the failure generation.
  const rebuild = open(join(dir, 'rebuild-failures'), 4096)
  const realRebuildCreate = (rebuild as any).createWorker.bind(rebuild)
  let holdRebuildReplace = true
  ;(rebuild as any).createWorker = () => {
    const worker = realRebuildCreate()
    const realPost = worker.postMessage.bind(worker)
    worker.postMessage = (message: any) => {
      if (holdRebuildReplace && message.kind === 'replace') {
        holdRebuildReplace = false
        setTimeout(() => realPost(message), 25)
        return
      }
      realPost(message)
    }
    return worker
  }
  rebuild.append('s_rebuild', heavyEvent('s_rebuild', 'o'.repeat(6000)))
  assert.equal(rebuild.hasSessionFailure('s_rebuild'), true, 'session is already failed before replace starts')
  const rebuildReplace = rebuild.replace('s_rebuild', [heavyEvent('s_rebuild', 'first')])
  assert.ok((rebuild as any).active?.kind === 'replace', 'the cleanup replace is in flight')
  rebuild.append('s_rebuild', { sessionId: 's_rebuild', seq: 2, ts: 2, type: 'agent_message', state: 'success', payload: { id: 'reply-2', text: 'lost during rebuild' } } as any)
  await rebuildReplace
  assert.equal(rebuild.hasSessionFailure('s_rebuild'), true, 'a drop during an in-flight replace must keep the session failed')
  await assert.rejects(rebuild.flush('s_rebuild'), /history_write_queue_full/)
  await assert.rejects(rebuild.load('s_rebuild'), /history_write_queue_full/)
  await rebuild.replace('s_rebuild', [
    heavyEvent('s_rebuild', 'first'),
    { sessionId: 's_rebuild', seq: 2, ts: 2, type: 'agent_message', state: 'success', payload: { id: 'reply-2', text: 'second' } } as any
  ])
  assert.equal(rebuild.hasSessionFailure('s_rebuild'), false)
  assert.deepEqual((await rebuild.load('s_rebuild')).map(e => e.payload.text), ['first', 'second'])
} finally { await Promise.allSettled(stores.map(store => store.close())); await rm(dir,{recursive:true,force:true}) }
console.log('deepseek-event-store: persisted conversation survives restart without duplicate chunks')
