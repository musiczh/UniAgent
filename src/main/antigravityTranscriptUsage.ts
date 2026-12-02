import { open, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { projectAntigravityUsage } from './acp/acpEventProjection.ts'
import { stripAssistantContext } from './assistant/context'
import { computeCost, loadPricing, type PricingFile } from './pricing.ts'
import type { UAEvent } from '../shared/types.ts'

/**
 * Antigravity records each model call in `transcript.jsonl`. `session/load`
 * replays messages and tools but not per-turn usage, so this module is the
 * shared source for both history hydration and live backfill.
 */
export interface AntigravityTranscriptUsageSummary {
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  cacheCreationInputTokens: number
  totalTokens: number
  reasoningTokens?: number
  /** USD for the summarized steps; null when any step cannot be priced. */
  cost: number | null
  modelId?: string
  lastTs?: number
  lastStepContextTokens?: number
  maxStepIndex: number
  stepCount: number
}

export interface AntigravityTranscriptTurn {
  text: string
  /** False for the autonomous prefix before the first USER_INPUT. */
  hasUserInput: boolean
  assistantTexts: string[]
  toolIds: string[]
  startTs?: number
  endTs?: number
  summary?: AntigravityTranscriptUsageSummary
}

export interface AntigravityTranscriptUsageOptions {
  sessionId: string
  fallbackModel?: string
  hasNativeTimestamps?: boolean
  pricing?: PricingFile
}

export interface AntigravityTranscriptIncrementalState {
  path: string
  /** File offset after the last read; pending bytes start here. */
  byteOffset: number
  pending: Buffer
  /** Unsettled PLANNER_RESPONSE rows only. */
  rows: any[]
  maxStepIndex: number
}

export interface SerializedAntigravityTranscriptIncrementalState {
  path: string
  byteOffset: number
  pending: string
  rows: any[]
  maxStepIndex: number
}

export interface AntigravityTranscriptIncrementalResult {
  state: AntigravityTranscriptIncrementalState
  rows: any[]
  added: any[]
  maxStepIndex: number
  grew: boolean
  reset: boolean
}

/** Strip native request wrappers while preserving the user's visible text. */
export function antigravityUserText(value: string): string {
  return (value.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] || value
    .replace(/<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/\1>/g, '')).trim()
}

function normalizeText(value: unknown): string {
  return stripAssistantContext(String(value ?? ''))
    .replace(/<uniagent_(?:feishu|weixin)_context>[\s\S]*?<\/uniagent_(?:feishu|weixin)_context>/g, '')
    .replace(/\r\n/g, '\n')
    .trim()
}

function normalizeUserText(value: string): string {
  return normalizeText(antigravityUserText(value))
}

