import type { SessionSummary, UAEvent } from '../shared/types'
import { qoderOperation } from './qoderSdk.ts'
import { QoderRunner } from './qoderRunner.ts'

export function projectQoderHistory(messages: any[], nativeId: string): UAEvent[] {
  const events: UAEvent[] = []
  const runner = new QoderRunner(nativeId, { n: 0 })
  let timestamp = 0
  runner.on('event', event => events.push({ ...event, ts: timestamp || event.ts }))
  let turnId: string | undefined
  let turnOrdinal = 0
  let turnClosed = false
  let lastTurnTs = 0
  let pendingTools = new Set<string>()
  let lastToolIdx = -1
  let lastReplyIdx = -1
  let hasWork = false
  const resetTurn = (nextId?: string, ts = 0): void => {
    turnId = nextId
    turnClosed = false
    lastTurnTs = ts
    pendingTools = new Set()
    lastToolIdx = -1
    lastReplyIdx = -1
    hasWork = false
  }
  // inferred 只在“没有原生 result、仅按回合边界推断关闭”时置位；原生 result 才是真实终态。
  const emitTurnCompleted = (state: 'success' | 'failed' | 'cancelled', ts: number, inferred = false): void => {
    const id = turnId || `turn-${++turnOrdinal}`
    events.push({ sessionId: nativeId, seq: 0, ts, type: 'turn_completed', state,
      payload: { id: `qoder-history-turn-${id}`, turnId: id, ...(inferred ? { inferred: true } : {}) } })
    resetTurn()
    turnClosed = true
  }
  for (const message of messages) {
    timestamp = Date.parse(message.timestamp || '') || 0
    const content = message.message?.content
    if (message.type === 'user' && !message.parent_tool_use_id && (typeof content === 'string' || Array.isArray(content) && content.some(block => block.type === 'text'))) {
      const text = typeof content === 'string' ? content : content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      if (text) {
        if (turnId && !turnClosed && hasWork && pendingTools.size === 0 && (lastReplyIdx < 0 || lastReplyIdx > lastToolIdx)) {
          emitTurnCompleted('success', lastTurnTs, true)
        }
        const nextTurnId = typeof message.uuid === 'string' && message.uuid ? message.uuid : `turn-${++turnOrdinal}`
        resetTurn(nextTurnId, timestamp)
        events.push({ sessionId: nativeId, seq: 0, ts: timestamp, type: 'user_message', payload: { text, nativeMessageId: message.uuid } })
      }
    }
    const start = events.length
    runner.acceptMessage(message)
    for (let i = start; i < events.length; i++) {
      const event = events[i]
      if (event.type === 'agent_message' || event.type === 'reasoning') event.payload.nativeMessageId = message.uuid
      const evTs = timestamp || (Number.isFinite(event.ts) ? event.ts : 0)
      if (evTs > 0) lastTurnTs = evTs
      if (!turnId && ['agent_message', 'reasoning', 'tool_call', 'command_exec', 'file_change'].includes(event.type)) {
        resetTurn(`turn-${++turnOrdinal}`, evTs)
      }
      if (event.type === 'tool_call' || event.type === 'command_exec' || event.type === 'file_change') {
        hasWork = true
        lastToolIdx = i
        const toolKey = String(event.payload?.id ?? i)
        if (event.state === 'running' || event.state === 'pending') pendingTools.add(toolKey)
        else pendingTools.delete(toolKey)
      } else if (event.type === 'agent_message') {
        hasWork = true
        lastReplyIdx = i
      } else if (event.type === 'reasoning') {
        hasWork = true
      }
    }
    if (message.type === 'result' && turnId && !turnClosed) {
      const failed = message.is_error === true || message.subtype !== 'success'
      const state = failed ? (['cancelled', 'interrupted'].includes(String(message.subtype)) ? 'cancelled' : 'failed') : 'success'
      emitTurnCompleted(state, timestamp || lastTurnTs)
    }
  }
  if (turnId && !turnClosed && pendingTools.size === 0 && lastReplyIdx > lastToolIdx) {
    emitTurnCompleted('success', lastTurnTs, true)
  }
  return events.map((event, seq) => ({ ...event, seq }))
}

export async function listQoderHistory(bin: string): Promise<SessionSummary[]> {
  const sessions: import('@qoder-ai/qoder-agent-sdk').SDKSessionInfo[] = await qoderOperation(bin, 'listSessions')
  return sessions.map(session => ({ id: session.sessionId, agentId: 'qoder', title: session.customTitle || session.summary || session.firstPrompt || 'Qoder 会话',
    cwd: session.cwd, createdAt: session.createdAt || session.lastModified, updatedAt: session.lastModified, status: 'idle' }))
}

export async function loadQoderHistory(bin: string, nativeId: string, cwd?: string): Promise<{ events: UAEvent[]; cwd?: string }> {
  const messages = await qoderOperation(bin, 'history', { sessionId: nativeId }, cwd)
  return { events: projectQoderHistory(messages, nativeId), cwd }
}
