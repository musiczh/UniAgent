import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { build } from 'esbuild'
import {
  createAntigravityHistoryClient,
  type AntigravityHistoryClientOptions,
  type AntigravityHistoryDiagnostic
} from '../src/main/antigravityHistory.ts'
import { diagnostics, DiagnosticsStore } from '../src/main/diagnostics.ts'
import { ACPRunner } from '../src/main/acp/acpRunner.ts'
import type { AgentDef, UAEvent } from '../src/shared/types.ts'

const require = createRequire(import.meta.url)

interface WorkerRequest {
  id: number
  request: { action: string; id?: string; roots?: string[]; home?: string }
}

/** Minimal Worker surface: the client only uses on/unref/postMessage/terminate. */
class FakeWorker extends EventEmitter {
  readonly posted: WorkerRequest[] = []
  terminated = 0
  constructor(private readonly handler: (message: WorkerRequest, worker: FakeWorker) => void = () => {}) {
    super()
  }
  postMessage(message: WorkerRequest): void {
    this.posted.push(message)
    this.handler(message, this)
  }
  unref(): void {}
  async terminate(): Promise<number> {
    this.terminated += 1
    return 0
  }
  reply(message: unknown): void { this.emit('message', message) }
  crash(error: Error): void { this.emit('error', error) }
}

function historyClient(
  factory: () => FakeWorker,
  options: Omit<AntigravityHistoryClientOptions, 'workerFactory'> = {}
): { client: ReturnType<typeof createAntigravityHistoryClient>; seen: AntigravityHistoryDiagnostic[] } {
  const seen: AntigravityHistoryDiagnostic[] = []
  const client = createAntigravityHistoryClient({
    ...options,
    onDiagnostic: entry => seen.push(entry),
    workerFactory: () => factory() as unknown as Worker
  })
  return { client, seen }
}

// 1. One lazy worker serves every sequential and concurrent request.
{
  let created = 0
  const workers: FakeWorker[] = []
  const { client } = historyClient(() => {
    created += 1
    const worker = new FakeWorker((message, self) => self.reply({ id: message.id, result: { action: message.request.action, worker: created } }))
    workers.push(worker)
    return worker
  })
  try {
    const first = await client.query({ action: 'list', roots: ['/a'] })
    const second = await client.query({ action: 'load', roots: ['/b'], id: 'session' })
    assert.deepEqual(first, { action: 'list', worker: 1 })
    assert.deepEqual(second, { action: 'load', worker: 1 })
    const concurrent = await Promise.all(['s1', 's2', 's3'].map(id => client.query({ action: 'locate-all', home: '/h', id })))
    assert.deepEqual(concurrent.map(value => value.action), ['locate-all', 'locate-all', 'locate-all'])
    assert.equal(created, 1, 'sequential and concurrent reads reuse a single worker')
    assert.equal(workers[0].posted.length, 5, 'every request is sent to the reused worker')
    assert.equal(workers[0].terminated, 0, 'a healthy worker is never terminated per request')
  } finally {
    await client.close()
  }
}

// 2. A real worker error keeps its code, message, path and original cause.
{
  const raw = Object.assign(new Error("ENOENT: no such file or directory, open '/Applications/UniAgent.app/Contents/Resources/app.asar'"), {
    code: 'ENOENT',
    syscall: 'open',
    path: '/Applications/UniAgent.app/Contents/Resources/app.asar'
  })
  let created = 0
  let worker!: FakeWorker
  const { client, seen } = historyClient(() => {
    created += 1
    worker = new FakeWorker()
    return worker
  }, { retryDelaysMs: [] })
  try {
    const pending = client.query({ action: 'list', roots: [] })
    worker.crash(raw)
    worker.emit('exit', 1)
    await assert.rejects(pending, (error: Error & { cause?: unknown; code?: unknown }) => {
      assert.match(error.message, /ENOENT/)
      assert.match(error.message, /app\.asar/, 'the failing path survives into the user-facing error')
      assert.doesNotMatch(error.message, /ENOENT: ENOENT/, 'the error code is not duplicated as a message prefix')
      assert.equal(error.code, 'ENOENT', 'the worker error code is preserved')
      assert.equal(error.cause, raw, 'the original worker error is preserved as the cause')
      return true
    })
    assert.equal(seen.length, 1, 'the following exit event is not reported twice')
    assert.equal(seen[0].code, 'history_worker_error')
    assert.equal(seen[0].error, raw, 'diagnostics receive the original error object')
    assert.equal(seen[0].context?.stage, 'worker-error')
    assert.equal(created, 1)
    assert.equal(worker.terminated, 1)
  } finally {
    await client.close()
  }
}

