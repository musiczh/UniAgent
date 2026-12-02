import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentDef, Session } from '../src/shared/types'

const directory = await mkdtemp(join(tmpdir(), 'ua-orchestrator-event-cache-'))
const previousHome = process.env.HOME
const previousUserData = process.env.UNIAGENT_USER_DATA
process.env.HOME = directory
process.env.UNIAGENT_USER_DATA = join(directory, 'user-data')

const [{ Orchestrator }, { SessionStore }] = await Promise.all([
  import('../src/main/orchestrator'),
  import('../src/main/sessionStore')
])

async function writeCodexRollout(nativeId: string, turns: Array<{ user: string; reply: string }>): Promise<void> {
  const dir = join(directory, '.codex', 'sessions', '2026', '11', '24')
  await mkdir(dir, { recursive: true })
  const lines: string[] = [JSON.stringify({ type: 'session_meta', payload: { id: nativeId, cwd: directory } })]
  for (const turn of turns) {
    lines.push(JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: turn.user } }))
    lines.push(JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: turn.reply } }))
  }
  await writeFile(join(dir, `rollout-2026-11-24T00-00-00-${nativeId}.jsonl`), lines.join('\n') + '\n')
}

const agent: AgentDef = {
  id: 'codex',
  name: 'Codex',
  adapter: 'codex',
  bin: '/usr/bin/true',
  installed: true,
  models: [],
  capabilities: { sessionLoad: true, sessionResume: true, permissionModes: [{ id: 'ask', label: '询问' }] }
}

const store = new SessionStore(join(directory, 'user-data', 'sessions.json'))
let host: InstanceType<typeof Orchestrator> | undefined

