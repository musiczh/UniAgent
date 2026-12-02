import type { UAEvent, UAEState, TurnUsage } from '../../shared/types.ts'

export function acpContentText(value: any): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(acpContentText).join('')
  if (!value || typeof value !== 'object') return ''
  if (value.type === 'content') return acpContentText(value.content)
  if (value.type === 'resource') return typeof value.resource?.text === 'string' ? value.resource.text
    : `\n[资源无法直接展示：${String(value.resource?.uri || '未知资源').slice(0, 2048)}]\n`
  if (value.type === 'resource_link') return `\n${String(value.name || '资源').slice(0, 256)}：${String(value.uri || '').slice(0, 2048)}\n`
  if (value.type === 'image' || value.type === 'audio') return `\n[${value.type === 'image' ? '图片' : '音频'}内容（${String(value.mimeType || '未知格式').slice(0, 128)}），当前 ACP 消息无法直接展示]\n`
  if (value.type === 'terminal') return `\n[终端输出引用：${String(value.terminalId || '').slice(0, 256)}，当前客户端未开放终端读取]\n`
  return typeof value.text === 'string' ? value.text : typeof value.output === 'string' ? value.output : ''
}

/** Session snapshots are not additive turn usage, including their cumulative cost. */
export function projectACPSessionUsage(update: any): {usage?: {contextTokens:number;contextWindow?:number};sessionCost?: {amount:number;currency:string}} {
  const used = Number.isSafeInteger(update?.used) && update.used >= 0 ? update.used : undefined
  const size = Number.isSafeInteger(update?.size) && update.size > 0 ? update.size : undefined
  const cost = update?.cost
  return {
    ...(used !== undefined ? {usage:{contextTokens:used,...(size ? {contextWindow:size} : {})}} : {}),
    ...(typeof cost?.amount === 'number' && Number.isFinite(cost.amount) && cost.amount >= 0 && typeof cost.currency === 'string' && cost.currency.length > 0 && cost.currency.length <= 64
      ? {sessionCost:{amount:cost.amount,currency:cost.currency}} : {})
  }
}

/** ACP camelCase input is inclusive; headless snake_case input is uncached. */
export function projectGrokUsage(usage: any, includeModels = true): Partial<TurnUsage> {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return { usageIsIncomplete: true }
  const token = (value: unknown): number | undefined => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined
  const cachedInputTokens = token(usage.cachedReadTokens ?? usage.cache_read_input_tokens ?? usage.cacheReadInputTokens)
  const cacheCreationInputTokens = token(usage.cacheCreationTokens ?? usage.cache_creation_input_tokens ?? usage.cacheWriteInputTokens ?? usage.cacheCreationInputTokens)
  const uncached = token(usage.input_tokens)
  const inputTokens = token(usage.inputTokens) ?? (uncached !== undefined && cachedInputTokens !== undefined && cacheCreationInputTokens !== undefined
    ? token(uncached + cachedInputTokens + cacheCreationInputTokens) : undefined)
  const outputTokens = token(usage.outputTokens ?? usage.output_tokens)
  const result: Partial<TurnUsage> = Object.fromEntries(Object.entries({ inputTokens, outputTokens, cachedInputTokens,
    cacheCreationInputTokens, totalTokens:token(usage.totalTokens ?? usage.total_tokens),
    reasoningTokens:token(usage.reasoningTokens ?? usage.reasoning_tokens), modelCalls:token(usage.modelCalls) }).filter(([,value]) => value !== undefined))
  if (usage.usageIsIncomplete === true || inputTokens === undefined || outputTokens === undefined || cachedInputTokens === undefined || cachedInputTokens > inputTokens) result.usageIsIncomplete = true
  if (includeModels && usage.modelUsage && typeof usage.modelUsage === 'object' && !Array.isArray(usage.modelUsage)) {
    result.modelUsage = Object.fromEntries(Object.entries(usage.modelUsage).slice(0,100).filter(([id]) => id.length > 0 && id.length <= 256).map(([id,value]) => [id,projectGrokUsage(value,false)]))
  }
  return result
}

