import { createHash } from 'node:crypto'
import type { SubmittedUserMessage, TurnInterruption, UAEvent } from '../shared/types.ts'
import {
  ERROR_INTERRUPTION_REASON,
  UNEXPECTED_INTERRUPTION_REASON,
  nativeIdentityString,
  sanitizeTurnInterruption,
  stopReasonExceptionReason
} from '../shared/turnInterruption.ts'
import { antigravityUserText } from './antigravityTranscriptUsage.ts'
import { stripAssistantContext } from './assistant/context'
import type { RecordedTurnTiming } from './sessionLogStore'

export const submittedTextHash = (text: unknown): string =>
  createHash('sha256').update(String(text ?? '')).digest('hex')

export interface TurnTimingRestoreOptions {
  recordedTimings?: readonly RecordedTurnTiming[]
  syntheticTimestamps?: boolean
  approximateNativeTimestamps?: boolean
  onBackfillCompletedAt?: (userOrdinal: number, completedAt: number) => void
}

function isTurnStartEvent(event: UAEvent): boolean {
  return (event.type === 'user_message' && event.payload?.appendedToTurn !== true) || event.type === 'goal_message'
}

function partitionTurns(events: readonly UAEvent[]): Array<{ startIdx: number; endIdx: number }> {
  const starts: number[] = []
  for (let i = 0; i < events.length; i++) {
    if (isTurnStartEvent(events[i])) starts.push(i)
  }
  return starts.map((startIdx, index) => ({
    startIdx,
    endIdx: index + 1 < starts.length ? starts[index + 1] : events.length
  }))
}

function turnTailIndex(events: readonly UAEvent[], startIdx: number, endIdx: number): number {
  for (let i = endIdx - 1; i > startIdx; i--) {
    if (events[i].type === 'turn_completed') return i
  }
  for (let i = endIdx - 1; i > startIdx; i--) {
    if (events[i].type === 'agent_message') return i
  }
  return endIdx - 1
}

function clampPreTurnEvents(events: UAEvent[], firstStartIdx: number, firstStartTs: number): void {
  for (let i = 0; i < firstStartIdx; i++) {
    if (events[i].ts > firstStartTs) {
      events[i] = { ...events[i], ts: firstStartTs }
    }
  }
}

/** 恢复回合"末尾实质内容"判定：只有这些事件才算真正推进了回合。 */
const SUBSTANTIVE_TAIL_TYPES = new Set([
  'agent_message', 'tool_call', 'command_exec', 'file_change', 'error', 'reasoning',
  'approval_request', 'subagent', 'hook', 'background_task'
])

function lastSubstantiveTailIndex(events: readonly UAEvent[], startIdx: number, endIdx: number): number {
  for (let i = endIdx - 1; i > startIdx; i--) {
    const event = events[i]
    if (event.type === 'turn_completed' || event.type === 'turn_started' || event.type === 'plan_update' ||
      event.type === 'diff_update' || event.type === 'queue_status') continue
    if (event.type === 'system_notice') {
      if (event.payload?.kind === 'interrupted') return i
      continue
    }
    if (!SUBSTANTIVE_TAIL_TYPES.has(event.type)) continue
    if (event.type === 'reasoning' && !String(event.payload?.text || '').trim()) continue
    return i
  }
  return -1
}

/**
 * 本地持久化/诊断日志里的中断证据。原生历史没落 `turn_completed` 的回合只能靠它
 * 补回中断语义（尤其是重启恢复后的老会话）。
 */
function recordedTurnInterruption(
  snapshot: SubmittedUserMessage | undefined,
  timing: RecordedTurnTiming | undefined
): TurnInterruption | undefined {
  const explicit = sanitizeTurnInterruption(snapshot?.interruption) ?? sanitizeTurnInterruption(timing?.interruption)
  if (explicit) return explicit
  if (!timing) return undefined
  const exception = stopReasonExceptionReason(timing.stopReason)
  if (exception) return { kind: 'exception', reason: exception }
  if (timing.completionState === 'failed' || timing.lastError) {
    if (timing.completionState === 'success') return undefined
    const reason = timing.lastError?.message?.trim() || ERROR_INTERRUPTION_REASON
    return {
      kind: 'error',
      reason,
      ...(timing.lastError?.detail ? { detail: timing.lastError.detail } : {})
    }
  }
  if (timing.completionState === 'cancelled') return { kind: 'unexpected', reason: UNEXPECTED_INTERRUPTION_REASON }
  return undefined
}

/**
 * Enrich timestamp-less Antigravity ACP replay turns from local `transcript.jsonl`
 * steps (`USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`, etc.) when present.
 */
