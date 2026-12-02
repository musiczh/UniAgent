import { EventEmitter } from 'node:events'
import { access, mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Session, TurnUsage, UAEvent } from '../shared/types'
import type { TeamAssignment, TeamProject } from '../shared/teamTypes'
import {
  combineTeamCostStatus,
  recomputeTeamProjectMetrics,
  windowTeamMetrics,
  type TeamCostStatus,
  type TeamExecutionMetrics,
  type TeamExecutionStatus,
  type TeamMetricsOverview,
  type TeamMetricsOverviewProject,
  type TeamMetricsOverviewRange,
  type TeamMetricsSummary,
  type TeamProjectMetrics,
  type TeamRoundSeed,
  type TeamUsageSample
} from '../shared/teamMetrics'
import { isTaskTurnInput } from '../shared/tokenSpeed'
import { atomicWriteFile } from './sessionStore'
import { resolveUserDataHome } from './userData'
import { computeCost, loadPricing, modelLabelFor, priceFor, type PricingFile } from './pricing'
import { deepseekCost } from './deepseekPricing'
import type { Orchestrator } from './orchestrator'

const WRITE_DELAY_MS = 250
const PROMPT_PREVIEW_LIMIT = 180

export function isTeamMetricsEvent(event: UAEvent): boolean {
  if (['user_message', 'goal_message', 'turn_started', 'turn_completed', 'error', 'approval_request'].includes(event.type)) return true
  if (event.type !== 'system_notice') return false
  if (event.payload?.kind === 'usage') return true
  return event.payload?.kind === 'warning' && (
    !!event.payload?.nativeUsage ||
    event.payload?.usageIsIncomplete === true ||
    event.payload?.nativeUsage?.usageIsIncomplete === true
  )
}

type MetricsOrchestrator = Pick<Orchestrator, 'getEvents' | 'getSessionById'>

export interface TeamMetricsStoreOptions {
  root?: string
  now?: () => number
  pricingFile?: PricingFile
  eventConcurrency?: number
}

export interface TeamMetricsEventContext {
  memberId: string
  leader: boolean
  agentId: string
  modelId?: string
  assignmentId?: string
  attempt?: number
  turnId?: string
  startSeq?: number
  eventEpoch?: number
}

export interface TeamMetricsRuntimeContext {
  assignmentId?: string
  attempt?: number
  turnId?: string
  startSeq?: number
  confirmedAt: number
  status?: Session['status']
}

export interface GetProjectMetricsOptions {
  forceRefresh?: boolean
  sessions?: Session[]
}

export interface GetMetricsOverviewOptions {
  range?: TeamMetricsOverviewRange
  teamId?: string
  forceRefresh?: boolean
}

interface LoadedMetricsFile extends TeamProjectMetrics {}

const nonNegative = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0

const finiteTimestamp = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback

const statusForEvent = (state: UAEvent['state'] | undefined): TeamExecutionStatus =>
  state === 'failed' ? 'failed' : state === 'cancelled' ? 'cancelled' : 'succeeded'

const statusForAssignment = (status: TeamAssignment['status']): TeamExecutionStatus => {
  if (status === 'queued') return 'queued'
  if (status === 'running') return 'running'
  if (status === 'blocked' || status === 'cancelling') return 'waiting'
  if (status === 'succeeded') return 'succeeded'
  if (status === 'failed') return 'failed'
  if (status === 'cancelled') return 'cancelled'
  return 'interrupted'
}

const promptPreview = (value: unknown): string => {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return Array.from(text).slice(0, PROMPT_PREVIEW_LIMIT).join('')
}

const executionKey = (assignmentId: string, attempt: number): string => `${assignmentId}:${attempt}`

function emptyExecution(input: {
  id: string
  roundIndex: number
  runId: number
  memberId: string
  sessionId: string
  kind: TeamExecutionMetrics['kind']
  startedAt: number
  status?: TeamExecutionStatus
  title?: string
  assignmentId?: string
  attempt?: number
  turnId?: string
  startSeq?: number
  eventEpoch?: number
  endedAt?: number
  lastConfirmedAt?: number
  modelId?: string
  modelLabel?: string
  agentId?: string
}): TeamExecutionMetrics {
  const modelLabel = input.modelLabel || modelLabelFor(input.modelId)
  return {
    id: input.id,
    roundIndex: input.roundIndex,
    runId: input.runId,
    memberId: input.memberId,
    sessionId: input.sessionId,
    kind: input.kind,
    ...(input.title ? { title: input.title } : {}),
    ...(input.assignmentId ? { assignmentId: input.assignmentId } : {}),
    ...(input.attempt ? { attempt: input.attempt } : {}),
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.startSeq !== undefined ? { startSeq: input.startSeq } : {}),
    ...(input.eventEpoch !== undefined ? { eventEpoch: input.eventEpoch } : {}),
    status: input.status || 'running',
    ...(input.modelId ? { modelId: input.modelId } : {}),
    ...(modelLabel ? { modelLabel } : {}),
    ...(input.agentId ? { agentId: input.agentId } : {}),
    startedAt: input.startedAt,
    ...(input.endedAt !== undefined ? { endedAt: input.endedAt } : {}),
    ...(input.lastConfirmedAt !== undefined ? { lastConfirmedAt: input.lastConfirmedAt } : {}),
    intervals: [],
    activeMs: 0,
    usageSamples: {},
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    costStatus: 'exact',
    unpricedModels: [],
    credits: 0,
    tokensUnavailableCount: 0,
    missingUsageCount: 0,
    incompleteUsageCount: 0
  }
}

function closeOpenIntervals(execution: TeamExecutionMetrics, at: number): void {
  for (const interval of execution.intervals) if (interval.end === undefined) interval.end = Math.max(interval.start, at)
}

function openInterval(execution: TeamExecutionMetrics, at: number): void {
  if (execution.intervals.some(interval => interval.end === undefined)) return
  execution.intervals.push({ start: at })
}

function cloneMetrics(metrics: TeamProjectMetrics): TeamProjectMetrics {
  return structuredClone(metrics)
}

function isMetricsFile(value: unknown, projectId: string): value is LoadedMetricsFile {
  if (!value || typeof value !== 'object') return false
  const metrics = value as Partial<TeamProjectMetrics>
  return metrics.version === 1 && metrics.projectId === projectId && !!metrics.summary &&
    Array.isArray(metrics.members) && Array.isArray(metrics.rounds) && Array.isArray(metrics.executions)
}

function rangeStart(range: TeamMetricsOverviewRange, now: number): number | undefined {
  if (range === '7d') return now - 7 * 24 * 60 * 60 * 1000
  if (range === '30d') return now - 30 * 24 * 60 * 60 * 1000
  return undefined
}

export class TeamMetricsStore extends EventEmitter {
  private readonly orchestrator: MetricsOrchestrator
  private readonly root: string
  private readonly now: () => number
  private readonly eventConcurrency: number
  private readonly metrics = new Map<string, TeamProjectMetrics>()
  private readonly loading = new Map<string, Promise<TeamProjectMetrics | undefined>>()
  private readonly queues = new Map<string, Promise<void>>()
  private readonly writeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly writeTails = new Map<string, Promise<void>>()
  private readonly dirtyVersions = new Map<string, number>()
  private readonly writeVersions = new Map<string, number>()
  private readonly waitingSince = new Map<string, number>()
  private readonly latestProjects = new Map<string, TeamProject>()
  private readonly seenEvents = new Map<string, Set<string>>()
  private readonly deletedProjects = new Set<string>()
  private pricingFile?: PricingFile
  private closed = false

  constructor(orchestrator: MetricsOrchestrator, options: TeamMetricsStoreOptions = {}) {
    super()
    this.orchestrator = orchestrator
    this.root = join(options.root || resolveUserDataHome(), 'team-metrics')
    this.now = options.now || Date.now
    this.pricingFile = options.pricingFile
    this.eventConcurrency = Math.max(1, Math.min(8, options.eventConcurrency || 3))
  }

  private file(projectId: string): string {
    if (!/^tp_[a-z0-9-]+$/i.test(projectId)) throw new Error('invalid_team_project_id')
    return join(this.root, projectId + '.json')
  }

  private rememberProject(project: TeamProject): void {
    this.latestProjects.set(project.id, project)
    const metrics = this.metrics.get(project.id)
    if (!metrics) return
    metrics.projectName = project.name
    metrics.teamId = project.teamId
    metrics.teamName = project.team.name
    metrics.status = project.status
  }

  noteProject(project: TeamProject): void {
    this.rememberProject(project)
  }

  currentSummary(projectId: string): TeamMetricsSummary | undefined {
    return this.metrics.get(projectId)?.summary
  }

  async hasPersistedMetrics(projectId: string): Promise<boolean> {
    if (this.metrics.has(projectId)) return true
    try { await access(this.file(projectId)); return true }
    catch { return false }
  }