/** Antigravity's input excludes cache reads/writes; thought tokens already belong to output. */
export function projectAntigravityUsage(raw: any): Partial<TurnUsage> {
  const token = (value: unknown): number | undefined => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : undefined
  const hasInputField = raw?.inputTokens != null || raw?.input_tokens != null
  const input = token(raw?.inputTokens ?? raw?.input_tokens)
  const cached = raw?.cachedReadTokens ?? raw?.cache_read_tokens
  const written = raw?.cachedWriteTokens ?? raw?.cache_write_tokens
  const cachedInputTokens = cached == null ? 0 : token(cached)
  const cacheCreationInputTokens = written == null ? 0 : token(written)
  const outputTokens = token(raw?.outputTokens ?? raw?.output_tokens)
  // Protobuf JSON omits zero-valued fields. A valid cache read plus output is
  // enough to prove the omitted uncached-input field was zero; a bare object,
  // negative value or only outputTokens still stays incomplete.
  const uncachedInput = !hasInputField && cached != null && cachedInputTokens !== undefined && outputTokens !== undefined ? 0 : input
  const inputTokens = uncachedInput === undefined || cachedInputTokens === undefined || cacheCreationInputTokens === undefined ? undefined : token(uncachedInput + cachedInputTokens + cacheCreationInputTokens)
  return { inputTokens, outputTokens, cachedInputTokens, cacheCreationInputTokens,
    totalTokens: token(raw?.totalTokens) ?? (inputTokens !== undefined && outputTokens !== undefined ? token(inputTokens + outputTokens) : undefined),
    reasoningTokens: token(raw?.thoughtTokens ?? raw?.thinking_tokens),
    ...(inputTokens === undefined || outputTokens === undefined ? { usageIsIncomplete: true } : {}) }
}

/**
 * MiniMax Code does not emit ACP `diff` blocks. A write tool call carries the
 * target path and the new content in `rawInput` instead, plus a `locations`
 * hint. Without this branch the file-change card would always be empty.
 */
function projectMCodeFileChanges(merged: any): Array<{ path: string; kind: string; oldText?: string; newText?: string }> {
  const changes: Array<{ path: string; kind: string; oldText?: string; newText?: string }> = []
  const diffs = (Array.isArray(merged.content) ? merged.content : []).filter((entry: any) => entry?.type === 'diff')
  for (const entry of diffs) {
    changes.push({ path: entry.path, kind: entry.oldText == null ? 'add' : entry.newText === '' ? 'delete' : 'modify', oldText: entry.oldText, newText: entry.newText })
  }
  if (changes.length) return changes
  const path = typeof merged.rawInput?.path === 'string' ? merged.rawInput.path
    : typeof merged.locations?.[0]?.path === 'string' ? merged.locations[0].path
    : ''
  if (!path) return changes
  const newText = typeof merged.rawInput?.content === 'string' ? merged.rawInput.content
    : typeof merged.rawInput?.newText === 'string' ? merged.rawInput.newText
    : undefined
  const oldText = typeof merged.rawInput?.oldText === 'string' ? merged.rawInput.oldText : undefined
  const deleted = merged.rawInput?.deleted === true || merged.kind === 'delete'
  changes.push({ path, kind: deleted ? 'delete' : oldText == null ? 'add' : 'modify', oldText, newText })
  return changes
}

export function projectACPTool(merged: any, provider: string): Pick<UAEvent, 'type' | 'state' | 'payload'> | undefined {
  if (provider === 'deepseek' && merged.kind === 'other' && merged.title === 'bash') merged = { ...merged, kind: 'execute' }
  if (!merged.kind && merged.status == null && merged.content == null && merged.rawInput == null && merged.rawOutput == null) return
  const state: UAEState = merged.status === 'completed' ? 'success' : merged.status === 'failed' ? 'failed' : merged.status === 'cancelled' ? 'cancelled' : merged.status === 'pending' ? 'pending' : 'running'
  const id = merged.toolCallId
  const output = acpContentText(merged.content) || acpContentText(merged.rawOutput)
  if (merged.kind === 'execute') return { type: 'command_exec', state, payload: { id, command: merged.rawInput?.command || merged.rawInput?.CommandLine || merged.title, output, raw: merged } }
  if (merged.kind === 'edit' || merged.kind === 'delete' || merged.kind === 'move') {
    if (provider === 'mcode') {
      // MiniMax Code announces the tool kind in the first frame and only
      // reveals the target path in a later update. Emitting the empty first
      // frame would put a blank "文件改动" card into the event log.
      const changes = projectMCodeFileChanges(merged)
      if (!changes.length) return
      return { type: 'file_change', state, payload: { id, raw: merged, changes } }
    }
    return {
      type: 'file_change', state, payload: { id, raw: merged, changes: (Array.isArray(merged.content) ? merged.content : []).filter((entry: any) => entry?.type === 'diff').map((entry: any) => ({
        path: entry.path, kind: entry.oldText == null ? 'add' : entry.newText === '' ? 'delete' : 'modify', oldText: entry.oldText, newText: entry.newText
      })) }
    }
  }
  // ACP `title` is a display label ("Run mcp_uniagent_uniagent_task") and some
  // clients drop `name` entirely, so keep both: `name` stays the label every
  // existing row renders, `rawName` preserves the authoritative tool identity
  // that handoff milestone detection keys on.
  const rawName = typeof merged.name === 'string' && merged.name ? merged.name : undefined
  return {
    type: 'tool_call', state,
    payload: {
      id, name: merged.title || merged.kind || `${provider} tool`,
      input: merged.rawInput, output, raw: merged,
      ...(rawName ? { rawName } : {})
    }
  }
}

