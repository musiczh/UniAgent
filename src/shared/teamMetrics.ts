export type TeamCostStatus = 'exact' | 'partial' | 'unavailable'

export interface TeamActiveInterval {
  start: number
  end?: number
}

export interface TeamUsageSample {
  sampleKey: string
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  cacheCreationInputTokens?: number
  reasoningTokens?: number
  totalTokens: number
  modelId?: string
  costUsd?: number | null
  credits?: number
  tokensAvailable?: boolean
  incomplete?: boolean
  costUnknown?: boolean
  costSource?: 'adapter' | 'estimated' | 'unknown'
  eventEpoch?: number
  ts: number
}

export type TeamExecutionKind = 'leader_turn' | 'assignment'
export type TeamExecutionStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'

export interface TeamExecutionMetrics {
  id: string
  roundIndex: number
  runId: number
  memberId: string
  sessionId: string
  kind: TeamExecutionKind
  title?: string
  assignmentId?: string
  attempt?: number
  turnId?: string
  startSeq?: number
  eventEpoch?: number
  status: TeamExecutionStatus
  modelId?: string
  /** Human-readable model name for UI; never a raw provider route/envelope. */
  modelLabel?: string
  agentId?: string
  startedAt: number
  endedAt?: number
  lastConfirmedAt?: number
  intervals: TeamActiveInterval[]
  waitingUserMs?: number
  activeMs: number
  usageSamples: Record<string, TeamUsageSample>
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  cacheCreationInputTokens: number
  reasoningTokens: number
  totalTokens: number
  costUsd: number
  costStatus: TeamCostStatus
  unpricedModels: string[]
  credits: number
  tokensUnavailableCount: number
  missingUsageCount: number
  incompleteUsageCount: number
}

export interface TeamMemberMetrics {
  memberId: string
  name: string
  isLeader: boolean
  agentId: string
  modelId?: string
  /** Human-readable model name for UI; never a raw provider route/envelope. */
  modelLabel?: string
  sessionId?: string
  executionCount: number
  assignmentCount: number
  reworkCount: number
  roundCount: number
  activeMs: number
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  cacheCreationInputTokens: number
  reasoningTokens: number
  totalTokens: number
  costUsd: number
  costStatus: TeamCostStatus
  unpricedModels: string[]
  credits: number
  tokensUnavailableCount: number
  missingUsageCount: number
  incompleteUsageCount: number
}

export interface TeamRoundMetrics {
  roundIndex: number
  runId: number
  promptPreview: string
  startedAt: number
  endedAt?: number
  status: string
  wallActiveMs: number
  memberTotalMs: number
  waitingUserMs: number
  parallelism: number
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  cacheCreationInputTokens: number
  reasoningTokens: number
  totalTokens: number
  costUsd: number
  costStatus: TeamCostStatus
  unpricedModels: string[]
  credits: number
  tokensUnavailableCount: number
  missingUsageCount: number
  incompleteUsageCount: number
  executionCount: number
  assignmentCount: number
  members: TeamMemberMetrics[]
  executions: TeamExecutionMetrics[]
}

export interface TeamMemberMetricsSummary {
  activeMs: number
  totalTokens: number
  costUsd: number
  costStatus: TeamCostStatus
  credits: number
  tokensUnavailableCount: number
  missingUsageCount: number
  incompleteUsageCount: number
}

export interface TeamMetricsSummary {
  wallActiveMs: number
  memberTotalMs: number
  waitingUserMs: number
  parallelism: number
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  cacheCreationInputTokens: number
  reasoningTokens: number
  totalTokens: number
  costUsd: number
  costStatus: TeamCostStatus
  unpricedModels: string[]
  credits: number
  tokensUnavailableCount: number
  missingUsageCount: number
  incompleteUsageCount: number
  roundCount: number
  executionCount: number
  assignmentCount: number
  activeMemberCount: number
  updatedAt: number
  lastActivityAt: number
  lastConfirmedAt?: number
  byMember?: Record<string, TeamMemberMetricsSummary>
}

