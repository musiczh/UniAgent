import type { UAEvent } from '@shared/types'

/** Event types whose running frames are cumulative text snapshots of one item. */
const DEFERRABLE_TRANSCRIPT_TYPES = new Set<UAEvent['type']>(['agent_message', 'reasoning', 'command_exec', 'diff_update', 'plan_update'])
/** Payload fields that turn a streamed item into an interaction the UI must show now. */
const INTERACTION_PAYLOAD_FIELDS = ['delivery', 'questions', 'submittedAnswer', 'interactionExpired', 'taskResponseState', 'requestId', 'method'] as const

/**
 * Only pure streaming snapshots may render after a keystroke. Anything that
 * carries turn/interaction semantics — approvals, async questions and answers,
 * terminal states, user input — must commit synchronously so the UI never shows
 * "waiting for approval" without the card data or a finished turn without text.
 */
export function isDeferrableTranscriptBatch(events: readonly UAEvent[]): boolean {
  return events.every(event => event.state === 'running' && !!event.payload?.id &&
    DEFERRABLE_TRANSCRIPT_TYPES.has(event.type) &&
    !INTERACTION_PAYLOAD_FIELDS.some(field => event.payload[field] !== undefined))
}