/** A read-only replay shares the live tool projection and merges chunk updates. */
export class ACPHistoryProjection {
  readonly events: UAEvent[] = []
  private tools = new Map<string, any>()
  private textType?: UAEvent['type']
  private textId?: string
  private messageIds = new Map<string, string>()
  private nativeTimestampCount = 0
  constructor(private readonly provider: string) {}

  get hasNativeTimestamps(): boolean { return this.nativeTimestampCount > 0 }

  private upsert(event: Pick<UAEvent, 'type' | 'state' | 'payload'>, timestamp?: number): void {
    const validTs = typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0
    if (validTs) this.nativeTimestampCount++
    const index = this.events.findIndex(e => e.payload.id === event.payload.id)
    if (index >= 0) this.events[index] = { ...this.events[index], ...event }
    else this.events.push({ sessionId: '', seq: this.events.length, ts: validTs ? timestamp : Date.now(), ...event })
  }

  push(update: any, timestamp?: number): void {
    const kind = update?.sessionUpdate
    const type = kind === 'user_message_chunk' ? 'user_message' : kind === 'agent_message_chunk' ? 'agent_message' : kind === 'agent_thought_chunk' ? 'reasoning' : undefined
    if (type) {
      const image = this.provider === 'grok' && type === 'user_message' && update.content?.type === 'image' && typeof update.content.data === 'string'
        ? {data:update.content.data,mime:update.content.mimeType,name:'Grok 历史图片'} : undefined
      const text = image ? '' : acpContentText(update.content)
      if (!text && !image) return
      const nativeId = typeof update.messageId === 'string' ? `${type}:${update.messageId}` : undefined
      const id = nativeId ? this.messageIds.get(nativeId) || `${this.provider}-history-${type}-${this.events.length}`
        : this.textType === type ? this.textId! : `${this.provider}-history-${type}-${this.events.length}`
      if (nativeId) this.messageIds.set(nativeId, id)
      const previous = this.events.find(e => e.payload.id === id)?.payload || {}
      this.upsert({ type, state: 'success', payload: { ...previous,id,text:(previous.text || '') + text,
        ...(image ? {grokImages:[...(previous.grokImages || []),image].slice(0,17)} : {}) } }, timestamp)
      this.textType = type
      this.textId = id
      return
    }
    if (['tool_call','tool_call_update','plan','plan_update','plan_removed','turn_completed'].includes(kind)) {
      this.textType = undefined
      this.textId = undefined
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const id = String(update.toolCallId || `${this.provider}-history-tool-${this.events.length}`)
      const merged = { ...(this.tools.get(id) || {}), ...update, toolCallId: id }
      this.tools.set(id, merged)
      const event = projectACPTool(merged, this.provider)
      if (event) this.upsert(event, timestamp)
    } else if (kind === 'plan' || kind === 'plan_update' || kind === 'plan_removed') {
      this.upsert({ type: 'plan_update', state: 'success', payload: { id: `${this.provider}-history-plan-${this.events.length}`, steps: (Array.isArray(update.entries) ? update.entries : []).map((entry: any) => ({ text: String(entry?.content || ''), status: ['completed','in_progress'].includes(entry?.status) ? entry.status : 'pending' })) } }, timestamp)
    } else if (kind === 'usage_update') {
      const {usage,sessionCost} = projectACPSessionUsage(update)
      if (usage) this.upsert({ type: 'system_notice', payload: { id: `${this.provider}-history-context-${this.events.length}`, kind: 'context', usage } }, timestamp)
      if (sessionCost) this.upsert({type:'system_notice',payload:{id:`${this.provider}-history-session-cost`,kind:'info',sessionCost,text:`原生会话累计费用：${sessionCost.amount} ${sessionCost.currency}`}},timestamp)
    } else if (kind === 'turn_completed' && this.provider === 'grok' && typeof update.prompt_id === 'string' && update.prompt_id && ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'].includes(update.stop_reason)) {
      if (update.usage) {
        const usage = projectGrokUsage(update.usage)
        this.upsert({type:'system_notice',payload:{id:`grok-history-usage-${update.prompt_id}`,
          ...(usage.usageIsIncomplete ? {kind:'warning',text:'Grok 此回合用量不完整。',nativeUsage:usage} : {kind:'usage',usage})}},timestamp)
      }
      this.upsert({ type: 'turn_completed', state: update.stop_reason === 'cancelled' ? 'cancelled' : 'success', payload: { id: `grok-history-turn-${update.prompt_id}` } }, timestamp)
    } else if (kind === 'image_dropped' && this.provider === 'grok') {
      const notes = Array.isArray(update.notes) ? update.notes.filter((note:unknown) => typeof note === 'string').join('；').slice(0,1000) : ''
      this.upsert({type:'system_notice',payload:{id:`grok-history-image-dropped-${this.events.length}`,kind:'warning',text:`Grok 未接收部分图片${notes ? `：${notes}` : '。'}`}},timestamp)
    }
  }