function rowTimestamp(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Date.parse(value) : typeof value === 'number' ? value : NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function rowKey(row: any): string | undefined {
  return row?.step_index === undefined ? undefined : `${row.step_index}:${row.type}`
}

function dedupeRows(rows: readonly any[]): any[] {
  const seen = new Set<string>()
  const unique: any[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const key = rowKey(row)
    if (key !== undefined) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    unique.push(row)
  }
  return unique
}

function hasUsableUsage(rows: readonly any[]): boolean {
  return rows.some(row => row?.type === 'PLANNER_RESPONSE' && !projectAntigravityUsage(row).usageIsIncomplete)
}

function pricingForRows(rows: readonly any[], provided?: PricingFile): PricingFile | undefined {
  if (provided) return provided
  return hasUsableUsage(rows) ? loadPricing() : undefined
}

export function pricingForAntigravityRows(rows: readonly any[], provided?: PricingFile): PricingFile | undefined {
  return pricingForRows(rows, provided)
}

export function antigravityTranscriptPath(root: string, id: string): string {
  return join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl')
}

function emptyIncrementalState(path: string): AntigravityTranscriptIncrementalState {
  return { path, byteOffset: 0, pending: Buffer.alloc(0), rows: [], maxStepIndex: -1 }
}

function incrementalRowKey(row: any): string | undefined {
  const step = typeof row?.step_index === 'number' ? row.step_index : undefined
  if (step !== undefined) return `${step}:${row?.type ?? ''}`
  if (row?.type === undefined) return undefined
  return `${row.type}:${row.created_at ?? ''}:${typeof row.content === 'string' ? row.content.slice(0, 96) : ''}`
}

function appendIncrementalRows(rows: any[], added: any[]): any[] {
  if (!added.length) return rows
  const seen = new Set(rows.map(incrementalRowKey).filter((key): key is string => key !== undefined))
  const next = [...rows]
  for (const row of added) {
    const key = incrementalRowKey(row)
    if (key !== undefined) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    next.push(row)
  }
  return next
}

function newIncrementalRows(rows: readonly any[], added: readonly any[]): any[] {
  const seen = new Set(rows.map(incrementalRowKey).filter((key): key is string => key !== undefined))
  const next: any[] = []
  for (const row of added) {
    const key = incrementalRowKey(row)
    if (key !== undefined) {
      if (seen.has(key)) continue
      seen.add(key)
    }
    next.push(row)
  }
  return next
}

function parseIncrementalRow(text: string): any | undefined {
  if (!text.trim()) return undefined
  try {
    const row = JSON.parse(text)
    return row?.type === 'PLANNER_RESPONSE' ? row : undefined
  } catch { return undefined }
}

export function serializeAntigravityTranscriptIncrementalState(state: AntigravityTranscriptIncrementalState | undefined): SerializedAntigravityTranscriptIncrementalState | undefined {
  if (!state) return undefined
  return { ...state, pending: state.pending.toString('base64') }
}

export function deserializeAntigravityTranscriptIncrementalState(state: SerializedAntigravityTranscriptIncrementalState | undefined): AntigravityTranscriptIncrementalState | undefined {
  if (!state) return undefined
  return { ...state, pending: Buffer.from(state.pending || '', 'base64') }
}

/** Read only bytes appended since the previous call. The input state is not mutated. */
export async function readAntigravityTranscriptIncremental(
  path: string,
  previous?: AntigravityTranscriptIncrementalState,
  options: { includeRows?: boolean } = {}
): Promise<AntigravityTranscriptIncrementalResult> {
  const includeRows = options.includeRows !== false
  const base = previous?.path === path ? previous : undefined
  let size: number
  try { size = (await stat(path)).size }
  catch {
    const state = emptyIncrementalState(path)
    return { state, rows: [], added: [], maxStepIndex: -1, grew: false, reset: !!base }
  }
  let reset = !!previous && previous.path !== path
  let state = base || emptyIncrementalState(path)
  if (size < state.byteOffset) {
    state = emptyIncrementalState(path)
    reset = true
  }
  if (size === state.byteOffset && state.pending.length === 0) {
    const next = includeRows ? state : { ...state, rows: [] }
    return { state: next, rows: includeRows ? state.rows : [], added: [], maxStepIndex: state.maxStepIndex, grew: false, reset }
  }
  if (size === state.byteOffset && state.pending.length > 0) {
    const next = includeRows ? state : { ...state, rows: [] }
    return { state: next, rows: includeRows ? state.rows : [], added: [], maxStepIndex: state.maxStepIndex, grew: false, reset }
  }
  let bytesRead = 0
  let chunk = Buffer.alloc(0)
  if (size > state.byteOffset) {
    const length = size - state.byteOffset
    const buffer = Buffer.alloc(length)
    const handle = await open(path, 'r')
    try { bytesRead = (await handle.read(buffer, 0, length, state.byteOffset)).bytesRead }
    finally { await handle.close() }
    chunk = buffer.subarray(0, bytesRead)
  }
  const combined = Buffer.concat([state.pending, chunk])
  const lastNewline = combined.lastIndexOf(0x0a)
  const complete = lastNewline >= 0 ? combined.subarray(0, lastNewline + 1) : Buffer.alloc(0)
  const pending = Buffer.from(lastNewline >= 0 ? combined.subarray(lastNewline + 1) : combined)
  const added: any[] = []
  if (complete.length) {
    for (const line of complete.toString('utf8').split('\n')) {
      const row = parseIncrementalRow(line)
      if (row) added.push(row)
    }
  }
  let nextPending = pending
  if (pending.length) {
    const tail = pending.toString('utf8')
    if (tail.trim()) {
      try {
        const parsed = JSON.parse(tail)
        if (parsed?.type === 'PLANNER_RESPONSE') added.push(parsed)
        nextPending = Buffer.alloc(0)
      } catch {
        // Keep an incomplete trailing JSON line until the writer finishes it.
      }
    } else {
      nextPending = Buffer.alloc(0)
    }
  }
  const newAdded = newIncrementalRows(state.rows, added)
  const rows = appendIncrementalRows(state.rows, newAdded)
  let maxStepIndex = state.maxStepIndex
  for (const row of added) {
    if (typeof row.step_index === 'number' && Number.isSafeInteger(row.step_index)) maxStepIndex = Math.max(maxStepIndex, row.step_index)
  }
  state = { path, byteOffset: state.byteOffset + bytesRead, pending: nextPending, rows: includeRows ? rows : [], maxStepIndex }
  return { state, rows: includeRows ? rows : [], added: includeRows ? newAdded : [], maxStepIndex, grew: bytesRead > 0 || reset, reset }
}

/** Drop settled rows while retaining the global scan ceiling. */
export function clearAntigravityTranscriptIncrementalRows(
  state: AntigravityTranscriptIncrementalState,
  settledStep: number
): AntigravityTranscriptIncrementalState {
  return {
    ...state,
    rows: state.rows.filter(row => !(typeof row.step_index === 'number' && row.step_index <= settledStep))
  }
}

async function parseJsonLines(path: string): Promise<any[]> {
  let text: string
  try { text = await readFile(path, 'utf8') }
  catch { return [] }
  return text.split('\n').flatMap(line => {
    if (!line.trim()) return []
    try { return [JSON.parse(line)] }
    catch { return [] }
  })
}

export async function readAntigravityTranscriptRows(
  root: string,
  id: string,
  options: { hydrateTruncatedUserInputs?: boolean } = {}
): Promise<any[]> {
  const logs = join(root, 'brain', id, '.system_generated', 'logs')
  const rows = await parseJsonLines(join(logs, 'transcript.jsonl'))
  if (!options.hydrateTruncatedUserInputs || !rows.some(row => row?.truncated_fields)) return rows
  const full = new Map((await parseJsonLines(join(logs, 'transcript_full.jsonl')))
    .flatMap(row => {
      const key = rowKey(row)
      return key === undefined ? [] : [[key, row] as const]
    }))
  if (!full.size) return rows
  return rows.map(row => {
    const key = rowKey(row)
    return row?.truncated_fields && key !== undefined ? full.get(key) || row : row
  })
}

/** Highest PLANNER_RESPONSE step seen, including steps with incomplete usage. */
export function maxAntigravityTranscriptStepIndex(rows: readonly any[]): number {
  let max = -1
  for (const row of dedupeRows(rows)) {
    if (row.type !== 'PLANNER_RESPONSE') continue
    if (typeof row.step_index === 'number' && Number.isSafeInteger(row.step_index)) max = Math.max(max, row.step_index)
  }
  return max
}

export function summarizeAntigravityTranscriptSteps(
  rows: readonly any[],
  options: { afterStepIndex?: number; fallbackModel?: string; pricing?: PricingFile } = {}
): AntigravityTranscriptUsageSummary | undefined {
  let inputTokens = 0
  let outputTokens = 0
  let cachedInputTokens = 0
  let cacheCreationInputTokens = 0
  let reasoningTokens: number | undefined
  let costSum = 0
  let costComplete = true
  let modelId: string | undefined
  let lastTs: number | undefined
  let lastStepContextTokens: number | undefined
  let maxStepIndex = -1
  let stepCount = 0
  let pricing = options.pricing
  for (const row of dedupeRows(rows)) {
    if (row.type !== 'PLANNER_RESPONSE') continue
    if (typeof row.step_index === 'number' && Number.isSafeInteger(row.step_index)) maxStepIndex = Math.max(maxStepIndex, row.step_index)
    if (options.afterStepIndex !== undefined && typeof row.step_index === 'number' && row.step_index <= options.afterStepIndex) continue
    const usage = projectAntigravityUsage(row)
    if (usage.usageIsIncomplete) continue
    const stepInput = usage.inputTokens!
    const stepOutput = usage.outputTokens!
    const stepCached = usage.cachedInputTokens!
    stepCount++
    inputTokens += stepInput
    outputTokens += stepOutput
    cachedInputTokens += stepCached
    cacheCreationInputTokens += usage.cacheCreationInputTokens!
    if (typeof usage.reasoningTokens === 'number') reasoningTokens = (reasoningTokens ?? 0) + usage.reasoningTokens
    const stepModel = typeof row.model === 'string' && row.model ? row.model : options.fallbackModel
    if (stepModel) modelId = stepModel
    const ts = rowTimestamp(row.created_at)
    if (ts !== undefined) lastTs = ts
    lastStepContextTokens = usage.totalTokens
    pricing ??= loadPricing()
    const stepCost = computeCost(
      { inputTokens: stepInput, outputTokens: stepOutput, cachedInputTokens: stepCached },
      stepModel,
      pricing,
      ts !== undefined ? { at: ts } : undefined
    )
    if (typeof stepCost === 'number' && Number.isFinite(stepCost)) costSum += stepCost
    else costComplete = false
  }
  if (!stepCount) return undefined
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationInputTokens,
    totalTokens: inputTokens + outputTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    cost: costComplete ? costSum : null,
    ...(modelId ? { modelId } : {}),
    ...(lastTs !== undefined ? { lastTs } : {}),
    ...(lastStepContextTokens !== undefined ? { lastStepContextTokens } : {}),
    maxStepIndex,
    stepCount
  }
}

