import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SessionStore } from '../src/main/sessionStore'
import type { Session } from '../src/shared/types'

// Parallel tasks change session metadata (status/title/updatedAt) constantly. The
// store rewrites the whole ~4MB list synchronously, so best-effort saves are
// coalesced; durable boundaries still write synchronously and win over a pending
// snapshot.
const directory = mkdtempSync(join(tmpdir(), 'ua-session-debounce-'))
const file = join(directory, 'sessions.json')
const session = (id: string, patch: Partial<Session> = {}): Session => ({
  id, title: id, status: 'idle', createdAt: 1, updatedAt: 1,
  config: { agentId: 'codex', workdir: '/repo' }, ...patch
})
const readIds = (): string[] => {
  try { return (JSON.parse(readFileSync(file, 'utf8')) as Session[]).map(row => row.id) } catch { return [] }
}
try {
  // Default behavior stays synchronous (all existing callers/tests).
  const sync = new SessionStore(file)
  sync.save([session('sync-1')])
  assert.deepEqual(readIds(), ['sync-1'], 'without options the write is still synchronous')

  rmSync(file, { force: true })
  const store = new SessionStore(file, undefined, { saveDebounceMs: 40 })
  store.save([session('a')])
  store.save([session('a'), session('b')])
  assert.deepEqual(readIds(), [], 'a debounced save does not touch the disk immediately')
  await new Promise(resolve => setTimeout(resolve, 70))
  assert.deepEqual(readIds(), ['a', 'b'], 'the trailing snapshot is written once the window elapses')

  // A later save inside the window keeps the newest snapshot only.
  rmSync(file, { force: true })
  store.save([session('c')])
  store.save([session('c'), session('d')])
  store.flush()
  assert.deepEqual(readIds(), ['c', 'd'], 'flush writes the newest pending snapshot without waiting')

  // Durable writes commit immediately and discard the deferred snapshot, so the
  // deferred one can never overwrite newer data afterwards.
  store.save([session('stale')])
  store.saveOrThrow([session('durable')])
  assert.deepEqual(readIds(), ['durable'], 'saveOrThrow writes synchronously')
  await new Promise(resolve => setTimeout(resolve, 70))
  assert.deepEqual(readIds(), ['durable'], 'a superseded debounced snapshot never lands later')

  // flush() is idempotent and safe with nothing pending.
  store.flush()
  assert.deepEqual(readIds(), ['durable'])

  // Another store instance committing to the same file wins over our deferred
  // snapshot: a stale window must never clobber a newer durable write.
  rmSync(file, { force: true })
  store.save([session('stale-window')])
  new SessionStore(file).saveOrThrow([session('other-writer')])
  await new Promise(resolve => setTimeout(resolve, 70))
  assert.deepEqual(readIds(), ['other-writer'], 'a concurrent durable write is not overwritten by a deferred snapshot')
  store.flush()
  assert.deepEqual(readIds(), ['other-writer'], 'an explicit flush also keeps the concurrent commit')

  // A failed durable write must not discard the earlier queued snapshot.
  rmSync(file, { force: true })
  store.save([session('valid-earlier')])
  const invalid = { ...session('invalid'), zcodeState: {} } as unknown as Session
  assert.throws(() => store.saveOrThrow([invalid]), /ZCode durable delivery state/)
  store.flush()
  assert.deepEqual(readIds(), ['valid-earlier'], 'metadata from before the failed durable write is still persisted')
  console.log('session-store-debounce: coalesced best-effort saves, flush, durable precedence and cross-instance guards passed')
} finally {
  rmSync(directory, { recursive: true, force: true })
}