  private epochFor(metrics: TeamProjectMetrics, sessionId: string): number {
    return metrics.eventEpochs?.[sessionId] || 0
  }

  private eventKey(metrics: TeamProjectMetrics, event: UAEvent): string {
    return `${this.epochFor(metrics, event.sessionId)}:${event.sessionId}:${event.seq}`
  }

  private isDeleted(projectId: string): boolean {
    return this.deletedProjects.has(projectId)
  }

  /**
   * Re-price samples an adapter reported as unknown but which the shared
   * catalog can price. Used both when a persisted file is read and when history
   * is rebuilt from logs, so a restart, a force refresh and a backfill agree.
   */
  private repriceUnknownSamples(executions: readonly TeamExecutionMetrics[]): boolean {
    let changed = false
    for (const execution of executions) {
      for (const sample of Object.values(execution.usageSamples || {})) {
        if (sample.incomplete || sample.tokensAvailable === false) continue
        if (sample.costSource !== 'unknown') continue
        if (sample.costUsd !== null && !sample.costUnknown) continue
        const inputTokens = nonNegative(sample.inputTokens)
        const outputTokens = nonNegative(sample.outputTokens)
        const cachedInputTokens = Math.min(inputTokens, nonNegative(sample.cachedInputTokens))
        if (inputTokens + outputTokens + cachedInputTokens <= 0) continue
        const modelId = sample.modelId || execution.modelId
        const cost = this.sampleCost(
          {
            inputTokens,
            outputTokens,
            cachedInputTokens,
            ...(sample.cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens: sample.cacheCreationInputTokens } : {}),
            modelId
          },
          execution.agentId || '',
          modelId,
          sample.ts,
          undefined,
          false,
          false
        )
        if (!cost.costUnknown && cost.costUsd !== null) {
          sample.costUsd = cost.costUsd
          sample.costUnknown = false
          sample.costSource = cost.costSource
          changed = true
        }
      }
    }
    return changed
  }

  /**
   * Backfill display labels for executions persisted before labels existed.
   * A stored label is never replaced here: a missing or renamed model-source
   * config must not degrade it to an opaque id.
   */
  private applyModelLabels(metrics: TeamProjectMetrics): boolean {
    let changed = false
    for (const execution of metrics.executions) {
      if (!execution.modelId || execution.modelLabel) continue
      const label = modelLabelFor(execution.modelId)
      if (!label) continue
      execution.modelLabel = label
      changed = true
    }
    return changed
  }

  private async readMetrics(project: TeamProject): Promise<{ metrics: TeamProjectMetrics; changed: boolean } | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.file(project.id), 'utf8')) as unknown
      if (!isMetricsFile(parsed, project.id)) return undefined
      const repriced = this.repriceUnknownSamples(parsed.executions)
      const relabeled = this.applyModelLabels(parsed)
      const confirmedAt = parsed.lastConfirmedAt || parsed.updatedAt
      const metrics = recomputeTeamProjectMetrics({
        project,
        rounds: parsed.rounds,
        executions: parsed.executions,
        now: confirmedAt,
        updatedAt: parsed.updatedAt,
        lastActivityAt: parsed.lastActivityAt || parsed.summary.lastActivityAt || parsed.updatedAt,
        lastConfirmedAt: confirmedAt,
        eventEpochs: parsed.eventEpochs,
        sourceMissingSessions: parsed.sourceMissingSessions,
        backfilled: parsed.backfilled
      })
      return { metrics, changed: repriced || relabeled }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.emit('errorNotice', String(error))
      return undefined
    }
  }

  private shouldBackfillLive(project: TeamProject): boolean {
    if (project.metricsSummary) return true
    if (project.assignments.some(assignment => assignment.startedAt !== undefined || assignment.history.length > 0)) return true
    return project.createdAt < this.now() - 5 * 60 * 1000
  }

  private async ensureLoaded(project: TeamProject, backfill: boolean): Promise<TeamProjectMetrics | undefined> {
    if (this.isDeleted(project.id)) return undefined
    this.rememberProject(project)
    const existing = this.metrics.get(project.id)
    if (existing) return existing
    const inFlight = this.loading.get(project.id)
    if (inFlight) return inFlight
    const load = (async () => {
      const disk = await this.readMetrics(project)
      if (this.isDeleted(project.id)) return undefined
      if (disk) {
        this.rememberProject(project)
        this.metrics.set(project.id, disk.metrics)
        if (disk.changed) {
          this.scheduleWrite(project.id)
          this.emit('changed', { projectId: project.id, summary: disk.metrics.summary })
        }
        return disk.metrics
      }
      if (!backfill && !this.shouldBackfillLive(project)) {
        const empty = recomputeTeamProjectMetrics({
          project,
          rounds: [],
          executions: [],
          now: this.now()
        })
        this.metrics.set(project.id, empty)
        return empty
      }
      const rebuilt = await this.rebuild(project)
      if (this.isDeleted(project.id)) return undefined
      this.metrics.set(project.id, rebuilt)
      if (rebuilt.backfilled) this.scheduleWrite(project.id)
      return rebuilt
    })()
    this.loading.set(project.id, load)
    try { return await load }
    finally { this.loading.delete(project.id) }
  }

  private enqueue(project: TeamProject, action: (metrics: TeamProjectMetrics) => void | Promise<void>, options: { touch?: boolean } = {}): Promise<void> {
    if (this.closed || this.isDeleted(project.id)) return Promise.resolve()
    const previous = this.queues.get(project.id) || Promise.resolve()
    const next = previous.catch(() => {}).then(async () => {
      if (this.closed || this.isDeleted(project.id)) return
      const metrics = await this.ensureLoaded(project, false)
      if (!metrics || this.isDeleted(project.id)) return
      await action(metrics)
      if (!this.isDeleted(project.id) && options.touch !== false) this.touch(project)
    }).catch(error => { this.emit('errorNotice', String(error)) })
    this.queues.set(project.id, next)
    return next
  }

  private activeStarts(metrics: TeamProjectMetrics): Record<string, number> {
    const starts: Record<string, number> = {}
    for (const execution of metrics.executions) {
      for (const interval of execution.intervals) {
        if (interval.end !== undefined) continue
        starts[execution.memberId] = starts[execution.memberId] === undefined
          ? interval.start : Math.min(starts[execution.memberId], interval.start)
      }
    }
    return starts
  }

  private semanticSignature(metrics: TeamProjectMetrics): string {
    return JSON.stringify({
      summary: { ...metrics.summary, updatedAt: 0, lastConfirmedAt: undefined },
      rounds: metrics.rounds.map(round => ({ ...round, members: undefined, executions: undefined })),
      executions: metrics.executions.map(execution => ({ ...execution, lastConfirmedAt: undefined })),
      eventEpochs: metrics.eventEpochs,
      sourceMissingSessions: metrics.sourceMissingSessions
    })
  }

  private touch(project: TeamProject, options: { activityAt?: number; confirmedAt?: number } = {}): TeamProjectMetrics | undefined {
    if (this.isDeleted(project.id)) return undefined
    const current = this.metrics.get(project.id)
    if (!current) return undefined
    const confirmedAt = options.confirmedAt ?? this.now()
    for (const execution of current.executions) {
      if (execution.intervals.some(interval => interval.end === undefined)) execution.lastConfirmedAt = confirmedAt
    }
    const activeMemberStarts = this.activeStarts(current)
    const lastActivityAt = Math.max(current.lastActivityAt || 0, options.activityAt || 0)
    const next = recomputeTeamProjectMetrics({
      project,
      rounds: current.rounds,
      executions: current.executions,
      activeMemberStarts,
      now: confirmedAt,
      updatedAt: confirmedAt,
      lastActivityAt,
      lastConfirmedAt: confirmedAt,
      eventEpochs: current.eventEpochs,
      sourceMissingSessions: current.sourceMissingSessions,
      backfilled: current.backfilled
    })
    if (this.semanticSignature(current) === this.semanticSignature(next)) return current
    this.rememberProject(project)
    this.metrics.set(project.id, next)
    this.scheduleWrite(project.id)
    this.emit('changed', { projectId: project.id, summary: next.summary })
    return next
  }

  private roundForProject(metrics: TeamProjectMetrics, project: TeamProject): TeamProjectMetrics['rounds'][number] | undefined {
    return metrics.rounds.at(-1)
  }

  private ensureRound(metrics: TeamProjectMetrics, project: TeamProject, at: number): TeamProjectMetrics['rounds'][number] {
    const current = this.roundForProject(metrics, project)
    if (current && current.endedAt === undefined) return current
    const previous = metrics.rounds.at(-1)
    if (previous && previous.endedAt === undefined) {
      previous.endedAt = at
      previous.status = previous.status === 'running' ? 'completed' : previous.status
    }
    const round: TeamRoundSeed = {
      roundIndex: (metrics.rounds.at(-1)?.roundIndex || 0) + 1,
      runId: project.runId,
      promptPreview: promptPreview(project.goal),
      startedAt: at,
      status: 'running',
      waitingUserMs: 0
    }
    metrics.rounds.push(round as TeamProjectMetrics['rounds'][number])
    return metrics.rounds.at(-1)!
  }

  private startRound(metrics: TeamProjectMetrics, project: TeamProject, event: UAEvent): void {
    const preview = promptPreview(event.payload?.displayText || event.payload?.text || project.goal)
    const previous = metrics.rounds.at(-1)
    if (previous && previous.startedAt === event.ts && previous.promptPreview === preview) return
    const waitingStart = this.waitingSince.get(project.id)
    if (previous && waitingStart !== undefined) {
      previous.waitingUserMs = (previous.waitingUserMs || 0) + Math.max(0, event.ts - waitingStart)
      this.waitingSince.delete(project.id)
    }
    if (previous && previous.endedAt === undefined) {
      previous.endedAt = event.ts
      previous.status = previous.status === 'running' ? 'completed' : previous.status
    }
    const round: TeamRoundSeed = {
      roundIndex: (previous?.roundIndex || 0) + 1,
      runId: project.runId,
      promptPreview: preview,
      startedAt: event.ts,
      status: 'running',
      waitingUserMs: 0
    }
    metrics.rounds.push(round as TeamProjectMetrics['rounds'][number])
    metrics.lastActivityAt = Math.max(metrics.lastActivityAt || 0, event.ts)
  }

  private executionForTurn(metrics: TeamProjectMetrics, sessionId: string, turnId?: string, eventEpoch?: number): TeamExecutionMetrics | undefined {
    if (turnId) {
      return metrics.executions.findLast(execution => execution.sessionId === sessionId && execution.turnId === turnId &&
        (eventEpoch === undefined || (execution.eventEpoch || 0) === eventEpoch))
    }
    const open = metrics.executions.filter(execution => execution.sessionId === sessionId && execution.endedAt === undefined &&
      (eventEpoch === undefined || (execution.eventEpoch || 0) === eventEpoch))
    return open.length === 1 ? open[0] : undefined
  }

  private beginTurn(
    metrics: TeamProjectMetrics,
    project: TeamProject,
    event: UAEvent,
    context: TeamMetricsEventContext
  ): TeamExecutionMetrics {
    const round = this.ensureRound(metrics, project, event.ts)
    const eventEpoch = context.eventEpoch ?? this.epochFor(metrics, event.sessionId)
    const turnId = context.turnId || (typeof event.payload?.turnId === 'string' ? event.payload.turnId : undefined)
    const assignment = context.assignmentId && context.attempt
      ? project.assignments.find(item => item.id === context.assignmentId && item.attempt === context.attempt)
      : undefined
    const duplicate = turnId && metrics.executions.find(execution =>
      execution.sessionId === event.sessionId && execution.turnId === turnId && (execution.eventEpoch || 0) === eventEpoch
    )
    if (duplicate) return duplicate
    if (context.leader) {
      for (const execution of metrics.executions) {
        if (execution.kind === 'leader_turn' && execution.sessionId === event.sessionId && execution.endedAt === undefined &&
            (execution.eventEpoch || 0) === eventEpoch) {
          closeOpenIntervals(execution, event.ts)
          execution.endedAt = event.ts
          execution.status = 'interrupted'
        }
      }
    }
    const id = context.leader
      ? `leader:${event.sessionId}:${eventEpoch}:${turnId || event.seq}`
      : assignment ? executionKey(assignment.id, assignment.attempt)
        : turnId ? `member:${event.sessionId}:${eventEpoch}:${turnId}` : `member:${event.sessionId}:${eventEpoch}:${event.seq}`
    const existing = metrics.executions.find(execution => execution.id === id)
    if (existing) {
      existing.turnId ||= turnId
      existing.status = 'running'
      openInterval(existing, event.ts)
      return existing
    }
    const execution = emptyExecution({
      id,
      roundIndex: round.roundIndex,
      runId: round.runId,
      memberId: context.memberId,
      sessionId: event.sessionId,
      kind: context.leader ? 'leader_turn' : 'assignment',
      startedAt: assignment?.startedAt || event.ts,
      status: 'running',
      ...(assignment?.title ? { title: assignment.title } : {}),
      ...(assignment ? { assignmentId: assignment.id, attempt: assignment.attempt } : {}),
      ...(turnId ? { turnId } : {}),
      ...(context.startSeq !== undefined ? { startSeq: context.startSeq } : {}),
      eventEpoch,
      ...(context.modelId || assignment ? { modelId: context.modelId || project.team.members.find(member => member.id === context.memberId)?.role.model } : {}),
      agentId: context.agentId
    })
    openInterval(execution, event.ts)
    metrics.executions.push(execution)
    return execution
  }

  private finishTurn(
    metrics: TeamProjectMetrics,
    project: TeamProject,
    event: UAEvent,
    context: TeamMetricsEventContext
  ): void {
    const round = this.ensureRound(metrics, project, event.ts)
    const eventEpoch = context.eventEpoch ?? this.epochFor(metrics, event.sessionId)
    const turnId = context.turnId || (typeof event.payload?.turnId === 'string' ? event.payload.turnId : undefined)
    let execution = context.assignmentId && context.attempt
      ? metrics.executions.find(item => item.assignmentId === context.assignmentId && item.attempt === context.attempt)
      : undefined
    execution ||= this.executionForTurn(metrics, event.sessionId, turnId, eventEpoch)
    if (!execution) {
      execution = emptyExecution({
        id: `${context.leader ? 'leader' : 'member'}:${event.sessionId}:${eventEpoch}:${turnId || event.seq}`,
        roundIndex: round.roundIndex,
        runId: round.runId,
        memberId: context.memberId,
        sessionId: event.sessionId,
        kind: context.leader ? 'leader_turn' : 'assignment',
        startedAt: event.ts,
        status: statusForEvent(event.state),
        ...(turnId ? { turnId } : {}),
        ...(context.startSeq !== undefined ? { startSeq: context.startSeq } : {}),
        eventEpoch,
        ...(context.modelId ? { modelId: context.modelId } : {}),
        agentId: context.agentId
      })
      metrics.executions.push(execution)
    }
    closeOpenIntervals(execution, event.ts)
    execution.endedAt = event.ts
    execution.turnId ||= turnId
    execution.status = statusForEvent(event.state)
  }

  private sampleCost(
    usage: TurnUsage,
    agentId: string,
    modelId: string | undefined,
    at: number,
    payloadCost: unknown,
    usageCostExplicit: boolean,
    payloadCostExplicit: boolean
  ): { costUsd: number | null; costUnknown: boolean; costSource: 'adapter' | 'estimated' | 'unknown' } {
    if (usageCostExplicit) {
      if (usage.cost === null) return { costUsd: null, costUnknown: true, costSource: 'unknown' }
      if (typeof usage.cost === 'number' && Number.isFinite(usage.cost) && usage.cost >= 0) {
        return { costUsd: usage.cost, costUnknown: false, costSource: 'adapter' }
      }
      return { costUsd: null, costUnknown: true, costSource: 'unknown' }
    }
    if (payloadCostExplicit) {
      if (payloadCost === null) return { costUsd: null, costUnknown: true, costSource: 'unknown' }
      if (typeof payloadCost === 'number' && Number.isFinite(payloadCost) && payloadCost >= 0) {
        return { costUsd: payloadCost, costUnknown: false, costSource: 'adapter' }
      }
      return { costUsd: null, costUnknown: true, costSource: 'unknown' }
    }
    if (usage.usageIsIncomplete || usage.tokensAvailable === false) return { costUsd: null, costUnknown: true, costSource: 'unknown' }
    const pricing = this.pricingFile || (this.pricingFile = loadPricing())
    const cost = computeCost({
      inputTokens: nonNegative(usage.inputTokens),
      outputTokens: nonNegative(usage.outputTokens),
      cachedInputTokens: nonNegative(usage.cachedInputTokens)
    }, modelId, pricing, { at })
    if (cost !== null) {
      return { costUsd: cost, costUnknown: false, costSource: 'estimated' }
    }
    const deepseek = agentId === 'deepseek' || /deepseek/i.test(modelId || '')
    if (deepseek) {
      const dsCost = deepseekCost({
        uncachedInputTokens: Math.max(0, nonNegative(usage.inputTokens) - nonNegative(usage.cachedInputTokens) - nonNegative(usage.cacheCreationInputTokens)),
        cacheReadTokens: nonNegative(usage.cachedInputTokens),
        cacheWriteTokens: nonNegative(usage.cacheCreationInputTokens),
        outputTokens: nonNegative(usage.outputTokens)
      }, modelId, at)
      if (dsCost !== null) {
        return { costUsd: dsCost, costUnknown: false, costSource: 'estimated' }
      }
    }
    return { costUsd: null, costUnknown: true, costSource: 'unknown' }
  }

  private usageExecution(
    metrics: TeamProjectMetrics,
    project: TeamProject,
    event: UAEvent,
    context: TeamMetricsEventContext
  ): TeamExecutionMetrics {
    const assignmentId = context.assignmentId || (typeof event.payload?.assignmentId === 'string' ? event.payload.assignmentId : undefined)
    const attempt = context.attempt || (Number.isInteger(event.payload?.attempt) ? Number(event.payload.attempt) : undefined)
    if (assignmentId && attempt) {
      const exact = metrics.executions.find(execution => execution.assignmentId === assignmentId && execution.attempt === attempt)
      if (exact) return exact
    }
    const turnId = context.turnId || (typeof event.payload?.turnId === 'string' ? event.payload.turnId : undefined)
    const eventEpoch = context.eventEpoch ?? this.epochFor(metrics, event.sessionId)
    const byTurn = this.executionForTurn(metrics, event.sessionId, turnId, eventEpoch)
    if (byTurn) return byTurn
    const round = this.ensureRound(metrics, project, event.ts)
    const assignment = assignmentId && attempt
      ? project.assignments.find(item => item.id === assignmentId && item.attempt === attempt)
      : undefined
    const execution = emptyExecution({
      id: `${context.leader ? 'leader-usage' : 'member-usage'}:${event.sessionId}:${eventEpoch}:${turnId || event.seq}`,
      roundIndex: round.roundIndex,
      runId: round.runId,
      memberId: context.memberId,
      sessionId: event.sessionId,
      kind: context.leader ? 'leader_turn' : 'assignment',
      startedAt: event.ts,
      status: 'running',
      ...(assignment?.title ? { title: assignment.title } : {}),
      ...(assignment ? { assignmentId: assignment.id, attempt: assignment.attempt } : {}),
      ...(turnId ? { turnId } : {}),
      ...(context.startSeq !== undefined ? { startSeq: context.startSeq } : {}),
      eventEpoch,
      ...(context.modelId ? { modelId: context.modelId } : {}),
      agentId: context.agentId
    })
    metrics.executions.push(execution)
    return execution
  }

  private ingestUsage(
    metrics: TeamProjectMetrics,
    project: TeamProject,
    event: UAEvent,
    context: TeamMetricsEventContext
  ): void {
    const raw = event.payload?.usage
    if (!raw || typeof raw !== 'object') return
    const usage = raw as TurnUsage
    const execution = this.usageExecution(metrics, project, event, context)
    const modelId = typeof usage.modelId === 'string' && usage.modelId ? usage.modelId : context.modelId
    const inputTokens = nonNegative(usage.inputTokens)
    const outputTokens = nonNegative(usage.outputTokens)
    const cachedInputTokens = Math.min(inputTokens, nonNegative(usage.cachedInputTokens))
    const cost = this.sampleCost(
      usage,
      context.agentId,
      modelId,
      event.ts,
      event.payload?.cost,
      Object.prototype.hasOwnProperty.call(usage, 'cost'),
      Object.prototype.hasOwnProperty.call(event.payload || {}, 'cost')
    )
    const eventEpoch = context.eventEpoch ?? this.epochFor(metrics, event.sessionId)
    const sample: TeamUsageSample = {
      sampleKey: typeof event.payload?.id === 'string' && event.payload.id ? event.payload.id : `${execution.id}:epoch:${eventEpoch}:seq:${event.seq}`,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      ...(usage.cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens: nonNegative(usage.cacheCreationInputTokens) } : {}),
      ...(usage.reasoningTokens !== undefined ? { reasoningTokens: nonNegative(usage.reasoningTokens) } : {}),
      totalTokens: nonNegative(usage.totalTokens) || inputTokens + outputTokens,
      ...(modelId ? { modelId } : {}),
      costUsd: cost.costUsd,
      costUnknown: cost.costUnknown,
      costSource: cost.costSource,
      ...(usage.credits !== undefined ? { credits: nonNegative(usage.credits) } : {}),
      tokensAvailable: usage.tokensAvailable !== false,
      ...(usage.usageIsIncomplete ? { incomplete: true } : {}),
      eventEpoch,
      ts: event.ts
    }
    execution.usageSamples[sample.sampleKey] = sample
    if (modelId) {
      // The label always describes the id it is stored next to: a switch to a
      // plain model id must not keep the previous route's label.
      execution.modelId = modelId
      const label = modelLabelFor(modelId)
      if (label) execution.modelLabel = label
      else delete execution.modelLabel
    }
    execution.agentId = context.agentId || execution.agentId
    metrics.lastActivityAt = Math.max(metrics.lastActivityAt || 0, event.ts)
  }

  private ingestIncompleteUsage(
    metrics: TeamProjectMetrics,
    project: TeamProject,
    event: UAEvent,
    context: TeamMetricsEventContext
  ): void {
    const raw = event.payload?.nativeUsage || event.payload?.usage
    const usage = raw && typeof raw === 'object' ? raw as TurnUsage : undefined
    const execution = this.usageExecution(metrics, project, event, context)
    const eventEpoch = context.eventEpoch ?? this.epochFor(metrics, event.sessionId)
    const inputTokens = nonNegative(usage?.inputTokens)
    const outputTokens = nonNegative(usage?.outputTokens)
    const cachedInputTokens = Math.min(inputTokens, nonNegative(usage?.cachedInputTokens))
    const sampleKey = `incomplete:${eventEpoch}:${event.sessionId}:${event.seq}`
    const modelId = typeof usage?.modelId === 'string' && usage.modelId ? usage.modelId : context.modelId
    execution.usageSamples[sampleKey] = {
      sampleKey,
      inputTokens,
      outputTokens,
      cachedInputTokens,
      ...(usage?.cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens: nonNegative(usage.cacheCreationInputTokens) } : {}),
      ...(usage?.reasoningTokens !== undefined ? { reasoningTokens: nonNegative(usage.reasoningTokens) } : {}),
      totalTokens: nonNegative(usage?.totalTokens) || inputTokens + outputTokens,
      ...(modelId ? { modelId } : {}),
      costUsd: null,
      costUnknown: true,
      costSource: 'unknown',
      tokensAvailable: usage?.tokensAvailable !== false,
      incomplete: true,
      eventEpoch,
      ts: event.ts
    }
    metrics.lastActivityAt = Math.max(metrics.lastActivityAt || 0, event.ts)
  }

  ingestEvent(project: TeamProject, event: UAEvent, context: TeamMetricsEventContext): Promise<void> {
    if (!isTeamMetricsEvent(event)) return Promise.resolve()
    this.rememberProject(project)
    return this.enqueue(project, metrics => {
      const seenKey = this.eventKey(metrics, event)
      const seen = this.seenEvents.get(project.id) || new Set<string>()
      if (seen.has(seenKey)) return
      seen.add(seenKey)
      if (seen.size > 5000) seen.delete(seen.values().next().value!)
      this.seenEvents.set(project.id, seen)
      const effectiveContext = { ...context, eventEpoch: this.epochFor(metrics, event.sessionId) }
      metrics.lastActivityAt = Math.max(metrics.lastActivityAt || 0, event.ts)
      if (context.leader && isTaskTurnInput(event)) this.startRound(metrics, project, event)
      if (event.type === 'system_notice' && event.payload?.kind === 'usage') {
        this.ingestUsage(metrics, project, event, effectiveContext)
        return
      }
      if (event.type === 'system_notice' && event.payload?.kind === 'warning' && isTeamMetricsEvent(event)) {
        this.ingestIncompleteUsage(metrics, project, event, effectiveContext)
        return
      }
      if (event.type === 'turn_started') {
        this.beginTurn(metrics, project, event, effectiveContext)
        return
      }
      if (event.type === 'turn_completed') {
        this.finishTurn(metrics, project, event, effectiveContext)
        return
      }
      if (event.type === 'error') {
        const execution = effectiveContext.assignmentId && effectiveContext.attempt
          ? metrics.executions.find(item => item.assignmentId === effectiveContext.assignmentId && item.attempt === effectiveContext.attempt)
          : this.executionForTurn(metrics, event.sessionId, effectiveContext.turnId, effectiveContext.eventEpoch)
        if (execution) execution.status = 'failed'
      }
    })
  }

  startAssignment(project: TeamProject, assignment: TeamAssignment): Promise<void> {
    return this.enqueue(project, metrics => {
      const round = this.ensureRound(metrics, project, assignment.dispatchedAt || this.now())
      const id = executionKey(assignment.id, assignment.attempt)
      if (metrics.executions.some(execution => execution.id === id)) return
      const member = project.team.members.find(item => item.id === assignment.memberId)
      metrics.executions.push(emptyExecution({
        id,
        roundIndex: round.roundIndex,
        runId: assignment.runId,
        memberId: assignment.memberId,
        sessionId: project.memberSessions[assignment.memberId],
        kind: 'assignment',
        startedAt: assignment.startedAt || assignment.dispatchedAt || assignment.createdAt,
        status: statusForAssignment(assignment.status),
        title: assignment.title,
        assignmentId: assignment.id,
        attempt: assignment.attempt,
        ...(assignment.startSeq !== undefined ? { startSeq: assignment.startSeq } : {}),
        eventEpoch: this.epochFor(metrics, project.memberSessions[assignment.memberId]),
        ...(assignment.turnId ? { turnId: assignment.turnId } : {}),
        ...(member?.role.model ? { modelId: member.role.model } : {}),
        ...(member ? { agentId: member.role.agentId } : {})
      }))
      metrics.lastActivityAt = Math.max(metrics.lastActivityAt || 0, assignment.dispatchedAt || assignment.createdAt)
    })
  }

  private syncStatuses(
    metrics: TeamProjectMetrics,
    project: TeamProject,
    sessions: Session[],
    runtime: Record<string, TeamMetricsRuntimeContext> = {}
  ): void {
    const now = this.now()
    const sessionById = new Map(sessions.map(session => [session.id, session]))
    for (const assignment of project.assignments) {
      const execution = metrics.executions.find(item => item.assignmentId === assignment.id && item.attempt === assignment.attempt)
      if (!execution) continue
      execution.status = statusForAssignment(assignment.status)
      if (assignment.endedAt) {
        execution.endedAt ||= assignment.endedAt
        closeOpenIntervals(execution, execution.lastConfirmedAt || assignment.endedAt)
      }
    }
    const latestOpenLeader = new Map<string, TeamExecutionMetrics>()
    for (const execution of metrics.executions) {
      if (execution.kind === 'leader_turn' && execution.endedAt === undefined) latestOpenLeader.set(execution.sessionId, execution)
    }
    for (const execution of metrics.executions) {
      const session = sessionById.get(execution.sessionId)
      const exact = runtime[execution.sessionId]
      const confirmedAt = exact?.confirmedAt ?? now
      const runningAssignments = project.assignments.filter(assignment =>
        assignment.memberId === execution.memberId && assignment.runId === project.runId && assignment.status === 'running' && !assignment.endedAt
      )
      const exactAssignment = exact?.assignmentId && exact.attempt
        ? execution.assignmentId === exact.assignmentId && execution.attempt === exact.attempt
        : runningAssignments.length === 1 && execution.assignmentId === runningAssignments[0].id && execution.attempt === runningAssignments[0].attempt
      const exactTurn = exact?.turnId ? execution.turnId === exact.turnId : true
      const running = execution.endedAt === undefined && session?.status === 'running' &&
        (execution.kind === 'leader_turn' ? exactTurn && latestOpenLeader.get(execution.sessionId) === execution : exactAssignment && execution.status === 'running')
      if (running) {
        openInterval(execution, confirmedAt)
        execution.lastConfirmedAt = confirmedAt
      } else closeOpenIntervals(execution, confirmedAt)
    }
    const waiting = project.status === 'waiting_user' || sessions.some(session => session.status === 'awaiting-approval')
    const waitingStart = this.waitingSince.get(project.id)
    const confirmedAt = sessions.reduce((latest, session) => Math.max(latest, runtime[session.id]?.confirmedAt || 0), 0) || now
    if (waiting && waitingStart === undefined) this.waitingSince.set(project.id, confirmedAt)
    else if (!waiting && waitingStart !== undefined) {
      const round = this.roundForProject(metrics, project)
      if (round) round.waitingUserMs = (round.waitingUserMs || 0) + Math.max(0, confirmedAt - waitingStart)
      this.waitingSince.delete(project.id)
    }
    const round = this.roundForProject(metrics, project)
    if (round) {
      round.status = project.status
      if (['completed', 'failed', 'interrupted'].includes(project.status) && metrics.executions.every(execution => execution.endedAt !== undefined)) {
        round.endedAt ||= project.updatedAt || confirmedAt
      }
    }
  }

  syncRuntime(
    project: TeamProject,
    sessions?: Session[],
    runtime?: Record<string, TeamMetricsRuntimeContext>
  ): Promise<void> {
    if (this.isDeleted(project.id)) return Promise.resolve()
    const terminal = ['completed', 'failed', 'interrupted'].includes(project.status) || !!project.archivedAt
    if (!this.metrics.has(project.id) && terminal) return Promise.resolve()
    const currentSessions = sessions || Object.values(project.memberSessions)
      .map(sessionId => this.orchestrator.getSessionById(sessionId))
      .filter((session): session is Session => !!session)
    return this.enqueue(project, metrics => this.syncStatuses(metrics, project, currentSessions, runtime))
  }

  afterRewind(project: TeamProject, sessionId = project.memberSessions[project.team.leaderMemberId]): Promise<void> {
    return this.enqueue(project, metrics => {
      const now = this.now()
      metrics.eventEpochs = { ...(metrics.eventEpochs || {}), [sessionId]: this.epochFor(metrics, sessionId) + 1 }
      const round = metrics.rounds.at(-1)
      const waitingStart = this.waitingSince.get(project.id)
      if (round && waitingStart !== undefined) {
        round.waitingUserMs = (round.waitingUserMs || 0) + Math.max(0, now - waitingStart)
        this.waitingSince.delete(project.id)
      }
      if (round) {
        round.endedAt ||= now
        round.status = 'interrupted'
      }
      for (const execution of metrics.executions) {
        if (execution.endedAt !== undefined) continue
        const confirmedAt = Math.max(execution.startedAt, Math.min(now, execution.lastConfirmedAt || now))
        closeOpenIntervals(execution, confirmedAt)
        execution.endedAt = confirmedAt
        execution.status = 'interrupted'
      }
    })
  }

  recover(project: TeamProject): Promise<void> {
    if (this.isDeleted(project.id)) return Promise.resolve()
    return this.enqueue(project, metrics => {
      const fallback = metrics.lastConfirmedAt || project.updatedAt || project.createdAt
      for (const execution of metrics.executions) {
        for (const interval of execution.intervals) {
          if (interval.end !== undefined) continue
          const confirmedAt = Math.max(interval.start, Math.min(fallback, execution.lastConfirmedAt || fallback))
          interval.end = confirmedAt
          execution.endedAt ||= confirmedAt
          execution.lastConfirmedAt = confirmedAt
          execution.status = 'interrupted'
        }
      }
      const round = metrics.rounds.at(-1)
      if (round && round.endedAt === undefined) {
        round.endedAt = fallback
        round.status = 'interrupted'
      }
      metrics.lastConfirmedAt = fallback
      const recomputed = recomputeTeamProjectMetrics({
        project,
        rounds: metrics.rounds,
        executions: metrics.executions,
        now: fallback,
        updatedAt: fallback,
        lastActivityAt: metrics.lastActivityAt,
        lastConfirmedAt: fallback,
        eventEpochs: metrics.eventEpochs,
        sourceMissingSessions: metrics.sourceMissingSessions,
        backfilled: metrics.backfilled
      })
      this.metrics.set(project.id, recomputed)
      this.scheduleWrite(project.id)
      this.emit('changed', { projectId: project.id, summary: recomputed.summary })
    }, { touch: false })
  }

  private mergeExecution(existing: TeamExecutionMetrics, rebuilt: TeamExecutionMetrics): TeamExecutionMetrics {
    const intervals = [...existing.intervals, ...rebuilt.intervals]
    const intervalMap = new Map<string, TeamExecutionMetrics['intervals'][number]>()
    for (const interval of intervals) {
      const key = `${interval.start}`
      const prior = intervalMap.get(key)
      if (!prior) intervalMap.set(key, { ...interval })
      else if (prior.end === undefined) continue
      else if (interval.end === undefined || interval.end > prior.end) prior.end = interval.end
    }
    const usageSamples = { ...rebuilt.usageSamples }
    for (const [key, sample] of Object.entries(existing.usageSamples || {})) {
      const candidate = usageSamples[key]
      const score = (value: TeamUsageSample): number =>
        (!value.incomplete && !value.costUnknown && typeof value.costUsd === 'number' && value.costUsd >= 0 ? 4 : 0) +
        (value.inputTokens + value.outputTokens + value.cachedInputTokens > 0 ? 2 : 0) +
        (value.tokensAvailable !== false ? 1 : 0)
      if (!candidate || score(sample) >= score(candidate)) usageSamples[key] = sample
    }
    return {
      ...rebuilt,
      ...existing,
      intervals: [...intervalMap.values()].sort((a, b) => a.start - b.start || (a.end || Number.MAX_SAFE_INTEGER) - (b.end || Number.MAX_SAFE_INTEGER)),
      usageSamples,
      endedAt: existing.endedAt ?? rebuilt.endedAt,
      lastConfirmedAt: Math.max(existing.lastConfirmedAt || 0, rebuilt.lastConfirmedAt || 0) || undefined,
      status: existing.status === 'queued' || existing.endedAt === undefined && rebuilt.endedAt !== undefined
        ? rebuilt.status
        : existing.endedAt === undefined || ['running', 'waiting'].includes(existing.status) ? existing.status : rebuilt.status,
      startSeq: existing.startSeq ?? rebuilt.startSeq,
      eventEpoch: existing.eventEpoch ?? rebuilt.eventEpoch
    }
  }

  private mergeMetrics(project: TeamProject, existing: TeamProjectMetrics | undefined, rebuilt: TeamProjectMetrics): TeamProjectMetrics {
    if (!existing) return rebuilt
    const roundMap = new Map(existing.rounds.map(round => [round.roundIndex, round]))
    for (const round of rebuilt.rounds) if (!roundMap.has(round.roundIndex)) roundMap.set(round.roundIndex, round)
    const executionKeyOf = (execution: TeamExecutionMetrics): string => execution.assignmentId
      ? `assignment:${execution.assignmentId}:${execution.attempt || 1}`
      : `turn:${execution.roundIndex}:${execution.sessionId}:${execution.turnId || execution.startedAt}`
    const executionMap = new Map(rebuilt.executions.map(execution => [executionKeyOf(execution), execution]))
    for (const execution of existing.executions) {
      const key = executionKeyOf(execution)
      const candidate = executionMap.get(key)
      executionMap.set(key, candidate ? this.mergeExecution(execution, candidate) : execution)
    }
    const sourceMissingSessions = [...new Set([...(existing.sourceMissingSessions || []), ...(rebuilt.sourceMissingSessions || [])])].sort()
    const merged = recomputeTeamProjectMetrics({
      project,
      rounds: [...roundMap.values()],
      executions: [...executionMap.values()],
      now: this.now(),
      updatedAt: this.now(),
      lastActivityAt: Math.max(existing.lastActivityAt || 0, rebuilt.lastActivityAt || 0),
      lastConfirmedAt: Math.max(existing.lastConfirmedAt || 0, rebuilt.lastConfirmedAt || 0) || undefined,
      eventEpochs: { ...(rebuilt.eventEpochs || {}), ...(existing.eventEpochs || {}) },
      sourceMissingSessions,
      backfilled: existing.backfilled || rebuilt.backfilled
    })
    return this.semanticSignature(existing) === this.semanticSignature(merged) ? existing : merged
  }

  async getProjectMetrics(project: TeamProject, options: GetProjectMetricsOptions = {}): Promise<TeamProjectMetrics> {
    if (this.isDeleted(project.id)) throw new Error('team_project_deleted')
    this.rememberProject(project)
    if (options.forceRefresh) {
      await this.enqueue(project, async current => {
        const rebuilt = await this.rebuild(project)
        if (this.isDeleted(project.id)) return
        const merged = this.mergeMetrics(project, current, rebuilt)
        if (merged === current) return
        this.metrics.set(project.id, merged)
        this.scheduleWrite(project.id)
        this.emit('changed', { projectId: project.id, summary: merged.summary })
      }, { touch: false })
    } else {
      await this.ensureLoaded(project, true)
    }
    const metrics = this.metrics.get(project.id)
    if (!metrics) throw new Error('team_project_deleted')
    return cloneMetrics(metrics)
  }

  async getOverview(projects: readonly TeamProject[], options: GetMetricsOverviewOptions = {}): Promise<TeamMetricsOverview> {
    const now = this.now()
    const range = options.range || 'all'
    const since = rangeStart(range, now)
    const selected = projects.filter(project => !options.teamId || project.teamId === options.teamId)
    const pricing = this.pricingFile || (this.pricingFile = loadPricing())
    const hasNewlyPricedModel = (summary?: TeamMetricsSummary): boolean =>
      !!summary?.unpricedModels?.some(model => priceFor(model, pricing) !== null)
    const rows: TeamMetricsOverviewProject[] = []
    let cursor = 0
    const workers = Array.from({ length: Math.min(this.eventConcurrency, Math.max(1, selected.length)) }, async () => {
      while (cursor < selected.length) {
        const project = selected[cursor++]
        try {
          let metrics = options.forceRefresh
            ? await this.getProjectMetrics(project, { forceRefresh: true })
            : this.metrics.get(project.id)
          let summary = metrics?.summary || project.metricsSummary
          const lastActivityAt = metrics?.lastActivityAt || summary?.lastActivityAt || 0
          if (since !== undefined && lastActivityAt > 0 && lastActivityAt < since) continue
          if ((since !== undefined || hasNewlyPricedModel(summary)) && !metrics) {
            metrics = await this.ensureLoaded(project, true)
            summary = metrics?.summary
          }
          if (!summary) {
            metrics = metrics || await this.ensureLoaded(project, true)
            summary = metrics?.summary
          }
          if (!summary) continue
          if (since !== undefined && metrics) {
            metrics = windowTeamMetrics(metrics, since, now)
            summary = metrics.summary
            if (!metrics.rounds.length && !metrics.executions.length) continue
          }
          rows.push({
            projectId: project.id,
            projectName: project.name,
            teamId: project.teamId,
            teamName: project.team.name,
            status: project.status,
            leaderSessionId: project.memberSessions[project.team.leaderMemberId],
            roundCount: summary.roundCount,
            executionCount: summary.executionCount,
            assignmentCount: summary.assignmentCount,
            activeMemberCount: summary.activeMemberCount,
            wallActiveMs: summary.wallActiveMs,
            memberTotalMs: summary.memberTotalMs,
            waitingUserMs: summary.waitingUserMs,
            parallelism: summary.parallelism,
            inputTokens: summary.inputTokens,
            outputTokens: summary.outputTokens,
            cachedInputTokens: summary.cachedInputTokens,
            cacheCreationInputTokens: summary.cacheCreationInputTokens,
            reasoningTokens: summary.reasoningTokens,
            totalTokens: summary.totalTokens,
            costUsd: summary.costUsd,
            costStatus: summary.costStatus,
            unpricedModels: summary.unpricedModels,
            credits: summary.credits,
            tokensUnavailableCount: summary.tokensUnavailableCount,
            missingUsageCount: summary.missingUsageCount,
            incompleteUsageCount: summary.incompleteUsageCount,
            updatedAt: summary.updatedAt,
            lastActivityAt: summary.lastActivityAt || lastActivityAt || project.createdAt
          })
        } catch (error) {
          this.emit('errorNotice', `无法读取团队项目 ${project.name} 的观测数据：${String(error)}`)
        }
      }
    })
    await Promise.all(workers)
    rows.sort((a, b) => b.lastActivityAt - a.lastActivityAt || b.updatedAt - a.updatedAt)
    const costStatuses: TeamCostStatus[] = rows.map(row => row.costStatus)
    const inputTokens = rows.reduce((sum, row) => sum + row.inputTokens, 0)
    const cachedInputTokens = rows.reduce((sum, row) => sum + row.cachedInputTokens, 0)
    const memberTotalMs = rows.reduce((sum, row) => sum + row.memberTotalMs, 0)
    const wallActiveMs = rows.reduce((sum, row) => sum + row.wallActiveMs, 0)
    const unpricedModels = [...new Set(rows.flatMap(row => row.unpricedModels))].sort()
    return {
      range,
      ...(options.teamId ? { teamId: options.teamId } : {}),
      generatedAt: now,
      summary: {
        projectCount: rows.length,
        teamCount: new Set(rows.map(row => row.teamId)).size,
        roundCount: rows.reduce((sum, row) => sum + row.roundCount, 0),
        executionCount: rows.reduce((sum, row) => sum + row.executionCount, 0),
        assignmentCount: rows.reduce((sum, row) => sum + row.assignmentCount, 0),
        activeMemberCount: rows.reduce((sum, row) => sum + row.activeMemberCount, 0),
        wallActiveMs,
        memberTotalMs,
        waitingUserMs: rows.reduce((sum, row) => sum + row.waitingUserMs, 0),
        parallelism: wallActiveMs > 0 ? memberTotalMs / wallActiveMs : 0,
        inputTokens,
        outputTokens: rows.reduce((sum, row) => sum + row.outputTokens, 0),
        cachedInputTokens,
        cacheCreationInputTokens: rows.reduce((sum, row) => sum + row.cacheCreationInputTokens, 0),
        reasoningTokens: rows.reduce((sum, row) => sum + row.reasoningTokens, 0),
        totalTokens: rows.reduce((sum, row) => sum + row.totalTokens, 0),
        costUsd: rows.reduce((sum, row) => sum + row.costUsd, 0),
        costStatus: combineTeamCostStatus(costStatuses),
        unpricedModels,
        credits: rows.reduce((sum, row) => sum + row.credits, 0),
        tokensUnavailableCount: rows.reduce((sum, row) => sum + row.tokensUnavailableCount, 0),
        missingUsageCount: rows.reduce((sum, row) => sum + row.missingUsageCount, 0),
        incompleteUsageCount: rows.reduce((sum, row) => sum + row.incompleteUsageCount, 0),
        updatedAt: rows.reduce((latest, row) => Math.max(latest, row.updatedAt), 0),
        lastActivityAt: rows.reduce((latest, row) => Math.max(latest, row.lastActivityAt), 0)
      },
      projects: rows
    }
  }

  private async loadEvents(project: TeamProject): Promise<{ events: Map<string, UAEvent[]>; failedSessions: string[] }> {
    const entries = Object.values(project.memberSessions)
    const result = new Map<string, UAEvent[]>()
    const failedSessions: string[] = []
    let cursor = 0
    const workers = Array.from({ length: Math.min(this.eventConcurrency, Math.max(1, entries.length)) }, async () => {
      while (cursor < entries.length) {
        const sessionId = entries[cursor++]
        try { result.set(sessionId, await this.orchestrator.getEvents(sessionId)) }
        catch { failedSessions.push(sessionId) }
      }
    })
    await Promise.all(workers)
    return { events: result, failedSessions }
  }

  private roundSeeds(project: TeamProject, leaderEvents: UAEvent[]): TeamRoundSeed[] {
    const inputs = leaderEvents.filter(isTaskTurnInput).sort((a, b) => a.ts - b.ts || a.seq - b.seq)
    if (!inputs.length) return [{
      roundIndex: 1,
      runId: Math.max(1, project.runId),
      promptPreview: promptPreview(project.goal),
      startedAt: project.createdAt,
      ...(['completed', 'failed', 'interrupted'].includes(project.status) ? { endedAt: project.updatedAt } : {}),
      status: project.status,
      waitingUserMs: 0
    }]
    return inputs.map((event, index) => ({
      roundIndex: index + 1,
      runId: project.runId,
      promptPreview: promptPreview(event.payload?.displayText || event.payload?.text || project.goal),
      startedAt: event.ts,
      ...(inputs[index + 1] ? { endedAt: inputs[index + 1].ts } : ['completed', 'failed', 'interrupted'].includes(project.status) ? { endedAt: project.updatedAt } : {}),
      status: index === inputs.length - 1 ? project.status : 'completed',
      waitingUserMs: 0
    }))
  }

  private buildLeaderExecutions(project: TeamProject, rounds: TeamRoundSeed[], events: UAEvent[]): TeamExecutionMetrics[] {
    const executions: TeamExecutionMetrics[] = []
    const leaderId = project.team.leaderMemberId
    const sessionId = project.memberSessions[leaderId]
    const role = project.team.members.find(member => member.id === leaderId)?.role
    for (const round of rounds) {
      const roundEvents = events.filter(event => event.ts >= round.startedAt && (round.endedAt === undefined || event.ts <= round.endedAt))
      let current: TeamExecutionMetrics | undefined
      for (const event of roundEvents) {
        if (event.type === 'turn_started') {
          if (current && current.endedAt === undefined) {
            closeOpenIntervals(current, event.ts)
            current.endedAt = event.ts
            current.status = 'interrupted'
          }
          const turnId = typeof event.payload?.turnId === 'string' ? event.payload.turnId : undefined
          current = emptyExecution({
            id: `leader:${sessionId}:${round.roundIndex}:${turnId || event.seq}:${event.ts}`,
            roundIndex: round.roundIndex,
            runId: round.runId,
            memberId: leaderId,
            sessionId,
            kind: 'leader_turn',
            startedAt: event.ts,
            lastConfirmedAt: event.ts,
            status: 'running',
            ...(turnId ? { turnId } : {}),
            ...(role?.model ? { modelId: role.model } : {}),
            agentId: role?.agentId || ''
          })
          current.intervals.push({ start: event.ts })
          executions.push(current)
        } else if (event.type === 'turn_completed' && current) {
          closeOpenIntervals(current, event.ts)
          current.endedAt = event.ts
          current.lastConfirmedAt = event.ts
          current.status = statusForEvent(event.state)
          current = undefined
        }
      }
      if (current && current.endedAt === undefined) {
        if (['completed', 'failed', 'interrupted'].includes(project.status)) {
          closeOpenIntervals(current, round.endedAt || project.updatedAt)
          current.endedAt = round.endedAt || project.updatedAt
          current.status = project.status === 'completed' ? 'succeeded' : 'interrupted'
        }
      }
    }
    return executions
  }

  private assignmentAttempts(assignment: TeamAssignment): Array<{
    attempt: number
    title: string
    status: TeamAssignment['status']
    startedAt: number
    endedAt?: number
    activeMs: number
    turnId?: string
    startSeq?: number
  }> {
    const attempts = assignment.history.map(history => ({
      attempt: history.attempt,
      title: history.title || assignment.title,
      status: history.status,
      startedAt: history.dispatchedAt || assignment.createdAt,
      ...(history.endedAt !== undefined ? { endedAt: history.endedAt } : {}),
      activeMs: 0,
      ...(history.turnId ? { turnId: history.turnId } : {}),
      ...(history.startSeq !== undefined ? { startSeq: history.startSeq } : {})
    }))
    if (!attempts.some(item => item.attempt === assignment.attempt)) attempts.push({
      attempt: assignment.attempt,
      title: assignment.title,
      status: assignment.status,
      startedAt: assignment.startedAt || assignment.dispatchedAt || assignment.createdAt,
      ...(assignment.endedAt !== undefined ? { endedAt: assignment.endedAt } : {}),
      activeMs: assignment.activeMs,
      ...(assignment.turnId ? { turnId: assignment.turnId } : {}),
      ...(assignment.startSeq !== undefined ? { startSeq: assignment.startSeq } : {})
    })
    return attempts
  }

  private buildAssignmentExecutions(project: TeamProject, rounds: TeamRoundSeed[], memberEvents: Map<string, UAEvent[]>): TeamExecutionMetrics[] {
    const executions: TeamExecutionMetrics[] = []
    const consumedTurns = new Map<string, Set<string | number>>()
    for (const assignment of project.assignments) {
      const member = project.team.members.find(item => item.id === assignment.memberId)
      if (!member) continue
      const sessionId = project.memberSessions[member.id]
      const events = memberEvents.get(sessionId) || []
      const attempts = this.assignmentAttempts(assignment).sort((a, b) => a.startedAt - b.startedAt || a.attempt - b.attempt)
      for (const attempt of attempts) {
        const consumed = consumedTurns.get(sessionId) || new Set<string | number>()
        const turnStarts = events.filter(event => event.type === 'turn_started').sort((a, b) => a.seq - b.seq)
        let started = attempt.turnId
          ? turnStarts.find(event => event.payload?.turnId === attempt.turnId)
          : undefined
        if (!started && attempt.startSeq !== undefined) {
          started = turnStarts.find(event => event.seq >= attempt.startSeq! && !consumed.has(event.payload?.turnId || event.seq))
        }
        if (!started && !attempt.turnId && attempt.startSeq === undefined) {
          started = turnStarts.find(event => event.ts >= attempt.startedAt && !consumed.has(event.payload?.turnId || event.seq))
        }
        if (started) consumed.add(started.payload?.turnId || started.seq)
        consumedTurns.set(sessionId, consumed)
        const turnKey = started?.payload?.turnId
        const completed = started ? events.find(event => event.type === 'turn_completed' &&
          event.ts >= started!.ts && (!turnKey || event.payload?.turnId === turnKey)) : undefined
        const startedAt = started?.ts || attempt.startedAt
        const endedAt = completed?.ts || attempt.endedAt
        const round = [...rounds].reverse().find(item => item.startedAt <= startedAt) || rounds[0]
        if (!round) continue
        const execution = emptyExecution({
          id: executionKey(assignment.id, attempt.attempt),
          roundIndex: round.roundIndex,
          runId: assignment.runId,
          memberId: assignment.memberId,
          sessionId,
          kind: 'assignment',
          startedAt,
          status: statusForAssignment(attempt.status),
          title: attempt.title,
          assignmentId: assignment.id,
          attempt: attempt.attempt,
          ...(attempt.turnId || completed?.payload?.turnId ? { turnId: attempt.turnId || completed?.payload?.turnId } : {}),
          ...(attempt.startSeq !== undefined ? { startSeq: attempt.startSeq } : {}),
          ...(member.role.model ? { modelId: member.role.model } : {}),
          agentId: member.role.agentId
        })
        if (endedAt !== undefined) {
          const end = Math.max(startedAt, endedAt)
          const activeEnd = attempt.activeMs > 0 ? Math.min(end, startedAt + attempt.activeMs) : end
          if (activeEnd > startedAt) execution.intervals.push({ start: startedAt, end: activeEnd })
          execution.endedAt = end
          execution.lastConfirmedAt = end
        } else if (attempt.activeMs > 0) {
          execution.intervals.push({ start: startedAt, end: startedAt + attempt.activeMs })
        } else if (assignment.attempt === attempt.attempt && ['running', 'blocked', 'cancelling'].includes(assignment.status)) {
          execution.intervals.push({ start: startedAt })
        }
        executions.push(execution)
      }
    }
    return executions
  }

  private attachHistoryUsage(
    project: TeamProject,
    executions: TeamExecutionMetrics[],
    eventsBySession: Map<string, UAEvent[]>,
    leaderId: string,
    rounds: TeamRoundSeed[]
  ): void {
    const memberById = new Map(project.team.members.map(member => [member.id, member]))
    const sessionToMember = new Map(Object.entries(project.memberSessions).map(([memberId, sessionId]) => [sessionId, memberId]))
    for (const [sessionId, events] of eventsBySession) {
      const memberId = sessionToMember.get(sessionId)
      if (!memberId) continue
      const role = memberById.get(memberId)?.role
      for (const event of events) {
        if (event.type !== 'system_notice' || event.payload?.kind !== 'usage' || !event.payload?.usage) continue
        const context: TeamMetricsEventContext = {
          memberId,
          leader: memberId === leaderId,
          agentId: role?.agentId || '',
          ...(role?.model ? { modelId: role.model } : {})
        }
        const assignmentId = typeof event.payload?.assignmentId === 'string' ? event.payload.assignmentId : undefined
        const attempt = Number.isInteger(event.payload?.attempt) ? Number(event.payload.attempt) : undefined
        const turnId = typeof event.payload?.turnId === 'string' ? event.payload.turnId : undefined
        let execution = assignmentId && attempt
          ? executions.find(item => item.sessionId === sessionId && item.assignmentId === assignmentId && item.attempt === attempt)
          : undefined
        execution ||= executions.findLast(item => item.sessionId === sessionId && turnId && item.turnId === turnId)
        if (!execution && !turnId && !assignmentId) {
          const candidates = executions.filter(item => item.sessionId === sessionId && item.startedAt <= event.ts && (item.endedAt === undefined || item.endedAt >= event.ts))
          if (candidates.length === 1) execution = candidates[0]
        }
        if (!execution) {
          const round = [...rounds].reverse().find(item => item.startedAt <= event.ts) || rounds[0]
          if (!round) continue
          const member = memberById.get(memberId)
          execution = emptyExecution({
            id: `unknown-usage:${sessionId}:${event.seq}:${event.ts}`,
            roundIndex: round.roundIndex,
            runId: round.runId,
            memberId,
            sessionId,
            kind: memberId === leaderId ? 'leader_turn' : 'assignment',
            startedAt: event.ts,
            endedAt: event.ts,
            status: 'succeeded',
            ...(turnId ? { turnId } : {}),
            ...(member?.role.model ? { modelId: member.role.model } : {}),
            agentId: role?.agentId || ''
          })
          executions.push(execution)
        }
        const usage = event.payload.usage as TurnUsage
        const modelId = typeof usage.modelId === 'string' && usage.modelId ? usage.modelId : context.modelId
        if (modelId) {
          // History is priced with the model the turn actually used; the label
          // must follow that id instead of the role's preset model.
          execution.modelId = modelId
          const label = modelLabelFor(modelId)
          if (label) execution.modelLabel = label
          else delete execution.modelLabel
        }
        const inputTokens = nonNegative(usage.inputTokens)
        const outputTokens = nonNegative(usage.outputTokens)
        const cachedInputTokens = Math.min(inputTokens, nonNegative(usage.cachedInputTokens))
        const cost = this.sampleCost(
          usage,
          context.agentId,
          modelId,
          event.ts,
          event.payload?.cost,
          Object.prototype.hasOwnProperty.call(usage, 'cost'),
          Object.prototype.hasOwnProperty.call(event.payload || {}, 'cost')
        )
        const sampleKey = typeof event.payload?.id === 'string' && event.payload.id ? event.payload.id : `${execution.id}:seq:${event.seq}:${event.ts}`
        execution.usageSamples[sampleKey] = {
          sampleKey,
          inputTokens,
          outputTokens,
          cachedInputTokens,
          ...(usage.cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens: nonNegative(usage.cacheCreationInputTokens) } : {}),
          ...(usage.reasoningTokens !== undefined ? { reasoningTokens: nonNegative(usage.reasoningTokens) } : {}),
          totalTokens: nonNegative(usage.totalTokens) || inputTokens + outputTokens,
          ...(modelId ? { modelId } : {}),
          costUsd: cost.costUsd,
          costUnknown: cost.costUnknown,
          costSource: cost.costSource,
          ...(usage.credits !== undefined ? { credits: nonNegative(usage.credits) } : {}),
          tokensAvailable: usage.tokensAvailable !== false,
          ...(usage.usageIsIncomplete ? { incomplete: true } : {}),
          ts: event.ts
        }
      }
    }
  }

  private async rebuild(project: TeamProject): Promise<TeamProjectMetrics> {
    const loaded = await this.loadEvents(project)
    const eventsBySession = loaded.events
    const leaderId = project.team.leaderMemberId
    const leaderEvents = eventsBySession.get(project.memberSessions[leaderId]) || []
    const rounds = this.roundSeeds(project, leaderEvents)
    const executions = [
      ...this.buildLeaderExecutions(project, rounds, leaderEvents),
      ...this.buildAssignmentExecutions(project, rounds, eventsBySession)
    ].sort((a, b) => a.startedAt - b.startedAt)
    this.attachHistoryUsage(project, executions, eventsBySession, leaderId, rounds)
    // Old logs may carry `cost: null` from adapters that could not price the
    // model then. Rebuilding uses the same reprice policy as a persisted file,
    // so a backfill, a force refresh and a restart report the same cost.
    this.repriceUnknownSamples(executions)
    const lastEventAt = Math.max(project.createdAt, ...Array.from(eventsBySession.values()).flatMap(events => events.map(event => event.ts)))
    return recomputeTeamProjectMetrics({
      project,
      rounds,
      executions,
      now: this.now(),
      lastActivityAt: lastEventAt,
      lastConfirmedAt: lastEventAt,
      sourceMissingSessions: loaded.failedSessions,
      backfilled: true
    })
  }

  private scheduleWrite(projectId: string): void {
    if (this.isDeleted(projectId)) return
    const version = (this.writeVersions.get(projectId) || 0) + 1
    this.writeVersions.set(projectId, version)
    this.dirtyVersions.set(projectId, version)
    if (this.writeTimers.has(projectId)) return
    const timer = setTimeout(() => {
      this.writeTimers.delete(projectId)
      void this.writeNow(projectId)
    }, WRITE_DELAY_MS)
    timer.unref()
    this.writeTimers.set(projectId, timer)
  }

  private async writeNow(projectId: string): Promise<void> {
    if (this.isDeleted(projectId)) return
    const metrics = this.metrics.get(projectId)
    const version = this.dirtyVersions.get(projectId)
    if (!metrics || version === undefined) return
    const previous = this.writeTails.get(projectId) || Promise.resolve()
    const write = previous.catch(() => {}).then(async () => {
      if (this.isDeleted(projectId)) return
      await mkdir(this.root, { recursive: true })
      if (this.isDeleted(projectId)) return
      await atomicWriteFile(this.file(projectId), JSON.stringify(metrics, null, 2))
      if (this.dirtyVersions.get(projectId) === version) this.dirtyVersions.delete(projectId)
    }).catch(error => { this.emit('errorNotice', `团队观测数据保存失败：${String(error)}`) })
    this.writeTails.set(projectId, write)
    await write
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.queues.values()])
    for (const [projectId, timer] of this.writeTimers) {
      clearTimeout(timer)
      this.writeTimers.delete(projectId)
    }
    await Promise.all([...this.dirtyVersions.keys()].map(projectId => this.writeNow(projectId)))
    await Promise.allSettled([...this.writeTails.values()])
  }

  async deleteProject(projectId: string): Promise<void> {
    if (this.deletedProjects.has(projectId)) return
    this.deletedProjects.add(projectId)
    const timer = this.writeTimers.get(projectId)
    if (timer) clearTimeout(timer)
    this.writeTimers.delete(projectId)
    this.metrics.delete(projectId)
    this.latestProjects.delete(projectId)
    this.dirtyVersions.delete(projectId)
    this.writeVersions.delete(projectId)
    this.waitingSince.delete(projectId)
    this.seenEvents.delete(projectId)
    await (this.writeTails.get(projectId) || Promise.resolve()).catch(() => {})
    this.writeTails.delete(projectId)
    try { await rm(this.file(projectId), { force: true }) }
    catch (error) { this.emit('errorNotice', `团队观测数据清理失败：${String(error)}`) }
    this.queues.delete(projectId)
  }

  async close(): Promise<void> {
    if (this.closed) return
    await this.flush()
    this.closed = true
    this.removeAllListeners()
  }
}

export type { TeamMetricsSummary }