export function applyAntigravityTranscriptTimestamps(events: UAEvent[], rows: any[]): boolean {
  if (!events.length || !Array.isArray(rows) || !rows.length) return false
  const seen = new Set<string>()
  const transcriptTurns: Array<{ text: string; startTs: number; endTs: number }> = []
  let current: { text: string; startTs: number; endTs: number } | undefined
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (row.step_index !== undefined) {
      const key = `${row.step_index}:${row.type}`
      if (seen.has(key)) continue
      seen.add(key)
    }
    const parsed = typeof row.created_at === 'string' ? Date.parse(row.created_at) : Number(row.created_at)
    const ts = Number.isFinite(parsed) && parsed > 0 ? parsed : 0
    if (row.type === 'USER_INPUT' && typeof row.content === 'string') {
      const text = stripAssistantContext(antigravityUserText(row.content)).trim()
      if (ts > 0) {
        current = { text, startTs: ts, endTs: ts }
        transcriptTurns.push(current)
      } else {
        current = undefined
      }
      continue
    }
    if (current && ts > 0) {
      current.endTs = Math.max(current.endTs, ts)
    }
  }
  if (!transcriptTurns.length) return false

  const replayTurns = partitionTurns(events)
  if (!replayTurns.length) return false

  let changed = false
  let cursor = 0
  let firstTurnMatched = false
  for (let turnIdx = 0; turnIdx < replayTurns.length; turnIdx++) {
    const { startIdx, endIdx } = replayTurns[turnIdx]
    const replayText = stripAssistantContext(String(events[startIdx].payload?.text || '')).trim()
    let matchedIdx = -1
    for (let k = cursor; k < transcriptTurns.length; k++) {
      if (transcriptTurns[k].text === replayText) {
        matchedIdx = k
        break
      }
    }
    if (matchedIdx < 0) continue
    cursor = matchedIdx + 1
    const { startTs, endTs } = transcriptTurns[matchedIdx]
    events[startIdx] = { ...events[startIdx], ts: startTs }
    const tailIdx = turnTailIndex(events, startIdx, endIdx)
    for (let j = startIdx + 1; j < endIdx; j++) {
      const ts = events[j].type === 'turn_completed' || j >= tailIdx ? endTs : startTs
      events[j] = { ...events[j], ts }
    }
    if (turnIdx === 0) firstTurnMatched = true
    changed = true
  }
  if (firstTurnMatched && replayTurns[0].startIdx > 0) {
    clampPreTurnEvents(events, replayTurns[0].startIdx, events[replayTurns[0].startIdx].ts)
  }
  return changed
}

/** 与 hydrate 一致的回合匹配：剥离助手上下文/附件后缀后再核对可见文本 hash。 */
function submittedSnapshotText(event: UAEvent, snapshot: SubmittedUserMessage | undefined): string {
  let text = stripAssistantContext(String(event.payload?.text || ''))
  // Claude 的适配器把附件路径折进 prompt 文本；快照已带附件，匹配前先剥离重复信息。
  if (snapshot?.attachments?.length) {
    const suffix = `\n\n附件:\n${snapshot.attachments.map(attachment => `- ${attachment.path}`).join('\n')}`
    if (text.endsWith(suffix)) text = text.slice(0, -suffix.length)
  }
  return text
}

function snapshotMatchesEvent(event: UAEvent, snapshot: SubmittedUserMessage | undefined): snapshot is SubmittedUserMessage {
  return !!snapshot && event.type === snapshot.type &&
    submittedTextHash(submittedSnapshotText(event, snapshot)) === snapshot.textHash
}

/**
 * Attach the recovered interruption to one restored turn:
 * - an existing `turn_completed` keeps its place and gains `payload.interruption`;
 *   a replay-faked/projected `success` is corrected to `cancelled`/`failed` when the
 *   turn produced no final answer, was only inferred by a history projection, or the
 *   interruption is an explicit `user`/`error`/`exception` record;
 * - a turn whose native history never closed gets a synthetic `turn_completed` so the
 *   renderer can fold it instead of leaving a live turn open forever.
 * A *real* native `success` with a final answer is never overwritten by the restart
 * heuristic (`unexpected` without a real `completedAt`).
 */
/** 回合内最后一条真实完成事件（跳过恢复中间态）。 */
function turnCompletionIndex(events: readonly UAEvent[], startIdx: number, endIdx: number): number {
  for (let index = endIdx - 1; index > startIdx; index--) {
    if (events[index].type === 'turn_completed' && !events[index].payload?.recoveryIntermediate) return index
  }
  return -1
}

