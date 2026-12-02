import { createRequire } from 'node:module'
import { parentPort, workerData } from 'node:worker_threads'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { projectACPTool } from './acp/acpEventProjection.ts'
import {
  antigravityTranscriptPath,
  antigravityUserText,
  applyAntigravityTranscriptUsage,
  deserializeAntigravityTranscriptIncrementalState,
  pricingForAntigravityRows,
  readAntigravityTranscriptIncremental,
  readAntigravityTranscriptRows,
  serializeAntigravityTranscriptIncrementalState,
  summarizeAntigravityTranscriptSteps,
  type SerializedAntigravityTranscriptIncrementalState,
  type AntigravityTranscriptUsageSummary
} from './antigravityTranscriptUsage.ts'
import { applyAntigravityTranscriptTimestamps } from './submittedUserMessages.ts'
import type { SessionSummary, UAEvent } from '../shared/types.ts'

export { antigravityUserText } from './antigravityTranscriptUsage.ts'

import { ANTIGRAVITY_CANONICAL_APP_DIRS, discoverAntigravityRoots, pathExists } from './antigravityRoots.ts'

export { ANTIGRAVITY_CANONICAL_APP_DIRS, discoverAntigravityRoots }

export type AntigravityHistoryRequest =
  | { action: 'list' | 'load' | 'locate' | 'locate-all'; roots?: string[]; home?: string; id?: string; parentId?: string }
  | {
      action: 'hydrate-acp-events'
      root?: string
      home?: string
      id: string
      events: UAEvent[]
      applyTimestamps: boolean
      fallbackModel?: string
      hasNativeTimestamps?: boolean
    }
  | {
      action: 'scan-transcript'
      root: string
      id: string
      state?: SerializedAntigravityTranscriptIncrementalState
      includeRows?: boolean
    }

