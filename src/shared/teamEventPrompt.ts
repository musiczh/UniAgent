import type { TeamInboxItem } from './teamTypes'

export interface TeamEventPromptPayload {
  projectId?: string
  runId?: number
  revision?: number
  inboxSeq?: number
  deliveryToken?: string
  summary?: string
  events?: Array<Partial<Omit<TeamInboxItem, 'kind' | 'state' | 'attachments'>> & { kind?: string; state?: string }>
}

export type ParsedTeamEventPrompt =
  | { kind: 'not-event' }
  | { kind: 'invalid'; raw: string }
  | { kind: 'parsed'; payload: TeamEventPromptPayload }

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item) : []
}

/** Parse the persisted team envelope; missing fields stay missing, invalid data stays available. */
export function parseTeamEventPrompt(value: unknown): ParsedTeamEventPrompt {
  if (typeof value !== 'string' || !value.startsWith('[team_event：')) return { kind: 'not-event' }
  const json = value.replace(/\r\n?/g, '\n').split('\n', 3)[1]
  if (!json) return { kind: 'invalid', raw: value }
  try {
    const payload = record(JSON.parse(json))
    if (!payload || payload.events !== undefined &&
      (!Array.isArray(payload.events) || payload.events.some(item => !record(item)))) {
      return { kind: 'invalid', raw: value }
    }
    return { kind: 'parsed', payload: {
      projectId: text(payload.projectId),
      runId: finiteNumber(payload.runId),
      revision: finiteNumber(payload.revision),
      inboxSeq: finiteNumber(payload.inboxSeq),
      deliveryToken: text(payload.deliveryToken),
      summary: text(payload.summary),
      events: Array.isArray(payload.events) ? payload.events.map(item => ({
        eventId: text(item.eventId),
        seq: finiteNumber(item.seq),
        runId: finiteNumber(item.runId),
        assignmentId: text(item.assignmentId),
        attempt: finiteNumber(item.attempt),
        kind: text(item.kind),
        summary: text(item.summary),
        state: text(item.state),
        resultRef: text(item.resultRef),
      })) : undefined,
    } }
  } catch {
    return { kind: 'invalid', raw: value }
  }
}

/** User-facing Chinese labels for the task states written by the team runtime. */
export const TEAM_TASK_STATUS_LABELS: Record<string, string> = {
  queued: '待执行',
  running: '进行中',
  blocked: '等待处理',
  succeeded: '已完成',
  failed: '执行失败',
  cancelling: '停止中',
  cancelled: '已取消',
  interrupted: '已中断',
}

export function teamTaskStatusLabel(status: string | undefined): string | undefined {
  return status ? TEAM_TASK_STATUS_LABELS[status] : undefined
}

export interface TeamUndeliveredTask {
  assignmentId?: string
  member?: string
  memberId?: string
  title: string
  status?: string
  relayRound?: number
}

export interface TeamInterruptedTask {
  assignmentId?: string
  member: string
  title: string
}

export type TeamEventItemDetail =
  | { kind: 'all_idle_wakeup'; entryId?: string; reason?: string; note: string; undelivered: TeamUndeliveredTask[]; truncated?: boolean }
  | {
    kind: 'member_question'; entryId?: string; questionId?: string; member?: string; memberId?: string
    assignmentId?: string; attempt?: number; title: string
  }
  | {
    kind: 'relay_limit_hit'; entryId?: string; member?: string; fromMemberId?: string; toMember?: string
    toMemberId?: string; limit?: number; requestedRound?: number; title?: string
  }
  | {
    kind: 'member_deliver'; entryId?: string; member?: string; memberId?: string; assignmentId?: string
    attempt?: number; status?: string; title: string; artifactRefs: string[]
  }
  | { kind: 'recovery'; interrupted: TeamInterruptedTask[]; note: string }
  | { kind: 'interaction'; memberId?: string; note: string }
  | { kind: 'unknown_json'; note: string; raw: string }
  | { kind: 'plain'; text: string }

/** Internal prompt hints never belong in the conversation surface. */
const INTERNAL_BOARD_HINT = /[（(]\s*可用\s*board\s*读取二级详情\s*[）)]/g
const INTERNAL_TOOL_CALL = /(?:如需续做请使用\s*)?uniagent_team\((?:[^()]|\([^)]*\))*\)[。.]?/g
const INTERNAL_ID = /^(?:assignment|board|entry|event|question|interaction|artifact|req|tp|team|member)_[0-9a-zA-Z_-]{3,}$/

/** Strip agent-only instructions (board lookups, MCP call syntax) from display copy. */
export function stripTeamInternalHints(value: string): string {
  return value
    .replace(INTERNAL_BOARD_HINT, '')
    .replace(INTERNAL_TOOL_CALL, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[ \t]+|[ \t]+$/gm, '')
    .trim()
}