function applyRestoredInterruption(
  events: readonly UAEvent[],
  startIdx: number,
  endIdx: number,
  interruption: TurnInterruption,
  options: { explicit: boolean } = { explicit: false }
): { completionIndex: number; completion?: UAEvent } | { insert: UAEvent } | undefined {
  const completionIndex = turnCompletionIndex(events, startIdx, endIdx)
  const tailIndex = lastSubstantiveTailIndex(events, startIdx, endIdx)
  const recoveredFinalReply = tailIndex > startIdx &&
    events[tailIndex].type === 'agent_message' && !!String(events[tailIndex].payload?.text || '').trim()
  const failedState = interruption.kind === 'user' ? 'cancelled' : 'failed'
  if (completionIndex >= 0) {
    const completion = events[completionIndex]
    const existing = sanitizeTurnInterruption(completion.payload?.interruption)
    const inferred = completion.payload?.inferred === true
    // 只有“启动重启启发式的 unexpected”遇到“非推断的真实 success + 最终回复”才跳过；
    // 显式记录（user/error/exception 或带真实 completedAt）永远优先于历史投影的 success。
    if (!options.explicit && !inferred && completion.state === 'success' && recoveredFinalReply) return undefined
    const corrected = completion.state === 'success' &&
      (!recoveredFinalReply || inferred || interruption.kind !== 'unexpected')
    return {
      completionIndex,
      completion: {
        ...completion,
        ...(corrected ? { state: failedState } : {}),
        payload: { ...completion.payload, ...(existing ? {} : { interruption }) }
      }
    }
  }
  const anchor = events[endIdx - 1]
  return {
    insert: {
      sessionId: events[startIdx].sessionId,
      seq: anchor?.seq ?? events[startIdx].seq,
      ts: anchor?.ts ?? events[startIdx].ts,
      type: 'turn_completed',
      state: failedState,
      payload: { id: `restored-interruption-${interruption.kind}-${events[startIdx].seq}`, interruption }
    }
  }
}

/**
 * 本轮是否已有权威成功确认：仅采信诊断日志中明确记录的真实 success（`completedAt`
 * 仅用于计时——旧版在取消/中断回合也会落盘 `completedAt`，不能作为成功依据）。
 */
function confirmedTurnSuccess(timing: RecordedTurnTiming | undefined): boolean {
  return timing?.completionState === 'success'
}

/** 中断记录是否来自真实完成/用户操作（而不是重启时的启发式回填）。 */
function explicitInterruption(snapshot: SubmittedUserMessage | undefined, timing?: RecordedTurnTiming): boolean {
  const interruption = snapshot?.interruption ?? timing?.interruption
  if (!interruption) {
    // 日志里的真实 turn_completed 状态同样算显式证据。
    return timing?.completionState !== undefined
  }
  return snapshot?.completedAt !== undefined || interruption.kind !== 'unexpected' ||
    timing?.interruption !== undefined || timing?.completionState !== undefined
}

/**
 * 只把 `SubmittedUserMessage` 里已保存的中断记录应用到已有时间线（DeepSeek / ZCode 的
 * 恢复入口使用）。不重写用户消息文本、附件、原生时间戳或 zcodeProjection 标记；仅在
 * 缺少完成事件的回合末尾补一条 turn_completed，并在补事件后重排 seq。
 */
