import { homedir } from 'node:os'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import {
  ANTIGRAVITY_HISTORY_FAILURE_MESSAGE,
  readAntigravityHistory,
  type AntigravityHistoryRequest
} from './antigravityHistoryWorker.ts'
import { ANTIGRAVITY_CANONICAL_APP_DIRS, discoverAntigravityRoots } from './antigravityRoots.ts'
import { diagnostics, runtimeDiagnosticSample } from './diagnostics.ts'
import type { SerializedAntigravityTranscriptIncrementalState } from './antigravityTranscriptUsage.ts'
import type { SessionSummary, UAEvent } from '../shared/types.ts'

export { discoverAntigravityRoots as discoverAntigravityHistoryRoots }

export function antigravityHistoryRoots(home = process.env.HOME || homedir()): string[] {
  return ANTIGRAVITY_CANONICAL_APP_DIRS.map(name => join(home, '.gemini', name))
}

export interface AntigravityHistoryDiagnostic {
  code: string
  message: string
  error: unknown
  context?: Record<string, unknown>
}

export interface AntigravityHistoryClientOptions {
  /** Test seam; production always spawns the compiled antigravityHistoryWorker.js. */
  workerFactory?: () => Worker
  timeoutMs?: number
  /** Delays between retries of Worker-level start/crash failures. */
  retryDelaysMs?: readonly number[]
  onDiagnostic?: (entry: AntigravityHistoryDiagnostic) => void
}

interface AntigravityHistoryWorkerReply {
  id?: number
  result?: unknown
  error?: string
  detail?: unknown
}

interface PendingRequest {
  resolve: (value: any) => void
  reject: (error: Error) => void
  timer?: ReturnType<typeof setTimeout>
  action?: AntigravityHistoryRequest['action']
}

/** A worker-level failure (startup, crash, unexpected exit) that a fresh worker may recover from. */
class AntigravityHistoryWorkerUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AntigravityHistoryWorkerUnavailableError'
  }
}

function workerUnavailable(message: string, cause: unknown): AntigravityHistoryWorkerUnavailableError {
  const failure = new AntigravityHistoryWorkerUnavailableError(message, { cause })
  const code = cause && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined
  if (typeof code === 'string') (failure as Error & { code?: string }).code = code
  return failure
}

/** Keep the real code and message, without rendering `ENOENT: ENOENT: ...`. */
function describeWorkerFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : undefined
  if (!code) return message || '未知错误'
  return message.startsWith(`${code}:`) ? message : `${code}: ${message || code}`
}

function defaultAntigravityHistoryDiagnostic(entry: AntigravityHistoryDiagnostic): void {
  diagnostics.record({
    category: 'app_runtime',
    level: 'error',
    source: 'antigravity-history',
    agentId: 'antigravity',
    code: entry.code,
    message: entry.message,
    sample: runtimeDiagnosticSample(entry.error, entry.context)
  })
  console.error(`[antigravity-history] ${entry.code}: ${entry.message}`)
}

/**
 * Client for the long-lived Antigravity history worker.
 *
 * The packaged app's worker script lives inside `app.asar`; a short-lived worker
 * per read made every transient spawn failure fatal and silently dropped the
 * underlying error. This client lazily spawns one reusable worker, keeps the real
 * failure (message, code, path, stack) in diagnostics, retries only worker-level
 * failures, and leaves business errors and timeouts final.
 */
export class AntigravityHistoryClient {
  private worker?: Worker
  private nextId = 1
  private readonly pending = new Map<number, PendingRequest>()
  private readonly retryWaiters = new Set<() => void>()
  private closed = false
  private readonly direct: boolean
  private readonly timeoutMs: number
  private readonly retryDelaysMs: readonly number[]
  private readonly workerFactory?: () => Worker
  private readonly onDiagnostic: (entry: AntigravityHistoryDiagnostic) => void

  constructor(options: AntigravityHistoryClientOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? 20_000
    this.retryDelaysMs = options.retryDelaysMs ?? [250, 750]
    this.workerFactory = options.workerFactory
    // TypeScript unit fixtures are bundled into .mjs; they keep querying the
    // parser directly unless a worker factory was injected explicitly.
    this.direct = options.workerFactory === undefined && import.meta.url.endsWith('.mjs')
    this.onDiagnostic = options.onDiagnostic ?? defaultAntigravityHistoryDiagnostic
  }

