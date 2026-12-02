import type { UAEvent } from '../shared/types'

const streamingTypes = new Set<UAEvent['type']>(['agent_message', 'reasoning', 'command_exec', 'diff_update', 'plan_update'])
/** A streamed item that also carries interaction semantics must never be replaced by a text frame. */
const interactionFields = ['delivery', 'questions', 'submittedAnswer', 'interactionExpired', 'taskResponseState', 'requestId', 'method'] as const

function carriesInteraction(event: UAEvent): boolean {
  const payload = event.payload as Record<string, unknown> | undefined
  return !!payload && interactionFields.some(field => payload[field] !== undefined)
}

export interface UIEventBatcherOptions {
  /** Whether the user is currently reading this session's transcript. */
  isVisible?: (sessionId: string) => boolean
  /** Coalescing window for non-visible streaming snapshots; defaults to 500ms. */
  backgroundIntervalMs?: number
}

/**
 * Only the UI projection is coalesced; approvals and semantic consumers remain immediate.
 *
 * Every streaming delta arrives as a cumulative full-text snapshot. While several
 * tasks run in parallel, delivering one snapshot per session every 50ms keeps the
 * renderer re-rendering the whole shell even for transcripts the user is not
 * looking at — which is what makes typing in the composer lag. Background sessions
 * therefore share a coarse window, while the visible transcript stays real-time.
 * Terminal states and every non-streaming event still flush immediately, and the
 * background window is flushed when a session becomes visible.
 */
export class UIEventBatcher {
  private pending = new Map<string, { sessionId: string; event: UAEvent; bytes: number; background: boolean }>()
  private bytes = 0
  private timer?: ReturnType<typeof setTimeout>
  private backgroundTimer?: ReturnType<typeof setTimeout>
  private batches = 0
  private sentEvents = 0
  constructor(
    private readonly send: (events: UAEvent[]) => void,
    private readonly intervalMs = 50,
    private readonly options: UIEventBatcherOptions = {}
  ) {}

  push(event: UAEvent): void {
    // Semantic frames (approvals, async questions/answers, terminal states) keep
    // their own delivery: coalescing must never drop the payload the UI needs.
    const coalescable = event.state === 'running' && !!event.payload?.id && streamingTypes.has(event.type) && !carriesInteraction(event)
    if (!coalescable) {
      this.flushSession(event.sessionId)
      this.deliver([event])
      return
    }
    const key = JSON.stringify([event.sessionId, event.payload.turnId, event.type, event.payload.id])
    const previous = this.pending.get(key)
    const bytes = 512 + ['text', 'output', 'diff', 'delta'].reduce((total, field) =>
      total + (typeof event.payload[field] === 'string' ? event.payload[field].length * 2 : 0), 0)
    this.bytes += bytes - (previous?.bytes || 0)
    const background = !this.visible(event.sessionId)
    this.pending.set(key, { sessionId: event.sessionId, event, bytes, background })
    if (this.pending.size >= 64 || this.bytes >= 256 * 1024) this.reduce()
    else if (background) this.scheduleBackground()
    else if (!this.timer) this.timer = setTimeout(() => {
      this.timer = undefined
      this.flushForeground()
    }, this.intervalMs)
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    if (this.backgroundTimer) clearTimeout(this.backgroundTimer)
    this.timer = undefined
    this.backgroundTimer = undefined
    const events = [...this.pending.values()].map(item => item.event)
    this.pending.clear(); this.bytes = 0
    if (events.length) this.deliver(events)
  }

  stats(): Record<string, number> {
    return { uiPendingSnapshots: this.pending.size, uiPendingBytes: this.bytes, uiBatches: this.batches, uiSentEvents: this.sentEvents }
  }

  private visible(sessionId: string): boolean {
    return !this.options.isVisible || this.options.isVisible(sessionId)
  }

  /** Deliver one session's held frames in order, leaving other sessions on their own windows. */
  private flushSession(sessionId: string): void {
    const events: UAEvent[] = []
    for (const [key, item] of this.pending) {
      if (item.sessionId !== sessionId) continue
      events.push(item.event)
      this.bytes -= item.bytes
      this.pending.delete(key)
    }
    if (this.bytes < 0) this.bytes = 0
    if (events.length) this.deliver(events)
  }

  /**
   * Capacity valve: shed the coarse background frames first, and only flush the
   * visible window when it alone is over the caps. A single oversized snapshot
   * still goes out immediately, but other sessions keep their throttle.
   */
  private reduce(): void {
    this.flushBackground()
    if (this.pending.size >= 64 || this.bytes >= 256 * 1024) this.flush()
  }

  /** Fast window: only the transcript the user is reading, background stays coarse. */
  private flushForeground(): void {
    const events: UAEvent[] = []
    for (const [key, item] of this.pending) {
      if (item.background) continue
      events.push(item.event)
      this.bytes -= item.bytes
      this.pending.delete(key)
    }
    if (this.bytes < 0) this.bytes = 0
    if (events.length) this.deliver(events)
  }

  private scheduleBackground(): void {
    if (this.backgroundTimer) return
    this.backgroundTimer = setTimeout(() => {
      this.backgroundTimer = undefined
      this.flushBackground()
    }, this.options.backgroundIntervalMs ?? 500)
  }

  /** Deliver only the trailing background snapshots, keeping visible sessions on the fast path. */
  private flushBackground(): void {
    const events: UAEvent[] = []
    for (const [key, item] of this.pending) {
      if (!item.background) continue
      events.push(item.event)
      this.bytes -= item.bytes
      this.pending.delete(key)
    }
    if (this.bytes < 0) this.bytes = 0
    if (events.length) this.deliver(events)
  }

  private deliver(events: UAEvent[]): void {
    this.batches++; this.sentEvents += events.length
    this.send(events)
  }
}