function workspace(value: unknown): string | undefined {
  try {
    const values = typeof value === 'string' ? JSON.parse(value) : value
    const uri = Array.isArray(values) ? values.find(item => typeof item === 'string' && item.startsWith('file:')) : undefined
    return uri ? fileURLToPath(uri) : undefined
  } catch { return undefined }
}
export function projectAntigravityTranscript(rows: any[], id: string): { events: UAEvent[]; model?: string; approximateTimestamps: true } {
  const events: UAEvent[] = []
  const seen = new Set<string>()
  let model: string | undefined
  let turnOpen = false
  let turnOrdinal = 0
  let lastTurnTs = 0
  let lastEventTs = 0
  let hasTurnReply = false
  let hasTurnActivity = false
  let pendingToolCall = false
  let turnRows: any[] = []
  let usageOrdinal = 0
  const pricing = pricingForAntigravityRows(rows)
  const finalSummary = summarizeAntigravityTranscriptSteps(rows, pricing ? { pricing } : {})
  const push = (row: any, type: UAEvent['type'], payload: Record<string, any>, state: UAEvent['state'] = 'success'): number => {
    const parsed = Date.parse(row.created_at)
    const ts = Number.isFinite(parsed) ? parsed : 0
    events.push({ sessionId: id, seq: events.length, ts, type, payload, state })
    return ts
  }
  const pushUsage = (summary: AntigravityTranscriptUsageSummary | undefined): void => {
    if (!summary || summary.stepCount <= 0 || summary.inputTokens + summary.outputTokens <= 0) return
    events.push({
      sessionId: id,
      seq: events.length,
      ts: summary.lastTs ?? lastTurnTs,
      type: 'system_notice',
      payload: {
        id: `antigravity-${id}-usage-turn-${++usageOrdinal}`,
        kind: 'usage',
        usage: {
          inputTokens: summary.inputTokens,
          outputTokens: summary.outputTokens,
          cachedInputTokens: summary.cachedInputTokens,
          cacheCreationInputTokens: summary.cacheCreationInputTokens,
          totalTokens: summary.totalTokens,
          ...(summary.reasoningTokens !== undefined ? { reasoningTokens: summary.reasoningTokens } : {}),
          ...(summary.modelId ? { modelId: summary.modelId } : {}),
          cost: summary.cost
        }
      }
    })
  }
  const flushUsage = (): void => {
    pushUsage(summarizeAntigravityTranscriptSteps(turnRows, pricing ? { pricing } : {}))
    turnRows = []
  }
  const closeTurn = (): void => {
    flushUsage()
    // 本地轨迹没有原生完成标记，这里只是按会话边界推断回合结束：标记 inferred，
    // 渲染层/恢复逻辑才能区分“真实成功”和“推断成功”。
    events.push({ sessionId: id, seq: events.length, ts: lastTurnTs, type: 'turn_completed', state: 'success',
      payload: { id: `antigravity-${id}-turn-${++turnOrdinal}`, inferred: true } })
    turnOpen = false
    lastTurnTs = 0
    hasTurnReply = false
    hasTurnActivity = false
    pendingToolCall = false
  }
  for (const row of rows) {
    if (!row || !['USER_INPUT', 'PLANNER_RESPONSE'].includes(row.type)) continue
    const key = `${row.step_index}:${row.type}`
    if (row.step_index !== undefined) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    const eventId = `antigravity-${id}-${row.step_index ?? events.length}`
    if (row.type === 'USER_INPUT') {
      if (typeof row.content === 'string') {
        if (turnOpen && hasTurnActivity && (!hasTurnReply || !pendingToolCall)) closeTurn()
        else if (turnRows.length) flushUsage()
        const ts = push(row, 'user_message', { id: eventId, text: antigravityUserText(row.content) })
        turnOpen = true
        lastTurnTs = ts > 0 ? ts : 0
        if (ts > 0) lastEventTs = ts
        hasTurnReply = false
        hasTurnActivity = false
        pendingToolCall = false
      }
      continue
    }
    turnRows.push(row)
    const parsedTs = Date.parse(row.created_at)
    const ts = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : 0
    if (!turnOpen) {
      turnOpen = true
      lastTurnTs = 0
      hasTurnReply = false
      hasTurnActivity = false
      pendingToolCall = false
    }
    if (ts > 0) {
      lastTurnTs = ts
      lastEventTs = ts
    }
    const beforeCount = events.length
    if (typeof row.model === 'string' && row.model) model = row.model
    if (typeof row.thinking === 'string' && row.thinking) push(row, 'reasoning', { id: eventId + '-thinking', text: row.thinking })
    if (typeof row.content === 'string' && row.content) push(row, 'agent_message', { id: eventId, text: row.content })
    const tools = Array.isArray(row.tool_calls) ? row.tool_calls : []
    for (const tool of tools) {
      const name = tool.name || tool.function?.name || tool.title
      let input = tool.args ?? tool.arguments ?? tool.function?.arguments ?? tool.rawInput
      if (typeof input === 'string') { try { input = JSON.parse(input) } catch { /* Preserve unknown native arguments. */ } }
      const projected = projectACPTool({ ...tool, title: name, rawInput: input, toolCallId: tool.id || eventId + '-tool-' + events.length,
        kind: tool.kind || (name === 'run_command' ? 'execute' : 'other') }, 'antigravity')
      if (projected) {
        // PLANNER_RESPONSE describes the invocation, not its result. GENERIC
        // rows have no stable tool id; do not guess or invent a completed state.
        push(row, projected.type, {...projected.payload,...(!tool.status ? {statusUnknown:true} : {})}, tool.status ? projected.state : undefined)
        if (!tool.status) delete events.at(-1)!.state
      }
    }
    if (events.length > beforeCount) hasTurnActivity = true
    if (typeof row.content === 'string' && row.content) hasTurnReply = true
    if (tools.length > 0) pendingToolCall = true
    else if (typeof row.content === 'string' && row.content) pendingToolCall = false
  }
  if (turnOpen && hasTurnReply && !pendingToolCall) closeTurn()
  else if (turnRows.length) flushUsage()
  if (finalSummary?.lastStepContextTokens && finalSummary.lastStepContextTokens > 0) {
    const notice: UAEvent = {
      sessionId: id,
      seq: 0,
      ts: finalSummary.lastTs ?? lastEventTs,
      type: 'system_notice',
      payload: {
        id: `antigravity-${id}-context`,
        kind: 'context',
        usage: {
          contextTokens: finalSummary.lastStepContextTokens,
          ...(finalSummary.modelId ? { modelId: finalSummary.modelId } : {})
        }
      }
    }
    const lastCompleted = events.findLastIndex(event => event.type === 'turn_completed')
    if (lastCompleted >= 0) events.splice(lastCompleted, 0, notice)
    else events.push(notice)
    events.forEach((event, seq) => { event.seq = seq })
  }
  events.push({sessionId:id,seq:events.length,ts:lastEventTs,type:'system_notice',payload:{
    id:`antigravity-${id}-transcript-fallback`,kind:'warning',historyIncomplete:true,
    text:'当前展示 Antigravity 本地轨迹备份，可能缺少工具结果或后台消息；未确认的工具状态不代表成功。完整历史需在原生会话空闲且 ACP 可用时重新读取。'
  }})
  return { events, model, approximateTimestamps: true }
}
async function summaries(root: string, id?: string): Promise<any[]> {
  const file = join(root, 'conversation_summaries.db')
  let db: any
  try {
    await stat(file)
    const Database = createRequire(import.meta.url)('better-sqlite3')
    db = new Database(file, { readonly: true, fileMustExist: true, timeout: 2000 })
    const cols = new Set(
      (db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name?: string }>)
        .map(row => row.name)
        .filter((name): name is string => typeof name === 'string')
    )
    if (!cols.has('conversation_id')) return []
    const col = (name: string, fallback: string) => cols.has(name) ? name : `${fallback} AS ${name}`
    const select = [
      'conversation_id',
      col('title', "''"),
      col('preview', "''"),
      col('step_count', '0'),
      col('last_modified_time', "''"),
      col('workspace_uris', "'[]'"),
      col('parent_conversation_id', 'NULL'),
      col('nesting_depth', '0')
    ].join(', ')
    if (id) return db.prepare(`SELECT ${select} FROM conversation_summaries WHERE conversation_id = ?`).all(id)
    const conditions: string[] = []
    if (cols.has('parent_conversation_id')) conditions.push("(parent_conversation_id IS NULL OR parent_conversation_id = '')")
    if (cols.has('nesting_depth')) conditions.push('(nesting_depth IS NULL OR nesting_depth = 0)')
    if (cols.has('step_count')) conditions.push('step_count > 0')
    const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''
    const order = cols.has('last_modified_time') ? ' ORDER BY last_modified_time DESC' : ''
    return db.prepare(`SELECT ${select} FROM conversation_summaries${where}${order} LIMIT 400`).all()
  } catch {
    // Isolate corrupt, locked, missing or legacy-schema summary DBs per root.
    return []
  } finally { db?.close() }
}
type InspectedRoot = {
  root: string
  index: number
  storeKind: 0 | 1 | 2
  storeMtime: number
  hasTranscript: boolean
  transcriptMtime: number
  hasAnnotation: boolean
  hasConversationsDir: boolean
  summary: any
  summaryTime: number
}