export function applySubmittedTurnInterruptions(
  events: UAEvent[],
  submitted: readonly SubmittedUserMessage[] | undefined,
  options: { skipLastTurn?: boolean } = {}
): UAEvent[] {
  if (!events.length || !submitted?.length) return events
  const allSnapshots = submitted.filter(item => !item.appendedToTurn)
  if (!allSnapshots.some(item => item.interruption)) return events
  const turns = partitionTurns(events)
  if (!turns.length) return events
  // ordinal 口径必须与 rememberSubmittedUserMessage / hydrateSubmittedUserMessages 一致：
  // 插话消息（appendedToTurn）也占一个序号，只有回合起点才记录位置。
  const ordinalByStart = new Map<number, number>()
  let ordinal = -1
  for (let index = 0; index < events.length; index++) {
    const event = events[index]
    if (event.type !== 'user_message' && event.type !== 'goal_message') continue
    ordinal++
    if (isTurnStartEvent(event)) ordinalByStart.set(index, ordinal)
  }
  const byOrdinal = new Map<number, SubmittedUserMessage>()
  for (const item of allSnapshots) if (!byOrdinal.has(item.userOrdinal)) byOrdinal.set(item.userOrdinal, item)
  const identities = turns.map(turn => turnNativeIdentity(events, turn.startIdx, turn.endIdx))
  const matched = new Map<number, SubmittedUserMessage>()
  const used = new Set<SubmittedUserMessage>()

  // Pass 1：先为所有回合完成原生 ID 精确匹配（包含正常回合与中断回合），避免前序回合借文本兜底抢走后续回合的中断记录。
  turns.forEach((_turn, turnIndex) => {
    if (options.skipLastTurn && turnIndex === turns.length - 1) return
    const identity = identities[turnIndex]
    const exact = allSnapshots.find(item => !used.has(item) && (
      (!!item.sourceCommandId && identity.sourceCommandIds.includes(item.sourceCommandId)) ||
      (!!item.nativeTurnId && identity.turnIds.includes(item.nativeTurnId)) ||
      (!!item.clientTurnKey && item.clientTurnKey === identity.clientTurnKey) ||
      (!!item.routedInputId && item.routedInputId === identity.routedInputId)
    ))
    if (!exact) return
    matched.set(turnIndex, exact)
    used.add(exact)
  })

  // Pass 2a：非分页且序号基准可靠的完整历史按 ordinal 精确匹配（ZCode 窗口内保存的序号可能基于
  // 当时局部页而非全量历史，因此 ZCode 统一走 Pass 1 精确 ID 与 Pass 2b 单调保序对齐）。
  const paginatedTurnIndexes: number[] = []
  turns.forEach((turn, turnIndex) => {
    if (options.skipLastTurn && turnIndex === turns.length - 1) return
    if (matched.has(turnIndex)) return
    const start = events[turn.startIdx]
    if (start.payload?.nativeHasEarlier === true || start.payload?.zcodeProjection === true) {
      paginatedTurnIndexes.push(turnIndex)
      return
    }
    const startOrdinal = ordinalByStart.get(turn.startIdx)
    const snapshot = startOrdinal === undefined ? undefined : byOrdinal.get(startOrdinal)
    if (snapshot && !used.has(snapshot) && snapshotMatchesEvent(start, snapshot)) {
      matched.set(turnIndex, snapshot)
      used.add(snapshot)
    }
  })

  // Pass 2b：分页窗口 / ZCode 老记录兜底——保留回合先后顺序（单调不交叉），把同文本的正常回合与
  // 中断回合一起纳入时间距离比较，禁止携带不同原生身份的记录跨回合错配，且只在全局最优唯一时绑定。
  const legacyMatchedTurns = new Set<number>()
  if (paginatedTurnIndexes.length) {
    const hasIdentityConflict = (
      item: SubmittedUserMessage,
      identity: ReturnType<typeof turnNativeIdentity>
    ): boolean =>
      (!!item.sourceCommandId && identity.sourceCommandIds.length > 0 && !identity.sourceCommandIds.includes(item.sourceCommandId)) ||
      (!!item.nativeTurnId && identity.turnIds.length > 0 && !identity.turnIds.includes(item.nativeTurnId)) ||
      (!!item.clientTurnKey && !!identity.clientTurnKey && item.clientTurnKey !== identity.clientTurnKey) ||
      (!!item.routedInputId && !!identity.routedInputId && item.routedInputId !== identity.routedInputId)

    const remainingSnapshots = allSnapshots
      .filter(item => !used.has(item))
      .sort((left, right) => left.acceptedAt - right.acceptedAt || left.userOrdinal - right.userOrdinal)

    // 按可见文本哈希分组做单调不交叉最小总距离对齐（同文本的正常回合与中断回合共同参与），
    // 保留所有最优解一致包含的确定配对，局部歧义不牵连已确定回合。
    const groups = new Map<string, number[]>()
    for (const turnIndex of paginatedTurnIndexes) {
      const start = events[turns[turnIndex].startIdx]
      const key = `${start.type}:${submittedTextHash(submittedSnapshotText(start, undefined))}`
      const list = groups.get(key)
      if (list) list.push(turnIndex)
      else groups.set(key, [turnIndex])
    }
    for (const groupTurns of groups.values()) {
      const groupSnapshots = remainingSnapshots.filter(snapshot =>
        groupTurns.some(turnIndex =>
          !hasIdentityConflict(snapshot, identities[turnIndex]) &&
          snapshotMatchesEvent(events[turns[turnIndex].startIdx], snapshot)))
      if (!groupSnapshots.length) continue
      const bindings = alignMonotonicBest(
        groupTurns,
        groupSnapshots,
        (turnIndex, snapshot) =>
          !hasIdentityConflict(snapshot, identities[turnIndex]) &&
          snapshotMatchesEvent(events[turns[turnIndex].startIdx], snapshot),
        (turnIndex, snapshot) =>
          Math.abs(snapshot.acceptedAt - events[turns[turnIndex].startIdx].ts)
      )
      for (const [turnIndex, snapshot] of bindings) {
        matched.set(turnIndex, snapshot)
        used.add(snapshot)
        legacyMatchedTurns.add(turnIndex)
      }
    }
  }

  const replacements = new Map<number, UAEvent>()
  const insertions: Array<{ index: number; event: UAEvent }> = []
  turns.forEach((turn, turnIndex) => {
    const snapshot = matched.get(turnIndex)
    if (!snapshot?.interruption) return
    if (legacyMatchedTurns.has(turnIndex)) {
      // 仅凭老记录文本+时间兜底匹配时，禁止覆盖原生已明确确认的 success 终态。
      const completionIdx = turnCompletionIndex(events, turn.startIdx, turn.endIdx)
      const completion = completionIdx >= 0 ? events[completionIdx] : undefined
      if (completion?.state === 'success' && completion.payload?.inferred !== true) return
    }
    const applied = applyRestoredInterruption(events, turn.startIdx, turn.endIdx, snapshot.interruption,
      { explicit: explicitInterruption(snapshot) })
    if (!applied) return
    if ('completionIndex' in applied) {
      if (applied.completion) replacements.set(applied.completionIndex, applied.completion)
    } else if ('insert' in applied) {
      insertions.push({ index: turn.endIdx, event: applied.insert })
    }
  })
  if (!replacements.size && !insertions.length) return events
  const applied = events.map((event, index) => replacements.get(index) ?? event)
  if (!insertions.length) return applied
  // Apply from the end so earlier turn boundaries keep their original indices.
  for (const insertion of [...insertions].sort((left, right) => right.index - left.index)) {
    applied.splice(insertion.index, 0, insertion.event)
  }
  return applied.map((event, seq) => ({ ...event, seq }))
}

