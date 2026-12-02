import type { UAEvent } from './types'

/** system_notice kinds that represent real work / a new phase rather than passive output. */
const EXECUTION_NOTICE_KINDS = ['team_dispatch', 'team_wait', 'team_delivery_notice', 'team_wakeup']

/**
 * A real execution step (tool / command / file change / sub agent / approval) or a
 * new input boundary. Consecutive assistant replies without such a boundary are one
 * logical final answer group; anything here separates an earlier narration from the
 * trailing final reply.
 */
export function isTurnReplyExecutionBoundary(event: Pick<UAEvent, 'type' | 'payload'>): boolean {
  if (event.type === 'command_exec' || event.type === 'file_change' || event.type === 'subagent' ||
    event.type === 'approval_request') return true
  if (event.type === 'tool_call' && event.payload?.name !== 'image_generation') return true
  if (event.type === 'user_message' || event.type === 'goal_message') return true
  return event.type === 'system_notice' && EXECUTION_NOTICE_KINDS.includes(String(event.payload?.kind || ''))
}

/**
 * Stable identity of one execution body inside a turn. `tool_call_update` may be
 * projected as `tool_call` first and later as `command_exec`/`file_change` while
 * keeping the same native call id, so the type is intentionally not part of the key.
 */
export function turnExecutionEventKey(event: Pick<UAEvent, 'type' | 'payload'>): string | undefined {
  const execution = event.type === 'command_exec' || event.type === 'file_change' ||
    (event.type === 'tool_call' && event.payload?.name !== 'image_generation')
  if (!execution) return undefined
  const rawId = event.payload?.id ?? event.payload?.callId
  if (typeof rawId !== 'string' && typeof rawId !== 'number') return undefined
  const id = String(rawId).trim()
  return id ? `exec:${id}` : undefined
}

/**
 * Late terminal snapshots of an already started background execution are not a new
 * phase boundary: they belong to the same final answer group. `seenExecutions` is
 * scoped to one turn (callers reset it on turn/user-input changes) and records both
 * newly started executions and ids already observed as running.
 */
export function isNewTurnReplyExecutionBoundary(
  event: Pick<UAEvent, 'type' | 'payload'>,
  seenExecutions: Set<string>,
): boolean {
  if (!isTurnReplyExecutionBoundary(event)) return false
  const key = turnExecutionEventKey(event)
  if (!key) return true
  if (seenExecutions.has(key)) return false
  seenExecutions.add(key)
  return true
}

/**
 * Drop blank entries and earlier replies that are fully repeated (or newline-prefix
 * covered) by a later one. Stream-interruption retry warnings and replayed frames
 * therefore render once; ordinary short words that merely prefix a longer sentence
 * ("结论" vs "结论如下…") are not removed because no newline follows the prefix.
 */
export function dedupeTrailingReplies<T>(items: readonly T[], getText: (item: T) => string): T[] {
  const normalized = items.map(item => getText(item).trim())
  const kept: T[] = []
  for (let i = 0; i < items.length; i++) {
    const text = normalized[i]
    if (text.length === 0) continue
    let covered = false
    for (let j = i + 1; j < items.length; j++) {
      const later = normalized[j]
      if (later === text || (later.startsWith(text) && later[text.length] === '\n')) {
        covered = true
        break
      }
    }
    if (!covered) kept.push(items[i])
  }
  return kept
}

/** One reply keeps its original formatting; several replies are trimmed and joined. */
export function joinReplyTexts(texts: readonly string[]): string {
  const kept = dedupeTrailingReplies(texts, text => text)
  if (kept.length === 0) return ''
  if (kept.length === 1) return kept[0]
  return kept.map(text => text.trim()).join('\n\n')
}

export interface TurnFinalReplyOptions {
  afterSeq?: number
  beforeSeq?: number
  isIgnored?: (event: UAEvent) => boolean
}

/**
 * The final reply text of the newest turn segment within the seq window.
 *
 * Multiple replies produced after the last real execution boundary belong to the
 * same final answer group (e.g. a report followed by a short addendum). They are
 * merged in chronological order; an explicit `phase: 'final_answer'` keeps the
 * established "first final answer wins" rule. A tool/command/sub-agent boundary
 * ends the group so earlier narration never contaminates the final reply.
 */
export function resolveTurnFinalReplyText(events: readonly UAEvent[], options: TurnFinalReplyOptions = {}): string {
  const afterSeq = options.afterSeq ?? -1
  const beforeSeq = options.beforeSeq ?? Infinity
  const inRange = (event: UAEvent): boolean => event.seq > afterSeq && event.seq < beforeSeq
  const usable = (event: UAEvent): boolean =>
    event.type === 'agent_message' &&
    !options.isIgnored?.(event) &&
    event.payload?.kind !== 'plan' &&
    event.payload?.kind !== 'thinking' &&
    !['failed', 'cancelled'].includes(event.state || '') &&
    typeof event.payload?.text === 'string' &&
    event.payload.text.trim().length > 0

  let lastIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (!inRange(event) || !usable(event) || event.payload?.postCompletion === true) continue
    lastIdx = i
    break
  }
  if (lastIdx < 0) {
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]
      if (!inRange(event) || !usable(event)) continue
      lastIdx = i
      break
    }
  }
  if (lastIdx < 0) return ''

  const lastEvent = events[lastIdx]
  if (lastEvent.payload?.phase === 'commentary' || lastEvent.payload?.postCompletion === true) {
    return lastEvent.payload.text
  }

  // The current turn starts right after the last completed turn / real user input.
  // An appended (steer) user message keeps the same turn for execution identity.
  let turnWindowStart = 0
  for (let i = lastIdx; i >= 0; i--) {
    const event = events[i]
    if (!inRange(event)) { turnWindowStart = i + 1; break }
    if (event.type === 'turn_completed' || event.type === 'goal_message' ||
      (event.type === 'user_message' && event.payload?.appendedToTurn !== true)) {
      turnWindowStart = i + 1
      break
    }
    turnWindowStart = i
  }
  // Background executions are recorded on their first appearance in this turn; a
  // later terminal snapshot for the same id must not split the trailing reply group.
  const firstExecutionIndex = new Map<string, number>()
  for (let i = turnWindowStart; i <= lastIdx; i++) {
    const key = turnExecutionEventKey(events[i])
    if (key && !firstExecutionIndex.has(key)) firstExecutionIndex.set(key, i)
  }

  const collected: UAEvent[] = []
  for (let i = lastIdx; i >= turnWindowStart; i--) {
    const event = events[i]
    if (!inRange(event)) break
    if (event.type === 'turn_completed' || event.type === 'turn_started') break
    if (isTurnReplyExecutionBoundary(event)) {
      const key = turnExecutionEventKey(event)
      if (!key || firstExecutionIndex.get(key) === i) break
      continue
    }
    if (usable(event) && event.payload?.postCompletion !== true && event.payload?.phase !== 'commentary') {
      collected.push(event)
    }
  }
  collected.reverse()
  const explicit = collected.find(event => event.payload?.phase === 'final_answer')
  if (explicit) return explicit.payload.text
  return joinReplyTexts(collected.map(event => String(event.payload.text)))
}