export function extractAntigravityTranscriptTurns(
  rows: readonly any[],
  fallbackModel?: string,
  options: { pricing?: PricingFile } = {}
): AntigravityTranscriptTurn[] {
  const turns: AntigravityTranscriptTurn[] = []
  const pricing = pricingForRows(rows, options.pricing)
  let current: { text: string; hasUserInput: boolean; rows: any[]; assistantTexts: string[]; toolIds: string[]; startTs?: number; endTs?: number } | undefined
  const push = (): void => {
    if (!current) return
    turns.push({
      text: current.text,
      hasUserInput: current.hasUserInput,
      assistantTexts: current.assistantTexts,
      toolIds: current.toolIds,
      ...(current.startTs !== undefined ? { startTs: current.startTs } : {}),
      ...(current.endTs !== undefined ? { endTs: current.endTs } : {}),
      summary: summarizeAntigravityTranscriptSteps(current.rows, { fallbackModel, ...(pricing ? { pricing } : {}) })
    })
    current = undefined
  }
  for (const row of dedupeRows(rows)) {
    const ts = rowTimestamp(row.created_at)
    if (row.type === 'USER_INPUT' && typeof row.content === 'string') {
      push()
      current = {
        text: normalizeUserText(row.content), hasUserInput: true, rows: [], assistantTexts: [], toolIds: [], startTs: ts, endTs: ts
      }
      continue
    }
    if (!current) {
      if (row.type !== 'PLANNER_RESPONSE' && row.type !== 'GENERIC') continue
      current = { text: '', hasUserInput: false, rows: [], assistantTexts: [], toolIds: [], startTs: ts, endTs: ts }
    }
    current.rows.push(row)
    if (row.type === 'PLANNER_RESPONSE') {
      if (typeof row.content === 'string' && row.content.trim()) current.assistantTexts.push(normalizeText(row.content))
      if (Array.isArray(row.tool_calls)) {
        for (const tool of row.tool_calls) {
          if (typeof tool?.id === 'string' && tool.id) current.toolIds.push(tool.id)
        }
      }
    }
    if (ts !== undefined) {
      if (current.startTs === undefined) current.startTs = ts
      current.endTs = Math.max(current.endTs ?? ts, ts)
    }
  }
  push()
  return turns
}