async function statSafe(path: string) {
  try { return await stat(path) }
  catch { return undefined }
}

async function inspectRoot(root: string, id: string, index: number): Promise<InspectedRoot> {
  const conversationsDir = join(root, 'conversations')
  const [dbStat, walStat, pbStat, transcriptStat, annotationStat, convDirStat, rows] = await Promise.all([
    statSafe(join(conversationsDir, `${id}.db`)),
    statSafe(join(conversationsDir, `${id}.db-wal`)),
    statSafe(join(conversationsDir, `${id}.pb`)),
    statSafe(join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')),
    statSafe(join(root, 'annotations', `${id}.pbtxt`)),
    statSafe(conversationsDir),
    summaries(root, id)
  ])
  let storeKind: 0 | 1 | 2 = 0
  let storeMtime = 0
  if (dbStat?.isFile()) {
    storeKind = 2
    storeMtime = walStat?.isFile() ? Math.max(dbStat.mtimeMs, walStat.mtimeMs) : dbStat.mtimeMs
  }
  if (pbStat?.isFile()) {
    if (storeKind === 0) storeKind = 1
    storeMtime = Math.max(storeMtime, pbStat.mtimeMs)
  }
  const hasTranscript = !!transcriptStat?.isFile() && transcriptStat.size > 0
  const transcriptMtime = hasTranscript ? transcriptStat!.mtimeMs : 0
  const hasAnnotation = !!annotationStat?.isFile()
  const hasConversationsDir = !!convDirStat?.isDirectory()
  const summary = rows[0]
  const parsedSummary = Date.parse(summary?.last_modified_time)
  const summaryTime = Number.isFinite(parsedSummary) ? parsedSummary : 0
  return {
    root, index, storeKind, storeMtime, hasTranscript, transcriptMtime,
    hasAnnotation, hasConversationsDir, summary, summaryTime
  }
}

function rootTier(entry: InspectedRoot): number {
  if (entry.storeKind > 0) return 3
  if (entry.hasTranscript) return 2
  if (entry.hasAnnotation) return 1
  if (entry.summary) return 0
  return -1
}

function rankLocatedRoots(entries: InspectedRoot[]): InspectedRoot[] {
  return entries
    .filter(entry => rootTier(entry) >= 0)
    .sort((left, right) => {
      const tierDiff = rootTier(right) - rootTier(left)
      if (tierDiff !== 0) return tierDiff
      const tier = rootTier(left)
      if (tier === 3) {
        return (right.storeMtime - left.storeMtime)
          || (right.storeKind - left.storeKind)
          || (right.summaryTime - left.summaryTime)
          || (left.index - right.index)
      }
      if (tier === 2) {
        return (right.summaryTime - left.summaryTime)
          || (right.transcriptMtime - left.transcriptMtime)
          || (left.index - right.index)
      }
      return (right.summaryTime - left.summaryTime) || (left.index - right.index)
    })
}

export async function readAntigravityHistory(request: AntigravityHistoryRequest): Promise<any> {
  if (request.id && !/^[A-Za-z0-9_-]{1,128}$/.test(request.id)) throw new Error('Antigravity 会话 ID 无效')
  if (request.action === 'hydrate-acp-events') {
    let root = request.root
    if (!root) {
      for (const candidate of await discoverAntigravityRoots(request.home)) {
        if (await pathExists(antigravityTranscriptPath(candidate, request.id))) {
          root = candidate
          break
        }
      }
    }
    if (!root) return { events: request.events, applied: false }
    const rows = await readAntigravityTranscriptRows(root, request.id, { hydrateTruncatedUserInputs: true })
    if (!rows.length) return { events: request.events, applied: false }
    const timestampsApplied = request.applyTimestamps ? applyAntigravityTranscriptTimestamps(request.events, rows) : false
    const usageApplied = applyAntigravityTranscriptUsage(request.events, rows, {
      sessionId: request.id,
      fallbackModel: request.fallbackModel,
      hasNativeTimestamps: request.hasNativeTimestamps
    })
    return { events: request.events, applied: timestampsApplied || usageApplied }
  }
  if (request.action === 'scan-transcript') {
    const state = deserializeAntigravityTranscriptIncrementalState(request.state)
    const result = await readAntigravityTranscriptIncremental(antigravityTranscriptPath(request.root, request.id), state, { includeRows: request.includeRows })
    return {
      state: serializeAntigravityTranscriptIncrementalState(result.state),
      rows: result.rows,
      added: result.added,
      maxStepIndex: result.maxStepIndex,
      grew: result.grew,
      reset: result.reset
    }
  }
  const roots = request.roots ? [...new Set(request.roots)] : await discoverAntigravityRoots(request.home)
  if (request.action === 'list') {
    const result = new Map<string, SessionSummary & { hasRealTitle: boolean }>()
    for (const root of roots) for (const row of await summaries(root)) {
      if (!row?.conversation_id) continue
      const parsed = Date.parse(row.last_modified_time)
      const updatedAt = Number.isFinite(parsed) ? parsed : 0
      const rawTitle = typeof row.title === 'string' ? row.title.trim() : ''
      const rawPreview = typeof row.preview === 'string' ? row.preview.trim() : ''
      const cwd = workspace(row.workspace_uris) || ''
      const existing = result.get(row.conversation_id)
      if (!existing) {
        result.set(row.conversation_id, {
          id: row.conversation_id,
          agentId: 'antigravity',
          title: rawTitle || rawPreview || 'Antigravity 会话',
          cwd,
          updatedAt,
          hasRealTitle: !!rawTitle
        })
        continue
      }
      if (updatedAt >= existing.updatedAt) {
        existing.updatedAt = updatedAt
        if (cwd) existing.cwd = cwd
        if (rawTitle) {
          existing.title = rawTitle
          existing.hasRealTitle = true
        } else if (!existing.hasRealTitle && rawPreview) {
          existing.title = rawPreview
        }
      } else {
        if (!existing.cwd && cwd) existing.cwd = cwd
        if (!existing.hasRealTitle && rawTitle) {
          existing.title = rawTitle
          existing.hasRealTitle = true
        }
      }
    }
    return [...result.values()]
      .map(({ hasRealTitle: _hasRealTitle, ...entry }) => entry)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }
  const inspected = await Promise.all(roots.map((root, index) => inspectRoot(root, request.id!, index)))
  if (request.parentId) {
    const withSummary = inspected.filter(entry => entry.summary)
    if (withSummary.length && !withSummary.some(entry => entry.summary.parent_conversation_id === request.parentId)) {
      throw new Error('Antigravity 子会话不属于当前会话')
    }
    if (!withSummary.length && request.action === 'load') {
      throw new Error('Antigravity 原生历史尚未找到，请刷新后重试')
    }
  }
  const ranked = rankLocatedRoots(inspected)
  if (request.action === 'locate') return ranked[0]?.root
  if (request.action === 'locate-all') {
    if (!ranked.length) return []
    const out = ranked.map(entry => entry.root)
    if (!ranked.some(entry => entry.storeKind > 0)) {
      for (const entry of inspected) {
        if (entry.hasConversationsDir && !out.includes(entry.root)) out.push(entry.root)
      }
    }
    return out
  }
  const bestSummary = inspected
    .filter(entry => entry.summary && workspace(entry.summary.workspace_uris))
    .sort((left, right) => (right.summaryTime - left.summaryTime) || (left.index - right.index))[0]?.summary
  const loadCandidates = inspected
    .filter(entry => !request.parentId || entry.summary?.parent_conversation_id === request.parentId)
    .sort((left, right) => {
      const transcriptDiff = Number(right.hasTranscript) - Number(left.hasTranscript)
      if (transcriptDiff !== 0) return transcriptDiff
      const storeDiff = Number(right.storeKind > 0) - Number(left.storeKind > 0)
      if (storeDiff !== 0) return storeDiff
      return (right.summaryTime - left.summaryTime)
        || (right.transcriptMtime - left.transcriptMtime)
        || (right.storeMtime - left.storeMtime)
        || (left.index - right.index)
    })
  for (const entry of loadCandidates) {
    if (!entry.hasTranscript && !entry.summary) continue
    const rows = await readAntigravityTranscriptRows(entry.root, request.id!, { hydrateTruncatedUserInputs: true })
    if (!rows.length) continue
    const cwd = workspace(entry.summary?.workspace_uris) ?? workspace(bestSummary?.workspace_uris)
    return { ...projectAntigravityTranscript(rows, request.id!), cwd }
  }
  if (inspected.some(entry => entry.summary || entry.storeKind > 0)) throw new Error('Antigravity 轨迹尚未就绪，请稍后刷新')
  throw new Error('Antigravity 原生历史尚未找到，请刷新后重试')
}
/** Fallback for unexpected failures that carry no user-actionable Antigravity message. */
export const ANTIGRAVITY_HISTORY_FAILURE_MESSAGE = 'Antigravity 历史读取失败，请检查原生数据与访问权限'

/**
 * A worker reply only carries plain data, so a thrown Error loses its code,
 * syscall, path and stack. Keep the business message stable for the caller while
 * handing the main process a serializable detail object for runtime diagnostics.
 */
export function serializeWorkerError(error: unknown): { error: string; detail: Record<string, unknown> } {
  const detail: Record<string, unknown> = {}
  if (error instanceof Error) {
    detail.name = error.name
    detail.message = error.message
    if (error.stack) detail.stack = error.stack
    const extended = error as Error & Record<string, unknown>
    for (const key of ['code', 'errno', 'syscall', 'path']) {
      if (extended[key] !== undefined) detail[key] = extended[key]
    }
    if (error.cause !== undefined) {
      const cause = error.cause
      detail.cause = cause instanceof Error
        ? { name: cause.name, message: cause.message, ...(typeof (cause as Error & { code?: unknown }).code === 'string' ? { code: (cause as Error & { code?: string }).code } : {}) }
        : String(cause)
    }
  } else if (error !== undefined) {
    detail.message = String(error)
  }
  return {
    error: error instanceof Error && error.message.startsWith('Antigravity ')
      ? error.message
      : ANTIGRAVITY_HISTORY_FAILURE_MESSAGE,
    detail
  }
}

interface AntigravityHistoryWorkerRequest {
  id?: number
  request?: AntigravityHistoryRequest
}

if (parentPort && workerData?.kind === 'antigravity-history') {
  const port = parentPort
  const reply = (message: unknown): void => {
    try { port.postMessage(message) } catch { /* The parent already dropped this worker. */ }
  }
  if (workerData.request) {
    // One-shot mode: a worker spawned for exactly one request.
    void readAntigravityHistory(workerData.request as AntigravityHistoryRequest).then(
      result => reply({ result }),
      error => reply(serializeWorkerError(error))
    )
  } else {
    // Long-lived mode: reuse one worker for every request from the client.
    port.on('message', (message: AntigravityHistoryWorkerRequest | undefined) => {
      if (!message || typeof message.id !== 'number' || !message.request) return
      const id = message.id
      void readAntigravityHistory(message.request).then(
        result => reply({ id, result }),
        error => reply({ id, ...serializeWorkerError(error) })
      )
    })
  }
}
