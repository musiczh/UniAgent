import type { UAEvent } from './types'

/**
 * MCP clients name the same tool differently: `mcp__<server>__<tool>` (DeepSeek),
 * `<server>__<tool>` (Grok) and `mcp_<server>_<tool>` (Antigravity). Some also
 * replace the tool name with a free-form title such as
 * `Run mcp_uniagent_uniagent_task`. Milestone detection must never depend on one
 * provider's label format, so every lookup goes through this normaliser.
 */
const MCP_NAME_PREFIX = /^mcp__[a-z0-9._-]+?__|^mcp_[a-z0-9._-]+?_/i
const SERVER_QUALIFIED = /^[a-z0-9._-]+?__(.+)$/i

/** The bare tool name behind any of those client-specific spellings. */
export function handoffToolName(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return ''
  // Titles may decorate the name; the trailing token carries the tool identity.
  const token = raw.split(/\s+/).pop() || raw
  const bare = token.replace(MCP_NAME_PREFIX, '')
  const qualified = SERVER_QUALIFIED.exec(bare)
  return qualified ? qualified[1] : bare
}

/** Recognize current actions and persisted calls from before MCP consolidation. */
export function handoffTaskAction(event: Pick<UAEvent, 'payload'>): 'create' | 'followup' | 'get' | 'stop' | undefined {
  const { input } = event.payload || {}
  // `rawName` is the client's authoritative tool name; `name` may be a title.
  const name = handoffToolName(event.payload?.rawName ?? event.payload?.name)
  if (name === 'uniagent_task') {
    const action = input?.action
    if (action === 'create' || action === 'followup' || action === 'get' || action === 'stop') return action
  }
  if (name === 'create_uniagent_task') return input?.followupTaskId ? 'followup' : 'create'
  if (name === 'get_uniagent_task') return 'get'
  if (name === 'stop_uniagent_task') return 'stop'
  return undefined
}

/** MCP results may be plain text or a list of text blocks. */
export function handoffResultText(result: unknown): string {
  if (result == null) return ''
  if (typeof result === 'string') return result
  const value = result as { text?: unknown; content?: unknown }
  if (typeof value.text === 'string') return value.text
  if (!Array.isArray(value.content)) return ''
  return value.content.map(block => typeof block?.text === 'string' ? block.text : '').join('\n')
}

/**
 * ACP projections publish the tool result as `output` while every other adapter
 * uses `result`; read whichever one this provider wrote.
 */
export function handoffPayloadResult(payload: Record<string, any> | undefined): unknown {
  const value = payload || {}
  return value.result ?? value.output
}

export function handoffTaskIdFromResult(result: unknown): string {
  const text = handoffResultText(result)
  return text.match(/taskId=([0-9a-f-]{36})\b/i)?.[1]
    || text.match(/handoff id ([0-9a-f-]{36})\b/i)?.[1]
    || ''
}

/** Main-process notice announcing a confirmed create/followup delivery. */
export function isHandoffStartEvent(event: UAEvent): boolean {
  return event.type === 'system_notice' && event.payload?.kind === 'handoff_start' &&
    typeof event.payload.taskId === 'string'
}

export function isHandoffEndEvent(event: UAEvent): boolean {
  return event.type === 'system_notice' && event.payload?.kind === 'handoff_end' &&
    typeof event.payload.taskId === 'string'
}

export function handoffTerminalStatus(status: string): 'completed' | 'failed' | 'stopped' | undefined {
  if (status === 'idle' || status === 'completed') return 'completed'
  if (status === 'error') return 'failed'
  if (status === 'cancelled' || status === 'interrupted' || status === 'archived') return 'stopped'
  return undefined
}