function isUsageNotice(event: UAEvent): boolean {
  return event.type === 'system_notice' && event.payload?.kind === 'usage'
}

function isContextNotice(event: UAEvent): boolean {
  return event.type === 'system_notice' && event.payload?.kind === 'context'
}

function replayTurnRanges(events: readonly UAEvent[]): Array<{ startIdx: number; endIdx: number }> {
  const starts: number[] = []
  for (let i = 0; i < events.length; i++) {
    if ((events[i].type === 'user_message' && events[i].payload?.appendedToTurn !== true) || events[i].type === 'goal_message') starts.push(i)
  }
  return starts.map((startIdx, index) => ({ startIdx, endIdx: index + 1 < starts.length ? starts[index + 1] : events.length }))
}

function turnCompletedIndex(events: readonly UAEvent[], startIdx: number, endIdx: number): number | undefined {
  for (let i = endIdx - 1; i > startIdx; i--) if (events[i].type === 'turn_completed') return i
  return undefined
}

interface AntigravitySessionTotals {
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  cost: number | null
}

function cumulativeSessionTotals(turns: readonly AntigravityTranscriptTurn[]): AntigravitySessionTotals[] {
  const totals: AntigravitySessionTotals[] = []
  let inputTokens = 0
  let outputTokens = 0
  let cachedInputTokens = 0
  let costSum = 0
  let costComplete = true
  for (const turn of turns) {
    const summary = turn.summary
    if (summary && summary.stepCount > 0) {
      inputTokens += summary.inputTokens
      outputTokens += summary.outputTokens
      cachedInputTokens += summary.cachedInputTokens
      if (summary.cost === null) costComplete = false
      else costSum += summary.cost
    }
    totals.push({ inputTokens, outputTokens, cachedInputTokens, cost: costComplete ? costSum : null })
  }
  return totals
}

