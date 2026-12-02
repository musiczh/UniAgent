import { Worker } from 'node:worker_threads'
import type { UAEvent } from '../shared/types.ts'
import { appendEventSnapshot } from '../shared/eventSnapshots'
import { deepseekEventWorker } from './deepseekEventWorker'

type Job = { id: number; kind: string; sessionId?: string; events?: UAEvent[]; bytes: number;
  eventSizes?: number[];
  /** Still only replaceable `running` snapshots: writes may be throttled. */
  runningOnly?: boolean;
  /** Batch anchor; throttling is measured from the job's birth, never reset per token. */
  createdAt?: number;
  /** Earliest time this job may be written; 0 means immediately. */
  readyAt?: number;
  /** Wall-clock time when this job entered the worker as `active`. */
  startedAt?: number;
  resolve: (result?: UAEvent[]) => void; reject: (error: Error) => void }

/** Conservative retained-payload estimate; never stringify the full transcript on main. */
function eventBytes(event: UAEvent): number {
  const seen = new Set<object>()
  const size = (value: unknown): number => {
    if (typeof value === 'string') return value.length * 2 + 16
    if (!value || typeof value !== 'object') return 16
    if (seen.has(value)) return 0
    seen.add(value)
    return 64 + Object.entries(value).reduce((total, [key, item]) => total + key.length * 2 + size(item), 0)
  }
  return size(event)
}

/**
 * A large cumulative snapshot is rewritten on every token, so persist a bounded
 * number of intermediate states. The window is anchored on the batch creation
 * time: this throttles, never debounces into an endless postponement.
 */
function runningThrottleMs(bytes: number): number {
  if (bytes >= 256 * 1024) return 1000
  if (bytes >= 64 * 1024) return 500
  return 250
}