  async query(request: AntigravityHistoryRequest): Promise<any> {
    if (this.closed) throw new Error('Antigravity 历史读取已关闭')
    if (this.direct) return readAntigravityHistory(request)
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.dispatch(request)
      } catch (error) {
        // Business errors and per-request timeouts are final: replaying them
        // cannot help and a business failure must not retire the worker.
        if (!(error instanceof AntigravityHistoryWorkerUnavailableError)) throw error
        if (this.closed || attempt >= this.retryDelaysMs.length) throw error
        await this.waitRetry(this.retryDelaysMs[attempt])
        if (this.closed) throw new Error('Antigravity 历史读取已关闭')
      }
    }
  }

  private waitRetry(ms: number): Promise<void> {
    return new Promise(resolve => {
      const done = (): void => {
        clearTimeout(timer)
        this.retryWaiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.retryWaiters.add(done)
    })
  }

  async close(): Promise<void> {
    this.closed = true
    for (const wake of [...this.retryWaiters]) wake()
    const worker = this.worker
    this.worker = undefined
    for (const request of this.pending.values()) {
      if (request.timer) clearTimeout(request.timer)
      request.reject(new Error('Antigravity 历史读取已关闭'))
    }
    this.pending.clear()
    if (!worker) return
    try { await worker.terminate() }
    catch { /* A worker that already exited cannot be terminated again. */ }
  }

  private dispatch(request: AntigravityHistoryRequest): Promise<any> {
    const worker = this.ensureWorker()
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        const error = new Error('Antigravity 历史读取超时')
        this.report('history_worker_timeout', `${error.message}（${this.timeoutMs}ms）`, error, {
          action: request.action,
          timeoutMs: this.timeoutMs
        })
        // A stuck worker may never answer another request: retire it so the next
        // read starts clean, but never replay the timed-out request itself.
        this.teardown(worker, workerUnavailable('Antigravity 历史读取进程已重置', error))
        reject(error)
      }, this.timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer, action: request.action })
      try {
        worker.postMessage({ id, request })
      } catch (error) {
        this.pending.delete(id)
        clearTimeout(timer)
        const failure = workerUnavailable(`Antigravity 历史读取进程启动失败（${describeWorkerFailure(error)}）`, error)
        this.report('history_worker_post_failed', failure.message, error, { stage: 'post-message' })
        this.teardown(worker, failure)
        reject(failure)
      }
    })
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker
    let worker: Worker
    try {
      worker = this.workerFactory?.() ?? new Worker(new URL('./antigravityHistoryWorker.js', import.meta.url), { workerData: { kind: 'antigravity-history' } })
    } catch (error) {
      const failure = workerUnavailable(`Antigravity 历史读取进程启动失败（${describeWorkerFailure(error)}）`, error)
      this.report('history_worker_start_failed', failure.message, error, { stage: 'start' })
      throw failure
    }
    worker.unref()
    worker.on('message', (message: AntigravityHistoryWorkerReply) => this.handleMessage(worker, message))
    worker.on('error', (error: Error) => {
      // `exit` follows `error`; only the first event owns this worker's teardown.
      if (this.worker !== worker) return
      const failure = workerUnavailable(`Antigravity 历史读取进程失败（${describeWorkerFailure(error)}）`, error)
      this.report('history_worker_error', failure.message, error, { stage: 'worker-error' })
      this.teardown(worker, failure)
    })
    worker.on('exit', (code: number) => {
      if (this.worker !== worker) return
      if (code === 0 && this.pending.size === 0) {
        this.worker = undefined
        return
      }
      const failure = new AntigravityHistoryWorkerUnavailableError(`Antigravity 历史读取进程退出（exit code ${code}）`)
      this.report('history_worker_exit', failure.message, failure, { stage: 'exit', exitCode: code, pending: this.pending.size })
      this.teardown(worker, failure)
    })
    this.worker = worker
    return worker
  }

  private handleMessage(worker: Worker, message: AntigravityHistoryWorkerReply): void {
    if (this.worker !== worker || !message || typeof message.id !== 'number') return
    const request = this.pending.get(message.id)
    if (!request) return
    this.pending.delete(message.id)
    if (request.timer) clearTimeout(request.timer)
    if (message.error) {
      const error = new Error(String(message.error), message.detail !== undefined ? { cause: message.detail } : undefined)
      // The worker answers with a stable business message for expected failures
      // (invalid id, missing transcript). Only the generic fallback is unexpected.
      if (message.error === ANTIGRAVITY_HISTORY_FAILURE_MESSAGE) {
        const detail = message.detail && typeof message.detail === 'object' ? message.detail as { message?: unknown } : undefined
        const reason = typeof detail?.message === 'string' ? detail.message : message.error
        this.report('history_request_failed', `Antigravity 历史读取失败：${reason}`, message.detail, { action: request.action })
      }
      request.reject(error)
      return
    }
    request.resolve(message.result)
  }

  /** Reject everything waiting on this worker and retire it. */
  private teardown(worker: Worker, error: Error): void {
    // A replacement worker may already serve new requests: only the owner's
    // pending map is rejected, but the stale worker is always retired.
    if (this.worker === worker) {
      this.worker = undefined
      const pending = [...this.pending.values()]
      this.pending.clear()
      for (const request of pending) {
        if (request.timer) clearTimeout(request.timer)
        request.reject(error)
      }
    }
    try { void worker.terminate().catch(() => {}) }
    catch { /* already gone */ }
  }

  private report(code: string, message: string, error: unknown, context?: Record<string, unknown>): void {
    try { this.onDiagnostic({ code, message, error, context }) }
    catch { /* diagnostics must never break a history read */ }
  }
}