function usageEvent(summary: AntigravityTranscriptUsageSummary, id: string, ts: number, session?: AntigravitySessionTotals): UAEvent {
  return {
    sessionId: '', seq: 0, ts, type: 'system_notice',
    payload: {
      id, kind: 'usage',
      usage: {
        inputTokens: summary.inputTokens,
        outputTokens: summary.outputTokens,
        cachedInputTokens: summary.cachedInputTokens,
        cacheCreationInputTokens: summary.cacheCreationInputTokens,
        totalTokens: summary.totalTokens,
        ...(summary.reasoningTokens !== undefined ? { reasoningTokens: summary.reasoningTokens } : {}),
        ...(summary.modelId ? { modelId: summary.modelId } : {}),
        cost: summary.cost,
        ...(session ? {
          sessionInputTokens: session.inputTokens,
          sessionOutputTokens: session.outputTokens,
          sessionCachedInputTokens: session.cachedInputTokens,
          sessionCost: session.cost
        } : {})
      }
    }
  }
}

function contextEvent(summary: AntigravityTranscriptUsageSummary, id: string, ts: number): UAEvent {
  return {
    sessionId: '', seq: 0, ts, type: 'system_notice',
    payload: {
      id, kind: 'context',
      usage: {
        contextTokens: summary.lastStepContextTokens,
        ...(summary.modelId ? { modelId: summary.modelId } : {})
      }
    }
  }
}