try {
  const sessions: Session[] = []
  const mkNativeId = (index: number) => `12345678-1234-4234-8234-${String(index).padStart(12, '0')}`
  for (let i = 1; i <= 6; i++) {
    const nativeId = mkNativeId(i)
    await writeCodexRollout(nativeId, [
      { user: `user-${i}-1`, reply: `reply-${i}-1 ` + 'x'.repeat(256) },
      { user: `user-${i}-2`, reply: `reply-${i}-2 ` + 'y'.repeat(256) }
    ])
    sessions.push({
      id: `s-${i}`,
      title: `s-${i}`,
      status: 'idle',
      createdAt: i,
      updatedAt: i,
      archived: i <= 2,
      nativeSessionId: nativeId,
      config: { agentId: 'codex', workdir: directory, permissionMode: 'ask' }
    })
  }
  // Extra fixtures for protection cases:
  const highWatermarkNative = mkNativeId(99)
  await writeCodexRollout(highWatermarkNative, [{ user: 'hw-u', reply: 'hw-a' }])
  sessions.push({
    id: 's-hw',
    title: 's-hw',
    status: 'idle',
    createdAt: 99,
    updatedAt: 99,
    nativeSessionId: highWatermarkNative,
    config: { agentId: 'codex', workdir: directory, permissionMode: 'ask' }
  })
  sessions.push({
    id: 's-mem-only',
    title: 's-mem-only',
    status: 'idle',
    createdAt: 100,
    updatedAt: 100,
    config: { agentId: 'codex', workdir: directory, permissionMode: 'ask' }
  })
  const localNoticeNative = mkNativeId(101)
  await writeCodexRollout(localNoticeNative, [{ user: 'notice-u', reply: 'notice-a' }])
  sessions.push({
    id: 's-local-notice',
    title: 's-local-notice',
    status: 'idle',
    createdAt: 101,
    updatedAt: 101,
    nativeSessionId: localNoticeNative,
    config: { agentId: 'codex', workdir: directory, permissionMode: 'ask' }
  })
  const queuedNative = mkNativeId(102)
  await writeCodexRollout(queuedNative, [{ user: 'queued-u', reply: 'queued-a' }])
  sessions.push({
    id: 's-queued',
    title: 's-queued',
    status: 'idle',
    createdAt: 102,
    updatedAt: 102,
    nativeSessionId: queuedNative,
    pendingQueue: [{ id: 'q-1', prompt: 'pending prompt', state: 'pending', acceptedAt: 1, attempts: 0 }],
    config: { agentId: 'codex', workdir: directory, permissionMode: 'ask' }
  })

  store.saveOrThrow(sessions)
  host = new (Orchestrator as any)(() => agent, store, undefined, undefined, undefined, undefined, undefined, undefined, {
    maxSessions: 3,
    maxEvents: 16,
    maxBytes: 64 * 1024
  })
  await host.loadPersisted()

  // Case A: loading 6 idle history sessions stays bounded and evicts archived first.
  for (const id of ['s-1', 's-2', 's-3', 's-4', 's-5', 's-6']) {
    await host.getEvents(id)
  }
  const cachedIdsAfter6 = () =>
    [...(host as any).events.entries()].filter(([, ev]: [string, unknown[]]) => ev.length > 0).map(([id]) => id)
  assert.ok(cachedIdsAfter6().length <= 3, `expected at most 3 cached sessions, got ${cachedIdsAfter6().length}`)
  assert.ok(host.performanceStats().bufferedEvents <= 16)
  assert.equal((host as any).events.get('s-1').length, 0, 'archived session s-1 must be evicted first')
  assert.equal((host as any).events.get('s-2').length, 0, 'archived session s-2 must be evicted first')

  // Reloading an evicted session preserves full conversation & deterministic seq 0..N-1.
  const reloaded1 = await host.getEvents('s-1')
  assert.equal(reloaded1.length, 4)
  assert.deepEqual(reloaded1.map(e => e.seq), [0, 1, 2, 3])

  // Case B: seqRefs high watermark must never regress after eviction + reload.
  await host.getEvents('s-hw')
  ;(host as any).seqRefs.get('s-hw').n = 51
  host.setVisibleSession(null)
  for (const id of ['s-3', 's-4', 's-5', 's-6']) await host.getEvents(id)
  assert.equal((host as any).events.get('s-hw').length, 0, 'idle s-hw should be evicted when cache overflows')
  const hwReloaded = await host.getEvents('s-hw')
  assert.deepEqual(hwReloaded.map(e => e.seq), [0, 1], 'reloaded events keep deterministic replay seq')
  ;(host as any).record('s-hw', { type: 'system_notice', payload: { kind: 'notice', text: 'after-eviction' } })
  const latestHw = await host.getEvents('s-hw')
  assert.ok(latestHw.at(-1)!.seq >= 51, `expected next seq >= 51, got ${latestHw.at(-1)!.seq}`)

  // Case C: protected sessions (visible, memory-only, unarchived local-only notice, queued) must not be evicted.
  host.setVisibleSession('s-3')
  await host.getEvents('s-3')
  ;(host as any).record('s-mem-only', { type: 'system_notice', payload: { kind: 'notice', text: 'memory-only' } })
  await host.getEvents('s-local-notice')
  host.reportRequirementSyncError('s-local-notice', '保留本地告警')
  await host.getEvents('s-queued')
  for (const id of ['s-4', 's-5', 's-6']) await host.getEvents(id)
  assert.ok((host as any).events.get('s-3').length > 0, 'visible session must not be evicted')
  assert.ok((host as any).events.get('s-mem-only').length > 0, 'memory-only session without nativeSessionId must not be evicted')
  assert.ok((host as any).events.get('s-local-notice').length > 0, 'unarchived session with local notice must not be evicted')
  assert.ok((host as any).events.get('s-queued').length > 0, 'session with queued work must not be evicted')

  // Case D: archiving a non-DeepSeek reloadable session releases its event cache after flush; fast restore cancels it.
  host.setVisibleSession(null)
  await host.getEvents('s-4')
  assert.ok((host as any).events.get('s-4').length > 0)
  host.setArchived('s-4', true)
  await host.flushSessionLogs()
  assert.deepEqual((host as any).events.get('s-4'), [], 'archiving a reloadable session releases cached events after flush')

  await host.getEvents('s-5')
  const cached5 = (host as any).events.get('s-5')
  assert.ok(cached5.length > 0)
  host.setArchived('s-5', true)
  host.setArchived('s-5', false)
  await host.flushSessionLogs()
  assert.equal((host as any).events.get('s-5'), cached5, 'fast unarchive cancels deferred archive eviction')

  console.log('orchestrator-event-cache: bounded LRU, watermark safety, eviction guards, archive release passed')
} finally {
  if (host) {
    host.disposeAll()
    await host.closeSessionLogs()
  }
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  if (previousUserData === undefined) delete process.env.UNIAGENT_USER_DATA
  else process.env.UNIAGENT_USER_DATA = previousUserData
  await rm(directory, { recursive: true, force: true })
}
