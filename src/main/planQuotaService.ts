import { EventEmitter } from 'node:events'
import { Worker } from 'node:worker_threads'
import type { CodexSourceQuota } from '../shared/codexSources'
import { PLAN_QUOTA_AGENT_VENDOR } from '../shared/planQuotaCalibration'
import type { PlanQuotaConfig, PlanQuotaResult } from '../shared/planQuotaTypes'

export interface PlanQuotaServiceOptions {
  /** Test seam: production always spawns the compiled planQuotaWorker.js. */
  workerFactory?: () => Worker
  resetDebounceMs?: number
  incrementalDebounceMs?: number
  getConfig?: () => PlanQuotaConfig
}

interface WorkerMessage {
  id?: number
  result?: PlanQuotaResult | null
  error?: string
  event?: string
  resetDetected?: boolean
}

export class PlanQuotaService extends EventEmitter {
  private worker?: Worker
  private nextId = 0
  private requests = new Map<number, { resolve: (result: PlanQuotaResult | null) => void; reject: (error: Error) => void }>()
  private refreshFlight?: Promise<PlanQuotaResult | null>
  private refreshTimer?: ReturnType<typeof setTimeout>
  private refreshAt = Infinity
  private expiryTimer?: ReturnType<typeof setTimeout>
  private lastConfig?: PlanQuotaConfig
  private closed = false
  private closeFlight?: Promise<void>
  private readonly resetDebounceMs: number
  private readonly incrementalDebounceMs: number
  private readonly workerFactory: () => Worker

  constructor(private readonly userData: string, private readonly options: PlanQuotaServiceOptions = {}) {
    super()
    this.resetDebounceMs = options.resetDebounceMs ?? 3_000
    this.incrementalDebounceMs = options.incrementalDebounceMs ?? 30_000
    this.workerFactory = options.workerFactory ?? (() => new Worker(new URL('./planQuotaWorker.js', import.meta.url), {
      workerData: { planQuotaUserData: this.userData }
    }))
  }

  get(config: PlanQuotaConfig): Promise<PlanQuotaResult | null> {
    if (this.closed) return Promise.resolve(null)
    this.lastConfig = config
    return this.request('get', config)
  }

  refresh(config: PlanQuotaConfig): Promise<PlanQuotaResult | null> {
    if (this.closed) return Promise.resolve(null)
    this.lastConfig = config
    this.refreshFlight ??= this.request('refresh', config).then(result => {
      if (result) this.scheduleExpiry(result)
      return result
    }).finally(() => { this.refreshFlight = undefined })
    return this.refreshFlight
  }

  record(adapter: string, quota: CodexSourceQuota, providerId?: string): void {
    if (this.closed || !Object.hasOwn(PLAN_QUOTA_AGENT_VENDOR, adapter) || quota.status !== 'ready' || quota.stale || quota.kind !== 'windows') return
    try { this.start().postMessage({ action: 'record', adapter, quota, providerId }) }
    catch { /* Quota polling stays usable if local observation storage is unavailable. */ }
  }

  close(): Promise<void> {
    this.closed = true
    clearTimeout(this.refreshTimer)
    clearTimeout(this.expiryTimer)
    this.closeFlight ??= this.stopWorker()
    return this.closeFlight
  }

  private async stopWorker(): Promise<void> {
    const worker = this.worker
    if (!worker) return
    await this.request('flush').catch(() => {})
    await worker.terminate().catch(() => {})
  }

  private scheduleRefresh(resetDetected: boolean): void {
    if (this.closed) return
    const delay = resetDetected ? this.resetDebounceMs : this.incrementalDebounceMs
    const due = Date.now() + delay
    if (due >= this.refreshAt) return
    this.refreshAt = due
    clearTimeout(this.refreshTimer)
    const timer = setTimeout(() => {
      this.refreshTimer = undefined
      this.refreshAt = Infinity
      void this.backgroundRefresh()
    }, delay)
    timer.unref?.()
    this.refreshTimer = timer
  }

  private scheduleExpiry(result: PlanQuotaResult): void {
    if (this.closed) return
    clearTimeout(this.expiryTimer)
    const now = Date.now()
    let expiresAt = Infinity
    for (const group of result.groups) for (const cycle of group.cycles ?? []) {
      if (cycle.status === 'active') expiresAt = Math.min(expiresAt, cycle.resetsAt)
    }
    if (!Number.isFinite(expiresAt)) return
    // A worker can finish a calculation just after one of its active cycles expired.
    const delay = expiresAt > result.calculatedAt ? Math.max(0, expiresAt - now) : undefined
    if (delay === undefined) return
    this.expiryTimer = setTimeout(() => { void this.backgroundRefresh() }, delay)
    this.expiryTimer.unref?.()
  }

  private async backgroundRefresh(): Promise<void> {
    if (this.closed) return
    await this.refreshFlight?.catch(() => {})
    if (this.closed) return
    try {
      const config = this.options.getConfig?.() ?? this.lastConfig
      if (!config) return
      const result = await this.refresh(config)
      if (!this.closed && result && Array.isArray(result.groups)) this.emit('updated', result)
    } catch { /* The next observation retries with the same debounce policy. */ }
  }

  private start(): Worker {
    if (this.worker) return this.worker
    const worker = this.workerFactory()
    const reset = (): void => {
      if (this.worker !== worker) return
      this.worker = undefined
      for (const request of this.requests.values()) request.reject(new Error('套餐额度测算后台任务中断，请重试'))
      this.requests.clear()
    }
    worker.on('error', reset)
    worker.on('exit', reset)
    worker.on('message', (message: WorkerMessage) => {
      if (this.worker !== worker) return
      if (message?.event === 'observations-changed') {
        this.scheduleRefresh(message.resetDetected === true)
        return
      }
      if (message?.id === undefined) return
      const request = this.requests.get(message.id)
      this.requests.delete(message.id)
      if (message.error) request?.reject(new Error(message.error))
      else request?.resolve(message.result ?? null)
    })
    worker.unref()
    this.worker = worker
    return worker
  }

  private async request(action: 'get' | 'refresh' | 'flush', config?: PlanQuotaConfig): Promise<PlanQuotaResult | null> {
    const worker = this.start()
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.requests.set(id, { resolve, reject })
      try { worker.postMessage({ id, config, action }) }
      catch (error) { this.requests.delete(id); reject(error) }
    })
  }
}