function hasConsumption(summary: AntigravityTranscriptUsageSummary | undefined): summary is AntigravityTranscriptUsageSummary {
  return !!summary && summary.stepCount > 0 && summary.inputTokens + summary.outputTokens > 0
}

interface ReplayTurnEvidence {
  range: { startIdx: number; endIdx: number }
  text: string
  assistantTexts: string[]
  toolIds: string[]
  startTs?: number
  endTs?: number
}

function replayEvidence(events: readonly UAEvent[], range: { startIdx: number; endIdx: number }): ReplayTurnEvidence {
  const assistantTexts: string[] = []
  const toolIds: string[] = []
  let startTs: number | undefined
  let endTs: number | undefined
  for (let i = range.startIdx; i < range.endIdx; i++) {
    const event = events[i]
    if (typeof event.ts === 'number' && Number.isFinite(event.ts) && event.ts > 0) {
      startTs = startTs === undefined ? event.ts : Math.min(startTs, event.ts)
      endTs = endTs === undefined ? event.ts : Math.max(endTs, event.ts)
    }
    if (event.type === 'agent_message' && typeof event.payload?.text === 'string' && event.payload.text.trim()) {
      assistantTexts.push(normalizeText(event.payload.text))
    }
    if (['tool_call', 'command_exec', 'file_change'].includes(event.type) && typeof event.payload?.id === 'string') {
      toolIds.push(event.payload.id)
    }
  }
  return {
    range,
    text: normalizeText(events[range.startIdx]?.payload?.text),
    assistantTexts,
    toolIds,
    ...(startTs !== undefined ? { startTs } : {}),
    ...(endTs !== undefined ? { endTs } : {})
  }
}

function replayCandidateScore(replay: ReplayTurnEvidence, candidate: AntigravityTranscriptTurn, hasNativeTimestamps: boolean): number {
  let score = 0
  const toolOverlap = candidate.toolIds.filter(id => replay.toolIds.includes(id)).length
  score += toolOverlap * 1_000_000
  const assistantOverlap = candidate.assistantTexts.filter(text => replay.assistantTexts.includes(text)).length
  score += assistantOverlap * 10_000
  if (replay.startTs !== undefined && candidate.startTs !== undefined) {
    const candidateEnd = candidate.endTs ?? candidate.startTs
    const distance = replay.startTs < candidate.startTs ? candidate.startTs - replay.startTs
      : replay.startTs > candidateEnd ? replay.startTs - candidateEnd : 0
    if (hasNativeTimestamps) score += Math.max(0, 600 - Math.round(distance / 1000))
    else if (distance <= 60_000) score += Math.max(0, 600 - Math.round(distance / 100))
  }
  return score
}

/**
 * Order-preserving exact-text matching. Evidence (tool ids, assistant text,
 * timestamps) disambiguates repeated prompts; equal scores prefer later
 * candidates so a tail-only ACP replay does not attach an earlier turn's spend.
 */