// 3. Worker-level crashes retry transparently; an exhausted retry keeps the cause.
{
  let attempt = 0
  const { client } = historyClient(() => {
    attempt += 1
    const current = attempt
    const worker = new FakeWorker((message, self) => {
      if (current >= 3) self.reply({ id: message.id, result: { attempt: current } })
    })
    if (current < 3) queueMicrotask(() => worker.crash(Object.assign(new Error('EAGAIN: resource temporarily unavailable'), { code: 'EAGAIN' })))
    return worker
  }, { retryDelaysMs: [5, 5] })
  try {
    assert.deepEqual(await client.query({ action: 'list', roots: [] }), { attempt: 3 })
    assert.equal(attempt, 3, 'two crashes followed by a success stay invisible to the caller')
  } finally {
    await client.close()
  }

  let crashes = 0
  const { client: failing } = historyClient(() => {
    crashes += 1
    const worker = new FakeWorker()
    queueMicrotask(() => worker.crash(Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })))
    return worker
  }, { retryDelaysMs: [5, 5] })
  try {
    await assert.rejects(failing.query({ action: 'list', roots: [] }), /EBUSY: resource busy or locked/)
    assert.equal(crashes, 3, 'the initial attempt plus both retries ran before failing')
  } finally {
    await failing.close()
  }
}

// 4. Business errors reject immediately, keep the worker and are never retried.
{
  let created = 0
  const workers: FakeWorker[] = []
  const { client } = historyClient(() => {
    created += 1
    const worker = new FakeWorker((message, self) => {
      if (message.request.id === 'bad') {
        self.reply({ id: message.id, error: 'Antigravity 会话 ID 无效', detail: { name: 'Error', message: 'Antigravity 会话 ID 无效' } })
        return
      }
      self.reply({ id: message.id, result: { id: message.request.id } })
    })
    workers.push(worker)
    return worker
  }, { retryDelaysMs: [5] })
  try {
    await assert.rejects(client.query({ action: 'load', roots: [], id: 'bad' }), /Antigravity 会话 ID 无效/)
    assert.equal(created, 1, 'a business error must not be retried')
    assert.equal(workers[0].terminated, 0, 'a business error must not retire the worker')
    assert.deepEqual(await client.query({ action: 'locate-all', home: '/h', id: 'good' }), { id: 'good' })
    assert.equal(created, 1, 'the following request reuses the same worker')
  } finally {
    await client.close()
  }
}

// 5. Unexpected exits reject the in-flight request with the exit code and recover.
{
  let created = 0
  const workers: FakeWorker[] = []
  const { client } = historyClient(() => {
    created += 1
    const worker = new FakeWorker((message, self) => {
      if (message.request.id === 'recover') self.reply({ id: message.id, result: 'recovered' })
    })
    workers.push(worker)
    return worker
  }, { retryDelaysMs: [] })
  try {
    const nonZero = client.query({ action: 'list', roots: [] })
    workers[0].emit('exit', 1)
    await assert.rejects(nonZero, /exit code 1/)
    assert.equal(created, 1, 'a non-retryable configuration never replays the request')

    const zeroWithPending = client.query({ action: 'list', roots: [] })
    workers[1].emit('exit', 0)
    await assert.rejects(zeroWithPending, /exit code 0/, 'exit code 0 with pending work is still unexpected')

    assert.equal(await client.query({ action: 'locate-all', home: '/h', id: 'recover' }), 'recovered')
    assert.equal(created, 3, 'the next request starts a fresh worker')

    workers[2].emit('exit', 0)
    assert.equal(await client.query({ action: 'locate-all', home: '/h', id: 'recover' }), 'recovered', 'an idle clean exit is replaced transparently')
    assert.equal(created, 4)
  } finally {
    await client.close()
  }
}