export interface TeamProjectMetrics {
  version: 1
  projectId: string
  projectName: string
  teamId: string
  teamName: string
  status: string
  updatedAt: number
  lastActivityAt?: number
  lastConfirmedAt?: number
  backfilled?: boolean
  summary: TeamMetricsSummary
  members: TeamMemberMetrics[]
  rounds: TeamRoundMetrics[]
  executions: TeamExecutionMetrics[]
  activeMemberStarts?: Record<string, number>
  eventEpochs?: Record<string, number>
  sourceMissingSessions?: string[]
}

export type TeamMetricsOverviewRange = 'all' | '7d' | '30d'

export interface TeamMetricsOverviewProject {
  projectId: string
  projectName: string
  teamId: string
  teamName: string
  status: string
  leaderSessionId?: string
  roundCount: number
  executionCount: number
  assignmentCount: number
  activeMemberCount: number
  wallActiveMs: number
  memberTotalMs: number
  waitingUserMs: number
  parallelism: number
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  cacheCreationInputTokens: number
  reasoningTokens: number
  totalTokens: number
  costUsd: number
  costStatus: TeamCostStatus
  unpricedModels: string[]
  credits: number
  tokensUnavailableCount: number
  missingUsageCount: number
  incompleteUsageCount: number
  updatedAt: number
  lastActivityAt: number
}

export interface TeamMetricsOverviewSummary {
  projectCount: number
  teamCount: number
  roundCount: number
  executionCount: number
  assignmentCount: number
  activeMemberCount: number
  wallActiveMs: number
  memberTotalMs: number
  waitingUserMs: number
  parallelism: number
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  cacheCreationInputTokens: number
  reasoningTokens: number
  totalTokens: number
  costUsd: number
  costStatus: TeamCostStatus
  unpricedModels: string[]
  credits: number
  tokensUnavailableCount: number
  missingUsageCount: number
  incompleteUsageCount: number
  updatedAt: number
  lastActivityAt: number
}

export interface TeamMetricsOverview {
  range: TeamMetricsOverviewRange
  teamId?: string
  generatedAt: number
  summary: TeamMetricsOverviewSummary
  projects: TeamMetricsOverviewProject[]
}

export interface TeamMetricsProjectSource {
  id: string
  name: string
  goal?: string
  teamId: string
  status: string
  team: {
    id: string
    name: string
    leaderMemberId: string
    members: Array<{
      id: string
      role: { name: string; agentId: string; model?: string }
    }>
  }
  memberSessions: Record<string, string>
}

export interface TeamRoundSeed {
  roundIndex: number
  runId: number
  promptPreview: string
  startedAt: number
  endedAt?: number
  status?: string
  waitingUserMs?: number
}

export interface RecomputeTeamProjectMetricsInput {
  project: TeamMetricsProjectSource
  rounds: TeamRoundSeed[]
  executions: TeamExecutionMetrics[]
  activeMemberStarts?: Record<string, number>
  now?: number
  updatedAt?: number
  lastActivityAt?: number
  lastConfirmedAt?: number
  eventEpochs?: Record<string, number>
  sourceMissingSessions?: string[]
  backfilled?: boolean
}

export interface MergedActiveIntervals {
  intervals: TeamActiveInterval[]
  activeMs: number
}

const finiteNonNegative = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0

const finiteTimestamp = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback

export function mergeActiveIntervals(intervals: readonly TeamActiveInterval[], now = Date.now()): MergedActiveIntervals {
  const normalized = intervals
    .filter(interval => Number.isFinite(interval.start))
    .map(interval => ({
      start: interval.start,
      end: Math.max(interval.start, interval.end === undefined ? now : interval.end)
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  if (!normalized.length) return { intervals: [], activeMs: 0 }
  const merged: Array<{ start: number; end: number }> = []
  for (const interval of normalized) {
    const previous = merged.at(-1)
    if (!previous || interval.start > previous.end) merged.push({ ...interval })
    else previous.end = Math.max(previous.end, interval.end)
  }
  return {
    intervals: merged.map(interval => ({ start: interval.start, end: interval.end })),
    activeMs: merged.reduce((sum, interval) => sum + interval.end - interval.start, 0)
  }
}

export function combineTeamCostStatus(statuses: readonly TeamCostStatus[]): TeamCostStatus {
  if (!statuses.length) return 'exact'
  const unavailable = statuses.filter(status => status === 'unavailable').length
  const partial = statuses.filter(status => status === 'partial').length
  if (!partial && !unavailable) return 'exact'
  if (unavailable === statuses.length) return 'unavailable'
  return 'partial'
}

function aggregateUsage(executions: readonly TeamExecutionMetrics[]): Pick<TeamExecutionMetrics,
  'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'cacheCreationInputTokens' | 'reasoningTokens' |
  'totalTokens' | 'costUsd' | 'costStatus' | 'unpricedModels' | 'credits' | 'tokensUnavailableCount' |
  'missingUsageCount' | 'incompleteUsageCount'> {
  let inputTokens = 0
  let outputTokens = 0
  let cachedInputTokens = 0
  let cacheCreationInputTokens = 0
  let reasoningTokens = 0
  let totalTokens = 0
  let costUsd = 0
  let credits = 0
  let tokensUnavailableCount = 0
  let missingUsageCount = 0
  let incompleteUsageCount = 0
  let pricedSamples = 0
  let unpricedSamples = 0
  const unpricedModels = new Set<string>()
  for (const execution of executions) {
    inputTokens += finiteNonNegative(execution.inputTokens)
    outputTokens += finiteNonNegative(execution.outputTokens)
    cachedInputTokens += finiteNonNegative(execution.cachedInputTokens)
    cacheCreationInputTokens += finiteNonNegative(execution.cacheCreationInputTokens)
    reasoningTokens += finiteNonNegative(execution.reasoningTokens)
    totalTokens += finiteNonNegative(execution.totalTokens)
    costUsd += finiteNonNegative(execution.costUsd)
    credits += finiteNonNegative(execution.credits)
    tokensUnavailableCount += finiteNonNegative(execution.tokensUnavailableCount)
    missingUsageCount += finiteNonNegative(execution.missingUsageCount)
    incompleteUsageCount += finiteNonNegative(execution.incompleteUsageCount)
    unpricedSamples += finiteNonNegative(execution.missingUsageCount) + finiteNonNegative(execution.incompleteUsageCount)
    for (const model of execution.unpricedModels || []) unpricedModels.add(model || '未知模型')
    for (const sample of Object.values(execution.usageSamples || {})) {
      if (!sample.incomplete && !sample.costUnknown && typeof sample.costUsd === 'number' && Number.isFinite(sample.costUsd) && sample.costUsd >= 0) pricedSamples += 1
      else if (sample.tokensAvailable === false || sample.incomplete || sample.costUnknown || sample.costUsd === null) unpricedSamples += 1
      else if ((sample.inputTokens || 0) + (sample.outputTokens || 0) + (sample.cachedInputTokens || 0) > 0) unpricedSamples += 1
    }
  }
  const costStatus: TeamCostStatus = unpricedSamples > 0
    ? pricedSamples > 0 ? 'partial' : 'unavailable'
    : 'exact'
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationInputTokens,
    reasoningTokens,
    totalTokens,
    costUsd,
    costStatus,
    unpricedModels: [...unpricedModels].sort(),
    credits,
    tokensUnavailableCount,
    missingUsageCount,
    incompleteUsageCount
  }
}

function memberMetrics(
  project: TeamMetricsProjectSource,
  executions: readonly TeamExecutionMetrics[],
  now: number,
  options: { roundCount?: number } = {}
): TeamMemberMetrics[] {
  return project.team.members.map(member => {
    const own = executions.filter(execution => execution.memberId === member.id)
    const usage = aggregateUsage(own)
    const assignmentExecutions = own.filter(execution => execution.kind === 'assignment')
    const rounds = new Set(own.map(execution => `${execution.runId}:${execution.roundIndex}`))
    const latest = own.at(-1)
    // Label and id must describe the same execution: a member may switch models
    // between turns, and a stale label must never override a newer plain id.
    const modelExecution = own.findLast(execution => execution.modelId)
    return {
      memberId: member.id,
      name: member.role.name,
      isLeader: member.id === project.team.leaderMemberId,
      agentId: latest?.agentId || member.role.agentId,
      ...(modelExecution?.modelId || member.role.model ? { modelId: modelExecution?.modelId || member.role.model } : {}),
      ...(modelExecution?.modelLabel ? { modelLabel: modelExecution.modelLabel } : {}),
      sessionId: project.memberSessions[member.id],
      executionCount: own.length,
      assignmentCount: assignmentExecutions.length,
      reworkCount: assignmentExecutions.filter(execution => (execution.attempt || 1) > 1).length,
      roundCount: options.roundCount ?? rounds.size,
      activeMs: own.reduce((sum, execution) => sum + execution.activeMs, 0),
      ...usage
    }
  })
}

function recomputeExecution(execution: TeamExecutionMetrics, now: number): TeamExecutionMetrics {
  const intervals = execution.intervals || []
  const active = mergeActiveIntervals(intervals, now)
  let inputTokens = 0
  let outputTokens = 0
  let cachedInputTokens = 0
  let cacheCreationInputTokens = 0
  let reasoningTokens = 0
  let totalTokens = 0
  let costUsd = 0
  let credits = 0
  let tokensUnavailableCount = 0
  let missingUsageCount = finiteNonNegative(execution.missingUsageCount)
  let incompleteUsageCount = 0
  let pricedSamples = 0
  let unpricedSamples = 0
  const unpricedModels = new Set<string>()
  for (const sample of Object.values(execution.usageSamples || {})) {
    const sampleInput = finiteNonNegative(sample.inputTokens)
    const sampleOutput = finiteNonNegative(sample.outputTokens)
    const sampleCached = finiteNonNegative(sample.cachedInputTokens)
    inputTokens += sampleInput
    outputTokens += sampleOutput
    cachedInputTokens += sampleCached
    cacheCreationInputTokens += finiteNonNegative(sample.cacheCreationInputTokens)
    reasoningTokens += finiteNonNegative(sample.reasoningTokens)
    totalTokens += finiteNonNegative(sample.totalTokens) || sampleInput + sampleOutput
    credits += finiteNonNegative(sample.credits)
    if (sample.tokensAvailable === false) tokensUnavailableCount += 1
    if (sample.incomplete) incompleteUsageCount += 1
    if (!sample.incomplete && !sample.costUnknown && typeof sample.costUsd === 'number' && Number.isFinite(sample.costUsd) && sample.costUsd >= 0) {
      pricedSamples += 1
      costUsd += sample.costUsd
    } else if (sample.tokensAvailable === false || sample.incomplete || sample.costUnknown || sample.costUsd === null) {
      unpricedSamples += 1
      unpricedModels.add(sample.modelId || execution.modelId || '未知模型')
    } else if (sampleInput + sampleOutput + sampleCached > 0) {
      unpricedSamples += 1
      unpricedModels.add(sample.modelId || execution.modelId || '未知模型')
    }
  }
  if (!Object.keys(execution.usageSamples || {}).length && ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(execution.status)) {
    missingUsageCount = Math.max(1, missingUsageCount)
    unpricedSamples += missingUsageCount
  }
  return {
    ...execution,
    startedAt: finiteTimestamp(execution.startedAt, now),
    intervals: (execution.intervals || []).map(interval => ({
      start: finiteTimestamp(interval.start, now),
      ...(interval.end === undefined ? {} : { end: Math.max(finiteTimestamp(interval.start, now), finiteTimestamp(interval.end, now)) })
    })),
    activeMs: active.activeMs,
    waitingUserMs: finiteNonNegative(execution.waitingUserMs),
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheCreationInputTokens,
    reasoningTokens,
    totalTokens,
    costUsd,
    costStatus: unpricedSamples > 0 ? pricedSamples > 0 ? 'partial' : 'unavailable' : 'exact',
    unpricedModels: [...unpricedModels].sort(),
    credits,
    tokensUnavailableCount,
    missingUsageCount,
    incompleteUsageCount
  }
}

const PROMPT_PREVIEW_LIMIT = 180

const normalizePromptPreview = (value: unknown): string => {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return Array.from(text).slice(0, PROMPT_PREVIEW_LIMIT).join('')
}

function normalizeSpuriousContinuationRounds(
  rounds: readonly TeamRoundSeed[],
  executions: readonly TeamExecutionMetrics[],
  project: TeamMetricsProjectSource
): { rounds: TeamRoundSeed[]; executions: TeamExecutionMetrics[] } {
  const sortedRounds = [...rounds]
    .sort((a, b) => a.roundIndex - b.roundIndex)
    .map(round => ({ ...round }))
  if (sortedRounds.length < 2) {
    return { rounds: sortedRounds, executions: [...executions] }
  }
  const fallbackGoalPreview = project.goal !== undefined
    ? normalizePromptPreview(project.goal)
    : normalizePromptPreview(sortedRounds[0].promptPreview)
  if (!fallbackGoalPreview) {
    return { rounds: sortedRounds, executions: [...executions] }
  }

  const execsByRound = new Map<number, TeamExecutionMetrics[]>()
  for (const execution of executions) {
    const list = execsByRound.get(execution.roundIndex) || []
    list.push(execution)
    execsByRound.set(execution.roundIndex, list)
  }

  const normalizedEntries: Array<{ seed: TeamRoundSeed; execCount: number }> = []
  const roundIndexMap = new Map<number, number>()
  let mergedCount = 0

  for (const round of sortedRounds) {
    const previous = normalizedEntries.at(-1)
    const roundExecs = execsByRound.get(round.roundIndex) || []
    const earliestRoundExecStart = roundExecs.length
      ? roundExecs.reduce((min, item) => Math.min(min, item.startedAt), Infinity)
      : undefined
    const isSpuriousFallback = !!previous
      && previous.execCount === 0
      && previous.seed.endedAt !== undefined
      && previous.seed.status !== 'interrupted'
      && round.runId === previous.seed.runId
      && roundExecs.length > 0
      && earliestRoundExecStart !== undefined
      && round.startedAt === earliestRoundExecStart
      && round.startedAt >= previous.seed.startedAt
      && normalizePromptPreview(round.promptPreview) === fallbackGoalPreview

    if (isSpuriousFallback && previous) {
      if (round.endedAt === undefined) delete previous.seed.endedAt
      else previous.seed.endedAt = round.endedAt
      previous.seed.status = round.status
      previous.seed.waitingUserMs = finiteNonNegative(previous.seed.waitingUserMs) + finiteNonNegative(round.waitingUserMs)
      previous.execCount += roundExecs.length
      roundIndexMap.set(round.roundIndex, previous.seed.roundIndex)
      mergedCount += 1
      continue
    }

    const nextRoundIndex = mergedCount > 0 ? round.roundIndex - mergedCount : round.roundIndex
    roundIndexMap.set(round.roundIndex, nextRoundIndex)
    const adjusted = nextRoundIndex === round.roundIndex ? round : { ...round, roundIndex: nextRoundIndex }
    normalizedEntries.push({ seed: adjusted, execCount: roundExecs.length })
  }

  if (!mergedCount) {
    return { rounds: sortedRounds, executions: [...executions] }
  }

  const normalizedExecutions = executions.map(execution => {
    const mapped = roundIndexMap.get(execution.roundIndex)
    return mapped === undefined || mapped === execution.roundIndex
      ? execution
      : { ...execution, roundIndex: mapped }
  })
  return {
    rounds: normalizedEntries.map(entry => entry.seed),
    executions: normalizedExecutions
  }
}

export function recomputeTeamProjectMetrics(input: RecomputeTeamProjectMetricsInput): TeamProjectMetrics {
  const now = input.now ?? Date.now()
  const recomputedExecutions = input.executions
    .map(execution => recomputeExecution(execution, now))
    .sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
  const normalized = normalizeSpuriousContinuationRounds(input.rounds, recomputedExecutions, input.project)
  const executions = normalized.executions
  const rounds = normalized.rounds
    .map(seed => {
      const roundExecutions = executions.filter(execution => execution.roundIndex === seed.roundIndex)
      const wall = mergeActiveIntervals(roundExecutions.flatMap(execution => execution.intervals), now)
      const members = memberMetrics(input.project, roundExecutions, now, { roundCount: roundExecutions.length ? 1 : 0 })
      const usage = aggregateUsage(roundExecutions)
      const memberTotalMs = roundExecutions.reduce((sum, execution) => sum + execution.activeMs, 0)
      return {
        roundIndex: seed.roundIndex,
        runId: seed.runId,
        promptPreview: seed.promptPreview,
        startedAt: seed.startedAt,
        ...(seed.endedAt === undefined ? {} : { endedAt: seed.endedAt }),
        status: seed.status || 'running',
        wallActiveMs: wall.activeMs,
        memberTotalMs,
        waitingUserMs: finiteNonNegative(seed.waitingUserMs),
        parallelism: wall.activeMs > 0 ? memberTotalMs / wall.activeMs : 0,
        ...usage,
        executionCount: roundExecutions.length,
        assignmentCount: roundExecutions.filter(execution => execution.kind === 'assignment').length,
        members,
        executions: roundExecutions
      }
    })
  const wall = mergeActiveIntervals(executions.flatMap(execution => execution.intervals), now)
  const members = memberMetrics(input.project, executions, now)
  const usage = aggregateUsage(executions)
  const memberTotalMs = executions.reduce((sum, execution) => sum + execution.activeMs, 0)
  const updatedAt = input.updatedAt ?? now
  const lastActivityAt = Math.max(
    finiteNonNegative(input.lastActivityAt),
    ...rounds.map(round => round.startedAt),
    ...executions.map(execution => Math.max(execution.startedAt, execution.endedAt || 0, ...Object.values(execution.usageSamples).map(sample => sample.ts)))
  )
  const lastConfirmedAt = input.lastConfirmedAt ?? Math.max(0, ...executions.map(execution => execution.lastConfirmedAt || execution.endedAt || 0))
  const summary: TeamMetricsSummary = {
    wallActiveMs: wall.activeMs,
    memberTotalMs,
    waitingUserMs: rounds.reduce((sum, round) => sum + round.waitingUserMs, 0),
    parallelism: wall.activeMs > 0 ? memberTotalMs / wall.activeMs : 0,
    ...usage,
    roundCount: rounds.length,
    executionCount: executions.length,
    assignmentCount: executions.filter(execution => execution.kind === 'assignment').length,
    activeMemberCount: members.filter(member => member.executionCount > 0).length,
    updatedAt,
    lastActivityAt,
    ...(lastConfirmedAt ? { lastConfirmedAt } : {}),
    byMember: Object.fromEntries(members.map(member => [member.memberId, {
      activeMs: member.activeMs,
      totalTokens: member.totalTokens,
      costUsd: member.costUsd,
      costStatus: member.costStatus,
      credits: member.credits,
      tokensUnavailableCount: member.tokensUnavailableCount,
      missingUsageCount: member.missingUsageCount,
      incompleteUsageCount: member.incompleteUsageCount
    }]))
  }
  return {
    version: 1,
    projectId: input.project.id,
    projectName: input.project.name,
    teamId: input.project.teamId,
    teamName: input.project.team.name,
    status: input.project.status,
    updatedAt,
    lastActivityAt,
    ...(lastConfirmedAt ? { lastConfirmedAt } : {}),
    ...(input.backfilled ? { backfilled: true } : {}),
    summary,
    members,
    rounds,
    executions,
    ...(input.activeMemberStarts && Object.keys(input.activeMemberStarts).length
      ? { activeMemberStarts: { ...input.activeMemberStarts } }
      : {}),
    ...(input.eventEpochs && Object.keys(input.eventEpochs).length ? { eventEpochs: { ...input.eventEpochs } } : {}),
    ...(input.sourceMissingSessions?.length ? { sourceMissingSessions: [...input.sourceMissingSessions].sort() } : {})
  }
}

function projectSourceFromMetrics(metrics: TeamProjectMetrics): TeamMetricsProjectSource {
  const leader = metrics.members.find(member => member.isLeader)?.memberId || metrics.members[0]?.memberId || ''
  return {
    id: metrics.projectId,
    name: metrics.projectName,
    teamId: metrics.teamId,
    status: metrics.status,
    team: {
      id: metrics.teamId,
      name: metrics.teamName,
      leaderMemberId: leader,
      members: metrics.members.map(member => ({
        id: member.memberId,
        role: {
          name: member.name,
          agentId: member.agentId,
          ...(member.modelId ? { model: member.modelId } : {})
        }
      }))
    },
    memberSessions: Object.fromEntries(metrics.members.flatMap(member => member.sessionId ? [[member.memberId, member.sessionId] as const] : []))
  }
}

export function recomputeTeamMetricsAt(metrics: TeamProjectMetrics, now: number): TeamProjectMetrics {
  return recomputeTeamProjectMetrics({
    project: projectSourceFromMetrics(metrics),
    rounds: metrics.rounds,
    executions: metrics.executions,
    now,
    updatedAt: now,
    lastActivityAt: metrics.lastActivityAt,
    lastConfirmedAt: metrics.lastConfirmedAt,
    eventEpochs: metrics.eventEpochs,
    sourceMissingSessions: metrics.sourceMissingSessions,
    backfilled: metrics.backfilled
  })
}

export function windowTeamMetrics(metrics: TeamProjectMetrics, since: number, now: number): TeamProjectMetrics {
  const executions = metrics.executions.flatMap(execution => {
    const intervals = execution.intervals.flatMap(interval => {
      const start = Math.max(interval.start, since)
      const end = Math.min(interval.end === undefined ? now : interval.end, now)
      return end > start ? [{ start, end }] : []
    })
    const usageSamples = Object.fromEntries(Object.entries(execution.usageSamples).filter(([, sample]) => sample.ts >= since))
    if (!intervals.length && !Object.keys(usageSamples).length && (execution.endedAt || execution.startedAt) < since) return []
    return [{ ...execution, intervals, usageSamples }]
  })
  const roundIndexes = new Set(executions.map(execution => execution.roundIndex))
  const rounds = metrics.rounds.filter(round => round.startedAt >= since || roundIndexes.has(round.roundIndex))
  return recomputeTeamProjectMetrics({
    project: projectSourceFromMetrics(metrics),
    rounds,
    executions,
    now,
    updatedAt: metrics.updatedAt,
    lastActivityAt: metrics.lastActivityAt,
    lastConfirmedAt: metrics.lastConfirmedAt,
    eventEpochs: metrics.eventEpochs,
    sourceMissingSessions: metrics.sourceMissingSessions,
    backfilled: metrics.backfilled
  })
}

export function hasOpenTeamExecutionIntervals(metrics: TeamProjectMetrics | undefined): boolean {
  return !!metrics?.executions.some(execution => execution.intervals.some(interval => interval.end === undefined))
}

export function selectMemberMetricsForScope(
  metrics: TeamProjectMetrics,
  scope: 'all' | number
): TeamMemberMetrics[] {
  if (scope === 'all') return metrics.members
  return (metrics.rounds.find(round => round.roundIndex === scope)?.members || [])
    .filter(member => member.executionCount > 0)
}

export function formatTeamDuration(value: number): string {
  const ms = finiteNonNegative(value)
  if (ms < 1000) return `${Math.round(ms)}ms`
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const minuteRest = minutes % 60
  if (hours < 24) return minuteRest ? `${hours}h ${minuteRest}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  const hourRest = hours % 24
  return hourRest ? `${days}d ${hourRest}h` : `${days}d`
}

export function formatTeamTokens(value: number): string {
  const tokens = finiteNonNegative(value)
  if (tokens < 1000) return String(Math.round(tokens))
  if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(1)}K`
  if (tokens < 1_000_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`
  return `${(tokens / 1_000_000_000).toFixed(2)}B`
}

export function formatTeamCost(costUsd: number, status: TeamCostStatus = 'exact'): string {
  if (status === 'unavailable') return '—'
  const value = finiteNonNegative(costUsd)
  return `${status === 'partial' ? '~' : ''}$${value.toFixed(4)}`
}

export function formatCacheHitRate(cachedInputTokens: number, inputTokens: number): string {
  if (!(inputTokens > 0)) return '—'
  return `${Math.round(Math.max(0, Math.min(1, cachedInputTokens / inputTokens)) * 100)}%`
}