/** 回合内的原生身份：起点/完成事件上的 sourceCommandId、turnId 与本地投递 ID。 */
function turnNativeIdentity(events: readonly UAEvent[], startIdx: number, endIdx: number): {
  sourceCommandIds: string[]
  turnIds: string[]
  clientTurnKey?: string
  routedInputId?: string
} {
  const sourceCommandIds: string[] = []
  const turnIds: string[] = []
  const collect = (value: unknown): void => {
    const id = nativeIdentityString(value)
    if (id && !sourceCommandIds.includes(id)) sourceCommandIds.push(id)
  }
  const collectTurn = (value: unknown): void => {
    const id = nativeIdentityString(value)
    if (id && !turnIds.includes(id)) turnIds.push(id)
  }
  const start = events[startIdx]
  collect(start.payload?.sourceCommandId)
  collectTurn(start.payload?.turnId)
  for (let index = startIdx; index < endIdx; index++) {
    const event = events[index]
    collect(event.payload?.sourceCommandId)
    if (event.type === 'turn_started' || event.type === 'turn_completed') collectTurn(event.payload?.turnId)
  }
  return {
    sourceCommandIds,
    turnIds,
    clientTurnKey: nativeIdentityString(start.payload?.clientTurnKey),
    routedInputId: nativeIdentityString(start.payload?.routedInputId)
  }
}

/**
 * 单调不交叉对齐：在严格保持先后顺序（不交叉）的前提下，先最大化可匹配对数（受 canPair 约束），
 * 再最小化总时间差；允许任意一侧缺失项留空。
 * 通过前后向 disjoint DP 精确统计 distinct 最优解数量（BigInt 无溢出），返回「所有最优解一致包含」
 * 的确定配对——局部等距歧义只让有歧义的回合留空，不影响同一组里已唯一确定的回合。
 */
function alignMonotonicBest<A, B>(
  left: readonly A[],
  right: readonly B[],
  canPair: (a: A, b: B) => boolean,
  costOf: (a: A, b: B) => number
): Array<[A, B]> {
  const m = left.length
  const n = right.length
  if (!m || !n) return []
  type Cell = { pairs: number; cost: number; count: bigint }
  const EMPTY: Cell = { pairs: -1, cost: Number.POSITIVE_INFINITY, count: 0n }
  const ZERO: Cell = { pairs: 0, cost: 0, count: 1n }
  const combine = (a: Cell, b: Cell): Cell => {
    if (b.count === 0n) return a
    if (a.count === 0n) return b
    if (b.pairs > a.pairs || (b.pairs === a.pairs && b.cost < a.cost)) return b
    if (b.pairs === a.pairs && b.cost === a.cost) return { pairs: a.pairs, cost: a.cost, count: a.count + b.count }
    return a
  }

  // Forward DP：prefixBest[i][j] = left[0..i-1] 与 right[0..j-1] 的最优 (pairs, cost, distinct count)。
  const prefixBest: Cell[][] = Array.from({ length: m + 1 }, () =>
    Array.from({ length: n + 1 }, () => ZERO))
  const fwdRowBest: Cell[][] = Array.from({ length: m + 1 }, () =>
    Array.from({ length: n + 1 }, () => EMPTY))
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      let match: Cell = EMPTY
      if (canPair(left[i - 1], right[j - 1])) {
        const prev = prefixBest[i - 1][j - 1]
        if (prev.count > 0n) {
          match = { pairs: prev.pairs + 1, cost: prev.cost + costOf(left[i - 1], right[j - 1]), count: prev.count }
        }
      }
      fwdRowBest[i][j] = combine(fwdRowBest[i][j - 1], match)
      prefixBest[i][j] = combine(prefixBest[i - 1][j], fwdRowBest[i][j])
    }
  }

  const best = prefixBest[m][n]
  if (best.pairs <= 0 || best.count === 0n) return []

  // Backward DP：suffixBest[i][j] = left[i..m-1] 与 right[j..n-1] 的最优 (pairs, cost, distinct count)。
  const suffixBest: Cell[][] = Array.from({ length: m + 1 }, () =>
    Array.from({ length: n + 1 }, () => ZERO))
  const bwdRowBest: Cell[][] = Array.from({ length: m + 1 }, () =>
    Array.from({ length: n + 1 }, () => EMPTY))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      let match: Cell = EMPTY
      if (canPair(left[i], right[j])) {
        const next = suffixBest[i + 1][j + 1]
        if (next.count > 0n) {
          match = { pairs: next.pairs + 1, cost: next.cost + costOf(left[i], right[j]), count: next.count }
        }
      }
      bwdRowBest[i][j] = combine(bwdRowBest[i][j + 1], match)
      suffixBest[i][j] = combine(suffixBest[i + 1][j], bwdRowBest[i][j])
    }
  }

  // 仅保留在所有最优解中必然出现的配对：prefixCount * suffixCount === best.count。
  const invariantPairs: Array<[A, B]> = []
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (!canPair(left[i - 1], right[j - 1])) continue
      const pre = prefixBest[i - 1][j - 1]
      const suf = suffixBest[i][j]
      if (pre.count === 0n || suf.count === 0n) continue
      if (pre.pairs + 1 + suf.pairs !== best.pairs) continue
      if (pre.cost + costOf(left[i - 1], right[j - 1]) + suf.cost !== best.cost) continue
      if (pre.count * suf.count === best.count) {
        invariantPairs.push([left[i - 1], right[j - 1]])
      }
    }
  }
  return invariantPairs
}

