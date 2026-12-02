import { interactionRequestKey, isPendingInteraction } from '@shared/interactionRequests'
import type { Session, UAEvent } from '@shared/types'

/** Sidebar keys are persisted by the renderer; keep the shape identical to the old helper. */
export type PendingInteractionIds = Record<string, string[]>
export const PENDING_STATUS_KEY = 'status:awaiting-approval'
/** Keys coming from persisted state are filtered the same way as before. */
export function isSidebarPendingKey(key: unknown): key is string {
  return typeof key === 'string' &&
    (key === PENDING_STATUS_KEY || key.startsWith('request:') && key.length > 'request:'.length)
}

/**
 * Per-session projection of the request events in a transcript.
 *
 * Every streamed batch used to rescan **all** events of **all** loaded sessions
 * (twice per render) just to answer "does this session still have pending input?".
 * The projection below depends only on one session's event array, so callers can
 * cache it by array identity and keep the per-batch cost proportional to the
 * sessions that actually changed.
 */
export interface SessionPendingScan {
  /** Array identity this projection was built from. */
  events: readonly UAEvent[]
  /** Request id → still pending (last event wins, like walking the array in order). */
  entries: Array<[string, boolean]>
  /** A pending interaction without a request id; the sidebar marks these sessions too. */
  flagged: boolean
}

export function scanSessionPendingEvents(events: readonly UAEvent[]): SessionPendingScan {
  const net = new Map<string, boolean>()
  let flagged = false
  for (const event of events) {
    const requestId = interactionRequestKey(event)
    if (requestId) net.set(requestId, isPendingInteraction(event))
    else if (isPendingInteraction(event)) flagged = true
  }
  return { events, entries: [...net], flagged }
}

/** Caches one projection per session, invalidated only when its event array is replaced. */
export class SessionPendingScans {
  private scans = new Map<string, SessionPendingScan>()

  scan(sessionId: string, events: readonly UAEvent[]): SessionPendingScan {
    const cached = this.scans.get(sessionId)
    if (cached && cached.events === events) return cached
    const next = scanSessionPendingEvents(events)
    this.scans.set(sessionId, next)
    return next
  }

  /** Drop sessions that disappeared so their arrays are not retained. */
  retain(sessionIds: Iterable<string>): void {
    const live = new Set(sessionIds)
    for (const id of this.scans.keys()) if (!live.has(id)) this.scans.delete(id)
  }
}

export interface SidebarPendingView {
  /** Keys to persist for the sidebar (same shape as before). */
  pending: PendingInteractionIds
  /** Sessions that hold a request without an id; used for the "pending" dot only. */
  flagged: Set<string>
}

/**
 * Reconcile persisted sidebar keys with the current transcripts.
 *
 * Seeded keys (not yet hydrated) are preserved; hydrated sessions are rebuilt from
 * their transcript plus the live `awaiting-approval` status. Key order is "first
 * seen pending in this transcript" (the sidebar only cares whether a session has
 * pending input), and the result is the same object as `previous` when nothing
 * changed, so callers can skip state updates.
 */
export function reconcileSidebarPending(
  previous: PendingInteractionIds,
  eventsBySession: Record<string, UAEvent[]>,
  hydrated: Record<string, boolean>,
  statuses: Record<string, Session['status']>,
  scans: SessionPendingScans
): SidebarPendingView {
  let next = previous
  const flagged = new Set<string>()
  for (const [sessionId, events] of Object.entries(eventsBySession)) {
    const scan = scans.scan(sessionId, events)
    if (scan.flagged) flagged.add(sessionId)
    const old = previous[sessionId] || []
    const keys = new Set(hydrated[sessionId] ? [] : old)
    for (const [requestId, pending] of scan.entries) {
      const key = `request:${requestId}`
      if (pending) keys.add(key)
      else keys.delete(key)
    }
    if (hydrated[sessionId] && statuses[sessionId] === 'awaiting-approval') keys.add(PENDING_STATUS_KEY)
    const updated = [...keys]
    if (updated.length === old.length && updated.every((key, index) => key === old[index])) continue
    if (next === previous) next = { ...previous }
    if (updated.length) next[sessionId] = updated
    else delete next[sessionId]
  }
  scans.retain(Object.keys(eventsBySession))
  return { pending: next, flagged }
}
