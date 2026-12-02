/**
 * Coalesces cumulative streamed tokens into a bounded number of snapshots.
 *
 * Host/ACP streams can emit 300～800 deltas per second for a single reasoning
 * block, and every delta used to re-run the whole event pipeline (session log,
 * history store, team metrics, bridges, IPC). The UI already redraws at most every
 * 50ms, so intermediate snapshots were pure main-thread and GC load. Keeping only
 * the newest text per streamed item still publishes the exact same final text.
 */
export interface StreamTextEvent {
  type: 'agent_message' | 'reasoning'
  state: 'running'
  payload: { id: string; text: string }
}

export class StreamCoalescer {
  private pending = new Map<string, StreamTextEvent>()
  private timer?: ReturnType<typeof setTimeout>
  private lastPublishedAt = 0

  /**
   * @param onError Receives listener exceptions thrown from the timer-driven
   *   publish path. Timer callbacks run outside the transport's try/catch, so the
   *   owner must turn them into its normal failure handling instead of leaving an
   *   uncaught exception while the runner still looks alive.
   */
  constructor(
    private readonly emit: (event: StreamTextEvent) => void,
    private readonly intervalMs = 50,
    private readonly onError?: (error: unknown) => void
  ) {}

  push(event: StreamTextEvent): void {
    this.pending.set(event.type + '\u0000' + event.payload.id, {
      type: event.type,
      state: 'running',
      payload: { id: event.payload.id, text: event.payload.text }
    })
    if (this.timer) return
    // First frame after an idle gap goes out immediately so the added coalescing
    // window does not delay the start of a streamed reply.
    if (Date.now() - this.lastPublishedAt >= this.intervalMs) { this.flush(); return }
    this.timer = setTimeout(() => { this.timer = undefined; this.flush() }, this.intervalMs)
    this.timer.unref?.()
  }

  /** Publish every pending snapshot now, in first-seen order. */
  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (!this.pending.size) return
    const batch = [...this.pending.values()]
    this.pending.clear()
    this.lastPublishedAt = Date.now()
    for (const event of batch) {
      try { this.emit(event) }
      catch (error) { this.onError?.(error); return }
    }
  }

  get size(): number { return this.pending.size }

  /** Drop pending snapshots without publishing (disposed runner). */
  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.pending.clear()
  }
}
