import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync
} from 'node:fs'
import { join } from 'node:path'
import { open, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { isMainThread, Worker } from 'node:worker_threads'
import type { TurnInterruption, UAEvent } from '../shared/types.ts'
import { sanitizeTurnInterruption } from '../shared/turnInterruption.ts'
import { interactionRequestKey } from '../shared/interactionRequests'
import { parseTeamEventPrompt } from '../shared/teamEventPrompt'

interface SessionLogStoreOptions {
  maxFileBytes?: number
  maxEntryBytes?: number
  background?: boolean
}

export interface RecordedTurnTiming {
  type: 'user_message' | 'goal_message'
  textHash: string
  startedAt: number
  completedAt: number
  hasCompletion: boolean
  toolTimestamps?: Record<string, number>
  /** Terminal `turn_completed` state, replayed when native history lost it. */
  completionState?: UAEvent['state']
  /** Interruption already derived for this turn (`turn_completed.payload.interruption`). */
  interruption?: TurnInterruption
  /** Last terminal error of the turn; cleared again when a later reply succeeded. */
  lastError?: { message: string; detail?: string }
  /** Abnormal stop reason (quota/token/request limits, refusal). */
  stopReason?: string
}

/** Best-effort, rolling JSONL diagnostics kept separately for every session. */
export class SessionLogStore {
  private readonly maxFileBytes: number
  private readonly maxEntryBytes: number
  private worker?: Worker
  private workerError?: Error
  private nextFlush = 0
  private flushes = new Map<number, { resolve: () => void; reject: (error: Error) => void }>()

  constructor(
    private readonly root: string | undefined,
    options: SessionLogStoreOptions = {}
  ) {
    this.maxFileBytes = options.maxFileBytes ?? 8 * 1024 * 1024
    this.maxEntryBytes = options.maxEntryBytes ?? 64 * 1024
    const writer = new URL('./sessionLogWriter.js', import.meta.url)
    if (root && options.background && isMainThread && existsSync(fileURLToPath(writer))) {
      const worker = new Worker(writer, { workerData: { root, options: { ...options, background: false } } })
      this.worker = worker
      worker.unref()
      worker.on('message', (id: number) => { this.flushes.get(id)?.resolve(); this.flushes.delete(id) })
      worker.on('error', (error) => {
        this.workerError = error
        this.worker = undefined
        for (const pending of this.flushes.values()) pending.reject(error)
        this.flushes.clear()
      })
      worker.on('exit', (code) => {
        if (this.worker !== worker) return
        this.worker = undefined
        if (code !== 0) this.workerError = new Error('Session log writer exited')
        for (const pending of this.flushes.values()) pending.reject(this.workerError || new Error('Session log writer closed'))
        this.flushes.clear()
      })
    }
  }

  flush(): Promise<void> {
    if (this.workerError) return Promise.reject(this.workerError)
    if (!this.worker) return Promise.resolve()
    const id = ++this.nextFlush
    return new Promise((resolve, reject) => {
      this.flushes.set(id, { resolve, reject })
      this.worker!.postMessage({ flush: id })
    })
  }

  get backgroundWrites(): boolean { return !!this.worker || !!this.workerError }

  filePath(sessionId: string): string | undefined {
    return this.root ? join(this.root, `${safeSessionId(sessionId)}.jsonl`) : undefined
  }

  async close(): Promise<void> {
    await this.flush()
    const worker = this.worker
    this.worker = undefined
    await worker?.terminate()
  }

  append(sessionId: string, kind: string, data: unknown): void {
    if (!this.root) return
    if (this.worker) {
      try { this.worker.postMessage({ sessionId, kind, data }) } catch {
        // Non-cloneable diagnostic payloads must never interrupt a live turn.
      }
      return
    }
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      const file = this.filePath(sessionId)!
      const line = this.serialize(sessionId, kind, data) + '\n'
      if (existsSync(file) && statSync(file).size + Buffer.byteLength(line) > this.maxFileBytes) {
        const interruptedReplies = this.loadInterruptedReplies(sessionId)
        const interactions = this.loadReplayCheckpoints(sessionId)
        const rotated = `${file}.1`
        if (existsSync(rotated)) unlinkSync(rotated)
        renameSync(file, rotated)
        for (const event of [...interruptedReplies, ...interactions]) {
          appendFileSync(file, this.serialize(sessionId, 'ua_event', { channel: 'main', event }) + '\n', {
            encoding: 'utf8',
            mode: 0o600
          })
        }
      }
      appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 })
    } catch {
      // Diagnostics must never disturb the session they are observing.
    }
  }

  loadInterruptedReplies(sessionId: string): UAEvent[] {
    if (!this.root) return []
    const latest = new Map<string, UAEvent>()
    try {
      for (const suffix of ['.1', '']) {
        const file = this.filePath(sessionId)! + suffix
        if (!existsSync(file)) continue
        for (const line of readFileSync(file, 'utf8').split('\n')) {
          if (!line) continue
          let record: any
          try { record = JSON.parse(line) } catch { continue }
          const event = record?.kind === 'ua_event' && record.data?.channel === 'main'
            ? record.data.event
            : undefined
          const id = typeof event?.payload?.id === 'string' ? event.payload.id : ''
          const turnId = typeof event?.payload?.turnId === 'string' ? event.payload.turnId : ''
          if (event?.type !== 'agent_message' || !id || !turnId) continue
          const key = `${turnId}\0${id}`
          if (event.state === 'running' && typeof event.payload.text === 'string' && event.payload.text) {
            latest.set(key, event)
          } else {
            latest.delete(key)
          }
        }
      }
    } catch {
      return []
    }
    return [...latest.values()]
  }

  /** Keep local requests, accepted answers and Nika routing notices across native replay and rotation. */
  loadReplayCheckpoints(sessionId: string): UAEvent[] {
    if (!this.root) return []
    const latest = new Map<string, UAEvent>()
    for (const suffix of ['.1', '']) {
      const file = this.filePath(sessionId)! + suffix
      if (!existsSync(file)) continue
      try {
        for (const line of readFileSync(file, 'utf8').split('\n')) {
          let record: any
          try { record = JSON.parse(line) } catch { continue }
          const event: UAEvent | undefined = record?.kind === 'ua_event' && record.data?.channel === 'main'
            ? record.data.event : undefined
          if (!event || !Number.isFinite(event.ts)) continue
          const key = replayCheckpointKey(event)
          if (!key) continue
          const prior = latest.get(key)
          latest.set(key, {
            ...event,
            seq: prior?.seq ?? event.seq,
            ts: prior?.ts ?? event.ts,
            payload: { ...prior?.payload, ...event.payload },
          })
        }
      } catch { /* A missing diagnostic file must not prevent native replay. */ }
    }
    return [...latest.values()]
  }

  /** Extract per-turn wall-clock bounds and tool start times from main-channel diagnostics. */
  loadRecordedTurnTimings(sessionId: string, hashText: (text: string) => string): RecordedTurnTiming[] {
    if (!this.root) return []
    const turns: RecordedTurnTiming[] = []
    let current: RecordedTurnTiming | undefined
    const toolTypes = new Set(['tool_call', 'command_exec', 'file_change'])
    const activeWorkTypes = new Set(['agent_message', 'tool_call', 'command_exec', 'file_change', 'reasoning'])
    for (const suffix of ['.1', '']) {
      const file = this.filePath(sessionId)! + suffix
      if (!existsSync(file)) continue
      try {
        for (const line of readFileSync(file, 'utf8').split('\n')) {
          if (!line) continue
          let record: any
          try { record = JSON.parse(line) } catch { continue }
          const event: UAEvent | undefined = record?.kind === 'ua_event' && record.data?.channel === 'main'
            ? record.data.event
            : undefined
          if (!event || typeof event.type !== 'string' || typeof event.ts !== 'number' || !Number.isFinite(event.ts) || event.ts <= 0) {
            continue
          }
          if ((event.type === 'user_message' && event.payload?.appendedToTurn !== true) || event.type === 'goal_message') {
            current = {
              type: event.type as 'user_message' | 'goal_message',
              textHash: hashText(String(event.payload?.text || '')),
              startedAt: event.ts,
              completedAt: event.ts,
              hasCompletion: false,
              toolTimestamps: {}
            }
            turns.push(current)
            continue
          }
          if (!current) continue
          if (event.type === 'user_message' && event.payload?.appendedToTurn === true) {
            current.hasCompletion = false
            current.completedAt = Math.max(current.completedAt, event.ts)
            continue
          }
          if (event.type === 'turn_completed' && !event.payload?.recoveryIntermediate) {
            current.completedAt = Math.max(current.completedAt, event.ts)
            current.hasCompletion = true
            if (event.state) current.completionState = event.state
            const interruption = sanitizeTurnInterruption(event.payload?.interruption)
            if (interruption) current.interruption = interruption
            else delete current.interruption
            const stopReason = typeof event.payload?.stopReason === 'string' ? event.payload.stopReason : ''
            if (stopReason) current.stopReason = stopReason
            continue
          }
          const isPostCompletion = event.payload?.postCompletion === true
          // 终态错误/异常 stopReason 也要从老日志回溯出来，供重启恢复还原中断原因。
          if (!isPostCompletion && event.type === 'error' && !event.payload?.recoveryIntermediate) {
            current.lastError = {
              message: typeof event.payload?.message === 'string' ? event.payload.message : '',
              ...(typeof event.payload?.detail === 'string' ? { detail: event.payload.detail } : {})
            }
          } else if (!isPostCompletion && event.type === 'agent_message' &&
            typeof event.payload?.text === 'string' && event.payload.text.trim()) {
            // 错误之后又产出了正文，说明它不是本回合的终态错误。
            delete current.lastError
          }
          if (!isPostCompletion && current.stopReason === undefined && event.type === 'system_notice' &&
            typeof event.payload?.stopReason === 'string') {
            current.stopReason = event.payload.stopReason
          }
          if (!current.hasCompletion) {
            if (!(event.type === 'system_notice' && isPostCompletion)) {
              current.completedAt = Math.max(current.completedAt, event.ts)
            }
            if (toolTypes.has(event.type) && typeof event.payload?.id === 'string' && event.payload.id && event.ts >= current.startedAt) {
              const existing = current.toolTimestamps![event.payload.id]
              if (existing === undefined || event.ts < existing) {
                current.toolTimestamps![event.payload.id] = event.ts
              }
            }
          } else if (activeWorkTypes.has(event.type) && !isPostCompletion) {
            current.completedAt = Math.max(current.completedAt, event.ts)
            if (toolTypes.has(event.type) && typeof event.payload?.id === 'string' && event.payload.id && event.ts >= current.startedAt) {
              const existing = current.toolTimestamps![event.payload.id]
              if (existing === undefined || event.ts < existing) {
                current.toolTimestamps![event.payload.id] = event.ts
              }
            }
          }
        }
      } catch { /* Missing or unreadable diagnostic logs must not block history loading. */ }
    }
    return turns
  }

  /**
   * Team delivery receipts for crash reconciliation: only acknowledged team
   * deliveries and persisted `team_event` notices count. A bare `user_message`
   * is written before the turn actually starts and must never prove delivery.
   * Reads are local, async and bounded so startup recovery never blocks on
   * native history hydration or an ACP CLI.
   */
  async loadAcceptedTeamDeliveryEventIds(sessionId: string): Promise<Set<string>> {
    const ids = new Set<string>()
    const file = this.filePath(sessionId)
    if (!this.root || !file) return ids
    const tailBytes = Math.max(this.maxFileBytes, 64 * 1024)
    for (const suffix of ['.1', '']) {
      const path = file + suffix
      try {
        const info = await stat(path)
        if (!info.isFile()) continue
        const start = Math.max(0, info.size - tailBytes)
        const length = info.size - start
        if (length <= 0) continue
        const handle = await open(path, 'r')
        try {
          const buffer = Buffer.allocUnsafe(length)
          let offset = 0
          while (offset < length) {
            const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset)
            if (bytesRead <= 0) break
            offset += bytesRead
          }
          let text = buffer.subarray(0, offset).toString('utf8')
          if (start > 0) {
            const newline = text.indexOf('\n')
            text = newline >= 0 ? text.slice(newline + 1) : ''
          }
          for (const line of text.split('\n')) {
            if (!line || (!line.includes('team_delivery_accepted') && !line.includes('"team_event"'))) continue
            let record: any
            try { record = JSON.parse(line) } catch { continue }
            if (record?.kind === 'team_delivery_accepted' && Array.isArray(record.data?.eventIds)) {
              for (const eventId of record.data.eventIds) if (typeof eventId === 'string' && eventId) ids.add(eventId)
              continue
            }
            const event = record?.kind === 'ua_event' && record.data?.channel === 'main' ? record.data.event : undefined
            if (event?.type !== 'system_notice' || event.payload?.kind !== 'team_event') continue
            const parsed = parseTeamEventPrompt(event.payload?.text)
            if (parsed.kind !== 'parsed') continue
            for (const item of parsed.payload.events || []) if (item.eventId) ids.add(item.eventId)
          }
        } finally { await handle.close().catch(() => undefined) }
      } catch { /* A missing or unreadable diagnostic file must not block recovery. */ }
    }
    return ids
  }

  private serialize(sessionId: string, kind: string, data: unknown): string {
    const record = { ts: new Date().toISOString(), sessionId, kind, data }
    const full = safeJson(record)
    if (isReplyCheckpoint(kind, data) || kind === 'team_delivery_accepted' ||
      (kind === 'ua_event' && (data as any)?.channel === 'main' &&
        replayCheckpointKey((data as any)?.event))) return full
    if (Buffer.byteLength(full) <= this.maxEntryBytes) return full

    const dataJson = safeJson(data)
    let previewLength = Math.min(dataJson.length, this.maxEntryBytes)
    let bounded = ''
    do {
      const truncated = {
        ts: record.ts,
        sessionId,
        kind,
        truncated: true,
        originalBytes: Buffer.byteLength(full),
        data: { preview: dataJson.slice(0, previewLength) }
      }
      bounded = safeJson(truncated)
      previewLength = Math.max(0, previewLength - Math.max(1, Buffer.byteLength(bounded) - this.maxEntryBytes))
    } while (Buffer.byteLength(bounded) > this.maxEntryBytes && previewLength > 0)
    return bounded
  }
}

function replayCheckpointKey(event: UAEvent | undefined): string | undefined {
  if (event?.type === 'system_notice' && event.payload.kind === 'nika_auto' && typeof event.payload.id === 'string') return `nika-auto:${event.payload.id}`
  return event ? interactionRequestKey(event) : undefined
}

function isReplyCheckpoint(kind: string, data: unknown): boolean {
  const value = data as any
  return kind === 'ua_event' &&
    value?.channel === 'main' &&
    value.event?.type === 'agent_message' &&
    typeof value.event?.payload?.turnId === 'string'
}

function safeSessionId(sessionId: string): string {
  return sessionId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'unknown'
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'null'
  } catch {
    return JSON.stringify({ serializationError: true, value: String(value) })
  }
}