// 6. Per-request timeouts are final, diagnosed, and reset the stuck worker.
{
  const keepAlive = setTimeout(() => {}, 5_000)
  let created = 0
  const workers: FakeWorker[] = []
  const { client, seen } = historyClient(() => {
    created += 1
    const worker = new FakeWorker((message, self) => {
      if (message.request.id === 'slow') return
      self.reply({ id: message.id, result: 'after-timeout' })
    })
    workers.push(worker)
    return worker
  }, { timeoutMs: 20, retryDelaysMs: [5] })
  try {
    await assert.rejects(client.query({ action: 'load', roots: [], id: 'slow' }), /Antigravity 历史读取超时/)
    assert.equal(created, 1, 'a timeout must not be retried')
    assert.equal(workers[0].terminated, 1, 'the stuck worker is retired')
    assert.ok(seen.some(entry => entry.code === 'history_worker_timeout'), 'the timeout is written to diagnostics')
    assert.equal(await client.query({ action: 'locate-all', home: '/h', id: 'fast' }), 'after-timeout')
    assert.equal(created, 2, 'the next request starts a fresh worker')
  } finally {
    clearTimeout(keepAlive)
    await client.close()
  }
}

// 7. close() rejects in-flight work, terminates the worker and stays closed.
{
  let created = 0
  const workers: FakeWorker[] = []
  const { client } = historyClient(() => {
    created += 1
    const worker = new FakeWorker()
    workers.push(worker)
    return worker
  })
  const pending = assert.rejects(client.query({ action: 'list', roots: [] }), /Antigravity 历史读取已关闭/)
  await client.close()
  await pending
  assert.equal(workers[0].terminated, 1, 'close terminates the live worker')
  await assert.rejects(client.query({ action: 'list', roots: [] }), /Antigravity 历史读取已关闭/)
  assert.equal(created, 1, 'a closed client never spawns another worker')

  // Closing wakes requests sleeping in retry backoff without spawning another worker.
  let retryCreated = 0
  const { client: retryingClient } = historyClient(() => {
    retryCreated += 1
    const worker = new FakeWorker()
    queueMicrotask(() => worker.crash(Object.assign(new Error('ENOENT: missing'), { code: 'ENOENT' })))
    return worker
  }, { retryDelaysMs: [5_000] })
  const startedAt = Date.now()
  const backoffPending = assert.rejects(retryingClient.query({ action: 'list', roots: [] }), /Antigravity 历史读取已关闭/)
  await new Promise(resolve => setTimeout(resolve, 15))
  await retryingClient.close()
  await backoffPending
  assert.ok(Date.now() - startedAt < 500, 'close() wakes pending retry backoff immediately')
  assert.equal(retryCreated, 1, 'close() during retry backoff never spawns another worker')
}