/** ACP resume restores the provider context but does not replay the transcript. */
export class DeepSeekEventStore {
  private readonly reported = new Set<string>()
  /** Per-session write failure with monotonic order: older cleanups cannot erase newer drops. */
  private readonly sessionFailures = new Map<string, { error: Error; order: number }>()
  private worker?: Worker
  private active?: Job
  private jobs: Job[] = []
  private nextId = 0
  /** Only a worker that keeps crashing is unrecoverable; a single crash is not. */
  private workerFatalError?: Error
  private consecutiveWorkerFailures = 0
  private closed = false
  private closing = false
  private closeFlight?: Promise<void>
  private timer?: ReturnType<typeof setTimeout>
  /** Bounds a hung worker request; a silent worker must not pin `active` forever. */
  private activeTimer?: ReturnType<typeof setTimeout>
  /**
   * Backpressure only ever looks at append backlog: in-flight writes and queued
   * replace/load/delete must never consume another session's write allowance.
   */
  private pendingAppendBytes = 0
  private pendingAppendJobs = 0
  private pendingOtherBytes = 0
  constructor(private readonly directory: string, private readonly onError?: (sessionId: string, error: unknown) => void,
    private readonly maxQueuedBytes = 8 * 1024 * 1024, private readonly jobTimeoutMs = 15_000) {}
  private report(sessionId: string, error: unknown): void {
    if (this.reported.has(sessionId)) return
    this.reported.add(sessionId)
    try { this.onError?.(sessionId, error) } catch { /* persistence must not break live turns */ }
  }
  private validate(sessionId: string): void {
    if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) throw new Error('invalid_session_id')
  }
  hasSessionFailure(sessionId: string): boolean {
    // A fatal worker is unrecoverable, so no session's history can be trusted.
    return !!this.workerFatalError || this.sessionFailures.has(sessionId)
  }
  /** Queue/execution status of a session's in-flight load, separating queue wait from its own I/O budget. */
  historyReadStatus(sessionId: string): { state: 'queued' | 'active'; activeJobId?: number; remainingMs: number } | undefined {
    if (this.closed || this.workerFatalError) return undefined
    if (this.active?.sessionId === sessionId && this.active.kind === 'load' && this.active.startedAt !== undefined) {
      return { state: 'active', activeJobId: this.active.id, remainingMs: Math.max(0, this.active.startedAt + this.jobTimeoutMs - Date.now()) }
    }
    if (this.jobs.some(job => job.sessionId === sessionId && job.kind === 'load')) {
      const activeRemaining = this.active?.startedAt !== undefined
        ? Math.max(0, this.active.startedAt + this.jobTimeoutMs - Date.now())
        : this.jobTimeoutMs
      return { state: 'queued', activeJobId: this.active?.id, remainingMs: activeRemaining }
    }
    return undefined
  }
  private sessionFailureError(sessionId: string): Error | undefined {
    return this.sessionFailures.get(sessionId)?.error
  }
  private firstSessionFailure(): Error | undefined {
    for (const entry of this.sessionFailures.values()) return entry.error
    return undefined
  }
  private recordSessionFailure(sessionId: string, error: Error, order = ++this.nextId): void {
    const previous = this.sessionFailures.get(sessionId)
    this.sessionFailures.set(sessionId, { error, order: Math.max(previous?.order ?? 0, order) })
    this.report(sessionId, error)
  }
  /** Keep the three byte/job counters in sync with `this.jobs`. */
  private track(job: Job, sign: 1 | -1): void {
    if (job.kind === 'append') {
      this.pendingAppendBytes = Math.max(0, this.pendingAppendBytes + sign * job.bytes)
      this.pendingAppendJobs = Math.max(0, this.pendingAppendJobs + sign)
    } else {
      this.pendingOtherBytes = Math.max(0, this.pendingOtherBytes + sign * job.bytes)
    }
  }
  append(sessionId: string, event: UAEvent): void {
    this.validate(sessionId)
    if (this.workerFatalError) {
      // This session's write is lost, so its in-memory events are now the only
      // copy: mark it failed so eviction/archive never discards them.
      this.recordSessionFailure(sessionId, this.workerFatalError)
      return
    }
    if (this.closing || this.closed) { this.report(sessionId, new Error('history_store_closed')); return }
    const failed = this.sessionFailureError(sessionId)
    if (failed) {
      // Advance the failure generation on every dropped append so an in-flight
      // replace/delete started earlier cannot erase this newer data loss.
      this.recordSessionFailure(sessionId, failed)
      return
    }
    try {
      // Batch with the newest append of this session. A flush is a barrier, other
      // sessions are skipped, and a same-session load/replace/delete keeps strict
      // per-session order instead of merging across it.
      let job: Job | undefined
      for (let i = this.jobs.length - 1; i >= 0; i--) {
        const candidate = this.jobs[i]
        if (candidate.kind === 'flush') break
        if (candidate.sessionId !== sessionId) continue
        if (candidate.kind === 'append') job = candidate
        break
      }
      if (!job) {
        job = { id: ++this.nextId, kind: 'append', sessionId, events: [], eventSizes: [], bytes: 0,
          createdAt: Date.now(), readyAt: 0, runningOnly: event.state === 'running',
          resolve() {}, reject: error => this.report(sessionId, error) }
        this.jobs.push(job)
        this.track(job, 1)
      }
      // Pending running text is replaceable; semantic boundaries and approvals remain ordered.
      const index = appendEventSnapshot(job.events!, event, false)
      const bytes = eventBytes(job.events![index])
      const delta = bytes - (job.eventSizes![index] || 0)
      job.eventSizes![index] = bytes
      job.bytes += delta
      this.pendingAppendBytes = Math.max(0, this.pendingAppendBytes + delta)
      if (this.pendingAppendBytes > this.maxQueuedBytes || this.pendingAppendJobs > 4096) this.enforceBackpressure(sessionId)
      if (this.sessionFailures.has(sessionId) || this.workerFatalError) return
      if (event.state !== 'running') {
        job.runningOnly = false
        job.readyAt = 0
      } else if (job.runningOnly) {
        // Many distinct running events are real backlog, not a replaceable snapshot.
        job.readyAt = job.events!.length >= 32 ? 0 : job.createdAt! + runningThrottleMs(job.bytes)
      }
      this.pump()
    } catch (error) { this.report(sessionId, error) }
  }
  /** Shed the largest stuck append queues instead of failing every session sharing this worker. */
  private enforceBackpressure(sessionId: string): void {
    const error = new Error('history_write_queue_full')
    while (this.pendingAppendBytes > this.maxQueuedBytes || this.pendingAppendJobs > 4096) {
      let victim: Job | undefined
      for (const candidate of this.jobs) {
        if (candidate.kind !== 'append' || !candidate.sessionId) continue
        if (!victim || candidate.bytes > victim.bytes ||
          (candidate.bytes === victim.bytes && candidate.sessionId === sessionId && victim.sessionId !== sessionId)) victim = candidate
      }
      if (!victim) { this.failSession(sessionId, error); return }
      this.failSession(victim.sessionId!, error)
    }
  }
  /** Fail one session's pending writes, keeping replace/delete (and other sessions) alive. */
  private failSession(sessionId: string, error: Error, failedJobId?: number): void {
    let order = failedJobId ?? 0
    const kept: Job[] = []
    for (const job of this.jobs) {
      const droppable = job.sessionId === sessionId && (job.kind === 'append' || job.kind === 'load' || job.kind === 'flush')
      if (!droppable) { kept.push(job); continue }
      if (job.kind === 'append' && job.id > order) order = job.id
      this.track(job, -1)
      try { job.reject(error) } catch { /* the owner already settled this write */ }
    }
    this.jobs = kept
    if (order === 0) order = ++this.nextId
    this.recordSessionFailure(sessionId, error, order)
  }
  replace(sessionId: string, events: UAEvent[]): Promise<void> {
    return this.request('replace', sessionId, events).then(() => {})
  }
  async load(sessionId: string): Promise<UAEvent[]> { return (await this.request('load', sessionId)) || [] }
  delete(sessionId: string): Promise<void> { return this.request('delete', sessionId).then(() => {}) }
  flush(sessionId?: string): Promise<void> { return this.request('flush', sessionId).then(() => {}) }
  stats(): { historyQueuedBytes: number; historyPendingJobs: number } {
    return {
      historyQueuedBytes: this.pendingAppendBytes + this.pendingOtherBytes + (this.active?.bytes || 0),
      historyPendingJobs: this.jobs.length + Number(!!this.active)
    }
  }
  close(): Promise<void> {
    if (this.closeFlight) return this.closeFlight
    this.closing = true
    this.closeFlight = (async () => {
      try { await this.flush() } finally {
        this.closed = true
        if (this.timer) clearTimeout(this.timer)
        this.timer = undefined
        if (this.activeTimer) clearTimeout(this.activeTimer)
        this.activeTimer = undefined
        const worker = this.worker
        this.worker = undefined
        await worker?.terminate()
      }
    })()
    return this.closeFlight
  }
  private request(kind: string, sessionId?: string, events?: UAEvent[]): Promise<UAEvent[] | undefined> {
    if (sessionId !== undefined) this.validate(sessionId)
    if (this.workerFatalError) return Promise.reject(this.workerFatalError)
    if (this.closed || (this.closing && kind !== 'flush')) return Promise.reject(new Error('history_store_closed'))
    // A damaged history must never be reported as empty, but it must not block reads of others.
    if (kind === 'load' && sessionId) {
      const failed = this.sessionFailureError(sessionId)
      if (failed) return Promise.reject(failed)
    }
    if (kind === 'flush') return this.requestFlush(sessionId)
    // A read/overwrite makes every earlier write of the same session due immediately.
    if (sessionId) for (const job of this.jobs) if (job.sessionId === sessionId) job.readyAt = 0
    return new Promise((resolve, reject) => {
      const bytes = events?.reduce((total, item) => total + eventBytes(item), 0) || 0
      const job: Job = { id: ++this.nextId, kind, sessionId, events, bytes, readyAt: 0, resolve, reject }
      this.jobs.push(job)
      this.track(job, 1)
      this.pump()
    })
  }
  private requestFlush(sessionId?: string): Promise<UAEvent[] | undefined> {
    if (sessionId) {
      const failed = this.sessionFailureError(sessionId)
      if (failed) return Promise.reject(failed)
      for (const job of this.jobs) if (job.sessionId === sessionId) job.readyAt = 0
      if (this.active?.sessionId !== sessionId && !this.jobs.some(job => job.sessionId === sessionId)) return Promise.resolve(undefined)
      return new Promise((resolve, reject) => {
        this.jobs.push({ id: ++this.nextId, kind: 'flush', sessionId, bytes: 0, readyAt: 0, resolve, reject })
        this.pump()
      })
    }
    // A global flush drains every healthy session first; only then does it report
    // whatever session-level failure is still outstanding (close/quit path).
    for (const job of this.jobs) job.readyAt = 0
    if (!this.jobs.length && !this.active) {
      const failed = this.firstSessionFailure()
      return failed ? Promise.reject(failed) : Promise.resolve(undefined)
    }
    return new Promise((resolve, reject) => {
      this.jobs.push({ id: ++this.nextId, kind: 'flush', bytes: 0, readyAt: 0,
        resolve: result => {
          const failed = this.firstSessionFailure()
          if (failed) reject(failed)
          else resolve(result)
        },
        reject })
      this.pump()
    })
  }
  private pump(): void {
    if (this.active || !this.jobs.length || this.closed || this.workerFatalError) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    const now = Date.now()
    /** A session must never overtake its own earlier job; other sessions still can. */
    const blocked = new Set<string>()
    let selected = -1
    let nextWakeAt = Number.POSITIVE_INFINITY
    for (let i = 0; i < this.jobs.length; i++) {
      const candidate = this.jobs[i]
      if (candidate.kind === 'flush' && !candidate.sessionId) {
        // A global flush is a barrier over everything queued before it.
        if (i === 0) selected = i
        break
      }
      if (candidate.sessionId && blocked.has(candidate.sessionId)) continue
      const readyAt = this.closing ? 0 : (candidate.readyAt || 0)
      if (readyAt <= now) { selected = i; break }
      if (readyAt < nextWakeAt) nextWakeAt = readyAt
      if (candidate.sessionId) blocked.add(candidate.sessionId)
    }
    if (selected < 0) {
      if (!this.closing && Number.isFinite(nextWakeAt)) {
        this.timer = setTimeout(() => { this.timer = undefined; this.pump() }, Math.max(1, nextWakeAt - now))
        this.timer.unref?.()
      }
      return
    }
    try {
      const worker = this.worker || this.createWorker()
      const job = this.jobs.splice(selected, 1)[0]
      job.startedAt = now
      this.active = job
      this.track(job, -1)
      worker.ref()
      worker.postMessage({ id: job.id, kind: job.kind, sessionId: job.sessionId, events: job.events })
      this.activeTimer = setTimeout(() => this.onJobTimeout(worker, job), this.jobTimeoutMs)
      this.activeTimer.unref?.()
    } catch (error) {
      this.handleWorkerFailure(error instanceof Error ? error : new Error(String(error)))
    }
  }
  /** A worker that never answers must not pin the in-flight job forever. */
  private onJobTimeout(worker: Worker, job: Job): void {
    this.activeTimer = undefined
    if (this.closed || this.active !== job) return
    // Detach first: terminating emits `exit`, which must not fail the job twice.
    if (this.worker === worker) this.worker = undefined
    this.active = undefined
    void worker.terminate().catch(() => undefined)
    const error = new Error('history_worker_timeout')
    // Timeouts stay isolated from worker crash fatality: even repeated slow or
    // stalled requests never permanently kill the shared worker for other sessions.
    if (job.kind === 'append' && job.sessionId) {
      this.failSession(job.sessionId, error, job.id)
      job.reject(error)
    } else {
      if (job.sessionId) this.report(job.sessionId, error)
      job.reject(error)
    }
    this.pump()
  }
  private createWorker(): Worker {
    const worker = new Worker(`(${deepseekEventWorker.toString()})()`, { eval: true, workerData: { directory: this.directory } })
    this.worker = worker
    worker.on('message', (message: { id: number; result?: UAEvent[]; error?: string }) => {
      // A replaced/timed-out worker's late message must not settle the new one.
      if (this.worker !== worker) return
      // Answering again proves the worker is healthy; only repeated crashes are fatal.
      this.consecutiveWorkerFailures = 0
      if (this.activeTimer) clearTimeout(this.activeTimer)
      this.activeTimer = undefined
      const job = this.active
      if (!job || message.id !== job.id) return
      this.active = undefined
      if (message.error) {
        const error = new Error(message.error)
        if (job.kind === 'append' && job.sessionId) this.failSession(job.sessionId, error, job.id)
        else {
          if (job.sessionId) this.report(job.sessionId, error)
          job.reject(error)
        }
      } else {
        // replace/delete rebuild a clean on-disk transcript; only clear failures
        // recorded at or before this job's generation so older cleanups cannot
        // erase a newer dropped append.
        if (job.sessionId && (job.kind === 'replace' || job.kind === 'delete')) {
          const recorded = this.sessionFailures.get(job.sessionId)
          if (!recorded || job.id > recorded.order) {
            this.sessionFailures.delete(job.sessionId)
            this.reported.delete(job.sessionId)
          }
        }
        job.resolve(message.result)
      }
      this.pump()
      if (!this.active) worker.unref()
    })
    worker.on('error', error => this.handleWorkerFailure(error))
    worker.on('exit', () => {
      if (this.worker !== worker) return
      this.worker = undefined
      this.handleWorkerFailure(new Error('history_worker_exited'))
    })
    return worker
  }
  private handleWorkerFailure(error: Error): void {
    if (this.activeTimer) clearTimeout(this.activeTimer)
    this.activeTimer = undefined
    const worker = this.worker
    this.worker = undefined
    worker?.unref()
    const active = this.active
    this.active = undefined
    this.consecutiveWorkerFailures += 1
    if (this.consecutiveWorkerFailures >= 3) {
      this.workerFatalError = error
      if (this.timer) clearTimeout(this.timer)
      this.timer = undefined
      const pending = [...(active ? [active] : []), ...this.jobs]
      this.jobs = []
      this.pendingAppendBytes = 0
      this.pendingAppendJobs = 0
      this.pendingOtherBytes = 0
      for (const job of pending) {
        if (job.sessionId) this.recordSessionFailure(job.sessionId, error, job.id)
        job.reject(error)
      }
      return
    }
    // An isolated crash fails only the in-flight job and rebuilds the worker. An
    // in-flight append may or may not have hit the disk, so its session is failed:
    // the in-memory events are its only trustworthy copy now.
    if (active) {
      if (active.kind === 'append' && active.sessionId) {
        this.failSession(active.sessionId, error, active.id)
        active.reject(error)
      } else {
        if (active.sessionId) this.report(active.sessionId, error)
        active.reject(error)
      }
    }
    this.pump()
  }
}
