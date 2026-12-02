import { mkdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { atomicWriteFile } from './sessionStore'
import { MONITOR_MAX_BATCH_BYTES, MONITOR_MAX_BATCH_RECORDS, MONITOR_MAX_QUEUE_BYTES, monitorBytes, validateMonitorRecord, type MonitorRecord } from '../shared/cloudMonitor'

export interface MonitorReceipt { accepted: string[]; duplicates: string[]; rejected: string[]; limited: string[]; retryAfter?: number }
export interface MonitorQueueState {
  version: 1; enabledAt: number; salt: string; session?: string; records: MonitorRecord[]; completed: string[]
  feedbackScannedAt: number; nextAttemptAt: number; failures: number; dropped: number; lastError?: string
}
export class MonitorHttpError extends Error {
  constructor(readonly status: number, readonly retryAfter?: number, readonly permanent = false) { super('monitor_http_' + status) }
}

export class MonitorQueue {
  private state!: MonitorQueueState
  private serial: Promise<unknown> = Promise.resolve()
  private flushing?: Promise<void>
  private recordIds = new Set<string>()
  private completedIds = new Set<string>()
  private recordSizes = new Map<string, number>()
  private recordsPayloadBytes = 0
  private dirty = false
  private persistTimer?: ReturnType<typeof setTimeout>
  constructor(private root: string, private now = Date.now, private maxBytes = MONITOR_MAX_QUEUE_BYTES, private persistDelayMs = 0) {}
  async init(enabledAt = this.now()): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    try {
      if ((await stat(join(this.root, 'state.json'))).size > MONITOR_MAX_QUEUE_BYTES + 512 * 1024) throw new Error('monitor_state_too_large')
      const state = JSON.parse(await readFile(join(this.root, 'state.json'), 'utf8'))
      if (state.version !== 1 || !Number.isSafeInteger(state.enabledAt) || typeof state.salt !== 'string' || !/^[a-f0-9]{64}$/.test(state.salt) ||
        !Array.isArray(state.records) || !state.records.every((row: unknown) => validateMonitorRecord(row, this.now())) || !Array.isArray(state.completed) ||
        state.completed.length > 1000 || state.completed.some((value: unknown) => typeof value !== 'string') ||
        !['feedbackScannedAt', 'nextAttemptAt', 'failures', 'dropped'].every(name => Number.isSafeInteger(state[name]) && state[name] >= 0) ||
        state.session !== undefined && typeof state.session !== 'string') throw new Error('invalid_monitor_state')
      this.state = state
      this.rebuildIndexes()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      this.state = { version: 1, enabledAt, salt: randomBytes(32).toString('hex'), records: [], completed: [], feedbackScannedAt: enabledAt, nextAttemptAt: 0, failures: 0, dropped: 0 }
      this.rebuildIndexes()
      await this.persistNow()
    }
  }
  private rebuildIndexes(): void {
    this.recordIds.clear()
    this.completedIds = new Set(this.state.completed)
    this.recordSizes.clear()
    this.recordsPayloadBytes = 0
    for (const row of this.state.records) {
      const size = monitorBytes(row)
      this.recordIds.add(row.eventId)
      this.recordSizes.set(row.eventId, size)
      this.recordsPayloadBytes += size
    }
  }
  private recordsArrayBytes(): number {
    return this.state.records.length === 0 ? 2 : 2 + this.recordsPayloadBytes + (this.state.records.length - 1)
  }
  snapshot(): MonitorQueueState { return structuredClone(this.state) }
  status(): { queued: number; dropped: number; nextAttemptAt: number; lastError?: string } {
    return { queued: this.state.records.length, dropped: this.state.dropped, nextAttemptAt: this.state.nextAttemptAt, lastError: this.state.lastError }
  }
  sessionToken(): string | undefined { return this.state.session }
  salt(): string { return this.state.salt }
  feedbackWatermarks(): { enabledAt: number; feedbackScannedAt: number } {
    return { enabledAt: this.state.enabledAt, feedbackScannedAt: this.state.feedbackScannedAt }
  }
  private async persistNow(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
    }
    this.dirty = false
    try {
      await atomicWriteFile(join(this.root, 'state.json'), JSON.stringify(this.state))
    } catch (error) {
      this.dirty = true
      throw error
    }
  }
  private schedulePersist(): void {
    this.dirty = true
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined
      void this.flushPersist().catch(() => {})
    }, this.persistDelayMs)
    this.persistTimer.unref?.()
  }
  flushPersist(): Promise<void> {
    return this.mutate(() => {}, { skipPersistIfUnchanged: () => !this.dirty })
  }
  private mutate<T>(run: () => T | Promise<T>, options?: { deferPersist?: boolean; skipPersistIfUnchanged?: () => boolean }): Promise<T> {
    const operation = this.serial.then(async () => {
      const previous: MonitorQueueState = {
        ...this.state,
        records: [...this.state.records],
        completed: [...this.state.completed]
      }
      try {
        const result = await run()
        if (options?.skipPersistIfUnchanged?.()) return result
        if (options?.deferPersist && this.persistDelayMs > 0) this.schedulePersist()
        else await this.persistNow()
        return result
      }
      catch (error) { this.state = previous; this.rebuildIndexes(); throw error }
    })
    this.serial = operation.catch(() => {})
    return operation
  }
  saveSession(session: string): Promise<void> { return this.mutate(() => { this.state.session = session }) }
  scanned(at: number): Promise<void> { return this.mutate(() => { this.state.feedbackScannedAt = Math.max(this.state.feedbackScannedAt, at) }) }
  enqueue(record: MonitorRecord, options?: { deferPersist?: boolean }): Promise<boolean> {
    let unchanged = false
    return this.mutate(() => {
      if (!validateMonitorRecord(record, this.now())) throw new Error('invalid_monitor_record')
      if (this.completedIds.has(record.eventId) || this.recordIds.has(record.eventId)) {
        unchanged = true
        return true
      }
      const rowBytes = monitorBytes(record)
      while (this.recordsArrayBytes() + rowBytes + 1 > this.maxBytes) {
        const performance = this.state.records.findIndex(row => row.category === 'performance')
        const index = performance >= 0 ? performance : this.state.records.findIndex(row => row.category !== 'router_feedback')
        if (index < 0 || record.category === 'performance' && performance < 0) { this.state.dropped++; return false }
        const [removed] = this.state.records.splice(index, 1)
        this.recordIds.delete(removed.eventId)
        const removedSize = this.recordSizes.get(removed.eventId) ?? monitorBytes(removed)
        this.recordSizes.delete(removed.eventId)
        this.recordsPayloadBytes -= removedSize
        this.state.dropped++
      }
      this.state.records.push(record)
      this.recordIds.add(record.eventId)
      this.recordSizes.set(record.eventId, rowBytes)
      this.recordsPayloadBytes += rowBytes
      return true
    }, { deferPersist: options?.deferPersist, skipPersistIfUnchanged: () => unchanged })
  }
  flush(send: (records: MonitorRecord[]) => Promise<MonitorReceipt>): Promise<void> {
    if (this.flushing) return this.flushing
    this.flushing = this.doFlush(send).finally(() => { this.flushing = undefined })
    return this.flushing
  }
  private async doFlush(send: (records: MonitorRecord[]) => Promise<MonitorReceipt>): Promise<void> {
    await this.serial
    if (this.state.nextAttemptAt > this.now()) return
    const batch: MonitorRecord[] = []
    let batchPayloadBytes = 0
    for (const row of this.state.records) {
      const rowBytes = this.recordSizes.get(row.eventId) ?? monitorBytes(row)
      const nextBatchBytes = 2 + batchPayloadBytes + rowBytes + batch.length
      if (batch.length === MONITOR_MAX_BATCH_RECORDS || nextBatchBytes > MONITOR_MAX_BATCH_BYTES) break
      batch.push(row)
      batchPayloadBytes += rowBytes
    }
    if (!batch.length) return
    try {
      const receipt = await send(batch)
      const requested = new Set(batch.map(row => row.eventId)), reported = new Set<string>()
      for (const name of ['accepted', 'duplicates', 'rejected', 'limited'] as const) {
        if (!Array.isArray(receipt[name])) throw new Error('invalid_monitor_receipt')
        for (const value of receipt[name]) {
          if (!requested.has(value) || reported.has(value)) throw new Error('invalid_monitor_receipt')
          reported.add(value)
        }
      }
      if (reported.size !== batch.length || receipt.limited.length && (!Number.isFinite(receipt.retryAfter) || Number(receipt.retryAfter) < 1)) throw new Error('incomplete_monitor_receipt')
      const acknowledged = [...receipt.accepted, ...receipt.duplicates], removed = new Set([...acknowledged, ...receipt.rejected])
      await this.mutate(() => {
        this.state.records = this.state.records.filter(row => !removed.has(row.eventId))
        this.state.completed = [...new Set([...this.state.completed, ...acknowledged])].slice(-1000)
        this.state.dropped += receipt.rejected.length
        this.state.failures = 0
        this.state.lastError = receipt.rejected.length ? 'server_rejected' : receipt.limited.length ? 'rate_limited' : undefined
        this.state.nextAttemptAt = receipt.limited.length ? this.now() + Math.min(Number(receipt.retryAfter), 86400) * 1000 : 0
        this.rebuildIndexes()
      })
    } catch (error) {
      await this.mutate(() => {
        if (error instanceof MonitorHttpError && error.permanent) {
          const rejected = new Set(batch.map(row => row.eventId))
          this.state.records = this.state.records.filter(row => !rejected.has(row.eventId)); this.state.dropped += batch.length
          this.state.lastError = 'server_rejected'; this.state.nextAttemptAt = this.now() + 60_000
          this.rebuildIndexes()
        } else {
          this.state.failures = Math.min(this.state.failures + 1, 16)
          const seconds = error instanceof MonitorHttpError && error.retryAfter ? Math.min(Math.max(error.retryAfter, 1), 86400) : Math.min(30 * 2 ** (this.state.failures - 1), 3600)
          this.state.nextAttemptAt = this.now() + seconds * 1000
          this.state.lastError = error instanceof MonitorHttpError ? 'http_' + error.status : 'upload_unavailable'
        }
      })
    }
  }
  async drain(): Promise<void> {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
    }
    await this.serial
    await this.flushPersist()
  }
}