/**
 * Re-attach the local submission record to the matching restored native user
 * message. Matching by ordinal *and* the visible-text hash keeps provider-
 * generated context (assistant wrappers, tool notices) from impersonating a
 * user bubble; a mismatch deliberately leaves the native text as-is.
 */
export function hydrateSubmittedUserMessages(
  events: UAEvent[],
  submitted: readonly SubmittedUserMessage[] | undefined,
  timingOptions?: TurnTimingRestoreOptions
): UAEvent[] {
  if (!submitted?.length && !timingOptions?.recordedTimings?.length) return events
  let hydrated = [...events]
  const matchedSnapshots = new Map<UAEvent, SubmittedUserMessage>()
  if (submitted?.length) {
    const byOrdinal = new Map(submitted.map((snapshot) => [snapshot.userOrdinal, snapshot]))
    let userOrdinal = -1
    for (let eventIndex = 0; eventIndex < hydrated.length; eventIndex++) {
      const event = hydrated[eventIndex]
      if (event.type !== 'user_message' && event.type !== 'goal_message') continue
      userOrdinal++
      const snapshot = byOrdinal.get(userOrdinal)
      const nativeText = String(event.payload?.text || '')
      // 共享匹配规则：剥离助手上下文与附件后缀后核对可见文本 hash。
      const text = submittedSnapshotText(event, snapshot)
      if (!snapshotMatchesEvent(event, snapshot)) continue
      const nextEvent: UAEvent = {
        ...event,
        payload: {
          ...event.payload,
          ...(snapshot.clientTurnKey ? { clientTurnKey: snapshot.clientTurnKey } : {}),
          ...(snapshot.routedInputId ? { routedInputId: snapshot.routedInputId } : {}),
          ...(snapshot.assistantText === undefined
            ? (text !== nativeText ? { text } : {})
            : { text: snapshot.assistantText }),
          ...(snapshot.assistantMessageId === undefined ? {} : { assistantMessageId: snapshot.assistantMessageId }),
          ...(snapshot.source === undefined ? {} : { source: snapshot.source }),
          ...(snapshot.command === undefined ? {} : { command: snapshot.command }),
          ...(snapshot.attachments === undefined ? {} : { attachments: structuredClone(snapshot.attachments) }),
          ...(snapshot.nativeContext === undefined ? {} : { nativeContext: structuredClone(snapshot.nativeContext) }),
          ...(snapshot.comments === undefined ? {} : { comments: structuredClone(snapshot.comments) }),
          ...(snapshot.displayText === undefined ? {} : { displayText: snapshot.displayText }),
          ...(snapshot.appendedToTurn ? { appendedToTurn: true } : {}),
          ...(snapshot.automaticRecovery ? { automaticRecovery: snapshot.automaticRecovery } : {})
        }
      }
      hydrated[eventIndex] = nextEvent
      matchedSnapshots.set(nextEvent, snapshot)
    }

    // Drop synthetic ACP `finish()` turn_completed markers placed directly
    // before a user message that was actually appended mid-turn (`appendedToTurn`).
    const cleaned: UAEvent[] = []
    for (let i = 0; i < hydrated.length; i++) {
      const current = hydrated[i]
      const next = hydrated[i + 1]
      if (
        current.type === 'turn_completed' &&
        typeof current.payload?.id === 'string' &&
        /^(?:antigravity|mcode)-history-turn-\d+$/.test(current.payload.id) &&
        next?.type === 'user_message' &&
        next.payload?.appendedToTurn === true
      ) {
        continue
      }
      cleaned.push(current)
    }
    if (cleaned.length !== hydrated.length) {
      hydrated = cleaned
    }
  }

  const hasCompletedSnapshot = submitted?.some(item => item.completedAt !== undefined) ?? false
  const hasInterruptionSnapshot = submitted?.some(item => item.interruption !== undefined) ?? false
  if (!timingOptions && !hasCompletedSnapshot && !hasInterruptionSnapshot) return hydrated

  const turns = partitionTurns(hydrated)
  if (!turns.length) return hydrated

  const recordedTimings = timingOptions?.recordedTimings ?? []
  const usedTimings = new Set<number>()
  const matchedTimingByTurn = new Map<number, RecordedTurnTiming>()
  if (recordedTimings.length) {
    const bindTimingsByKey = (
      turnIndexes: readonly number[],
      turnTimeOf: (turnIdx: number) => number,
      turnKeyOf: (turnIdx: number) => string,
      maxDiffMs: number
    ): void => {
      const turnGroups = new Map<string, number[]>()
      for (const turnIdx of turnIndexes) {
        const key = turnKeyOf(turnIdx)
        const list = turnGroups.get(key)
        if (list) list.push(turnIdx)
        else turnGroups.set(key, [turnIdx])
      }
      for (const [key, groupTurns] of turnGroups) {
        const groupTimings: number[] = []
        for (let timingIdx = 0; timingIdx < recordedTimings.length; timingIdx++) {
          if (usedTimings.has(timingIdx)) continue
          const timing = recordedTimings[timingIdx]
          if (`${timing.type}:${timing.textHash}` === key) groupTimings.push(timingIdx)
        }
        const bindings = alignMonotonicBest(
          groupTurns,
          groupTimings,
          (turnIdx, timingIdx) => Math.abs(recordedTimings[timingIdx].startedAt - turnTimeOf(turnIdx)) <= maxDiffMs,
          (turnIdx, timingIdx) => Math.abs(recordedTimings[timingIdx].startedAt - turnTimeOf(turnIdx))
        )
        if (!bindings) continue
        for (const [turnIdx, timingIdx] of bindings) {
          usedTimings.add(timingIdx)
          matchedTimingByTurn.set(turnIdx, recordedTimings[timingIdx])
        }
      }
    }

    // Pass 1：优先为持有提交快照（带精确 acceptedAt）的回合按时间顺序单调不交叉绑定诊断日志（5s 容差）。
    const snapshotTurnIndexes: number[] = []
    for (let turnIdx = 0; turnIdx < turns.length; turnIdx++) {
      const snapshot = matchedSnapshots.get(hydrated[turns[turnIdx].startIdx])
      if (snapshot && snapshot.acceptedAt > 0) snapshotTurnIndexes.push(turnIdx)
    }
    bindTimingsByKey(
      snapshotTurnIndexes,
      turnIdx => matchedSnapshots.get(hydrated[turns[turnIdx].startIdx])!.acceptedAt,
      turnIdx => {
        const snapshot = matchedSnapshots.get(hydrated[turns[turnIdx].startIdx])!
        return `${snapshot.type}:${snapshot.textHash}`
      },
      5_000
    )

    // Pass 2a：其余没有快照但原生事件自带可靠时间戳的回合，同样按同文本时间顺序单调不交叉绑定（5 分钟容差，允许缺失留空）。
    const nativeTsTurnIndexes: number[] = []
    const syntheticTurnIndexes: number[] = []
    for (let turnIdx = 0; turnIdx < turns.length; turnIdx++) {
      if (matchedTimingByTurn.has(turnIdx)) continue
      const startEv = hydrated[turns[turnIdx].startIdx]
      const snapshot = matchedSnapshots.get(startEv)
      if (snapshot && snapshot.acceptedAt > 0) continue
      const hasReliableNativeTs = timingOptions?.syntheticTimestamps !== true &&
        Number.isFinite(startEv.ts) && startEv.ts > 0
      if (hasReliableNativeTs) nativeTsTurnIndexes.push(turnIdx)
      else syntheticTurnIndexes.push(turnIdx)
    }
    bindTimingsByKey(
      nativeTsTurnIndexes,
      turnIdx => hydrated[turns[turnIdx].startIdx].ts,
      turnIdx => {
        const startEv = hydrated[turns[turnIdx].startIdx]
        return `${startEv.type}:${submittedTextHash(stripAssistantContext(String(startEv.payload?.text || '')))}`
      },
      5 * 60_000
    )

    // Pass 2b：无可靠原生时间戳的回合，按时间顺序匹配剩余日志。
    let timingCursor = 0
    for (const turnIdx of syntheticTurnIndexes) {
      if (matchedTimingByTurn.has(turnIdx)) continue
      const startEv = hydrated[turns[turnIdx].startIdx]
      const startType = startEv.type as 'user_message' | 'goal_message'
      const startHash = submittedTextHash(stripAssistantContext(String(startEv.payload?.text || '')))
      for (let index = timingCursor; index < recordedTimings.length; index++) {
        if (usedTimings.has(index)) continue
        const timing = recordedTimings[index]
        if (timing.type !== startType || timing.textHash !== startHash) continue
        usedTimings.add(index)
        timingCursor = Math.max(timingCursor, index + 1)
        matchedTimingByTurn.set(turnIdx, timing)
        break
      }
    }
  }
  const interruptionInsertions: Array<{ index: number; event: UAEvent }> = []
  let firstTurnRestamped = false

  for (let turnIdx = 0; turnIdx < turns.length; turnIdx++) {
    const { startIdx, endIdx } = turns[turnIdx]
    const startEv = hydrated[startIdx]
    const snapshot = matchedSnapshots.get(startEv)
    const recordedTiming = matchedTimingByTurn.get(turnIdx)

    const interruption = recordedTurnInterruption(snapshot, recordedTiming)
    if (interruption) {
      const applied = applyRestoredInterruption(hydrated, startIdx, endIdx, interruption,
        { explicit: explicitInterruption(snapshot, recordedTiming) })
      if (applied && 'completionIndex' in applied && applied.completion) {
        hydrated[applied.completionIndex] = applied.completion
      } else if (applied && 'insert' in applied) {
        interruptionInsertions.push({ index: endIdx, event: applied.insert })
      }
    } else if (confirmedTurnSuccess(recordedTiming)) {
      // 正常结束的纯工具回合：诊断日志已明确确认 success，把历史投影的 inferred 完成升级为
      // 真实完成；原生历史缺少完成事件时（如 Qoder 纯工具回合）补一条真实 success 终态，避免误报中断。
      const completionIndex = turnCompletionIndex(hydrated, startIdx, endIdx)
      const completion = completionIndex >= 0 ? hydrated[completionIndex] : undefined
      if (completion?.type === 'turn_completed' && completion.state === 'success' && completion.payload?.inferred === true) {
        const { inferred: _inferred, ...payload } = completion.payload
        hydrated[completionIndex] = { ...completion, payload }
      } else if (completionIndex < 0) {
        const anchor = hydrated[endIdx - 1]
        interruptionInsertions.push({
          index: endIdx,
          event: {
            sessionId: startEv.sessionId,
            seq: anchor?.seq ?? startEv.seq,
            ts: recordedTiming?.completedAt || anchor?.ts || startEv.ts,
            type: 'turn_completed',
            state: 'success',
            payload: { id: `restored-success-${startEv.seq}` }
          }
        })
      }
    }

    let startTs: number
    let endTs: number
    if (snapshot && snapshot.acceptedAt > 0 && snapshot.completedAt !== undefined && snapshot.completedAt >= snapshot.acceptedAt) {
      startTs = snapshot.acceptedAt
      endTs = Math.max(snapshot.completedAt, recordedTiming?.completedAt ?? 0, startTs)
    } else if (snapshot && snapshot.acceptedAt > 0 && recordedTiming) {
      startTs = snapshot.acceptedAt
      endTs = Math.max(recordedTiming.completedAt, startTs)
      if (recordedTiming.hasCompletion && timingOptions?.onBackfillCompletedAt) {
        timingOptions.onBackfillCompletedAt(snapshot.userOrdinal, endTs)
      }
    } else if (recordedTiming) {
      startTs = recordedTiming.startedAt
      endTs = Math.max(recordedTiming.completedAt, startTs)
    } else {
      continue
    }

    const nativeStartTs = startEv.ts
    let nativeEndTs = nativeStartTs
    for (let j = startIdx + 1; j < endIdx; j++) {
      if (Number.isFinite(hydrated[j].ts)) nativeEndTs = Math.max(nativeEndTs, hydrated[j].ts)
    }
    const nativeSpanMs = Math.max(0, nativeEndTs - nativeStartTs)

    const shouldApply =
      timingOptions?.syntheticTimestamps === true ||
      (timingOptions?.approximateNativeTimestamps === true && endTs > nativeEndTs) ||
      (nativeSpanMs === 0 && endTs > startTs)
    if (!shouldApply) continue

    hydrated[startIdx] = { ...startEv, ts: startTs }
    const tailIdx = turnTailIndex(hydrated, startIdx, endIdx)
    let cursorTs = startTs
    for (let j = startIdx + 1; j < endIdx; j++) {
      const ev = hydrated[j]
      let ts: number
      if (ev.type === 'turn_completed' || j >= tailIdx) {
        ts = endTs
      } else {
        const appendedSnapshot = matchedSnapshots.get(ev)
        const toolId = typeof ev.payload?.id === 'string' ? ev.payload.id : undefined
        const loggedToolTs = toolId ? recordedTiming?.toolTimestamps?.[toolId] : undefined
        let candidate: number
        if (appendedSnapshot && appendedSnapshot.acceptedAt >= startTs && appendedSnapshot.acceptedAt <= endTs) {
          candidate = appendedSnapshot.acceptedAt
        } else if (typeof loggedToolTs === 'number' && Number.isFinite(loggedToolTs) && loggedToolTs >= startTs && loggedToolTs <= endTs) {
          candidate = loggedToolTs
        } else if (!timingOptions?.syntheticTimestamps && ev.ts >= startTs && ev.ts <= endTs) {
          candidate = ev.ts
        } else {
          candidate = cursorTs
        }
        ts = Math.max(cursorTs, Math.min(endTs, candidate))
        cursorTs = ts
      }
      hydrated[j] = { ...ev, ts }
    }
    if (turnIdx === 0) firstTurnRestamped = true
  }

  if (interruptionInsertions.length) {
    // Apply from the end so earlier turn boundaries keep their original indices,
    // then renumber so the synthetic completion never reuses a native seq.
    for (const insertion of [...interruptionInsertions].sort((left, right) => right.index - left.index)) {
      hydrated.splice(insertion.index, 0, insertion.event)
    }
    hydrated = hydrated.map((event, seq) => ({ ...event, seq }))
  }

  if (firstTurnRestamped && timingOptions?.syntheticTimestamps === true && turns[0].startIdx > 0) {
    clampPreTurnEvents(hydrated, turns[0].startIdx, hydrated[turns[0].startIdx].ts)
  }

  return hydrated
}