function matchReplayTurns(replay: readonly ReplayTurnEvidence[], candidates: readonly AntigravityTranscriptTurn[], hasNativeTimestamps: boolean): Map<number, number> {
  const matches = new Map<number, number>()
  const n = replay.length, m = candidates.length
  if (!n || !m) return matches
  interface Cell { count: number; score: number; last: number; step: 'none' | 'match' | 'skip-replay' | 'skip-candidate' }
  const better = (next: Cell, current: Cell): boolean =>
    next.count !== current.count ? next.count > current.count
      : next.score !== current.score ? next.score > current.score
      : next.last > current.last
  const dp: Cell[][] = Array.from({ length: n + 1 }, () =>
    Array.from({ length: m + 1 }, () => ({ count: 0, score: 0, last: -1, step: 'none' as const }))
  )
  for (let i = 1; i <= n; i++) {
    dp[i][0] = { count: 0, score: 0, last: -1, step: 'skip-replay' }
  }
  for (let j = 1; j <= m; j++) {
    dp[0][j] = { count: 0, score: 0, last: -1, step: 'skip-candidate' }
  }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      let best: Cell = { ...dp[i][j - 1], step: 'skip-candidate' }
      const skipReplay: Cell = { ...dp[i - 1][j], step: 'skip-replay' }
      if (better(skipReplay, best)) best = skipReplay
      if (replay[i - 1].text && replay[i - 1].text === candidates[j - 1].text) {
        const previous = dp[i - 1][j - 1]
        const candidate: Cell = {
          count: previous.count + 1,
          score: previous.score + replayCandidateScore(replay[i - 1], candidates[j - 1], hasNativeTimestamps),
          last: j - 1,
          step: 'match'
        }
        if (better(candidate, best)) best = candidate
      }
      dp[i][j] = best
    }
  }
  let i = n, j = m
  while (i > 0 && j > 0) {
    const cell = dp[i][j]
    if (cell.step === 'match') {
      matches.set(i - 1, j - 1)
      i--
      j--
    } else if (cell.step === 'skip-replay') {
      i--
    } else if (cell.step === 'skip-candidate') {
      j--
    } else {
      break
    }
  }
  return matches
}

function lastCompletedIndex(events: readonly UAEvent[], startIdx: number, endIdx: number): number | undefined {
  for (let i = endIdx - 1; i >= startIdx; i--) if (events[i].type === 'turn_completed') return i
  return undefined
}

/**
 * Inject transcript-derived per-turn usage and the final context occupancy into
 * an ACP history replay. Matching is text-first, then a conservative equal-count
 * fallback between anchors so attachment placeholders do not lose usage.
 */