// 8. End-to-end protocol with the real worker bundle (persistent reuse + business error).
{
  await mkdir(resolve('out/test'), { recursive: true })
  const directory = await mkdtemp(join(resolve('out/test'), 'antigravity-history-worker-'))
  let client: ReturnType<typeof createAntigravityHistoryClient> | undefined
  try {
    const entry = join(directory, 'worker.mjs')
    await build({
      entryPoints: [resolve('src/main/antigravityHistoryWorker.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      outfile: entry
    })
    const home = join(directory, 'home')
    const root = join(home, '.gemini', 'antigravity-cli')
    const sessionId = 'worker-e2e'
    const logs = join(root, 'brain', sessionId, '.system_generated', 'logs')
    await mkdir(logs, { recursive: true })
    await writeFile(join(logs, 'transcript.jsonl'), [
      { type: 'USER_INPUT', step_index: 0, created_at: '2026-11-30T10:00:00Z', content: '<USER_REQUEST>worker e2e</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-30T10:00:01Z', model: 'gemini', content: 'worker reply' }
    ].map(row => JSON.stringify(row)).join('\n') + '\n')
    const Database = require('better-sqlite3')
    const db = new Database(join(root, 'conversation_summaries.db'))
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER)')
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      sessionId, 'Worker Session', '', 2, '2026-11-30T10:00:02Z', '[]', null, 0
    )
    db.close()

    let created = 0
    client = createAntigravityHistoryClient({
      workerFactory: () => {
        created += 1
        return new Worker(pathToFileURL(entry), { workerData: { kind: 'antigravity-history' } })
      }
    })
    const located = await client.query({ action: 'locate-all', home, id: sessionId })
    assert.deepEqual(located, [root])
    const listed = await client.query({ action: 'list', home })
    assert.equal(listed.length, 1)
    assert.equal(listed[0].id, sessionId)
    assert.equal(listed[0].title, 'Worker Session')
    assert.equal(listed[0].agentId, 'antigravity')
    assert.equal(created, 1, 'the real worker is spawned once and reused')

    const [loaded, concurrentList] = await Promise.all([
      client.query({ action: 'load', home, id: sessionId }),
      client.query({ action: 'list', home })
    ])
    assert.ok(loaded.events.some((event: UAEvent) => event.type === 'agent_message' && event.payload.text === 'worker reply'))
    assert.equal(concurrentList.length, 1, 'concurrent requests share the persistent worker')

    await assert.rejects(client.query({ action: 'load', home, id: '../escape' }), /Antigravity 会话 ID 无效/)
    assert.equal(created, 1, 'a business error keeps the real worker alive')
    assert.deepEqual(await client.query({ action: 'locate-all', home, id: sessionId }), [root], 'the worker stays usable after a business error')

    await client.close()
    client = undefined
    assert.equal(created, 1)
  } finally {
    await client?.close().catch(() => {})
    await rm(directory, { recursive: true, force: true })
  }
}