/** A displayable, non-identifier string; internal ids fall through to a friendly fallback. */
function displayText(value: unknown): string | undefined {
  const raw = text(value)
  if (raw === undefined) return undefined
  const cleaned = stripTeamInternalHints(raw)
  if (!cleaned || INTERNAL_ID.test(cleaned)) return undefined
  return cleaned
}

export interface ParsedUndeliveredList {
  tasks: TeamUndeliveredTask[]
  structured: boolean
  /** The stored payload was cut off before its closing bracket. */
  truncated: boolean
}

function looksLikeIncompleteTeamJson(value: string): boolean {
  return /^(?:\{|\[\s*(?:\[|\{|"|$))/.test(value.trimStart())
}

/** Only complete task objects are kept; a corrupt/truncated item is dropped. */
function normalizeUndeliveredItems(source: unknown[]): TeamUndeliveredTask[] {
  const tasks: TeamUndeliveredTask[] = []
  for (const item of source) {
    const entry = record(item)
    if (!entry) continue
    const title = displayText(entry.title) || displayText(entry.summary) || displayText(entry.name)
    if (!title) continue
    const assignmentId = text(entry.assignmentId)
    const member = displayText(entry.member)
    const memberId = text(entry.memberId)
    const status = text(entry.status)
    const relayRound = finiteNumber(entry.relayRound)
    tasks.push({
      ...(assignmentId ? { assignmentId } : {}),
      ...(member ? { member } : {}),
      ...(memberId ? { memberId } : {}),
      title,
      ...(status ? { status } : {}),
      ...(relayRound ? { relayRound } : {}),
    })
  }
  return tasks
}

/**
 * The team runtime persists these summaries through `slice(0, 4000)` /
 * `slice(0, 8000)`, so historical records can end mid-object. Recover every
 * complete top-level object instead of throwing the whole list away.
 */
function salvageJsonObjects(text: string, from: number): unknown[] {
  const items: unknown[] = []
  let depth = 0
  let start = -1
  let inString = false
  let escaped = false
  for (let index = from; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; continue }
    if (char === '{') { if (depth === 0) start = index; depth += 1; continue }
    if (char !== '}') continue
    if (depth === 0) continue
    depth -= 1
    if (depth !== 0 || start < 0) continue
    try { items.push(JSON.parse(text.slice(start, index + 1))) } catch { /* corrupt object */ }
    start = -1
  }
  return items
}

/** Offset just after the `[` that opens the task array, or -1 when absent. */
function undeliveredArrayStart(value: string): number {
  if (value.startsWith('[')) return 1
  const marker = '"undelivered"'
  const markerIndex = value.indexOf(marker)
  if (markerIndex < 0) return -1
  const bracket = value.indexOf('[', markerIndex + marker.length)
  return bracket < 0 ? -1 : bracket + 1
}

/**
 * Parse a task list from the live array or from a persisted JSON string, keeping
 * whatever complete items survive truncation. Corrupt input never becomes copy.
 */
export function parseUndeliveredPayload(value: unknown): ParsedUndeliveredList {
  if (Array.isArray(value)) return { tasks: normalizeUndeliveredItems(value), structured: true, truncated: false }
  if (typeof value !== 'string') return { tasks: [], structured: false, truncated: false }
  const trimmed = value.trim()
  if (!/^[[{]/.test(trimmed)) return { tasks: [], structured: false, truncated: false }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (Array.isArray(parsed)) return { tasks: normalizeUndeliveredItems(parsed), structured: true, truncated: false }
    const entry = record(parsed)
    return { tasks: entry && Array.isArray(entry.undelivered) ? normalizeUndeliveredItems(entry.undelivered) : [], structured: true, truncated: false }
  } catch {
    if (!looksLikeIncompleteTeamJson(trimmed)) return { tasks: [], structured: false, truncated: false }
    const start = undeliveredArrayStart(trimmed)
    return { tasks: start < 0 ? [] : normalizeUndeliveredItems(salvageJsonObjects(trimmed, start)), structured: true, truncated: true }
  }
}

/** Backwards-compatible shape: only the parsed tasks. */
export function parseUndeliveredList(value: unknown): TeamUndeliveredTask[] {
  return parseUndeliveredPayload(value).tasks
}

function parseJson(value: string): unknown {
  const trimmed = value.trim()
  if (!/^[[{]/.test(trimmed)) return undefined
  try { return JSON.parse(trimmed) } catch { return undefined }
}

const SAFE_TEXT_KEYS = ['title', 'summary', 'note', 'message', 'text', 'reason', 'description', 'detail', 'label', 'question'] as const

function safeUnknownText(value: unknown): string | undefined {
  const entry = record(value)
  if (!entry) return undefined
  for (const key of SAFE_TEXT_KEYS) {
    const candidate = displayText(entry[key])
    if (candidate && !/[{}[\]]/.test(candidate)) return candidate
  }
  return undefined
}

/** The head of a truncated wakeup payload still carries its board entry id. */
function truncatedEntryId(raw: string): string | undefined {
  return raw.match(/"entryId"\s*:\s*"([^"\\]{1,200})"/)?.[1]
}

function parseAllIdleWakeup(entry: Record<string, unknown> | undefined, raw: string, hasJson: boolean, truncated: boolean): TeamEventItemDetail {
  const entryId = text(entry?.entryId) || (truncated ? truncatedEntryId(raw) : undefined)
  if (!entry) {
    if (truncated) {
      const salvaged = parseUndeliveredPayload(raw)
      return {
        kind: 'all_idle_wakeup',
        ...(entryId ? { entryId } : {}),
        // A cut-off list cannot prove how many tasks were stored: never print a count.
        note: salvaged.tasks.length > 0
          ? '有未交付任务，已唤醒 Leader 继续推进'
          : '已唤醒 Leader 继续推进，未交付任务明细未完整保存',
        undelivered: salvaged.tasks,
        truncated: true,
      }
    }
    return {
      kind: 'all_idle_wakeup',
      ...(entryId ? { entryId } : {}),
      note: (hasJson ? undefined : displayText(raw)) || '全员空闲，等待 Leader 继续推进',
      undelivered: [],
    }
  }
  const undelivered = parseUndeliveredList(entry.undelivered)
  const reason = displayText(entry.reason)
  const note = undelivered.length > 0
    ? (!reason || reason.startsWith('全员空闲') ? `有 ${undelivered.length} 项任务未交付，已唤醒 Leader 继续推进` : reason)
    : (reason || '全员空闲，等待 Leader 继续推进')
  return {
    kind: 'all_idle_wakeup',
    ...(entryId ? { entryId } : {}),
    ...(reason ? { reason } : {}),
    note,
    undelivered,
  }
}

function parseMemberQuestion(entry: Record<string, unknown> | undefined, raw: string, hasJson: boolean): TeamEventItemDetail {
  const entryId = text(entry?.entryId)
  const questionId = text(entry?.questionId)
  const member = displayText(entry?.member)
  const memberId = text(entry?.memberId)
  const assignmentId = text(entry?.assignmentId)
  const attempt = finiteNumber(entry?.attempt)
  const title = displayText(entry?.title) || displayText(entry?.question) || (!entry && !hasJson ? displayText(raw) : undefined)
  return {
    kind: 'member_question',
    ...(entryId ? { entryId } : {}),
    ...(questionId ? { questionId } : {}),
    ...(member ? { member } : {}),
    ...(memberId ? { memberId } : {}),
    ...(assignmentId ? { assignmentId } : {}),
    ...(attempt !== undefined ? { attempt } : {}),
    title: title || '未提供提问内容',
  }
}

function parseRelayLimitHit(entry: Record<string, unknown> | undefined): TeamEventItemDetail {
  const entryId = text(entry?.entryId)
  const member = displayText(entry?.member)
  const fromMemberId = text(entry?.fromMemberId)
  const toMember = displayText(entry?.toMember)
  const toMemberId = text(entry?.toMemberId)
  const limit = finiteNumber(entry?.limit)
  const requestedRound = finiteNumber(entry?.requestedRound)
  const title = displayText(entry?.title)
  return {
    kind: 'relay_limit_hit',
    ...(entryId ? { entryId } : {}),
    ...(member ? { member } : {}),
    ...(fromMemberId ? { fromMemberId } : {}),
    ...(toMember ? { toMember } : {}),
    ...(toMemberId ? { toMemberId } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(requestedRound !== undefined ? { requestedRound } : {}),
    ...(title ? { title } : {}),
  }
}

function parseMemberDeliver(entry: Record<string, unknown> | undefined): TeamEventItemDetail {
  const entryId = text(entry?.entryId)
  const member = displayText(entry?.member)
  const memberId = text(entry?.memberId)
  const assignmentId = text(entry?.assignmentId)
  const attempt = finiteNumber(entry?.attempt)
  const status = text(entry?.status)
  const title = displayText(entry?.title)
  return {
    kind: 'member_deliver',
    ...(entryId ? { entryId } : {}),
    ...(member ? { member } : {}),
    ...(memberId ? { memberId } : {}),
    ...(assignmentId ? { assignmentId } : {}),
    ...(attempt !== undefined ? { attempt } : {}),
    ...(status ? { status } : {}),
    title: title || '',
    artifactRefs: strings(entry?.artifactRefs),
  }
}

/** `assignment_xxx（角色：标题）；…。如需续做请使用 uniagent_team(...)。` */
function parseInterruptedTask(value: string): TeamInterruptedTask | undefined {
  const item = value.trim()
  if (!item) return undefined
  const match = item.match(/^(assignment_[0-9a-zA-Z-]+)?\s*[（(]([^：:（）()]+)[：:]([\s\S]*)[）)]$/)
  if (match) {
    const member = stripTeamInternalHints(match[2]).trim()
    const title = displayText(match[3]) || '未提供任务标题'
    return {
      ...(match[1] ? { assignmentId: match[1] } : {}),
      member: member || '组员',
      title,
    }
  }
  const title = displayText(item)
  return title ? { member: '组员', title } : undefined
}

function parseRecovery(raw: string): TeamEventItemDetail {
  const cleaned = stripTeamInternalHints(raw)
  const prefix = '项目已恢复。以下成员任务曾中断：'
  if (!cleaned.startsWith(prefix)) return { kind: 'recovery', interrupted: [], note: cleaned || '项目恢复状态已同步' }
  const rest = cleaned.slice(prefix.length).trim()
  const tail = rest.indexOf('。如需续做')
  const list = (tail >= 0 ? rest.slice(0, tail) : rest).replace(/。$/, '')
  const interrupted = list.split(/[；;]/).map(parseInterruptedTask).filter((item): item is TeamInterruptedTask => !!item)
  return {
    kind: 'recovery',
    interrupted,
    note: interrupted.length
      ? `已从中断状态恢复，以下 ${interrupted.length} 项任务曾中断，由 Leader 决定是否续做`
      : '已从中断状态恢复，请继续处理未完成的工作。',
  }
}

function parseInteraction(raw: string): TeamEventItemDetail {
  const cleaned = stripTeamInternalHints(raw)
  const match = cleaned.match(/^角色\s+(\S+)\s+的([\s\S]*)$/)
  if (!match) return { kind: 'interaction', note: cleaned || '状态已更新' }
  const memberId = match[1]
  return {
    kind: 'interaction',
    ...(INTERNAL_ID.test(memberId) ? { memberId } : {}),
    note: match[2].trim() || '状态已更新',
  }
}

/**
 * Turn one persisted inbox item into a display model. The renderer must never
 * print raw JSON or internal ids; anything unclassified falls back to a quiet
 * "状态同步" note with the original JSON kept for 技术详情.
 */
export function parseTeamEventItemDetail(kind: string | undefined, summary: string | undefined): TeamEventItemDetail {
  const raw = typeof summary === 'string' ? summary : ''
  const parsed = parseJson(raw)
  const entry = record(parsed)
  const payloadKind = text(entry?.kind)
  const hasJson = parsed !== undefined
  // Persisted summaries are cut at 4000/8000 chars: structured-looking but
  // unparsable input is a truncated record, never plain text.
  const truncated = !hasJson && looksLikeIncompleteTeamJson(raw)
  const truncatedKind = truncated ? raw.match(/"kind"\s*:\s*"([^"\\]{1,80})"/)?.[1] : undefined
  if (kind === 'wakeup' || payloadKind === 'all_idle_wakeup' || truncatedKind === 'all_idle_wakeup') {
    return parseAllIdleWakeup(entry, raw, hasJson, truncated)
  }
  if (!truncated && (kind === 'question' || payloadKind === 'member_question')) return parseMemberQuestion(entry, raw, hasJson)
  if (payloadKind === 'relay_limit_hit') return parseRelayLimitHit(entry)
  if (payloadKind === 'member_deliver') return parseMemberDeliver(entry)
  // Recovery/interaction copy is plain prose: never reuse it when a JSON payload
  // arrived instead (that always belongs to 技术详情).
  if (!hasJson && !truncated && (kind === 'recovery' || /^项目已(?:恢复|从失败状态恢复)/.test(stripTeamInternalHints(raw).slice(0, 12)))) return parseRecovery(raw)
  if (!hasJson && !truncated && (kind === 'interaction' || /^角色\s+\S+\s+的/.test(stripTeamInternalHints(raw)))) return parseInteraction(raw)
  if (hasJson) {
    return {
      kind: 'unknown_json',
      note: safeUnknownText(parsed) || '收到未识别的结构化更新，完整字段已收拢至技术详情',
      raw: JSON.stringify(parsed, null, 2),
    }
  }
  if (truncated) {
    return { kind: 'unknown_json', note: '收到未完整保存的结构化更新，完整字段已收拢至技术详情', raw: raw.trim() }
  }
  return { kind: 'plain', text: stripTeamInternalHints(raw) || '未提供事件摘要' }
}