export function applyAntigravityTranscriptUsage(events: UAEvent[], rows: readonly any[], options: AntigravityTranscriptUsageOptions): boolean {
  if (!events.length || !rows.length) return false
  const pricing = pricingForRows(rows, options.pricing)
  const transcriptTurns = extractAntigravityTranscriptTurns(rows, options.fallbackModel, pricing ? { pricing } : {})
  if (!transcriptTurns.length) return false
  const turnIndexes = new Map(transcriptTurns.map((turn, index) => [turn, index]))
  const cumulative = cumulativeSessionTotals(transcriptTurns)
  const leadingAutonomous = transcriptTurns[0]?.hasUserInput === false ? transcriptTurns[0] : undefined
  const userTranscriptTurns = transcriptTurns.filter(turn => turn.hasUserInput)
  const insertions = new Map<number, UAEvent[]>()
  const insert = (index: number, event: UAEvent): void => {
    const list = insertions.get(index) || []
    list.push(event)
    insertions.set(index, list)
  }
  const replayTurns = replayTurnRanges(events)
  const replayEvidenceList = replayTurns.map(range => replayEvidence(events, range))
  const addTurnUsage = (turnIdx: number, turn: AntigravityTranscriptTurn): void => {
    const range = replayTurns[turnIdx]
    if (!range || !hasConsumption(turn.summary)) return
    if (events.slice(range.startIdx, range.endIdx).some(isUsageNotice)) return
    const before = turnCompletedIndex(events, range.startIdx, range.endIdx) ?? range.endIdx
    const ts = turn.summary.lastTs ?? turn.endTs ?? events[range.startIdx]?.ts ?? Date.now()
    const total = cumulative[turnIndexes.get(turn)!]
    insert(before, usageEvent(turn.summary, `antigravity-history-usage-${options.sessionId}-${turnIdx}`, ts, total))
  }

  if (replayTurns.length) {
    if (leadingAutonomous && hasConsumption(leadingAutonomous.summary)) {
      const prefixEnd = replayTurns[0].startIdx
      const prefix = events.slice(0, prefixEnd)
      const substantive = new Set<UAEvent['type']>(['agent_message', 'reasoning', 'tool_call', 'command_exec', 'file_change'])
      if (prefix.some(event => substantive.has(event.type)) && !prefix.some(isUsageNotice)) {
        const before = lastCompletedIndex(events, 0, prefixEnd) ?? prefixEnd
        const total = cumulative[turnIndexes.get(leadingAutonomous)!]
        const ts = leadingAutonomous.summary!.lastTs ?? leadingAutonomous.endTs ?? events[0]?.ts ?? Date.now()
        insert(before, usageEvent(leadingAutonomous.summary!, `antigravity-history-usage-${options.sessionId}-leading`, ts, total))
      }
    }
    const matches = matchReplayTurns(replayEvidenceList, userTranscriptTurns, options.hasNativeTimestamps === true)
    const anchors = [...matches.keys()].sort((left, right) => left - right)
    const boundaries: Array<{ replay: number; transcript: number }> = [{ replay: -1, transcript: -1 },
      ...anchors.map(replayIdx => ({ replay: replayIdx, transcript: matches.get(replayIdx)! })),
      { replay: replayTurns.length, transcript: userTranscriptTurns.length }]
    for (let i = 0; i < boundaries.length - 1; i++) {
      const left = boundaries[i], right = boundaries[i + 1]
      const replayFree: number[] = []
      for (let replayIdx = left.replay + 1; replayIdx < right.replay; replayIdx++) if (!matches.has(replayIdx)) replayFree.push(replayIdx)
      const used = new Set(matches.values())
      const transcriptFree: number[] = []
      for (let turnIdx = left.transcript + 1; turnIdx < right.transcript; turnIdx++) if (!used.has(turnIdx)) transcriptFree.push(turnIdx)
      if (replayFree.length !== transcriptFree.length) continue
      for (let k = 0; k < replayFree.length; k++) matches.set(replayFree[k], transcriptFree[k])
    }
    for (let replayIdx = 0; replayIdx < replayTurns.length; replayIdx++) {
      const turnIdx = matches.get(replayIdx)
      if (turnIdx !== undefined) addTurnUsage(replayIdx, userTranscriptTurns[turnIdx])
    }
  } else {
    const substantive = new Set<UAEvent['type']>(['agent_message', 'reasoning', 'tool_call', 'command_exec', 'file_change'])
    if (events.some(event => substantive.has(event.type)) && !events.some(isUsageNotice)) {
      const summary = summarizeAntigravityTranscriptSteps(rows, { fallbackModel: options.fallbackModel, ...(pricing ? { pricing } : {}) })
      if (hasConsumption(summary)) {
        const lastCompleted = events.findLastIndex(event => event.type === 'turn_completed')
        const at = lastCompleted >= 0 ? lastCompleted : events.length
        const total = cumulative.at(-1)
        insert(at, usageEvent(summary, `antigravity-history-usage-${options.sessionId}-0`, summary.lastTs ?? events.at(-1)?.ts ?? Date.now(), total))
      }
    }
  }

  if (!events.some(isContextNotice)) {
    const summary = summarizeAntigravityTranscriptSteps(rows, { fallbackModel: options.fallbackModel, ...(pricing ? { pricing } : {}) })
    if (summary && typeof summary.lastStepContextTokens === 'number' && summary.lastStepContextTokens > 0) {
      const lastCompleted = events.findLastIndex(event => event.type === 'turn_completed')
      const at = lastCompleted >= 0 ? lastCompleted : events.length
      insert(at, contextEvent(summary, `antigravity-history-context-${options.sessionId}`, summary.lastTs ?? events.at(-1)?.ts ?? Date.now()))
    }
  }
  if (!insertions.size) return false
  const rebuilt: UAEvent[] = []
  for (let i = 0; i <= events.length; i++) {
    const extra = insertions.get(i)
    if (extra) rebuilt.push(...extra)
    if (i < events.length) rebuilt.push(events[i])
  }
  events.splice(0, events.length, ...rebuilt.map((event, seq) => ({ ...event, seq })))
  return true
}