// 9. GrokACPRunner degrades safely when history location and transcript reads fail.
{
  const home = await mkdtemp(join(tmpdir(), 'ua-agy-history-fallback-'))
  const previousHome = process.env.HOME
  const previousData = process.env.UNIAGENT_USER_DATA
  process.env.HOME = home
  process.env.UNIAGENT_USER_DATA = join(home, 'ua')
  const store = new DiagnosticsStore(join(home, 'diagnostics.jsonl'))
  const originalRecord = diagnostics.record
  diagnostics.record = store.record.bind(store)
  let runner: ACPRunner | undefined
  try {
    const bin = join(home, 'agy')
    const wire = join(home, 'wire.jsonl')
    await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${resolve('test/fixtures/fake-antigravity.cjs')}" "$@"\n`, { mode: 0o700 })
    const agyRoot = join(home, '.gemini', 'antigravity-cli')
    const sessionId = 'agy-fixture-session'
    const logs = join(agyRoot, 'brain', sessionId, '.system_generated', 'logs')
    await mkdir(logs, { recursive: true })
    await writeFile(join(logs, 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', step_index: 0, created_at: '2026-11-30T10:00:00Z', content: '<USER_REQUEST>baseline</USER_REQUEST>' }) + '\n')

    const agent = { id: 'antigravity', name: 'Antigravity', adapter: 'antigravity', bin, models: [], capabilities: {} } as unknown as AgentDef
    let locateCalls = 0
    runner = new ACPRunner('antigravity-history-fallback', { n: 0 }, agent,
      { agentId: 'antigravity', workdir: home, permissionMode: 'ask' }, sessionId,
      { ...process.env, FAKE_AGY_LOG: wire },
      {
        findAntigravitySessionRoots: async () => {
          locateCalls += 1
          throw Object.assign(new Error("ENOENT: no such file or directory, open '/Applications/UniAgent.app/Contents/Resources/app.asar'"), { code: 'ENOENT' })
        },
        readAntigravityTranscript: async path => { throw new Error(`Antigravity 轨迹读取失败：${path}`) }
      })
    const events: UAEvent[] = []
    runner.on('event', event => events.push(event))

    const probe = await runner.probeSession(false)
    assert.equal(probe.nativeSessionId, sessionId, 'connect() completes through the fallback directory')
    assert.ok(locateCalls > 0, 'the injected locator actually failed')

    const frames = (await readFile(wire, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    const launch = frames.find(frame => Array.isArray(frame.args) && frame.args.includes('acp') && frame.args.includes('--gemini-dir'))
    assert.ok(launch, 'the Agent was launched with the fallback app-data directory')
    const args: string[] = launch.args
    assert.equal(args[args.indexOf('--gemini-dir') + 1], join(home, '.gemini'), 'the fallback directory is passed to the Agent')
    assert.equal(args[args.indexOf('--app-data-dir') + 1], 'antigravity-cli')

    await runner.startTurn('plain fallback prompt')
    assert.ok(events.some(event => event.type === 'turn_completed'), 'the turn completes despite failing history reads')
    assert.equal(events.some(event => event.type === 'error'), false, 'history failures are not surfaced as turn errors')

    const entries = store.list()
    const locate = entries.find(entry => entry.code === 'session_root_locate_fallback')
    assert.ok(locate, 'the failed root lookup is recorded')
    assert.equal(locate.level, 'warn')
    assert.equal(locate.source, 'antigravity-history')
    assert.equal(locate.agentId, 'antigravity')
    assert.match(String(locate.sample), /ENOENT/)
    const baseline = entries.find(entry => entry.code === 'turn_baseline_read_failed')
    assert.ok(baseline, 'the failed turn baseline read is recorded')
    assert.equal(baseline.level, 'warn')
    assert.match(String(baseline.sample), /Antigravity 轨迹读取失败/)

    // When locate() succeeds with [], do not fall back to scanning all existing app-data directories.
    await runner.disposeAndWait()
    runner = undefined
    let emptyLocateCalls = 0
    const emptyRunner = new ACPRunner('antigravity-empty-locate', { n: 0 }, agent,
      { agentId: 'antigravity', workdir: home, permissionMode: 'ask' }, sessionId,
      { ...process.env, FAKE_AGY_LOG: wire },
      {
        findAntigravitySessionRoots: async () => {
          emptyLocateCalls += 1
          return []
        }
      })
    try {
      const beforeCount = store.list().length
      const emptyProbe = await emptyRunner.probeSession(false)
      assert.equal(emptyProbe.nativeSessionId, sessionId)
      assert.equal(emptyLocateCalls, 1)
      assert.equal(store.list().length, beforeCount, 'normal empty locate result records no fallback diagnostic')
      const allFrames = (await readFile(wire, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
      const secondLaunch = allFrames.filter(frame => Array.isArray(frame.args) && frame.args.includes('acp')).at(-1)
      assert.ok(secondLaunch)
      assert.equal(secondLaunch.args.includes('--gemini-dir'), false, 'normal empty locate uses default launch without --gemini-dir')
    } finally {
      await emptyRunner.disposeAndWait()
    }
  } finally {
    await runner?.disposeAndWait()
    diagnostics.record = originalRecord
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    if (previousData === undefined) delete process.env.UNIAGENT_USER_DATA
    else process.env.UNIAGENT_USER_DATA = previousData
    await rm(home, { recursive: true, force: true })
  }
}

console.log('antigravity history worker: reuse, error retention, retry, timeout, exit and fallback passed')