  /** Close completed turns for standard ACP replays without native turn_completed updates. */
  finish(): void {
    if (this.provider === 'grok') return
    this.textType = undefined
    this.textId = undefined
    if (!this.events.length) return
    const substantive = new Set<UAEvent['type']>(['agent_message', 'reasoning', 'tool_call', 'command_exec', 'file_change', 'plan_update'])
    const toolTypes = new Set<UAEvent['type']>(['tool_call', 'command_exec', 'file_change'])
    const userStarts: number[] = []
    for (let i = 0; i < this.events.length; i++) {
      if (this.events[i].type === 'user_message') userStarts.push(i)
    }
    const rebuilt: UAEvent[] = []
    const ranges: Array<[number, number]> = []
    if (userStarts.length === 0) {
      if (this.events.some(event => substantive.has(event.type))) ranges.push([0, this.events.length])
      else rebuilt.push(...this.events)
    } else {
      if (userStarts[0] > 0) {
        const prefix = this.events.slice(0, userStarts[0])
        if (prefix.some(event => substantive.has(event.type))) ranges.push([0, userStarts[0]])
        else rebuilt.push(...prefix)
      }
      for (let i = 0; i < userStarts.length; i++) {
        ranges.push([userStarts[i], i + 1 < userStarts.length ? userStarts[i + 1] : this.events.length])
      }
    }
    let turnSerial = 0
    for (let rangeIndex = 0; rangeIndex < ranges.length; rangeIndex++) {
      const [start, end] = ranges[rangeIndex]
      const slice = this.events.slice(start, end)
      rebuilt.push(...slice)
      if (slice.some(event => event.type === 'turn_completed')) continue
      const isFinal = rangeIndex === ranges.length - 1
      const hasUnfinishedTool = slice.some(event => toolTypes.has(event.type) && (event.state === 'running' || event.state === 'pending'))
      const lastToolIdx = slice.findLastIndex(event => toolTypes.has(event.type))
      const lastReplyIdx = slice.findLastIndex(event => event.type === 'agent_message')
      const hasWork = lastReplyIdx >= 0 || lastToolIdx >= 0 || slice.some(event => event.type === 'reasoning')
      const shouldClose = isFinal
        ? !hasUnfinishedTool && lastReplyIdx > lastToolIdx
        : hasWork && !hasUnfinishedTool && (lastReplyIdx < 0 || lastReplyIdx > lastToolIdx)
      if (!shouldClose) continue
      const ts = [...slice].reverse().find(event => typeof event.ts === 'number' && Number.isFinite(event.ts) && event.ts > 0)?.ts ?? Date.now()
      rebuilt.push({
        sessionId: '',
        seq: 0,
        ts,
        type: 'turn_completed',
        state: 'success',
        // ACP 回放没有原生 turn_completed 时按回合边界补出的完成事件不是真实成功，
        // 标记 inferred 以便恢复链路识别“推断完成”。
        payload: { id: `${this.provider}-history-turn-${++turnSerial}`, inferred: true }
      })
    }
    this.events.splice(0, this.events.length, ...rebuilt.map((event, seq) => ({ ...event, seq })))
  }
}