export function createAntigravityHistoryClient(options: AntigravityHistoryClientOptions = {}): AntigravityHistoryClient {
  return new AntigravityHistoryClient(options)
}

let defaultClient: AntigravityHistoryClient | undefined
let defaultClosed = false

function client(): AntigravityHistoryClient {
  defaultClient ??= createAntigravityHistoryClient()
  return defaultClient
}

async function query(request: AntigravityHistoryRequest): Promise<any> {
  if (defaultClosed) throw new Error('Antigravity 历史读取已关闭')
  return client().query(request)
}

export async function closeAntigravityHistoryWorker(): Promise<void> {
  defaultClosed = true
  await defaultClient?.close()
}

export function listAntigravityHistory(roots?: string[]): Promise<SessionSummary[]> {
  return query(roots ? { action: 'list', roots } : { action: 'list', home: process.env.HOME || homedir() })
}
export function loadAntigravitySessionEvents(id: string, roots?: string[], parentId?: string): Promise<{ events: UAEvent[]; cwd?: string; model?: string; approximateTimestamps?: boolean }> {
  return query(roots ? { action: 'load', roots, id, parentId } : { action: 'load', home: process.env.HOME || homedir(), id, parentId })
}
export function findAntigravitySessionRoot(id: string, home = process.env.HOME || homedir()): Promise<string | undefined> {
  return query({ action: 'locate', home, id })
}
export function findAntigravitySessionRoots(id: string, home = process.env.HOME || homedir()): Promise<string[]> {
  return query({ action: 'locate-all', home, id })
}

export function hydrateAntigravityACPEvents(request: {
  root?: string
  home?: string
  id: string
  events: UAEvent[]
  applyTimestamps: boolean
  fallbackModel?: string
  hasNativeTimestamps?: boolean
}): Promise<{ events: UAEvent[]; applied: boolean }> {
  return query({ action: 'hydrate-acp-events', ...request })
}

export function scanAntigravityTranscriptIncremental(request: {
  root: string
  id: string
  state?: SerializedAntigravityTranscriptIncrementalState
  includeRows?: boolean
}): Promise<{
  state: SerializedAntigravityTranscriptIncrementalState
  rows: any[]
  added: any[]
  maxStepIndex: number
  grew: boolean
  reset: boolean
}> {
  return query({ action: 'scan-transcript', ...request })
}
