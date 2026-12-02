import { taskRegistration, type TaskCreationContext } from './taskCreation'
import { sessionDisplayTitle } from '../shared/task'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { agentForSession, type AgentDef, type AgentRole, type Attachment, type Session, type SessionConfig, type UAEvent } from '../shared/types'
import { DEFAULT_TEAM_LIMITS } from '../shared/teamTypes'
import type { TeamAssignment, TeamCreateProjectInput, TeamDefinition, TeamDefinitionInput, TeamMemberQuestion, TeamProject } from '../shared/teamTypes'
import { WorktreeService, parseWorkspaceSelection } from './worktreeService'
import { TeamStore, prepareTeam, teamId, teamKeys, teamRecord, teamText } from './teamStore'
import { authenticateTeamRuntime, bindTeamRuntime, supportsTeamDirectMessage, assertTeamDirectMessageSupported, TEAM_EXECUTION } from './teamRuntime'
import { assignmentPrompt, memberContext, teamInstructions } from './teamContext'
import { agentRoleUnavailableReason, zcodeRoleSelection } from './agentRoles'
import { TEAM_REQUIRES_LEADER_AND_MEMBER_TEXT, teamRoleUnavailableReason } from '../shared/teamEligibility'
import { modelLabelFor } from './pricing'
import { teamMemberRole } from './roleStore'
import type { Orchestrator } from './orchestrator'
import type { ProjectStore } from './projectStore'
import { teamInteractionForUser } from '../shared/teamQuestions'
import { asInteractionRequest, ASYNC_QUESTION_PREFIX } from '../shared/interactionRequests'
import { isMcpToolApproval } from '../shared/questions'
import { isSessionBusy } from '../shared/sessionStatus'
import { stopReasonExceptionReason } from '../shared/turnInterruption'
import { throwIfArchiveAborted } from './taskActionCancellation'
import { TeamMetricsStore, isTeamMetricsEvent, type GetMetricsOverviewOptions, type GetProjectMetricsOptions, type TeamMetricsRuntimeContext } from './teamMetricsStore'
import type { TeamMetricsSummary } from '../shared/teamMetrics'
import { TeamBoardStore, type TeamBoardEntryInput } from './teamBoardStore'
import type { TeamBoardDetailPayload, TeamBoardView, TeamTopologyState } from '../shared/teamBoard'

const NL = String.fromCharCode(10)
const ACTIVE = new Set(['queued', 'running', 'blocked', 'cancelling'])
/** States of an assignment that is actually driving a member turn. */
const EXECUTING = new Set(['running', 'blocked', 'cancelling'])
const LIVE = new Set(['ready', 'running', 'waiting_members', 'waiting_user'])
/**
 * Rejections that prove the target turn was never entered, so the team delivery
 * may be retried later without turning the project `failed`. `原回合已结束，插话未发送`
 * must stay exact: `ACPTimeoutError` also says 原回合已结束 but reports an unknown
 * delivery (插话已发送，送达归属未确认), which must never be swallowed.
 */
const TRANSIENT_STEER_ERROR = /requires_active_turn|team_turn_not_running|session_not_idle|team_start_cancelled|team_direct_message_unsupported|cannot-steer|no_active_turn|当前没有可插话的|未接受插话|正在处理上一条插话|原回合已结束，插话未发送|Claude 回合已停止|Grok 引导仅支持活动父回合/
function isTransientSteerError(error: unknown, preSubmitSteer = false): boolean {
  if (TRANSIENT_STEER_ERROR.test(String(error))) return true
  return preSubmitSteer && (error as { deliveryState?: unknown } | null)?.deliveryState === 'failed'
}
export const defaultTeamProjectName = (goal: string): string => goal.split(NL)[0].slice(0, 60)
const TEAM_MEMBER_QUESTION_DECLINE = '团队模式下请勿使用原生提问弹窗，请直接把问题写在回复中结束本轮，由 Leader 解答后再继续。'
/**
 * A member's native question must always carry an explicit decline action:
 * `Orchestrator.respondToRequest` skips required-field validation only for
 * cancel/decline answers, and each adapter maps the action to its provider's
 * cancel/no-answer wire shape (Codex empty answers, DeepSeek empty selections,
 * ACP cancelled outcome, Claude deny message).
 */
function memberQuestionDeclineAnswer(ev: UAEvent): unknown {
  // Async questions are internal continuations: skip without echoing a reply.
  if (String(ev.payload.requestId || '').startsWith(ASYNC_QUESTION_PREFIX)) return { action: 'skip' }
  return { action: 'decline', message: TEAM_MEMBER_QUESTION_DECLINE }
}
/**
 * First non-empty native turn identifier of a `turn_started` event. Adapters
 * differ: Codex AppServer/Claude use `turnId`, ACP-style runners (Antigravity,
 * Grok, Kimi, Nika, MCode, DeepSeek) only expose `id`, and Codex exec / Claude
 * `system/init` carry neither.
 */
function turnTokenOf(ev: UAEvent): string | undefined {
  for (const value of [ev.payload?.turnId, ev.payload?.turn_id, ev.payload?.nativeTurnId, ev.payload?.id]) {
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return undefined
}
const strings = (v: unknown, label: string, max = 100): string[] => {
  if (v === undefined) return []
  if (!Array.isArray(v) || v.length > max) throw new Error('invalid_' + label)
  return v.map(x => teamText(x, label, 8000))
}
/** Trusted main-process entry only; never accepted as part of renderer input. */
export interface TeamInitialTurn { prompt: string; source: 'feishu' }
export class TeamService extends EventEmitter {
  readonly store: TeamStore
  readonly metricsStore: TeamMetricsStore
  readonly boardStore: TeamBoardStore
  private delivering = new Set<string>()
  /** `${sessionId}:${requestId}` of member native questions already auto-declined. */
  private declinedMemberQuestions = new Set<string>()
  /** `${sessionId}:${turnId}` already projected as a board start, so log refreshes never duplicate. */
  private boardStartedTurns = new Set<string>()
  /**
   * Per-session key of the turn currently projected as started. The value is the
   * native turn identifier when the adapter exposes one. Without this, adapters
   * that omit `payload.turnId` looked like the same turn forever and swallowed
   * every later `leader_started` / `member_started`.
   */
  private boardActiveTurnSessions = new Map<string, string | undefined>()
  /**
   * Last announced `${memberId}:${liveState}` fingerprint per project. Runtime
   * state can move without a project status/revision change or a new board entry
   * (a queued Leader turn actually starting), so this drives a lightweight
   * `boardChanged` with `runtimeChanged: true` for the open live view.
   */
  private boardLiveSnapshots = new Map<string, string>()
  /** `${projectId}:${questionId}` of question replies already being delivered. */
  private steeringQuestions = new Set<string>()
  private deleting = new Set<string>()
  private scheduling = new Set<string>()
  private scheduled = false
  private reservations = new Set<string>()
  /**
   * In-flight history hydrations per project. They bound every member start and
   * Leader delivery so a hung read cannot pin a session or the whole project.
   */
  private readonly startControllers = new Map<string, Set<{ controller: AbortController; assignmentId?: string; runId?: number; attempt?: number }>>()
  private assignmentStartTimeoutMs = 30_000
  private storageFailures = new Set<string>()
  /**
   * Monotonic per-project delivery epoch. Recovering/stopping/rewinding a project
   * starts a new epoch, so a delivery captured before that transition can never
   * mutate — or fail — the project it no longer belongs to.
   */
  private deliveryEpochs = new Map<string, number>()
  /**
   * Per-project delivery outcomes. A batch is persisted as `delivering` before
   * the external submit and reconciled here after that call settles: consumed /
   * unknown entries survive a failed save, while `pending` rolls a delivering
   * item back when the attempt provably never reached the provider.
   */
  private deliveryLedger = new Map<string, { states: Map<string, 'consumed' | 'unknown' | 'pending'>; boardSeq?: number }>()
  /**
   * In-flight team deliveries and their per-batch credential. The random
   * deliveryToken only exists inside that batch's `[team_event]` prompt (memory
   * only, never persisted); echoing it back is the ownership proof that the
   * Leader actually received the batch.
   */
  private inFlightDeliveries = new Map<string, { epoch: number; ids: Set<string>; token: string; confirmed: boolean }>()
  private closed = false
  private recovering = false
  private metricsChangeTimer?: ReturnType<typeof setTimeout>
  private pendingMetricSummaries = new Map<string, TeamMetricsSummary>()
  private timer: ReturnType<typeof setInterval>
  private defaultWorktree = () => false
  private beforeArchive?: (session: Session, signal?: AbortSignal) => Promise<{ assertCurrent: () => void } | undefined>
  private taskArchive?: (leaderSessionId: string, archived: boolean, signal?: AbortSignal) => Promise<void>
  configureArchiveCheck(check: NonNullable<TeamService['beforeArchive']>): void { this.beforeArchive = check }
  configureTaskArchive(handler: NonNullable<TeamService['taskArchive']>): void { this.taskArchive = handler }
  configureDefaultWorktree(enabled: () => boolean): void { this.defaultWorktree = enabled }
  constructor(private orchestrator: Orchestrator, private spaces: ProjectStore, private agents: () => AgentDef[], store = new TeamStore(), private resolveConfig: (config: SessionConfig, validate: boolean) => SessionConfig = (config, validate) => spaces.resolveSessionConfig(config, validate), metricsStore = new TeamMetricsStore(orchestrator, { root: store.root }), boardStore = new TeamBoardStore(store.root)) {
    super()
    this.store = store
    this.metricsStore = metricsStore
    this.boardStore = boardStore
    this.boardStore.on('changed', (payload: { projectId: string; entry: unknown }) => this.emit('boardChanged', payload))
    this.boardStore.on('errorNotice', (message: string) => this.emit('errorNotice', message))
    this.metricsStore.on('changed', ({ projectId, summary }: { projectId: string; summary: TeamMetricsSummary }) => {
      this.emit('metricsChanged', { projectId, summary })
      this.pendingMetricSummaries.set(projectId, summary)
      if (this.metricsChangeTimer) return
      this.metricsChangeTimer = setTimeout(() => this.flushMetricSummaries(), 200)
      this.metricsChangeTimer.unref?.()
    })
    this.metricsStore.on('errorNotice', (message: string) => this.emit('errorNotice', message))
    orchestrator.on('event', (ev: UAEvent) => { if (!this.closed && !ev.payload?.recoveryIntermediate && !ev.payload?.automaticRecovery) this.onEvent(ev) })
    orchestrator.on('statusChange', ({ sessionId }: { sessionId: string }) => {
      if (this.closed || this.recovering) return
      const session = orchestrator.getSessionById(sessionId)
      const binding = session?.teamBinding
      if (binding) {
        // A session that is no longer busy has no running turn: drop the board
        // turn guard so its next turn is projected even without a terminal event.
        if (!isSessionBusy(session?.status)) this.boardActiveTurnSessions.delete(sessionId)
        try { this.syncRuntime(binding.teamProjectId) } catch (e) { this.emit('errorNotice', String(e)) }
        // A member terminal event is emitted before its status flips, so the
        // all-idle fallback is evaluated here, after the real runtime state.
        try { this.maybeWakeLeaderOnAllIdle(binding.teamProjectId) } catch (e) { this.emit('errorNotice', String(e)) }
        this.schedule()
      }
    })
    this.timer = setInterval(() => { try { this.tick() } catch (e) { this.emit('errorNotice', String(e)) } }, 5000)
    this.timer.unref()
  }
  close(): void {
    clearInterval(this.timer)
    if (this.metricsChangeTimer) clearTimeout(this.metricsChangeTimer)
    this.flushMetricSummaries()
    this.closed = true
    for (const projectId of [...this.startControllers.keys()]) this.abortProjectStarts(projectId)
    void this.metricsStore.close()
    void this.boardStore.close()
    void this.store.flushMetricsSummaries()
  }
  async flushMetrics(): Promise<void> {
    await this.metricsStore.flush()
    await this.boardStore.flush()
    this.flushMetricSummaries()
    await this.store.flushMetricsSummaries()
  }
  private flushMetricSummaries(): void {
    if (this.metricsChangeTimer) { clearTimeout(this.metricsChangeTimer); this.metricsChangeTimer = undefined }
    const pending = this.pendingMetricSummaries
    this.pendingMetricSummaries = new Map()
    for (const [projectId, summary] of pending) {
      try {
        this.store.setMetricsSummaryInMemory(projectId, summary)
        void this.store.persistMetricsSummary(projectId, summary).catch(error => this.emit('errorNotice', `团队观测摘要保存失败：${String(error)}`))
      } catch (error) {
        if (!String(error).includes('team_project_not_found')) this.emit('errorNotice', `团队观测摘要保存失败：${String(error)}`)
      }
    }
  }
  hasActiveWork(): boolean {
    return this.delivering.size > 0 || this.scheduling.size > 0 || this.reservations.size > 0 ||
      this.store.catalog().projects.some(p => !p.archivedAt && (p.status === 'stopping' ||
        LIVE.has(p.status) && p.assignments.some(a => a.runId === p.runId && ACTIVE.has(a.status))))
  }
  /** Test seam: shorten the history-read budget so hangs surface quickly. */
  configureStartTimeoutMs(ms: number): void { this.assignmentStartTimeoutMs = Math.max(1, ms) }
  /**
   * History hydration is unbounded inside the orchestrator. Race it against a
   * deadline and an explicit cancellation so a hung read can never hold a member
   * session (or the project) hostage. The loser of the race is drained silently.
   */
  private async awaitEventsBounded(
    projectId: string,
    sessionId: string,
    meta: { assignmentId?: string; runId?: number; attempt?: number },
    timeoutError: string
  ): Promise<UAEvent[]> {
    const controller = new AbortController()
    const entry = { controller, ...meta }
    const registry = this.startControllers.get(projectId) || new Set<{ controller: AbortController; assignmentId?: string; runId?: number; attempt?: number }>()
    this.startControllers.set(projectId, registry)
    registry.add(entry)
    let timer: ReturnType<typeof setTimeout> | undefined
    let cancel: (() => void) | undefined
    try {
      const pending = this.orchestrator.getEvents(sessionId)
      // Timeout/cancel wins the race below; a late rejection must stay handled.
      void pending.catch(() => undefined)
      const cancelled = new Promise<never>((_, reject) => {
        cancel = () => reject(new Error('team_start_cancelled'))
        controller.signal.addEventListener('abort', cancel, { once: true })
      })
      let lastQueuedActiveJobId: number | undefined
      let stalledOnSameActive = false
      let activeGraceUsed = false
      const timeout = new Promise<never>((_, reject) => {
        // Track shared-worker queue progress separately from this session's own
        // execution budget so N stalled predecessors cannot starve a healthy read.
        const arm = (ms: number): void => {
          timer = setTimeout(() => {
            const status = this.orchestrator.historyReadStatus?.(sessionId)
            if (status?.state === 'queued') {
              if (lastQueuedActiveJobId === undefined || status.activeJobId !== lastQueuedActiveJobId) {
                lastQueuedActiveJobId = status.activeJobId
                stalledOnSameActive = false
                arm(Math.max(1, Math.min(this.assignmentStartTimeoutMs, status.remainingMs)) + 25)
                return
              }
              if (!stalledOnSameActive && status.remainingMs > 0) {
                stalledOnSameActive = true
                arm(Math.min(this.assignmentStartTimeoutMs, status.remainingMs) + 25)
                return
              }
            } else if (status?.state === 'active' && !activeGraceUsed) {
              activeGraceUsed = true
              const budget = status.remainingMs > 0 ? Math.min(this.assignmentStartTimeoutMs, status.remainingMs) : 0
              arm(Math.max(1, budget) + 25)
              return
            }
            reject(new Error(timeoutError))
          }, ms)
          timer.unref?.()
        }
        arm(this.assignmentStartTimeoutMs)
      })
      return await Promise.race([pending, cancelled, timeout])
    } finally {
      if (cancel) controller.signal.removeEventListener('abort', cancel)
      if (timer) clearTimeout(timer)
      registry.delete(entry)
      if (!registry.size && this.startControllers.get(projectId) === registry) this.startControllers.delete(projectId)
    }
  }
  /** Abort matching in-flight hydrations; the race settles on a microtask. */
  private abortStarts(projectId: string, match: (entry: { assignmentId?: string; runId?: number; attempt?: number }) => boolean): void {
    const registry = this.startControllers.get(projectId)
    if (!registry) return
    for (const entry of [...registry]) if (match(entry)) entry.controller.abort()
  }
  private abortProjectStarts(projectId: string): void { this.abortStarts(projectId, () => true) }
  catalog() {
    const catalog = this.store.catalog()
    const unavailableReasons: Record<string, string> = {}
    const memberUnavailableReasons: Record<string, Record<string, string>> = {}
    for (const team of catalog.teams) {
      const issue = this.inspectTeam(team)
      if (issue.summaryReason) unavailableReasons[team.id] = issue.summaryReason
      if (Object.keys(issue.memberReasons).length) memberUnavailableReasons[team.id] = issue.memberReasons
    }
    return { ...catalog, unavailableReasons, memberUnavailableReasons }
  }
  getProjectMetrics(projectId: string, options: GetProjectMetricsOptions = {}) {
    return this.metricsStore.getProjectMetrics(this.store.project(projectId), options)
  }
  getMetricsOverview(options: GetMetricsOverviewOptions = {}) {
    return this.metricsStore.getOverview(this.store.catalog().projects, options)
  }
  getBoard(projectId: string): TeamBoardView {
    const p = this.store.project(projectId)
    const view = this.boardStore.view(p)
    // Runtime state travels with the snapshot so the live topology can correct a
    // board tail that has not caught up yet; historical replay ignores it.
    const members = view.members.map(member => ({ ...member, liveState: this.liveMemberState(p, member.memberId) }))
    // Seed the fingerprint on the first observation: otherwise the first runtime
    // change after opening the board would look like "no previous state".
    if (!this.boardLiveSnapshots.has(p.id)) this.boardLiveSnapshots.set(p.id, this.liveBoardFingerprint(p))
    return { ...view, members }
  }
  /** Ordered `${memberId}:${liveState}` fingerprint of the live runtime. */
  private liveBoardFingerprint(p: TeamProject): string {
    return p.team.members.map(member => member.id + ':' + this.liveMemberState(p, member.id)).join(',')
  }
  /**
   * The open live view only reloads on `boardChanged`, but a member's runtime
   * state can move while the project status/revision and the board tail stay
   * untouched (a queued Leader turn actually starting). Announce that move once
   * per fingerprint change; an unchanged fingerprint (the 5s tick) stays silent.
   */
  private notifyBoardLiveChange(p: TeamProject): void {
    if (this.closed || this.recovering || this.deleting.has(p.id)) return
    let key: string
    try { key = this.liveBoardFingerprint(p) } catch { return }
    const previous = this.boardLiveSnapshots.get(p.id)
    if (previous === undefined) { this.boardLiveSnapshots.set(p.id, key); return }
    if (previous === key) return
    this.boardLiveSnapshots.set(p.id, key)
    this.emit('boardChanged', { projectId: p.id, runtimeChanged: true })
  }
  /**
   * Live state of one member at snapshot time. Session status wins; otherwise a
   * running project reports the work it is still waiting on so the topology is
   * never "暂无成员运行" while the project is actually in flight.
   */
  private liveMemberState(p: TeamProject, memberId: string): TeamTopologyState {
    const sid = p.memberSessions[memberId]
    const session = sid ? this.orchestrator.getSessionById(sid) : undefined
    if (session?.status === 'running') return 'running'
    if (session?.status === 'queued' || session?.status === 'awaiting-approval') return 'waiting'
    if (!LIVE.has(p.status) || p.archivedAt) return 'idle'
    if (memberId === p.team.leaderMemberId) {
      const pendingWakeup = p.inbox.some(e => e.runId === p.runId && e.state === 'pending' && e.kind !== 'progress') ||
        p.assignments.some(a => a.runId === p.runId && !!a.deliveryEntryId && !a.deliveryNotified) ||
        (p.memberQuestions || []).some(q => q.runId === p.runId && q.state === 'pending')
      return this.delivering.has(p.id) || (sid !== undefined && this.reservations.has(sid)) || pendingWakeup ? 'waiting' : 'idle'
    }
    const assignment = p.assignments.find(a => a.runId === p.runId && a.memberId === memberId && ACTIVE.has(a.status) && !a.endedAt)
    if (!assignment) return 'idle'
    return assignment.status === 'running' ? 'running' : 'waiting'
  }
  /** Forget the projected turns of every member session (stop/resume/rewind/delete). */
  private clearBoardTurns(p: TeamProject): void {
    for (const sid of Object.values(p.memberSessions)) this.boardActiveTurnSessions.delete(sid)
  }
  getBoardDetail(projectId: string, entryId: string, offset = 0): TeamBoardDetailPayload {
    return this.boardStore.detail(this.store.project(projectId), entryId, offset)
  }
  /** Append one board entry; a broken board must never break the team runtime. */
  private board(p: TeamProject, input: TeamBoardEntryInput): ReturnType<TeamBoardStore['record']> | undefined {
    try { return this.boardStore.record(p, input) } catch (error) { this.emit('errorNotice', '团队协作面板记录失败：' + String(error)); return undefined }
  }
  private boardDetail(p: TeamProject, entryId: string) { try { return this.boardStore.detailText(p, entryId) } catch { return {} } }
  /** Compact index rows for the Leader's `[team_event]` envelope. */
  private boardDelta(p: TeamProject): { entries: ReturnType<TeamBoardStore['indexSince']>; lastSeq: number } {
    try {
      const lastSeq = this.boardStore.lastSeq(p)
      return { entries: this.boardStore.indexSince(p, p.lastLeaderBoardSeq ?? 0, 24), lastSeq }
    } catch { return { entries: [], lastSeq: p.lastLeaderBoardSeq ?? 0 } }
  }
  private save(p: TeamProject, semantic = true): TeamProject {
    try {
      const summary = this.metricsStore.currentSummary(p.id)
      if (summary) p.metricsSummary = summary
      const next = this.store.saveProject(p, semantic)
      this.metricsStore.noteProject(next)
      if (['completed', 'failed', 'interrupted'].includes(next.status)) void this.metricsStore.syncRuntime(next)
      this.didSave(next)
      // A persisted project change can move a member runtime state (assignment
      // terminal, inbox wakeup …) without a new board entry.
      this.notifyBoardLiveChange(next)
      this.emit('changed', semantic); return next
    }
    catch (error) { this.storageFailures.add(p.id); this.emit('errorNotice', '团队项目保存失败，已暂停派单：' + String(error)); throw error }
  }
  private didSave(next: TeamProject): void {
    if (next.archivedAt || !LIVE.has(next.status)) this.orchestrator.clearFeishuTeamInput(next.memberSessions[next.team.leaderMemberId])
    this.pruneDeliveryLedger(next)
    this.storageFailures.delete(next.id)
  }
  private deliveryEpoch(id: string): number { return this.deliveryEpochs.get(id) || 0 }
  private bumpDeliveryEpoch(id: string): number {
    const next = this.deliveryEpoch(id) + 1
    this.deliveryEpochs.set(id, next)
    return next
  }
  private noteDeliveryOutcome(id: string, eventIds: string[], state: 'consumed' | 'unknown' | 'pending', boardSeq?: number): void {
    if (!eventIds.length) return
    const ledger = this.deliveryLedger.get(id) || { states: new Map<string, 'consumed' | 'unknown' | 'pending'>() }
    for (const eventId of eventIds) {
      const previous = ledger.states.get(eventId)
      // Consumed wins over everything; unknown wins over pending; pending never
      // resurrects a batch the provider already acknowledged or may have received.
      if (state === 'consumed') ledger.states.set(eventId, 'consumed')
      else if (state === 'unknown') { if (previous !== 'consumed') ledger.states.set(eventId, 'unknown') }
      else if (previous !== 'consumed' && previous !== 'unknown') ledger.states.set(eventId, 'pending')
    }
    if (state === 'consumed' && boardSeq !== undefined) ledger.boardSeq = Math.max(ledger.boardSeq ?? 0, boardSeq)
    this.deliveryLedger.set(id, ledger)
  }
  /** Effective inbox state: the durable item merged with the in-memory ledger. */
  private effectiveInboxState(id: string, item: TeamProject['inbox'][number]): TeamProject['inbox'][number]['state'] {
    return this.deliveryLedger.get(id)?.states.get(item.eventId) ?? item.state
  }
  /** Replay the in-memory delivery ledger onto a project snapshot. */
  private reconcileDeliveryLedger(p: TeamProject): boolean {
    const ledger = this.deliveryLedger.get(p.id)
    if (!ledger) return false
    let changed = false
    for (const e of p.inbox) {
      const state = ledger.states.get(e.eventId)
      if (!state) continue
      if (state === 'consumed') {
        if (e.state !== 'consumed') { e.state = 'consumed'; changed = true }
        const seq = Math.max(p.handledInboxSeq, e.seq)
        if (seq !== p.handledInboxSeq) { p.handledInboxSeq = seq; changed = true }
      } else if (state === 'unknown') {
        if (e.state === 'pending' || e.state === 'delivering') { e.state = 'unknown'; changed = true }
      } else if (e.state === 'delivering') { e.state = 'pending'; changed = true }
    }
    if (ledger.boardSeq !== undefined && ledger.boardSeq > (p.lastLeaderBoardSeq ?? 0)) {
      p.lastLeaderBoardSeq = ledger.boardSeq
      changed = true
    }
    return changed
  }
  /**
   * Drop ledger entries once the persisted project proves they are durable. The
   * ledger only exists to bridge a failed save, never as a second source of truth.
   */
  private pruneDeliveryLedger(saved: TeamProject): void {
    const ledger = this.deliveryLedger.get(saved.id)
    if (!ledger) return
    for (const [eventId, state] of [...ledger.states]) {
      const item = saved.inbox.find(e => e.eventId === eventId)
      if (!item || item.state === state || item.state === 'consumed') ledger.states.delete(eventId)
    }
    if (!ledger.states.size && (ledger.boardSeq === undefined || ledger.boardSeq <= (saved.lastLeaderBoardSeq ?? 0))) this.deliveryLedger.delete(saved.id)
  }
  /** Persist ledger state without touching the project status. */
  private persistDeliveryLedger(id: string): void {
    if (this.closed || this.deleting.has(id)) return
    try {
      const p = this.store.project(id)
      if (this.reconcileDeliveryLedger(p)) this.save(p, false)
    } catch { /* save() already recorded the storage failure and emitted its notice */ }
  }
  private change(id: string, edit: (p: TeamProject) => void): TeamProject { if (this.deleting.has(id)) throw new Error('团队任务正在删除'); const p = this.store.project(id); edit(p); return this.save(p) }
  worktreeBusy(path: string): boolean {
    return this.store.catalog().projects.some(p => p.worktree?.checkoutRoot === path &&
      (p.status === 'initializing' || p.status === 'stopping' || this.scheduling.has(p.id) || this.delivering.has(p.id) ||
        Object.values(p.memberSessions).some(sid => this.reservations.has(sid)) ||
        p.assignments.some(a => a.runId === p.runId && ACTIVE.has(a.status))))
  }
  returnWorktree(path: string): () => void {
    const previous = this.store.catalog().projects.filter(p => p.worktree?.checkoutRoot === path)
    const restore = (): void => { for (const p of previous) { this.save(p); this.configureRuntime(p) } }
    try {
      for (const original of previous) {
        const p = structuredClone(original)
        const config = this.resolveConfig({ agentId: p.team.members[0].role.agentId, projectId: p.spaceId, requirementId: p.requirementId, workdir: '' }, true)
        delete p.worktree
        p.spaceRoots = [config.workdir, ...(config.additionalDirectories || [])]
        this.save(p)
        this.configureRuntime(p)
      }
    } catch (error) { restore(); throw error }
    return restore
  }
  private session(id: string): Session { const s = this.orchestrator.getSessionById(id); if (!s) throw new Error('team_session_missing'); return s }
  binding(sessionId: string) {
    const s = this.session(sessionId)
    if (!s.teamBinding) throw new Error('not_team_session')
    const p = this.store.project(s.teamBinding.teamProjectId)
    const memberId = s.teamBinding.memberId
    if (p.memberSessions[memberId] !== sessionId) throw new Error('team_session_binding_conflict')
    return { p, memberId, leader: memberId === p.team.leaderMemberId }
  }
  private configureRuntime(p: TeamProject): void {
    for (const m of p.team.members) {
      const sid = p.memberSessions[m.id]
      if (sid) bindTeamRuntime(sid, m.id === p.team.leaderMemberId, teamInstructions(p, m.id), m.id === p.team.leaderMemberId ? () => this.prepareLeaderTurn(p.id) : undefined, () => this.rewindReason(p.id), () => this.afterRewind(p.id))
    }
  }
  private rewindReason(id: string): string | undefined {
    const p = this.store.project(id)
    if (p.archivedAt) return '请先恢复已归档的agent团队会话'
    if (this.delivering.has(id) || this.scheduling.has(id) || p.status === 'stopping' ||
      Object.values(p.memberSessions).some(sid => this.reservations.has(sid) || isSessionBusy(this.session(sid).status)) ||
      p.assignments.some(a => a.runId === p.runId && ACTIVE.has(a.status))) return '请先停止agent团队，再回退 Leader 会话；成员已执行的修改不会随会话回退撤销'
    return undefined
  }
  private afterRewind(id: string): void {
    const p = this.store.project(id)
    this.bumpDeliveryEpoch(id)
    if (p.finalResult) p.previousResults.push({ runId: p.runId, result: p.finalResult })
    p.finalResult = undefined
    if (p.messages.length) p.legacyMessagesArchived = true
    this.clearBoardTurns(p)
    for (const i of p.interactions) if (i.state === 'pending') { i.state = 'expired'; i.revision += 1 }
    p.runId += 1; p.status = 'interrupted'; p.activeMs = 0; p.activeSince = undefined
    p.handledInboxSeq = p.inboxSeq; p.lastTerminalSeq = {}; p.leaderStartSeq = undefined
    const saved = this.save(p)
    void this.metricsStore.afterRewind(saved, saved.memberSessions[saved.team.leaderMemberId])
  }

  /**
   * Bounded local read of acknowledged team deliveries. Never hydrates native
   * history, so startup recovery cannot block on an ACP CLI or a hung read: on
   * timeout/error it conservatively falls back to an empty receipt set.
   */
  private async loadAcceptedTeamDeliveries(leaderSid: string | undefined): Promise<Set<string>> {
    if (!leaderSid) return new Set()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const pending = this.orchestrator.loadAcceptedTeamDeliveryEventIds?.(leaderSid)
      if (!pending) return new Set()
      const timeout = new Promise<Set<string>>(resolve => {
        timer = setTimeout(() => resolve(new Set()), Math.min(this.assignmentStartTimeoutMs, 5000))
        timer.unref?.()
      })
      return await Promise.race([pending.catch(() => new Set<string>()), timeout])
    } catch {
      // A broken local receipt must only become "unknown", never block recovery.
      return new Set()
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  async recover(): Promise<void> {
    this.recovering = true
    try {
      for (const p of this.store.catalog().projects) {
        try {
          p.sessionMode = 'leader'
          // Session records already contain the binding, even if the final project save was interrupted.
          for (const session of this.orchestrator.listSessions()) {
            if (session.teamBinding?.teamProjectId === p.id && !p.memberSessions[session.teamBinding.memberId]) p.memberSessions[session.teamBinding.memberId] = session.id
          }
          const recoveredLeader = this.orchestrator.getSessionById(p.memberSessions[p.team.leaderMemberId])
          const defaultName = defaultTeamProjectName(p.goal)
          const leaderTitle = recoveredLeader?.taskMetadata?.title?.trim()
          if (leaderTitle && leaderTitle !== p.name) p.name = leaderTitle.slice(0, 100)
          const hadActiveMetrics = p.activeSince !== undefined || p.assignments.some(assignment => ACTIVE.has(assignment.status)) ||
            Object.values(p.memberSessions).some(sessionId => isSessionBusy(this.orchestrator.getSessionById(sessionId)?.status))
          if (hadActiveMetrics && await this.metricsStore.hasPersistedMetrics(p.id)) {
            await this.metricsStore.recover(p).catch(error => this.emit('errorNotice', `团队观测数据恢复失败：${String(error)}`))
          }
          if (recoveredLeader?.taskState?.phase === 'archived' && !p.archivedAt) p.archivedAt = recoveredLeader.taskState.updatedAt || Date.now()
          for (const c of p.communications || []) if (c.state === 'sending') { c.state = 'unknown'; c.error = '应用重启，投递结果未知；请核对成员上下文，勿自动重发'; c.settledAt = Date.now() }
          const hadActiveAssignments = p.assignments.some(a => ACTIVE.has(a.status))
          this.reconcileDeliveryLedger(p)
          // A crash during an in-flight delivery leaves `delivering` items: the
          // provider request may or may not have landed. Reconcile against the
          // Leader's persisted transcript before deciding whether to retry.
          const delivering = p.inbox.filter(e => e.state === 'delivering')
          if (delivering.length) {
            const leaderSid = p.memberSessions[p.team.leaderMemberId]
            const deliveredIds = await this.loadAcceptedTeamDeliveries(leaderSid)
            for (const e of delivering) {
              if (deliveredIds.has(e.eventId)) {
                e.state = 'consumed'
                p.handledInboxSeq = Math.max(p.handledInboxSeq, e.seq)
              } else e.state = 'unknown'
            }
          }
          const hadPendingInbox = p.inbox.some(e => e.runId === p.runId && e.state === 'pending' && e.kind !== 'progress')
          const wasIdleWaitingUser = p.status === 'waiting_user' && !hadActiveAssignments && !hadPendingInbox && !isSessionBusy(recoveredLeader?.status)
          if (!['completed', 'failed', 'interrupted'].includes(p.status) && !wasIdleWaitingUser) p.status = 'interrupted'
          p.activeSince = undefined
          for (const a of p.assignments) if (ACTIVE.has(a.status)) { a.status = 'interrupted'; a.endedAt ||= Date.now(); a.error = '应用重启，等待 Leader 决定是否续做'; a.lastTick = undefined }
          for (const i of p.interactions) if (i.state === 'pending') { i.state = 'expired'; i.revision += 1 }
          this.didSave(await this.store.saveRecoveredProject(p))
          this.metricsStore.noteProject(p)
          for (const m of p.team.members) this.binding(p.memberSessions[m.id])
          this.configureRuntime(p)
          const leaderId = p.memberSessions[p.team.leaderMemberId]
          const leader = this.orchestrator.getSessionById(leaderId)
          for (const member of p.team.members) {
            const sessionId = p.memberSessions[member.id]
            const isLeader = member.id === p.team.leaderMemberId
            if (!isLeader) {
              this.orchestrator.reconcileTeamSession(sessionId, { isLeader: false, titleLocked: true })
              continue
            }
            if (leader?.taskMetadata) this.orchestrator.reconcileTeamSession(sessionId, { isLeader: true })
            else if (p.name === defaultName) this.orchestrator.reconcileTeamSession(sessionId, { isLeader: true, titleLocked: false })
            else this.orchestrator.reconcileTeamSession(sessionId, { isLeader: true, title: p.name, titleLocked: true })
          }
          for (const sid of Object.values(p.memberSessions)) {
            const session = this.orchestrator.getSessionById(sid)
            if (session && !!session.archived !== !!p.archivedAt) this.orchestrator.setArchived(sid, !!p.archivedAt, TEAM_EXECUTION)
          }
        } catch (error) {
          this.storageFailures.add(p.id)
          p.status = 'interrupted'; p.error = String(error)
          this.didSave(await this.store.saveRecoveredProject(p))
        }
      }
    } finally { this.recovering = false }
    this.emit('changed')
  }
  private inspectTeam(t: TeamDefinition): {
    structureError?: string
    memberReasons: Record<string, string>
    summaryReason?: string
  } {
    const structureError = t.members.length < 2 || !t.members.some(m => m.id === t.leaderMemberId)
      ? 'team_requires_one_leader_and_member'
      : undefined
    const agents = this.agents()
    const memberReasons: Record<string, string> = {}
    const parts: string[] = structureError ? [TEAM_REQUIRES_LEADER_AND_MEMBER_TEXT] : []
    for (const m of t.members) {
      const role = teamMemberRole(m.role)
      delete role.workdir
      delete role.projectId
      const reason = teamRoleUnavailableReason(role, agents, agentRoleUnavailableReason(role, agents), modelLabelFor)
      if (reason) {
        memberReasons[m.id] = reason
        parts.push(`${m.role.name}: ${reason}`)
      }
    }
    return {
      structureError,
      memberReasons,
      summaryReason: parts.length ? parts.join('；') : undefined
    }
  }
  private validateTeam(t: TeamDefinition): void {
    const issue = this.inspectTeam(t)
    if (issue.structureError) throw new Error(issue.structureError)
    for (const m of t.members) {
      const reason = issue.memberReasons[m.id]
      if (reason) throw new Error(m.role.name + ': ' + reason)
    }
  }
  private readonly worktrees = new WorktreeService()
  private readonly worktreeCreates = new Map<string, { scope: string; promise: Promise<TeamProject> }>()
  private readonly worktreeStarts = new Map<string, Promise<void>>()

  async create(input: TeamCreateProjectInput, beforeStart?: (project: TeamProject) => void, initialTurn?: TeamInitialTurn, background = false, registration?: TaskCreationContext): Promise<TeamProject> {
    let selection = parseWorkspaceSelection(input.workspaceSelection)
    const space = this.spaces.get(input.spaceId)
    if (!selection && space) {
      const prior = registration && this.catalog().projects.find(project => project.id === registration.record.teamProjectId)?.worktree
      selection = prior ? { mode: 'worktree', baseRef: prior.baseRef, requestId: prior.creationRequestId }
        : await this.worktrees.defaultSelection(space, selection, this.defaultWorktree(), registration?.record.requestId)
      if (selection) input = { ...input, workspaceSelection: selection }
    }
    if (selection?.mode !== 'worktree') return this.createProject(input, beforeStart, initialTurn, false, registration)
    const key = selection.requestId!
    const scope = JSON.stringify([input.spaceId, input.teamId, input.requirementId, selection.baseRef])
    const pending = this.worktreeCreates.get(key)
    if (pending) {
      if (pending.scope !== scope) throw new Error('工作树创建请求与团队草稿不一致')
      return pending.promise
    }
    const promise = this.createProject(input, beforeStart, initialTurn, registration ? false : background, registration)
    this.worktreeCreates.set(key, { scope, promise })
    try { return await promise }
    finally { this.worktreeCreates.delete(key) }
  }

  private async createProject(input: TeamCreateProjectInput, beforeStart?: (project: TeamProject) => void, initialTurn?: TeamInitialTurn, background = false, registration?: TaskCreationContext): Promise<TeamProject> {
    const v = teamRecord(input)
    teamKeys(v, ['teamId', 'spaceId', 'requirementId', 'prompt', 'attachments', 'workspaceSelection'])
    const selection = parseWorkspaceSelection(input.workspaceSelection)
    let team = this.store.team(teamText(v.teamId, 'team_id', 128))
    if (team.status !== 'active') throw new Error('team_not_active')
    this.validateTeam(team)
    const space = this.spaces.get(teamText(v.spaceId, 'space_id', 128))
    if (!space) throw new Error('space_not_found')
    const goal = teamText(v.prompt, 'prompt', 100000)
    const requirementId = v.requirementId === undefined ? undefined : teamText(v.requirementId, 'requirement_id', 128)
    this.resolveConfig({ agentId: team.members[0].role.agentId, projectId: space.id, workdir: '', requirementId }, true)
    const config = this.spaces.resolveSessionConfig({ agentId: team.members[0].role.agentId, projectId: space.id, workdir: '' }, true)
    let p: TeamProject = { id: teamId('tp'), sessionMode: 'leader', revision: 0, name: defaultTeamProjectName(goal), goal, spaceId: space.id, spaceRoots: [config.workdir, ...(config.additionalDirectories || [])], teamId: team.id, team, memberSessions: Object.fromEntries(team.members.map(m => [m.id, teamId('s')])), runId: 1, status: 'initializing', phase: '准备', summary: '', sharedContext: { brief: goal, decisions: [], openQuestions: [] }, assignments: [], inbox: [], inboxSeq: 0, handledInboxSeq: 0, interactions: [], artifacts: [], messages: [], previousResults: [], createdAt: Date.now(), updatedAt: Date.now(), activeMs: 0 }
    p.requirementId = requirementId
    if (registration) {
      const previous = this.catalog().projects.find(project => project.id === registration.record.teamProjectId)
      p = previous || { ...p, id: registration.record.teamProjectId, memberSessions: { ...p.memberSessions, [p.team.leaderMemberId]: registration.record.sessionId } }
      if (p.archivedAt || p.spaceId !== space.id || p.teamId !== team.id || p.requirementId !== requirementId) throw new Error('team_creation_identity_conflict')
      team = p.team
      this.validateTeam(team)
    }
    if (selection?.mode === 'worktree') {
      const previous = this.catalog().projects.find(project => project.worktree?.creationRequestId === selection.requestId)
      if (previous) {
        if (previous.spaceId !== space.id || previous.teamId !== team.id || previous.requirementId !== requirementId || !registration && selection.baseRef !== 'HEAD' && previous.worktree?.baseRef !== selection.baseRef) throw new Error('工作树创建请求与团队草稿不一致')
        if (!registration && Object.values(previous.memberSessions).some(id => this.orchestrator.getSessionById(id))) return previous
        p = previous
        p.status = 'initializing'
        p.goal = goal
        p.name = defaultTeamProjectName(goal)
        p.sharedContext.brief = goal
      } else p.worktree = await this.worktrees.allocate(space, selection)
    }
    p = this.save(p)
    if (background && p.worktree) {
      this.orchestrator.createTeamSessions(team.members.map(m => ({ id: p.memberSessions[m.id], title: m.id === p.team.leaderMemberId ? p.name : p.name + ' · ' + m.role.name, binding: { teamProjectId: p.id, memberId: m.id, ...(m.id === p.team.leaderMemberId ? { isLeader: true } : {}) }, config: this.roleConfig(m.role, p) })))
      this.orchestrator.updateWorktreeTask(p.memberSessions[p.team.leaderMemberId], { kind: 'message', prompt: goal, attachments: input.attachments })
      this.configureRuntime(p)
      this.board(p, { runId: p.runId, roundIndex: p.runId, kind: 'project_created', fromMemberId: p.team.leaderMemberId, title: p.name, detail: { summary: goal.slice(0, 8000) } })
      void this.prepareWorktreeProject(p.id)
      return this.store.project(p.id)
    }
    try {
      if (p.worktree) {
        if (p.worktree.state !== 'ready') p.worktree = await this.worktrees.create(p.worktree)
        const workspace = this.spaces.resolveSessionConfig({ ...config, worktree: p.worktree }, true)
        p.spaceRoots = [workspace.workdir, ...(workspace.additionalDirectories || [])]
        p = this.save(p)
      }
      const sessions = this.orchestrator.createTeamSessions(team.members.map(m => ({ id: p.memberSessions[m.id], title: m.id === p.team.leaderMemberId ? p.name : p.name + ' · ' + m.role.name, binding: { teamProjectId: p.id, memberId: m.id, ...(m.id === p.team.leaderMemberId ? { isLeader: true } : {}) }, config: this.roleConfig(m.role, p) })), !!registration)
      p.memberSessions = Object.fromEntries(sessions.map(s => [s.teamBinding!.memberId, s.id]))
      // Bind the runtime as soon as the fixed member Sessions exist. A failure in
      // beforeStart/save/first send below leaves the project `failed`; the user's
      // next message to the Leader must be able to recover it without a restart.
      this.configureRuntime(p)
      // Bridges that need an external conversation anchor must bind it after the
      // fixed member Sessions exist but before ready/send emits the first runnable
      // project state. Keep this synchronous so no team event can overtake it.
      beforeStart?.(structuredClone(p))
      p.status = 'ready'; p = this.save(p)
      this.board(p, { runId: p.runId, roundIndex: p.runId, kind: 'project_created', fromMemberId: p.team.leaderMemberId, title: p.name, detail: { summary: goal.slice(0, 8000) } })
      if (registration) {
        this.orchestrator.setTaskRegistration(registration.record.sessionId, taskRegistration(registration.record))
        await registration.beforeDispatch()
        this.orchestrator.setTaskRegistration(registration.record.sessionId, taskRegistration(registration.record))
      }
      await this.orchestrator.sendMessage(p.memberSessions[p.team.leaderMemberId], initialTurn?.prompt || goal, input.attachments, undefined, false, initialTurn ? { source: initialTurn.source } : undefined)
      return this.store.project(p.id)
    } catch (error) {
      this.change(p.id, x => {
        x.status = 'failed'; x.error = String(error)
        if (x.worktree && x.worktree.state !== 'ready') x.worktree = { ...x.worktree, state: 'failed', lastError: String(error) }
      })
      throw error
    }
  }
  prepareWorktreeProject(id: string): Promise<void> {
    const pending = this.worktreeStarts.get(id)
    if (pending) return pending
    const operation = (async () => {
      let p = this.store.project(id)
      const leaderId = p.memberSessions[p.team.leaderMemberId]
      const leader = this.orchestrator.getSessionById(leaderId)
      const task = leader?.worktreeTask
      if (!leader || task?.kind !== 'message' || !p.worktree || p.archivedAt) throw new Error('团队创建任务不可用')
      try {
        this.validateTeam(p.team)
        this.orchestrator.updateWorktreeTask(leaderId, task)
        const alreadyReady = p.worktree.state === 'ready'
        const tree = { ...p.worktree, state: alreadyReady ? 'ready' as const : 'creating' as const }
        delete tree.lastError
        p.status = 'initializing'; p.error = undefined; p.worktree = tree
        p = this.save(p)
        if (!alreadyReady) for (const sid of Object.values(p.memberSessions)) this.orchestrator.updateWorktreeCreation(sid, tree)
        const ready = alreadyReady ? tree : await this.worktrees.create(tree)
        p = this.store.project(id)
        if (p.archivedAt || p.status !== 'initializing' || leader.archived) throw new Error('团队创建已暂停，请恢复后重试')
        if (!alreadyReady) for (const sid of Object.values(p.memberSessions)) this.orchestrator.updateWorktreeCreation(sid, ready)
        p.worktree = ready
        const workspace = this.roleConfig(p.team.members[0].role, p)
        p.spaceRoots = [workspace.workdir, ...(workspace.additionalDirectories || [])]
        p.status = 'ready'; p = this.save(p)
        this.configureRuntime(p)
        await this.orchestrator.sendMessage(leaderId, task.prompt, task.attachments)
        this.orchestrator.updateWorktreeTask(leaderId)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.change(id, current => { current.status = 'failed'; current.error = message; if (current.worktree?.state !== 'ready') current.worktree = { ...p.worktree!, state: 'failed', lastError: message } })
        if (leader.config.worktree?.state !== 'ready') for (const sid of Object.values(p.memberSessions)) this.orchestrator.updateWorktreeCreation(sid, { ...p.worktree!, state: 'failed', lastError: message })
        this.orchestrator.updateWorktreeTask(leaderId, leader.submittedUserMessages?.length ? undefined : task, leader.submittedUserMessages?.length ? undefined : message)
      }
    })().catch(error => { this.emit('errorNotice', '工作树创建失败：' + String(error)) }).finally(() => { this.worktreeStarts.delete(id) })
    this.worktreeStarts.set(id, operation)
    return operation
  }

  private roleConfig(role: AgentRole, p: TeamProject): SessionConfig {
    const snapshot = teamMemberRole(role)
    delete snapshot.projectId; delete snapshot.workdir
    const agent = this.agents().find(agent => agent.id === role.agentId)
    return this.resolveConfig({ agentId: role.agentId, model: role.model, effort: role.effort,
      ...(agent?.adapter === 'zcode' ? { zcodeModelSelection: zcodeRoleSelection(role, agent) } : {}),
      permissionMode: role.permissionMode, projectId: p.spaceId, requirementId: p.requirementId, workdir: p.spaceRoots[0], worktree: p.worktree, roleSnapshot: snapshot }, true)
  }
  private checkSpace(p: TeamProject): void {
    this.roleConfig(p.team.members[0].role, p)
    const cfg = this.spaces.resolveSessionConfig({ agentId: p.team.members[0].role.agentId, projectId: p.spaceId, workdir: '', worktree: p.worktree }, true)
    if (JSON.stringify([cfg.workdir, ...(cfg.additionalDirectories || [])]) !== JSON.stringify(p.spaceRoots)) throw new Error('team_space_roots_changed')
  }
  private addInbox(p: TeamProject, kind: TeamProject['inbox'][number]['kind'], summary: string, a?: TeamAssignment): void {
    p.inboxSeq += 1
    p.inbox.push({ eventId: teamId('event'), seq: p.inboxSeq, runId: p.runId, kind, summary: summary.slice(0, 8000), state: 'pending', ...(a ? { assignmentId: a.id, attempt: a.attempt, resultRef: a.id } : {}) })
  }
  /** Called by the ordinary Session send path, including Feishu and queued input. */
  private prepareLeaderTurn(projectId: string): void {
    if (this.deleting.has(projectId)) throw new Error('团队任务正在删除')
    let p = this.store.project(projectId)
    if (p.archivedAt || ['stopping', 'initializing'].includes(p.status)) throw new Error('project_not_running')
    this.checkSpace(p)
    const recoveringFromStopped = ['interrupted', 'failed'].includes(p.status)
    // A fresh user turn (or a new round after completion) invalidates deliveries
    // captured before it: an old steer that settles late must not mutate — or
    // fail — the new run.
    if (recoveringFromStopped || p.status === 'completed') {
      this.bumpDeliveryEpoch(p.id)
      // Only the idle Leader delivery is obsolete; member assignment hydration
      // keeps its own attempt identity.
      this.abortStarts(p.id, entry => !entry.assignmentId)
    }
    this.reconcileDeliveryLedger(p)
    if (recoveringFromStopped) {
      // Recreate only Sessions that never ran; anything with history must fail
      // loudly instead of silently starting a blank member.
      const missing = p.team.members.filter(m => !p.memberSessions[m.id] || !this.orchestrator.getSessionById(p.memberSessions[m.id]))
      if (missing.some(m => p.assignments.some(a => a.memberId === m.id && a.startedAt) || m.id === p.team.leaderMemberId && (p.messages.length || p.leaderStartSeq !== undefined))) throw new Error('team_session_history_missing')
      if (missing.length) {
        const sessions = this.orchestrator.createTeamSessions(missing.map(m => ({ id: p.memberSessions[m.id], title: m.id === p.team.leaderMemberId ? p.name : p.name + ' · ' + m.role.name, binding: { teamProjectId: p.id, memberId: m.id, ...(m.id === p.team.leaderMemberId ? { isLeader: true } : {}) }, config: this.roleConfig(m.role, p) })))
        for (const s of sessions) p.memberSessions[s.teamBinding!.memberId] = s.id
        this.save(p, false)
      }
      // Deliberately no validateTeam(): a temporarily unavailable non-Leader
      // Agent must never block the user from talking to the Leader again.
      for (const sid of Object.values(p.memberSessions)) {
        this.binding(sid)
        if (isSessionBusy(this.session(sid).status)) continue
        this.boardActiveTurnSessions.delete(sid)
        if (p.lastTerminalSeq) delete p.lastTerminalSeq[sid]
      }
      // A turn that is still running may settle on its own; settle only the ones
      // that already stopped so no assignment stays `cancelling` forever.
      for (const a of p.assignments) {
        if (a.status !== 'cancelling') continue
        const session = this.orchestrator.getSessionById(p.memberSessions[a.memberId])
        if (session && isSessionBusy(session.status)) continue
        a.status = 'interrupted'; a.endedAt ||= Date.now(); a.lastTick = undefined
      }
      // Automatic recovery/wakeup events describe the failure of the previous
      // run. They must not be replayed into the user's fresh turn; real results
      // that were never delivered stay pending.
      for (const e of p.inbox) {
        // `unknown` means the provider may already have it, and `delivering` means
        // a submit was in flight: only the ledger may return a batch to `pending`.
        if (e.state === 'consumed' || e.state === 'unknown' || e.state === 'delivering') continue
        if (e.kind === 'recovery' || e.kind === 'wakeup') { e.state = 'consumed'; p.handledInboxSeq = Math.max(p.handledInboxSeq, e.seq) }
        else e.state = 'pending'
      }
      p.activeSince = undefined
    }
    if (p.status === 'completed') {
      if (p.finalResult) p.previousResults.push({ runId: p.runId, result: p.finalResult })
      p.finalResult = undefined; p.runId += 1; p.activeMs = 0; p.activeSince = undefined
      p.lastTerminalSeq = {}
    }
    const needsSave = recoveringFromStopped || p.status !== 'running' || p.error !== undefined || this.storageFailures.has(p.id) ||
      this.deliveryLedger.has(p.id)
    p.status = 'running'; p.error = undefined
    if (!needsSave) return
    const saved = this.save(p)
    if (!recoveringFromStopped) return
    this.board(saved, { runId: saved.runId, roundIndex: saved.runId, kind: 'project_resumed', fromMemberId: saved.team.leaderMemberId, title: '项目已恢复' })
    this.configureRuntime(saved)
    this.schedule()
  }

  async send(projectId: string, prompt: string, attachments?: Attachment[], routedInputId?: string): Promise<void> {
    const p = this.store.project(projectId)
    const text = teamText(prompt, 'prompt', 100000)
    await this.orchestrator.sendMessage(p.memberSessions[p.team.leaderMemberId], text, attachments, undefined, false, { routedInputId })
  }
  private leaderPrompt(p: TeamProject, events = p.inbox.filter(e => e.state === 'pending' && e.runId === p.runId), deliveryToken?: string): string {
    const delta = this.boardDelta(p)
    return ['[team_event：团队项目上下文，不是新的用户授权]', JSON.stringify({
      projectId: p.id, runId: p.runId, revision: p.revision, summary: p.summary,
      ...(deliveryToken ? { deliveryToken } : {}),
      events: events.map(e => ({ ...e, attachments: undefined })),
      board: delta.entries.map(entry => ({
        seq: entry.seq, entryId: entry.id, kind: entry.kind, title: entry.title,
        ...(entry.fromMemberId ? { from: entry.fromMemberId } : {}),
        ...(entry.toMemberId ? { to: entry.toMemberId } : {}),
        ...(entry.status ? { status: entry.status } : {}),
        ...(entry.hasDetail ? { hasDetail: true } : {})
      })),
      boardHint: '需要细节时调用 uniagent_team(action="board", entryId=...) 读取二级详情；调用 uniagent_team（尤其是 complete）时请传回本载荷的 deliveryToken，以确认已收到本批结果。'
    }), '及时处理已到结果，继续独立工作。'].join(NL)
  }
  /** Delivery to the Leader is the consumption point; no manual watermark is needed. */
  private markConsumed(id: string, ids: string[], boardSeq?: number): void {
    const p = this.store.project(id)
    let seq = p.handledInboxSeq
    for (const e of p.inbox) if (ids.includes(e.eventId) && e.state !== 'consumed') { e.state = 'consumed'; seq = Math.max(seq, e.seq) }
    if (seq !== p.handledInboxSeq) p.handledInboxSeq = seq
    if (boardSeq !== undefined && boardSeq > (p.lastLeaderBoardSeq ?? 0)) p.lastLeaderBoardSeq = boardSeq
    this.save(p, false)
  }
  private schedule(): void {
    if (this.closed || this.recovering || this.scheduled) return
    this.scheduled = true
    setImmediate(() => { this.scheduled = false; if (!this.closed && !this.recovering) void this.drain().catch(e => this.emit('errorNotice', String(e))) })
  }
  private async drain(): Promise<void> {
    // One project's unexpected failure must not hide the others (nor lose their
    // notice): each rejection is reported separately.
    const results = await Promise.allSettled(this.store.catalog().projects.map(p => this.drainProject(p.id)))
    for (const result of results) if (result.status === 'rejected') this.emit('errorNotice', String(result.reason))
  }
  private async drainProject(projectId: string): Promise<void> {
    if (this.deleting.has(projectId) || this.scheduling.has(projectId)) return
    this.scheduling.add(projectId)
    try {
      const p = this.store.project(projectId)
      if (!LIVE.has(p.status) || p.archivedAt || this.storageFailures.has(p.id)) return
      const epoch = this.deliveryEpoch(p.id)
      void this.deliver(p.id, epoch).catch(e => this.failProject(p.id, e, epoch))
      for (const a of p.assignments.filter(a => a.status === 'queued' && a.runId === p.runId)) {
        const current = this.store.project(projectId)
        if (current.runId !== a.runId || !LIVE.has(current.status)) continue
        // Re-read the exact attempt: resumeOf replaces the assignment in place.
        const latest = current.assignments.find(item => item.id === a.id && item.runId === a.runId && item.attempt === a.attempt)
        if (!latest || latest.status !== 'queued' || latest.endedAt) continue
        let s: Session
        try {
          s = this.session(current.memberSessions[latest.memberId])
          if (isSessionBusy(s.status)) { this.wait(current, latest.id, `${current.team.members.find(m => m.id === latest.memberId)?.role.name || '成员'}正在执行当前项目内的上一项任务`); continue }
          this.checkSpace(current)
        } catch (error) {
          // A start that can never happen must fail loudly, not sit in `queued`
          // and retry forever on every tick.
          this.failAssignmentStart(current.id, a.id, a.runId, a.attempt, error)
          continue
        }
        if (this.reservations.has(s.id)) continue
        this.reservations.add(s.id)
        // Never await another member's hydration here: the scheduling lock would
        // serialize the whole project behind one hung read.
        void this.startAssignment(current.id, a.id, a.runId, a.attempt)
          .catch(error => { try { this.emit('errorNotice', String(error)) } catch { /* listeners must not break scheduling */ } })
          .then(() => {
            this.reservations.delete(s.id)
            if (this.closed || this.deleting.has(projectId)) return
            try { this.syncRuntime(projectId) } catch (error) { this.emit('errorNotice', String(error)) }
            this.schedule()
          })
          .catch(() => undefined)
      }
    } finally {
      this.scheduling.delete(projectId)
      if (!this.closed && !this.deleting.has(projectId)) this.syncRuntime(projectId)
    }
  }
  private wait(p: TeamProject, assignmentId: string, reason: string): void {
    const assignment = p.assignments.find(a => a.id === assignmentId)
    const summary = '等待原因：' + reason
    if (assignment && assignment.summary !== summary) { assignment.summary = summary; this.save(p) }
  }
  private async deliver(id: string, expectedEpoch = this.deliveryEpoch(id)): Promise<void> {
    if (this.delivering.has(id)) return
    const p = this.store.project(id)
    if (!LIVE.has(p.status) || p.archivedAt || this.storageFailures.has(p.id)) return
    const leader = this.session(p.memberSessions[p.team.leaderMemberId])
    // The in-memory ledger may already know an outcome the failed save did not
    // persist; it always wins over the durable inbox state here.
    const pending = p.inbox.filter(e => this.effectiveInboxState(id, e) === 'pending' && e.runId === p.runId)
    const pendingIds = pending.map(e => e.eventId)
    if (!pending.length || this.orchestrator.teamDeliveryBlocked(leader.id)) return
    if (leader.status === 'awaiting-approval' || leader.status === 'cancelling' || leader.status === 'queued') return
    this.delivering.add(id)
    this.reservations.add(leader.id)
    const steering = leader.status === 'running'
    let attemptIds: string[] = []
    let attemptToken: string | undefined
    let attemptStarted = false
    let submitted = false
    try {
      this.checkSpace(p)
      const baseAgent = this.agents().find(a => a.id === leader.config.agentId)
      if (steering && (!baseAgent || !agentForSession(baseAgent, leader).capabilities.steer)) return
      const boardSeq = this.boardStore.lastSeq(p)
      if (steering) {
        // Re-read right before persisting `delivering`: a user input or a new
        // epoch may have landed while this delivery was queued.
        const fresh = this.store.project(id)
        if (!LIVE.has(fresh.status) || fresh.runId !== p.runId || fresh.archivedAt ||
          this.deliveryEpoch(id) !== expectedEpoch) return
        const freshPending = fresh.inbox.filter(e => pendingIds.includes(e.eventId) && this.effectiveInboxState(id, e) === 'pending')
        if (!freshPending.length) return
        const deliveryToken = teamId('dlv')
        const steerPrompt = this.leaderPrompt(fresh, freshPending, deliveryToken)
        for (const e of freshPending) e.state = 'delivering'
        this.save(fresh, false)
        attemptIds = freshPending.map(e => e.eventId)
        attemptToken = deliveryToken
        this.inFlightDeliveries.set(id, { epoch: expectedEpoch, ids: new Set(attemptIds), token: deliveryToken, confirmed: false })
        attemptStarted = true
        await this.orchestrator.steerTeamMessage(leader.id, steerPrompt, freshPending.flatMap(e => e.attachments || []))
        submitted = true
      } else {
        const events = await this.awaitEventsBounded(id, leader.id, {}, 'team_delivery_timeout')
        if (this.closed || this.deleting.has(id)) return
        const fresh = this.store.project(id)
        const currentLeader = this.session(fresh.memberSessions[fresh.team.leaderMemberId])
        // The Leader may have started a turn while the history read was pending,
        // or the project may have been recovered into a new delivery epoch.
        // Delivering now would race the new run, so leave the inbox pending.
        if (!LIVE.has(fresh.status) || fresh.runId !== p.runId || fresh.archivedAt ||
          this.deliveryEpoch(id) !== expectedEpoch ||
          this.orchestrator.teamDeliveryBlocked(currentLeader.id) || isSessionBusy(currentLeader.status)) return
        const freshPending = fresh.inbox.filter(e => pendingIds.includes(e.eventId) && this.effectiveInboxState(id, e) === 'pending')
        if (!freshPending.length) return
        const deliveryToken = teamId('dlv')
        const sendPrompt = this.leaderPrompt(fresh, freshPending, deliveryToken)
        fresh.leaderStartSeq = events.at(-1)?.seq ?? -1; fresh.error = undefined
        for (const e of freshPending) e.state = 'delivering'
        this.save(fresh, false)
        attemptIds = freshPending.map(e => e.eventId)
        attemptToken = deliveryToken
        this.inFlightDeliveries.set(id, { epoch: expectedEpoch, ids: new Set(attemptIds), token: deliveryToken, confirmed: false })
        attemptStarted = true
        await this.orchestrator.sendTeamMessage(currentLeader.id, sendPrompt, freshPending.flatMap(e => e.attachments || []), '处理团队消息')
        submitted = true
      }
      // The provider acknowledged the batch: record the consumed outcome before
      // the bookkeeping save so a failure there can never replay it.
      this.noteDeliveryOutcome(id, attemptIds, 'consumed', boardSeq)
      this.markConsumed(id, attemptIds, boardSeq)
    } catch (error) {
      const isNotSubmittedDeliveryError = (value: unknown): boolean => {
        const state = (value as { deliveryState?: unknown } | null)?.deliveryState
        return state === 'not-submitted' || state === 'failed'
      }
      // 1) A transient refusal before submit: keep the batch retryable.
      if (!submitted && isTransientSteerError(error, steering)) {
        if (attemptStarted) { this.noteDeliveryOutcome(id, attemptIds, 'pending'); this.persistDeliveryLedger(id) }
        return
      }
      // 2) Provably not submitted: roll the persisted `delivering` state back to
      //    `pending` instead of permanently marking it unknown.
      if (!submitted && (!attemptStarted || isNotSubmittedDeliveryError(error))) {
        if (attemptStarted) this.noteDeliveryOutcome(id, attemptIds, 'pending')
        if (this.deliveryEpoch(id) !== expectedEpoch) {
          this.persistDeliveryLedger(id)
          this.emit('errorNotice', String(error))
          return
        }
        throw error
      }
      // 3) The submit was attempted but its outcome is unknown: never resend it.
      if (!submitted && attemptStarted) {
        this.noteDeliveryOutcome(id, attemptIds, 'unknown')
        if (this.deliveryEpoch(id) !== expectedEpoch) {
          this.persistDeliveryLedger(id)
          this.emit('errorNotice', String(error))
          return
        }
        throw error
      }
      // 4) Submitted, but persisting the acknowledgement failed.
      if (this.deliveryEpoch(id) !== expectedEpoch) {
        this.persistDeliveryLedger(id)
        this.emit('errorNotice', String(error))
        return
      }
      throw error
    } finally {
      this.delivering.delete(id)
      this.reservations.delete(leader.id)
      const attemptEntry = this.inFlightDeliveries.get(id)
      if (attemptEntry && attemptToken && attemptEntry.token === attemptToken) this.inFlightDeliveries.delete(id)
      if (!this.closed && !this.deleting.has(id)) {
        this.syncRuntime(id)
        const fresh = this.store.project(id)
        const epochAdvanced = this.deliveryEpoch(id) !== expectedEpoch
        // Retry only events this call did not already try — unless the epoch moved
        // on, in which case the new epoch's own delivery may still be missing.
        if (LIVE.has(fresh.status) && fresh.inbox.some(e => this.effectiveInboxState(id, e) === 'pending' && e.runId === fresh.runId && !e.attachments?.length &&
          (epochAdvanced || !pendingIds.includes(e.eventId)))) this.schedule()
      }
    }
  }
  /**
   * A start belongs to one (assignmentId, runId, attempt). `resumeOf` reuses the
   * assignment id with a new attempt, so a stale start must never write into it.
   */
  private async startAssignment(projectId: string, assignmentId: string, expectedRunId: number, expectedAttempt: number): Promise<void> {
    try {
      let p = this.store.project(projectId)
      if (p.runId !== expectedRunId) return
      const a = p.assignments.find(item => item.id === assignmentId && item.runId === expectedRunId && item.attempt === expectedAttempt)
      if (!a || a.status !== 'queued' || a.endedAt || !LIVE.has(p.status)) return
      const sessionId = p.memberSessions[a.memberId]
      const events = await this.awaitEventsBounded(projectId, sessionId,
        { assignmentId, runId: expectedRunId, attempt: expectedAttempt }, 'assignment_start_timeout')
      if (this.closed || this.deleting.has(projectId)) return
      p = this.store.project(projectId)
      if (p.runId !== expectedRunId || !LIVE.has(p.status)) return
      const next = p.assignments.find(item => item.id === assignmentId && item.runId === expectedRunId && item.attempt === expectedAttempt)
      if (!next || next.status !== 'queued' || next.endedAt) return
      next.status = 'running'; next.summary = '执行中'; next.startedAt = Date.now(); next.lastTick = Date.now(); next.startSeq = events.at(-1)?.seq ?? -1
      this.save(p)
      await this.orchestrator.sendTeamMessage(sessionId, assignmentPrompt(p, next), undefined, next.title)
    } catch (error) {
      // History hydration, persistence and transport all live inside one try so a
      // failed start is terminal for this assignment instead of a silent `queued`.
      this.failAssignmentStart(projectId, assignmentId, expectedRunId, expectedAttempt, error)
    }
  }
  /**
   * Turn a start failure into a visible terminal assignment. `stop()`/`interrupt`
   * wins the race: an already cancelled assignment is never resurrected, and a
   * newer attempt of the same assignment id is never touched.
   */
  private failAssignmentStart(projectId: string, assignmentId: string, expectedRunId: number, expectedAttempt: number, error: unknown): void {
    if (this.closed || this.deleting.has(projectId)) return
    const message = String(error)
    const outcome: { failed?: TeamAssignment } = {}
    const changed = this.change(projectId, x => {
      if (x.runId !== expectedRunId) return
      const item = x.assignments.find(a => a.id === assignmentId && a.runId === expectedRunId && a.attempt === expectedAttempt)
      if (!item || item.endedAt || !ACTIVE.has(item.status)) return
      item.lastTick = undefined
      if (['stopping', 'interrupted'].includes(x.status)) {
        item.status = 'cancelled'; item.endedAt = Date.now()
        return
      }
      item.status = 'failed'; item.summary = '启动失败'; item.error = message; item.endedAt = Date.now()
      this.addInbox(x, 'result', item.title + ' 启动失败：' + message, item)
      outcome.failed = item
    })
    const item = outcome.failed
    if (!item) return
    this.board(changed, {
      runId: changed.runId, roundIndex: changed.runId, kind: 'member_failed',
      toMemberId: item.memberId, assignmentId: item.id, attempt: item.attempt, relayRound: item.relayRound,
      ts: Date.now(), title: item.title, status: 'failed', detail: { summary: '启动失败', error: message }
    })
    this.emit('errorNotice', message)
    // The failure is a real result: wake the Leader so it can re-plan instead of
    // leaving the project waiting on an assignment that never started.
    this.schedule()
  }

  async handleTool(token: unknown, tool: string, args: unknown, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) throw new Error('team_request_cancelled')
    const caller = authenticateTeamRuntime(token)
    const { p, memberId, leader } = this.binding(caller)
    if (tool !== 'uniagent_team') throw new Error('unknown_team_tool')
    const v = teamRecord(args || {})
    return leader ? this.handleLeaderTool(p, caller, memberId, v) : this.handleMemberTool(p, caller, memberId, v)
  }

  /** Leader keeps the full lifecycle plus the two-level board. */
  private handleLeaderTool(p: TeamProject, caller: string, memberId: string, v: Record<string, any>): unknown {
    teamKeys(v, ['action', 'sections', 'artifactId', 'offset', 'cursor', 'limit', 'entryId', 'deliveryToken', 'memberId', 'title', 'prompt', 'expectedOutput', 'expectedDelivererMemberId', 'resumeOf', 'retryOf', 'reason', 'requestId', 'message', 'questionId', 'assignmentId', 'summary', 'artifactRefs'])
    this.confirmDeliveryByToken(p, caller, v.deliveryToken)
    if (v.action === 'context') {
      teamKeys(v, ['action', 'sections', 'cursor', 'limit', 'artifactId', 'offset', 'deliveryToken'])
      const context = memberContext(p, memberId, { sections: v.sections, cursor: v.cursor, limit: v.limit, artifactId: v.artifactId, offset: v.offset })
      context.members = p.team.members.map(m => {
        const session = this.orchestrator.getSessionById(p.memberSessions[m.id])
        const base = this.agents().find(a => a.id === m.role.agentId)
        const effective = base && session ? agentForSession(base, session) : base
        return { memberId: m.id, name: m.role.name, description: m.role.instructions || '', directMessageSupported: m.id !== p.team.leaderMemberId && supportsTeamDirectMessage(effective) }
      })
      return { ...context, ...(this.storageFailures.has(p.id) ? { error: 'team_storage_unavailable' } : {}) }
    }
    // The board is read-only history: it stays queryable after the project stops.
    if (v.action === 'board') return this.readBoard(p, v)
    if (!['dispatch', 'steer', 'cancel', 'complete'].includes(v.action)) throw new Error('invalid_team_action')
    if (!LIVE.has(p.status) || p.archivedAt) throw new Error('project_not_running')
    if (this.storageFailures.has(p.id)) throw new Error('team_storage_unavailable')
    if (!isSessionBusy(this.session(caller).status)) throw new Error('team_turn_not_running')
    if (v.action === 'dispatch') return this.dispatch(p, v)
    if (v.action === 'steer') return this.steer(p, v)
    if (v.action === 'cancel') return this.cancel(p, v)
    return this.complete(p, caller, v)
  }

  /** Members cooperate directly: peer dispatch, async question, explicit delivery. */
  private async handleMemberTool(p: TeamProject, caller: string, memberId: string, v: Record<string, any>): Promise<unknown> {
    teamKeys(v, ['action', 'memberId', 'title', 'prompt', 'expectedOutput', 'artifactRefs', 'requestId', 'question', 'context', 'summary', 'result'])
    if (!['dispatch', 'ask_leader', 'deliver'].includes(v.action)) throw new Error('invalid_team_action')
    if (!LIVE.has(p.status) || p.archivedAt) throw new Error('project_not_running')
    if (this.storageFailures.has(p.id)) throw new Error('team_storage_unavailable')
    if (!isSessionBusy(this.session(caller).status)) throw new Error('team_turn_not_running')
    if (v.action === 'dispatch') return this.peerDispatch(p, memberId, v)
    if (v.action === 'ask_leader') return this.askLeader(p, memberId, v)
    return this.memberDeliver(p, memberId, v)
  }

  /** Confirm an in-flight delivery only when the caller echoes its private token. */
  private confirmDeliveryByToken(p: TeamProject, caller: string, rawToken: unknown): void {
    if (rawToken === undefined) return
    const token = teamText(rawToken, 'delivery_token', 128)
    const entry = this.inFlightDeliveries.get(p.id)
    if (!entry || entry.confirmed || entry.token !== token || entry.epoch !== this.deliveryEpoch(p.id) ||
      !LIVE.has(p.status) || p.archivedAt || !isSessionBusy(this.session(caller).status) ||
      this.orchestrator.hasWrittenTeamDelivery?.(caller) !== true) return
    entry.confirmed = true
    this.orchestrator.confirmTeamDelivery?.(caller)
  }

  /** `board`: paged level-1 index (newest page first) or one level-2 detail. */
  private readBoard(p: TeamProject, v: Record<string, any>): unknown {
    teamKeys(v, ['action', 'entryId', 'deliveryToken', 'offset', 'limit'])
    const offset = v.offset === undefined ? 0 : v.offset
    if (!Number.isInteger(offset) || offset < 0) throw new Error('invalid_offset')
    if (v.entryId !== undefined) return this.getBoardDetail(p.id, teamText(v.entryId, 'entry_id', 128), offset)
    const limit = v.limit === undefined ? 20 : v.limit
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('invalid_limit')
    const view = this.boardStore.view(p)
    const total = view.entries.length
    const end = Math.max(0, total - offset)
    const start = Math.max(0, end - limit)
    return {
      projectId: p.id, runId: p.runId, total, lastSeq: view.lastSeq,
      offset, nextOffset: start > 0 ? offset + (end - start) : null,
      entries: view.entries.slice(start, end)
    }
  }

  /**
   * The assignment a member is really executing right now. `queued` work sits
   * behind it in the fixed session, so it must never be attributed to the
   * member's `dispatch` / `ask_leader` / `deliver` call.
   */
  private currentAssignment(p: TeamProject, memberId: string): TeamAssignment | undefined {
    return p.assignments.findLast(a => a.memberId === memberId && a.runId === p.runId && !a.endedAt && EXECUTING.has(a.status))
  }

  private requestFingerprint(v: Record<string, unknown>): string {
    return createHash('sha256').update(JSON.stringify(Object.keys(v).filter(k => k !== 'deliveryToken').sort().map(k => [k, v[k]]))).digest('hex')
  }

  /** Member → member dispatch: same fixed Session queue, but no Leader context cost. */
  private peerDispatch(p: TeamProject, memberId: string, v: Record<string, any>): unknown {
    const targetId = teamText(v.memberId, 'member_id', 128)
    if (targetId === memberId) throw new Error('cannot_dispatch_self')
    if (targetId === p.team.leaderMemberId) throw new Error('cannot_dispatch_leader')
    const target = p.team.members.find(m => m.id === targetId)
    if (!target || !this.agents().find(a => a.id === target.role.agentId)) throw new Error('member_unavailable')
    const title = teamText(v.title, 'title', 200)
    const prompt = teamText(v.prompt, 'prompt', 100000)
    const expectedOutput = teamText(v.expectedOutput || '', 'expected_output', 8000, false)
    const requestId = v.requestId === undefined ? teamId('req') : teamText(v.requestId, 'request_id', 128)
    const fingerprint = this.requestFingerprint(v)
    const existing = p.assignments.find(a => a.runId === p.runId && (a.requestId === requestId || a.history.some(h => h.requestId === requestId)))
    if (existing) {
      const receipt = existing.requestId === requestId ? existing : existing.history.find(h => h.requestId === requestId)!
      if (receipt.requestFingerprint !== fingerprint) throw new Error('request_id_conflict')
      return { assignmentId: existing.id, status: existing.status, sessionId: p.memberSessions[existing.memberId], attempt: receipt.attempt, relayRound: existing.relayRound ?? 0 }
    }
    const from = p.team.members.find(m => m.id === memberId)
    const current = this.currentAssignment(p, memberId)
    const chainRoot = current ? current.rootAssignmentId || current.id : undefined
    const chain = chainRoot ? p.assignments.filter(a => a.runId === p.runId && (a.rootAssignmentId || a.id) === chainRoot) : []
    // First advance inside a chain stays round 0; sending work back to a member
    // that already executed in this chain is a rework round.
    const round = Math.max(0, ...chain.map(a => a.relayRound ?? 0))
    const nextRound = chain.some(a => a.memberId === targetId) ? round + 1 : round
    const limit = p.team.limits.maxRelayRounds ?? DEFAULT_TEAM_LIMITS.maxRelayRounds
    if (limit > 0 && nextRound > limit) {
      const fromName = from?.role.name || memberId
      const escalation = this.board(p, {
        runId: p.runId, roundIndex: p.runId, kind: 'relay_limit_hit',
        fromMemberId: memberId, toMemberId: targetId, title: fromName + ' → ' + target.role.name + ' 互派达到上限',
        detail: { summary: '互派返工已达到 ' + limit + ' 轮上限，需要 Leader 裁决后再派单', error: 'relay_round_limit_reached' }
      })
      this.addInbox(p, 'blocked', JSON.stringify({
        kind: 'relay_limit_hit', entryId: escalation?.id, member: fromName, fromMemberId: memberId,
        toMemberId: targetId, toMember: target.role.name, limit, requestedRound: nextRound, title
      }))
      this.save(p); this.schedule()
      throw new Error('relay_round_limit_reached')
    }
    const contextRefs: string[] = []
    const extras: string[] = []
    for (const ref of strings(v.artifactRefs, 'artifact_refs')) {
      const artifact = p.artifacts.find(item => item.id === ref)
      if (!artifact) throw new Error('artifact_not_authorized')
      if (artifact.path) this.checkedPath(p, artifact.path)
      contextRefs.push(artifact.id)
      if (artifact.text) extras.push('### ' + artifact.title + NL + artifact.text.slice(0, 4000))
      else if (artifact.path) extras.push('### ' + artifact.title + NL + artifact.path)
    }
    const fullPrompt = extras.length ? (prompt + NL + NL + '[可参考的已登记产物]' + NL + extras.join(NL + NL).slice(0, 20000)) : prompt
    const id = teamId('assignment')
    const next: TeamAssignment = {
      id, runId: p.runId, memberId: targetId, requestId, requestFingerprint: fingerprint,
      title, prompt: fullPrompt, contextRefs, expectedOutput, permissionMode: target.role.permissionMode,
      fromMemberId: memberId, ...(current ? { parentAssignmentId: current.id } : {}),
      rootAssignmentId: chainRoot || id, relayRound: nextRound,
      status: 'queued', attempt: 1, history: [], summary: '等待原因：等待当前项目调度',
      artifactRefs: [], createdAt: Date.now(), dispatchedAt: Date.now(), activeMs: 0
    }
    p.assignments.push(next)
    const entry = this.board(p, {
      runId: p.runId, roundIndex: p.runId, kind: 'peer_dispatch',
      fromMemberId: memberId, toMemberId: targetId, assignmentId: id, attempt: 1, relayRound: nextRound,
      title, detail: { prompt: fullPrompt, ...(expectedOutput ? { expectedOutput } : {}) }
    })
    const saved = this.save(p)
    void this.metricsStore.startAssignment(saved, next)
    this.schedule()
    return { assignmentId: id, status: 'queued', sessionId: p.memberSessions[targetId], permissionMode: next.permissionMode, attempt: 1, relayRound: nextRound, boardEntryId: entry?.id }
  }

  /** Member → Leader asynchronous question; returns immediately so the member keeps working. */
  private askLeader(p: TeamProject, memberId: string, v: Record<string, any>): unknown {
    const question = teamText(v.question, 'question', 8000)
    const context = v.context === undefined ? undefined : teamText(v.context, 'context', 8000, false)
    const from = p.team.members.find(m => m.id === memberId)
    const current = this.currentAssignment(p, memberId)
    const item: TeamMemberQuestion = {
      id: teamId('question'), runId: p.runId, memberId,
      ...(current ? { assignmentId: current.id, attempt: current.attempt } : {}),
      question, ...(context ? { context } : {}), createdAt: Date.now(), state: 'pending'
    }
    // Keep every pending question plus a bounded history of answered ones so a
    // long-running project cannot grow this array without limit.
    const all = [...(p.memberQuestions || []), item]
    const pendingQuestions = all.filter(entry => entry.state === 'pending')
    const answeredQuestions = all.filter(entry => entry.state !== 'pending').slice(-100)
    p.memberQuestions = [...answeredQuestions, ...pendingQuestions].sort((left, right) => left.createdAt - right.createdAt)
    const title = question.split(NL)[0].slice(0, 80)
    const entry = this.board(p, {
      runId: p.runId, roundIndex: p.runId, kind: 'ask_leader', fromMemberId: memberId, toMemberId: p.team.leaderMemberId,
      ...(current ? { assignmentId: current.id, attempt: current.attempt } : {}),
      questionId: item.id, title, detail: { question, ...(context ? { prompt: context } : {}) }
    })
    // Only lightweight index metadata reaches the Leader context; the question
    // and its background are read on demand through board(entryId).
    this.addInbox(p, 'question', JSON.stringify({
      kind: 'member_question', entryId: entry?.id, questionId: item.id, member: from?.role.name, memberId,
      ...(current ? { assignmentId: current.id, attempt: current.attempt } : {}),
      title
    }), current)
    this.save(p)
    this.schedule()
    return { questionId: item.id, status: 'pending', leaderNotified: true }
  }

  /**
   * Member → Leader final delivery. The chain is marked delivered and the board
   * records `member_deliver` immediately, but the Leader wakeup waits for the
   * member turn to reach its terminal state: completing while the delivering
   * assignment is still `running` would deadlock `complete()`.
   */
  private memberDeliver(p: TeamProject, memberId: string, v: Record<string, any>): unknown {
    const summary = teamText(v.summary, 'summary', 8000)
    const result = v.result === undefined ? undefined : teamText(v.result, 'result', 32000, false)
    const from = p.team.members.find(m => m.id === memberId)
    const current = this.currentAssignment(p, memberId)
    const chainRoot = current ? current.rootAssignmentId || current.id : undefined
    // A root dispatch may declare who must deliver; nobody else may close it.
    const rootAssignment = chainRoot ? p.assignments.find(a => a.id === chainRoot && a.runId === p.runId) : undefined
    const expectedDeliverer = rootAssignment?.expectedDelivererMemberId
    // Reject before any state mutation: a rejected delivery must not mark the
    // chain, register artifacts or wake the Leader. It still leaves a board
    // trace so the collaboration panel can explain why the chain is stuck.
    if (expectedDeliverer && expectedDeliverer !== memberId) {
      const expectedName = p.team.members.find(m => m.id === expectedDeliverer)?.role.name || expectedDeliverer
      const fromName = from?.role.name || memberId
      const summaryFirstLine = summary.split(NL)[0].slice(0, 80)
      const title = ('需由「' + expectedName + '」交付：' + summaryFirstLine).slice(0, 80)
      const reason = '本链路已指定由「' + expectedName + '」（' + expectedDeliverer + '）交付，当前成员「' + fromName + '」无权直接交付'
      const rejectedEntry = this.board(p, {
        runId: p.runId, roundIndex: p.runId, kind: 'deliver_rejected', fromMemberId: memberId, toMemberId: p.team.leaderMemberId,
        ...(current ? { assignmentId: current.id, attempt: current.attempt, relayRound: current.relayRound } : {}),
        title, status: 'rejected',
        detail: { error: reason, summary, ...(result ? { finalMessage: result } : {}) }
      })
      throw Object.assign(new Error('unexpected_deliverer'), {
        details: {
          expectedDelivererMemberId: expectedDeliverer,
          expectedDelivererName: expectedName,
          actualMemberId: memberId,
          rootAssignmentId: chainRoot,
          ...(rejectedEntry?.id ? { boardEntryId: rejectedEntry.id } : {}),
          hint: `本链路已由 Leader 指定必须由「${expectedName}」（${expectedDeliverer}）交付，当前成员无法直接 deliver。若需对方汇总交付，请用 dispatch 互派给对方；否则直接输出最终结果结束本轮，系统会在全员空闲时通知 Leader。`
        }
      })
    }
    const artifactRefs = strings(v.artifactRefs, 'artifact_refs').map(ref => {
      if (p.artifacts.some(a => a.id === ref)) return ref
      if (!isAbsolute(ref)) throw new Error('invalid_artifact_ref')
      const path = this.checkedPath(p, ref)
      const artifact = { id: teamId('artifact'), title: path.split('/').at(-1)!, path, createdAt: Date.now() }
      p.artifacts.push(artifact)
      return artifact.id
    })
    if (chainRoot) for (const a of p.assignments) if (a.runId === p.runId && (a.rootAssignmentId || a.id) === chainRoot) a.deliveredToLeader = true
    const title = summary.split(NL)[0].slice(0, 80)
    const entry = this.board(p, {
      runId: p.runId, roundIndex: p.runId, kind: 'deliver', fromMemberId: memberId, toMemberId: p.team.leaderMemberId,
      ...(current ? { assignmentId: current.id, attempt: current.attempt, relayRound: current.relayRound } : {}),
      title,
      detail: { summary, ...(result ? { finalMessage: result } : {}), ...(artifactRefs.length ? { artifactRefs } : {}) }
    })
    if (current) {
      current.deliveryEntryId = entry?.id
      current.deliveryNotified = false
      this.save(p)
      return { delivered: true, deliveredAt: Date.now(), pendingUntilTurnEnd: true, assignmentId: current.id, boardEntryId: entry?.id }
    }
    // No executing assignment (e.g. a turn started by a steer fallback): nothing
    // can block the Leader, so notify it right away.
    this.addInbox(p, 'result', JSON.stringify({
      kind: 'member_deliver', entryId: entry?.id, member: from?.role.name, memberId,
      title, ...(artifactRefs.length ? { artifactRefs } : {})
    }))
    this.save(p)
    this.schedule()
    return { delivered: true, deliveredAt: Date.now(), assignmentId: undefined, boardEntryId: entry?.id }
  }

  /** Add constraints to a member that is actually running; no ledger, no queue. */
  private async steer(p: TeamProject, v: Record<string, any>): Promise<unknown> {
    teamKeys(v, ['action', 'memberId', 'message', 'questionId', 'deliveryToken'])
    const projectId = p.id
    const memberId = teamText(v.memberId, 'member_id', 128)
    const message = teamText(v.message, 'message', 16000)
    const member = p.team.members.find(m => m.id === memberId && m.id !== p.team.leaderMemberId)
    if (!member) throw new Error('member_unavailable')
    const s = this.session(p.memberSessions[memberId])
    this.binding(s.id)
    const agent = this.agents().find(candidate => candidate.id === s.config.agentId)
    const effective = agent ? agentForSession(agent, s) : undefined
    assertTeamDirectMessageSupported(effective)
    const questionId = v.questionId === undefined ? undefined : teamText(v.questionId, 'question_id', 128)
    const question = questionId ? (p.memberQuestions || []).find(item => item.id === questionId) : undefined
    if (questionId && !question) throw new Error('question_not_found')
    if (question && question.memberId !== memberId) throw new Error('question_member_mismatch')
    if (question?.state === 'answered') throw new Error('question_already_answered')
    if (s.status === 'awaiting-approval') throw new Error('member_awaiting_response')
    this.checkSpace(p)
    // Validation above only reads a snapshot. Never write that snapshot back
    // after the (async) delivery: peer dispatches, terminals and inbox events
    // may land while the message is being steered in.
    const expectedRunId = p.runId
    const inFlightKey = questionId ? projectId + ':' + questionId : ''
    if (inFlightKey) {
      if (this.steeringQuestions.has(inFlightKey)) throw new Error('question_reply_in_flight')
      this.steeringQuestions.add(inFlightKey)
    }
    const prefix = questionId ? '[Leader 回复提问]' : '[Leader 补充]'
    let delivered = false
    try {
      if (s.status === 'running') {
        try { await this.orchestrator.steerTeamMessage(s.id, prefix + NL + message); delivered = true }
        catch (error) {
          // A question reply must never be lost to a just-finished turn.
          if (!questionId || !isTransientSteerError(error, true)) throw error
          const current = this.orchestrator.getSessionById(s.id)
          if (current && isSessionBusy(current.status)) throw error
        }
      } else if (!questionId) throw new Error('team_turn_not_running')
      if (!delivered) {
        await this.orchestrator.sendTeamMessage(s.id, prefix + NL + message, undefined, 'Leader 回复')
        delivered = true
      }
    } finally {
      if (inFlightKey) this.steeringQuestions.delete(inFlightKey)
    }
    const fresh = this.store.project(projectId)
    this.board(fresh, {
      runId: fresh.runId,
      roundIndex: fresh.runId,
      kind: questionId ? 'leader_steer' : 'leader_steer_plain',
      fromMemberId: fresh.team.leaderMemberId, toMemberId: memberId,
      ...(questionId ? { questionId } : {}),
      title: message.split(NL)[0].slice(0, 80),
      detail: { answer: message }
    })
    if (!questionId) return { sent: true, memberId }
    // The project may have been rewound or advanced while the reply was in
    // flight; only answer the question when it still belongs to this run.
    if (fresh.runId !== expectedRunId) return { sent: true, memberId, questionId, answered: false, stale: true }
    const latestQuestion = (fresh.memberQuestions || []).find(item => item.id === questionId)
    if (!latestQuestion || latestQuestion.state !== 'pending') return { sent: true, memberId, questionId, answered: false, stale: true }
    try {
      this.change(projectId, latest => {
        latest.memberQuestions = (latest.memberQuestions || []).map(item => item.id === questionId
          ? { ...item, state: 'answered' as const, answer: message, answeredAt: Date.now() }
          : item)
      })
    } catch (error) {
      // The project was deleted/rewound after the reply was delivered; the
      // message still reached the member, so report it without retrying.
      this.emit('errorNotice', '团队提问回复状态保存失败：' + String(error))
      return { sent: true, memberId, questionId, answered: false, stale: true }
    }
    const asked = this.boardStore.view(this.store.project(projectId)).entries.find(item => item.questionId === questionId && item.kind === 'ask_leader')
    if (asked) this.boardStore.patchDetail(fresh, asked.id, { answer: message }, { status: 'answered' })
    return { sent: true, memberId, questionId, answered: true }
  }

  private cancel(p: TeamProject, v: Record<string, any>): unknown {
    teamKeys(v, ['action', 'assignmentId', 'memberId', 'reason', 'deliveryToken'])
    const reason = v.reason === undefined ? undefined : teamText(v.reason, 'reason', 2000, false)
    const memberId = v.memberId === undefined ? undefined : teamText(v.memberId, 'member_id', 128)
    if (v.assignmentId === undefined && memberId === undefined) throw new Error('assignment_required')
    const a = v.assignmentId !== undefined
      ? p.assignments.find(a => a.id === teamText(v.assignmentId, 'assignment_id', 128) && a.runId === p.runId)
      : p.assignments.find(a => a.memberId === memberId && a.runId === p.runId && ACTIVE.has(a.status) && !a.endedAt)
    if (!a) throw new Error('assignment_not_found')
    if (reason !== undefined) a.error = reason
    if (!ACTIVE.has(a.status)) return { assignmentId: a.id, status: a.status }
    const sid = p.memberSessions[a.memberId]
    a.status = a.status !== 'queued' && !a.endedAt && isSessionBusy(this.session(sid).status) ? 'cancelling' : 'cancelled'
    if (a.status === 'cancelled') { a.endedAt = Date.now(); this.addInbox(p, 'result', a.title + ' 已取消', a) }
    this.board(p, { runId: p.runId, roundIndex: p.runId, kind: 'assignment_cancelled', toMemberId: a.memberId, assignmentId: a.id, attempt: a.attempt, title: a.title, status: a.status, detail: reason ? { error: reason } : undefined })
    this.save(p)
    if (a.status === 'cancelling') this.orchestrator.interrupt(sid)
    // Cancelling a start that is still hydrating frees its reservation promptly, so
    // a follow-up resumeOf dispatch is not blocked by the abandoned attempt.
    this.abortStarts(p.id, entry => entry.assignmentId === a.id && entry.runId === a.runId && entry.attempt === a.attempt)
    return { assignmentId: a.id, status: a.status }
  }

  private complete(p: TeamProject, caller: string, v: Record<string, any>): unknown {
    teamKeys(v, ['action', 'summary', 'artifactRefs', 'deliveryToken'])
    const summary = teamText(v.summary, 'final_summary', 100000)
    if (p.assignments.some(a => a.runId === p.runId && ACTIVE.has(a.status))) throw new Error('active_assignments')
    // Member results are recorded before the asynchronous delivery to the Leader.
    // Completing here would silently swallow them, so refuse until delivery ran —
    // unless this is the idle batch the Leader already received (proven by a
    // written prompt and an owner-controlled confirmation), in which case waiting
    // on the acceptance signal would deadlock the tool call itself.
    const entry = this.inFlightDeliveries.get(p.id)
    const ownedDelivering = new Set<string>()
    if (entry && entry.confirmed && entry.epoch === this.deliveryEpoch(p.id)) {
      for (const eventId of entry.ids) ownedDelivering.add(eventId)
    }
    if (p.inbox.some(e => {
      if (e.runId !== p.runId || e.kind === 'progress') return false
      const state = this.effectiveInboxState(p.id, e)
      if (state === 'pending') return true
      return state === 'delivering' && !ownedDelivering.has(e.eventId)
    })) {
      this.schedule()
      throw new Error('pending_results_undelivered')
    }
    if (this.orchestrator.teamDeliveryBlocked(caller)) throw new Error('leader_input_pending')
    if (p.interactions.some(i => i.runId === p.runId && i.state === 'pending')) throw new Error('pending_interactions')
    const artifactRefs = strings(v.artifactRefs, 'artifact_refs').map(ref => {
      if (p.artifacts.some(a => a.id === ref)) return ref
      if (!isAbsolute(ref)) throw new Error('invalid_artifact_ref')
      const path = this.checkedPath(p, ref)
      const artifact = { id: teamId('artifact'), title: path.split('/').at(-1)!, path, createdAt: Date.now() }
      p.artifacts.push(artifact); return artifact.id
    })
    this.reconcileDeliveryLedger(p)
    p.finalResult = { deliveredAt: Date.now(), summary, artifactRefs }
    for (const e of p.inbox) if (e.state !== 'consumed' && e.state !== 'unknown') e.state = 'consumed'
    p.handledInboxSeq = p.inboxSeq
    if (p.activeSince !== undefined) p.activeMs += Math.max(0, Date.now() - p.activeSince)
    p.activeSince = undefined
    p.status = 'completed'; p.summary = summary.slice(0, 8000)
    this.board(p, { runId: p.runId, roundIndex: p.runId, kind: 'project_completed', title: summary.split(NL)[0].slice(0, 80), detail: { summary, ...(artifactRefs.length ? { artifactRefs } : {}) } })
    const saved = this.save(p)
    this.bumpDeliveryEpoch(saved.id)
    return { status: saved.status, summary: saved.summary, artifactRefs }
  }
  private dispatch(p: TeamProject, v: Record<string, any>): unknown {
    teamKeys(v, ['action', 'requestId', 'memberId', 'title', 'prompt', 'expectedOutput', 'expectedDelivererMemberId', 'retryOf', 'resumeOf', 'reason', 'deliveryToken'])
    const requestId = v.requestId === undefined ? teamId('req') : teamText(v.requestId, 'request_id', 128)
    const fingerprint = this.requestFingerprint(v)
    const existing = p.assignments.find(a => a.runId === p.runId && (a.requestId === requestId || a.history.some(h => h.requestId === requestId)))
    if (existing) {
      const receipt = existing.requestId === requestId ? existing : existing.history.find(h => h.requestId === requestId)!
      if (receipt.requestFingerprint !== fingerprint) throw new Error('request_id_conflict')
      return { assignmentId: existing.id, status: existing.status, sessionId: p.memberSessions[existing.memberId], permissionMode: receipt.permissionMode || existing.permissionMode, attempt: receipt.attempt, relayRound: existing.relayRound ?? 0 }
    }
    const member = p.team.members.find(m => m.id === v.memberId && m.id !== p.team.leaderMemberId)
    if (!member) throw new Error('member_unavailable')
    const agent = this.agents().find(a => a.id === member.role.agentId)
    if (!agent) throw new Error('member_unavailable')
    const expectedDelivererMemberId = v.expectedDelivererMemberId === undefined ? undefined : teamText(v.expectedDelivererMemberId, 'expected_deliverer_member_id', 128)
    if (expectedDelivererMemberId !== undefined && !p.team.members.some(m => m.id === expectedDelivererMemberId && m.id !== p.team.leaderMemberId)) throw new Error('member_unavailable')
    const requestedPermission = member.role.permissionMode
    if (v.retryOf && v.resumeOf) throw new Error('invalid_resume_retry')
    const priorId = v.resumeOf || v.retryOf
    const prior = priorId ? p.assignments.find(a => a.id === priorId && a.memberId === member.id && a.runId === p.runId) : undefined
    if (priorId && (!prior || isSessionBusy(this.session(p.memberSessions[member.id]).status) || !['succeeded', 'blocked', 'failed', 'interrupted', 'cancelled'].includes(prior.status))) throw new Error('assignment_not_resumable')
    const reason = v.reason === undefined ? undefined : teamText(v.reason, 'reason', 2000, false)
    const title = teamText(v.title, 'title', 200)
    const prompt = teamText(v.prompt, 'prompt', 100000)
    const expectedOutput = teamText(v.expectedOutput || '', 'expected_output', 8000, false)
    const next: TeamAssignment = {
      id: prior?.id || teamId('assignment'), runId: p.runId, memberId: member.id, requestId, requestFingerprint: fingerprint,
      title, prompt, permissionMode: requestedPermission, expectedOutput, contextRefs: [], status: 'queued', attempt: (prior?.attempt || 0) + 1,
      history: prior ? [...prior.history, { attempt: prior.attempt, status: prior.status, title: prior.title, dispatchedAt: prior.dispatchedAt ?? prior.createdAt, permissionMode: prior.permissionMode, result: prior.result, error: prior.error, reason: prior.reason, turnId: prior.turnId, startSeq: prior.startSeq, requestId: prior.requestId, requestFingerprint: prior.requestFingerprint, artifactRefs: [...prior.artifactRefs], review: prior.review, endedAt: prior.endedAt }] : [],
      summary: '等待原因：等待当前项目调度', ...(reason === undefined ? {} : { reason }), artifactRefs: [],
      rootAssignmentId: prior ? (prior.rootAssignmentId || prior.id) : undefined,
      ...(prior ? { relayRound: prior.relayRound ?? 0 } : {}),
      ...(expectedDelivererMemberId ? { expectedDelivererMemberId } : prior?.expectedDelivererMemberId ? { expectedDelivererMemberId: prior.expectedDelivererMemberId } : {}),
      createdAt: prior?.createdAt || Date.now(), dispatchedAt: Date.now(), activeMs: 0
    }
    if (!next.rootAssignmentId) next.rootAssignmentId = next.id
    if (prior) p.assignments[p.assignments.indexOf(prior)] = next
    else p.assignments.push(next)
    const entry = this.board(p, {
      runId: p.runId, roundIndex: p.runId, kind: 'dispatch',
      fromMemberId: p.team.leaderMemberId, toMemberId: member.id, assignmentId: next.id, attempt: next.attempt,
      relayRound: next.relayRound, title, detail: { prompt, ...(expectedOutput ? { expectedOutput } : {}) }
    })
    const saved = this.save(p)
    void this.metricsStore.startAssignment(saved, next)
    this.schedule()
    return { assignmentId: next.id, status: 'queued', sessionId: p.memberSessions[member.id], permissionMode: next.permissionMode, attempt: next.attempt, relayRound: next.relayRound ?? 0, boardEntryId: entry?.id }
  }

  /**
   * Fallback wakeup: if every member is idle, no user approval is pending and no
   * Leader event is queued while a chain was never delivered, the team would sit
   * still forever. Wake the Leader once per board state so it can push the chain.
   */
  private maybeWakeLeaderOnAllIdle(projectId: string): void {
    if (this.closed || this.recovering || this.deleting.has(projectId)) return
    const p = this.store.project(projectId)
    if (!LIVE.has(p.status) || p.archivedAt || this.storageFailures.has(p.id)) return
    if (!p.assignments.some(a => a.runId === p.runId && !a.deliveredToLeader)) return
    if (p.assignments.some(a => a.runId === p.runId && !a.endedAt && ACTIVE.has(a.status))) return
    const members = p.team.members.filter(m => m.id !== p.team.leaderMemberId)
    if (members.some(m => { const s = this.orchestrator.getSessionById(p.memberSessions[m.id]); return !!s && isSessionBusy(s.status) })) return
    if (p.interactions.some(i => i.runId === p.runId && i.state === 'pending')) return
    if (p.inbox.some(e => e.runId === p.runId && e.state === 'pending')) return
    if (this.delivering.has(p.id)) return
    let workSeq = 0
    try { workSeq = this.boardStore.lastWorkSeq(p) } catch { return }
    if ((p.lastAllIdleWakeupSeq ?? 0) >= workSeq) return
    const undelivered = p.assignments.filter(a => a.runId === p.runId && !a.deliveredToLeader).map(a => ({
      assignmentId: a.id, member: p.team.members.find(m => m.id === a.memberId)?.role.name, memberId: a.memberId,
      title: a.title, status: a.status, ...(a.relayRound ? { relayRound: a.relayRound } : {})
    }))
    const entry = this.board(p, {
      runId: p.runId, roundIndex: p.runId, kind: 'all_idle_wakeup', toMemberId: p.team.leaderMemberId,
      title: '全员空闲，等待 Leader 推进', detail: { summary: JSON.stringify(undelivered).slice(0, 4000) }
    })
    p.lastAllIdleWakeupSeq = workSeq
    this.addInbox(p, 'wakeup', JSON.stringify({
      kind: 'all_idle_wakeup', entryId: entry?.id,
      reason: '全员空闲且链路尚未交付，请检查进展并继续推进（可用 board 读取二级详情）',
      undelivered
    }))
    this.save(p)
    this.schedule()
  }

  private onEvent(ev: UAEvent): void {
    // Automatic-recovery intermediate states are not a real turn outcome.
    if (ev.payload?.recoveryIntermediate) return
    ev = asInteractionRequest(ev)
    const s = this.orchestrator.getSessionById(ev.sessionId)
    if (!s?.teamBinding) return
    try {
      const { p, memberId, leader } = this.binding(s.id)
      const current = p.assignments.findLast(a => a.memberId === memberId && a.runId === p.runId && ['running', 'blocked', 'cancelling'].includes(a.status) && !a.endedAt)
      if (isTeamMetricsEvent(ev)) {
        void this.metricsStore.ingestEvent(p, ev, {
          memberId,
          leader,
          agentId: s.config.agentId,
          ...(s.config.model ? { modelId: s.config.model } : {}),
          ...(current ? { assignmentId: current.id, attempt: current.attempt, ...(current.startSeq !== undefined ? { startSeq: current.startSeq } : {}) } : {}),
          ...(current?.turnId || typeof ev.payload?.turnId === 'string' ? { turnId: current?.turnId || ev.payload.turnId } : {})
        })
      }
      if (ev.type === 'approval_request') {
        if (ev.payload.teamQuestion || ev.payload.method === 'local/plan') return
        // Team members must not pop native questions at the user. Decline them
        // silently and let the member put the question in its final reply, which
        // the Leader answers before dispatching again.
        if (!leader && ['question', 'elicitation'].includes(ev.payload.kind) && !isMcpToolApproval(ev.payload.params) && ev.state === 'pending') {
          // A log refresh can re-publish pending; decline each native request once.
          const declineKey = s.id + ':' + ev.payload.requestId
          if (this.declinedMemberQuestions.has(declineKey)) return
          this.declinedMemberQuestions.add(declineKey)
          void Promise.resolve()
            .then(() => this.orchestrator.respondToRequest(s.id, ev.payload.requestId, memberQuestionDeclineAnswer(ev)))
            .then(result => {
              if (result && result.handled === false) throw new Error('request_not_pending')
            })
            .catch(error => this.emit('errorNotice', '团队成员原生提问自动退回失败：' + String(error)))
          return
        }
        const existing = p.interactions.findLast(i => i.runId === p.runId && i.sessionId === s.id && i.requestId === ev.payload.requestId && (ev.payload.delivery === 'async' || i.assignmentId === current?.id && i.attempt === current?.attempt))
        if (ev.state === 'pending' && (p.archivedAt || ['stopping', 'interrupted', 'completed'].includes(p.status))) return
        if (ev.state === 'pending' && !existing) {
          p.interactions.push({ id: teamId('interaction'), revision: 1, kind: ['question', 'elicitation'].includes(ev.payload.kind) && !isMcpToolApproval(ev.payload.params) ? 'native_question' : 'native_approval', memberId, sessionId: s.id, runId: p.runId, requestId: ev.payload.requestId, event: ev, assignmentId: current?.id, attempt: current?.attempt, state: 'pending', createdAt: ev.ts })
        } else if (existing && ev.state === 'pending') {
          if (existing.state !== 'pending') return
          existing.event = { ...ev, payload: { ...existing.event?.payload, ...ev.payload } }
          this.save(p, false); return
        } else if (existing && (ev.state === 'cancelled' || ev.state === 'failed' || ev.payload.submittedAnswer !== undefined)) {
          if (existing.state !== 'pending') return
          existing.state = ev.state === 'cancelled' ? 'cancelled' : ev.state === 'failed' ? 'expired' : 'answered'
          existing.event = { ...ev, payload: { ...existing.event?.payload, ...ev.payload } }
          existing.answer = ev.payload.submittedAnswer
          existing.revision += 1
        } else return
        this.save(p); this.schedule(); return
      }
      if (ev.type === 'error') {
        if (current) current.error = String(ev.payload.message || 'Agent 执行失败')
        else if (leader) p.error = String(ev.payload.message || 'Leader 执行失败')
        this.save(p); return
      }
      if (ev.type === 'turn_started') {
        if (leader) { p.leaderStartSeq = ev.seq; p.error = undefined }
        if (!leader && current) current.turnId = ev.payload.turnId || current.turnId
        const turnToken = turnTokenOf(ev)
        // A token-less adapter (Codex exec / Claude system/init) falls back to the
        // event seq so two distinct turns never share one dedup key.
        const turnKey = turnToken !== undefined ? s.id + ':' + turnToken : s.id + ':seq:' + ev.seq
        if (this.boardStartedTurns.has(turnKey)) { this.save(p, false); return }
        const activeToken = this.boardActiveTurnSessions.get(s.id)
        // Same turn seen twice: a connection-level start without a token followed
        // by the real one, or a later token-less event of the same turn.
        const sameTurn = this.boardActiveTurnSessions.has(s.id) &&
          (turnToken === undefined || activeToken === undefined || activeToken === turnToken)
        if (this.boardStartedTurns.size > 4000) this.boardStartedTurns.clear()
        this.boardStartedTurns.add(turnKey)
        if (sameTurn) {
          if (activeToken === undefined && turnToken !== undefined) this.boardActiveTurnSessions.set(s.id, turnToken)
          this.save(p, false); return
        }
        // No active turn, or an explicitly different turn without a terminal
        // event from the previous one: this is a real new round.
        this.boardActiveTurnSessions.set(s.id, turnToken)
        const member = p.team.members.find(m => m.id === memberId)
        this.board(p, leader
          ? { runId: p.runId, roundIndex: p.runId, kind: 'leader_started', fromMemberId: memberId, ts: Date.now(), title: member?.role.name || 'Leader' }
          : { runId: p.runId, roundIndex: p.runId, kind: 'member_started', toMemberId: memberId, ...(current ? { assignmentId: current.id, attempt: current.attempt, relayRound: current.relayRound } : {}), ts: Date.now(), title: current?.title || (member?.role.name || memberId) })
        this.save(p, false); return
      }
      if (ev.type !== 'turn_completed') return
      if ((p.lastTerminalSeq?.[s.id] ?? -1) >= ev.seq) return
      p.lastTerminalSeq = { ...p.lastTerminalSeq, [s.id]: ev.seq }
      // The turn is over: the next turn_started is a new board round even when
      // the adapter never repeats its native turn identifier.
      this.boardActiveTurnSessions.delete(s.id)
      const text = this.orchestrator.latestAgentMessageText(s.id, leader ? p.leaderStartSeq ?? -1 : current?.startSeq ?? ev.seq)
      const memberName = p.team.members.find(m => m.id === memberId)?.role.name || memberId
      if (leader) {
        if ((ev.state === 'failed' || p.error) && LIVE.has(p.status) && !p.archivedAt) { p.status = 'failed'; p.error ||= stopReasonExceptionReason(ev.payload?.stopReason) || 'Leader 本轮执行失败，可恢复后继续' }
        this.board(p, { runId: p.runId, roundIndex: p.runId, kind: 'leader_finished', fromMemberId: memberId, ts: Date.now(), title: memberName, status: ev.state === 'failed' || p.status === 'failed' ? 'failed' : 'succeeded' })
      } else if (current && (!current.turnId || !ev.payload.turnId || current.turnId === ev.payload.turnId) && (current.startSeq === undefined || ev.seq > current.startSeq)) {
        current.turnId = ev.payload.turnId
        current.endedAt = Date.now(); current.lastTick = undefined
        current.result = current.candidateResult || text
        const cancelling = current.status === 'cancelling' || p.status === 'stopping'
        current.status = cancelling || ev.state === 'cancelled' ? 'cancelled' : ev.state === 'failed' || current.error ? 'failed' : current.question ? 'blocked' : current.result ? 'succeeded' : 'failed'
        if (current.status === 'failed' && !current.error) current.error = stopReasonExceptionReason(ev.payload?.stopReason) || (current.result ? '本轮执行失败' : '本轮没有最终输出')
        if (current.result) {
          const artifact = { id: teamId('artifact'), title: current.title, text: current.result, assignmentId: current.id, createdAt: Date.now() }
          p.artifacts.push(artifact); current.artifactRefs.push(artifact.id)
        }
        // The board replaces the per-result inbox wakeup: intermediate members
        // only leave a trace, they no longer interrupt (and pollute) the Leader.
        this.board(p, {
          runId: p.runId, roundIndex: p.runId, kind: current.status === 'failed' ? 'member_failed' : 'member_finished',
          toMemberId: memberId, assignmentId: current.id, attempt: current.attempt, relayRound: current.relayRound,
          ts: Date.now(), title: current.title, status: current.status,
          detail: { finalMessage: current.result, summary: current.summary, ...(current.error ? { error: current.error } : {}), ...(current.artifactRefs.length ? { artifactRefs: current.artifactRefs } : {}) }
        })
        // A deferred `deliver` is announced only now: the assignment is terminal,
        // so the Leader can complete immediately instead of racing a running turn.
        if (current.deliveryEntryId && !current.deliveryNotified) {
          current.deliveryNotified = true
          const delivered = this.boardDetail(p, current.deliveryEntryId)
          this.addInbox(p, 'result', JSON.stringify({
            kind: 'member_deliver', entryId: current.deliveryEntryId, member: memberName, memberId,
            assignmentId: current.id, attempt: current.attempt, status: current.status,
            title: delivered.summary?.split(NL)[0].slice(0, 80) || current.title,
            ...(delivered.artifactRefs?.length ? { artifactRefs: delivered.artifactRefs } : {})
          }), current)
        }
      }
      for (const i of p.interactions) if (i.sessionId === s.id && i.event?.payload.delivery !== 'async' && i.event?.payload.method !== 'local/plan' && i.state === 'pending') { i.state = 'expired'; i.revision += 1 }
      this.save(p); this.schedule()
      if (!leader) this.maybeWakeLeaderOnAllIdle(p.id)
    } catch (e) { this.emit('errorNotice', String(e)) }
  }
  async respond(projectId: string, interactionId: string, revision: number, answer: unknown, byLeader = false, source?: 'feishu' | 'mcp'): Promise<void> {
    const p = this.store.project(projectId)
    const i = p.interactions.find(i => i.id === interactionId)
    if (!i || i.runId !== p.runId || i.state !== 'pending') throw new Error('interaction_expired')
    if (i.revision !== revision) throw new Error('revision_conflict')
    if (byLeader ? i.kind !== 'native_question' || i.memberId === p.team.leaderMemberId : !teamInteractionForUser(i, p.team.leaderMemberId)) throw new Error('interaction_wrong_recipient')
    if (p.archivedAt || !LIVE.has(p.status)) throw new Error('interaction_expired')
    const encoded = JSON.stringify(answer)
    if (!encoded || encoded.length > 100000) throw new Error('invalid_answer')
    const result = await this.orchestrator.respondToRequest(i.sessionId, i.requestId!, answer, source ? { source } : undefined)
    if (!result?.handled) throw new Error('interaction_expired')
    this.change(projectId, next => { const request = next.interactions.find(r => r.id === i.id); if (!request || next.runId !== i.runId || request.sessionId !== i.sessionId || request.requestId !== i.requestId || request.state === 'expired' || request.state === 'cancelled') return; if (request.state === 'pending') { request.state = 'answered'; request.revision += 1 }; request.answer = answer; this.addInbox(next, 'interaction', '角色 ' + i.memberId + (byLeader ? ' 的业务问题已由 Leader 回答。' : ' 的原生提问/授权已由用户处理，原操作按实际结果继续。')) })
    this.schedule()
  }
  stop(id: string): void {
    const p = this.store.project(id)
    if (p.archivedAt) return
    // Invalidate every in-flight delivery: a late steer result must not touch a
    // project the user just stopped.
    this.bumpDeliveryEpoch(id)
    if (p.activeSince !== undefined) p.activeMs += Math.max(0, Date.now() - p.activeSince)
    p.activeSince = undefined; p.status = 'stopping'
    for (const a of p.assignments) if (a.runId === p.runId && ACTIVE.has(a.status)) {
      if (a.lastTick !== undefined) a.activeMs += Math.max(0, Date.now() - a.lastTick)
      a.lastTick = undefined
      a.status = a.status !== 'queued' && !a.endedAt && isSessionBusy(this.session(p.memberSessions[a.memberId]).status) ? 'cancelling' : 'cancelled'
      if (a.status === 'cancelled') a.endedAt ||= Date.now()
    }
    for (const i of p.interactions) if (i.state === 'pending') { i.state = 'cancelled'; i.revision += 1 }
    this.clearBoardTurns(p)
    const saved = this.save(p)
    this.board(saved, { runId: saved.runId, roundIndex: saved.runId, kind: 'project_stopped', fromMemberId: saved.team.leaderMemberId, title: '项目已停止' })
    void this.metricsStore.syncRuntime(saved)
    // Settle in-flight hydration on a microtask: reservations are released right
    // after this synchronous tick, so a hung read cannot keep the project 'stopping'.
    this.abortProjectStarts(id)
    const failures: string[] = []
    for (const sid of Object.values(p.memberSessions)) {
      try { this.orchestrator.interrupt(sid) } catch (e) { failures.push(String(e)) }
    }
    if (failures.length) this.emit('errorNotice', '部分角色停止失败：' + failures.join('；'))
    this.schedule()
  }
  resume(id: string, schedule = true): void {
    const p = this.store.project(id)
    if (!['failed', 'interrupted'].includes(p.status) || p.archivedAt) throw new Error('project_not_resumable')
    this.validateTeam(p.team); this.checkSpace(p)
    const missing = p.team.members.filter(m => !p.memberSessions[m.id] || !this.orchestrator.getSessionById(p.memberSessions[m.id]))
    if (missing.some(m => p.assignments.some(a => a.memberId === m.id && a.startedAt) || m.id === p.team.leaderMemberId && (p.messages.length || p.leaderStartSeq !== undefined))) throw new Error('team_session_history_missing')
    if (missing.length) {
      const sessions = this.orchestrator.createTeamSessions(missing.map(m => ({ id: p.memberSessions[m.id], title: m.id === p.team.leaderMemberId ? p.name : p.name + ' · ' + m.role.name, binding: { teamProjectId: p.id, memberId: m.id, ...(m.id === p.team.leaderMemberId ? { isLeader: true } : {}) }, config: this.roleConfig(m.role, p) })))
      for (const s of sessions) p.memberSessions[s.teamBinding!.memberId] = s.id
      this.save(p, false)
    }
    // A failed project may be rescued while its members keep running: only the
    // Leader itself must be idle, the other running turns settle on their own.
    const wasFailed = p.status === 'failed'
    const leaderSid = p.memberSessions[p.team.leaderMemberId]
    for (const sid of Object.values(p.memberSessions)) {
      this.binding(sid)
      const busy = isSessionBusy(this.session(sid).status) || this.reservations.has(sid)
      if (this.delivering.has(id) || this.scheduling.has(id) || (busy && (!wasFailed || sid === leaderSid))) {
        throw new Error('team_still_running')
      }
    }
    // Keep the board-turn guard and terminal watermark of members that still run:
    // clearing them would let the next events of that turn be projected twice.
    for (const sid of Object.values(p.memberSessions)) {
      if (isSessionBusy(this.session(sid).status) || this.reservations.has(sid)) continue
      this.boardActiveTurnSessions.delete(sid)
      if (p.lastTerminalSeq) delete p.lastTerminalSeq[sid]
    }
    this.bumpDeliveryEpoch(id)
    this.reconcileDeliveryLedger(p)
    p.error = undefined; p.activeSince = undefined
    for (const a of p.assignments) {
      if (a.status !== 'cancelling') continue
      const session = this.orchestrator.getSessionById(p.memberSessions[a.memberId])
      if (session && isSessionBusy(session.status)) continue
      a.status = 'interrupted'; a.endedAt ||= Date.now(); a.lastTick = undefined
    }
    for (const e of p.inbox) if (e.state !== 'consumed' && e.state !== 'unknown' && e.state !== 'delivering') e.state = 'pending'
    if (schedule) {
      const interruptedAssignments = p.assignments.filter(a => a.runId === p.runId && a.status === 'interrupted')
      const hasPendingEvents = p.inbox.some(e => e.runId === p.runId && e.state === 'pending' && e.kind !== 'recovery')
      if (!hasPendingEvents && interruptedAssignments.length) {
        const items = interruptedAssignments.map(a => `${a.id}（${p.team.members.find(m => m.id === a.memberId)?.role.name || a.memberId}：${a.title}）`).join('；')
        this.addInbox(p, 'recovery', `项目已恢复。以下成员任务曾中断：${items}。如需续做请使用 uniagent_team(action="dispatch", resumeOf=...)。`)
      } else if (!hasPendingEvents && wasFailed) {
        this.addInbox(p, 'recovery', '项目已从失败状态恢复，请继续处理未完成的工作。')
      }
      const hasWork = hasPendingEvents || interruptedAssignments.length > 0 || wasFailed
      p.status = hasWork ? 'running' : 'waiting_user'
      const saved = this.save(p)
      this.board(saved, { runId: saved.runId, roundIndex: saved.runId, kind: 'project_resumed', fromMemberId: saved.team.leaderMemberId, title: '项目已恢复' })
      this.configureRuntime(saved)
      if (hasWork) this.schedule()
    } else {
      p.status = 'running'
      this.save(p); this.configureRuntime(p)
    }
  }
  isProjectBusy(id: string): boolean {
    const p = this.store.project(id)
    if (p.archivedAt) return false
    return this.worktreeStarts.has(id)
      || ['initializing', 'running', 'stopping', 'waiting_members'].includes(p.status)
      || this.delivering.has(id)
      || this.scheduling.has(id)
      || Object.values(p.memberSessions).some(sid => this.reservations.has(sid) || this.orchestrator.hasActiveSessionWork(sid))
      || LIVE.has(p.status) && p.inbox.some(e => e.runId === p.runId && e.state === 'pending' && e.kind !== 'progress')
      || p.status !== 'interrupted' && p.assignments.some(a => ACTIVE.has(a.status))
  }
  pendingInteractionCount(id: string): number {
    const p = this.store.project(id)
    return p.archivedAt ? 0 : p.interactions.filter(i => i.runId === p.runId && i.state === 'pending').length
  }
  private assertArchivable(id: string, p: TeamProject): void {
    if (this.worktreeStarts.has(id) || ['initializing', 'running', 'stopping'].includes(p.status)
      || p.interactions.some(i => i.runId === p.runId && i.state === 'pending')
      || this.delivering.has(id)
      || Object.values(p.memberSessions).some(sid => this.reservations.has(sid) || isSessionBusy(this.orchestrator.getSessionById(sid)?.status) || this.orchestrator.teamDeliveryBlocked(sid))
      || p.status !== 'interrupted' && p.assignments.some(a => ACTIVE.has(a.status))) {
      throw new Error('team_still_running')
    }
  }
  applyTaskArchive(id: string, archived: boolean): Session | undefined {
    const p = this.store.project(id)
    const changed = !!p.archivedAt !== archived
    if (changed) {
      p.archivedAt = archived ? Date.now() : undefined
      this.save(p)
    }
    for (const sid of Object.values(p.memberSessions)) {
      const session = this.orchestrator.getSessionById(sid)
      if (!session || (!changed && !!session.archived === archived)) continue
      const updated = this.orchestrator.setArchived(sid, archived, TEAM_EXECUTION)
      if (updated && !('then' in updated)) this.orchestrator.emit('sessionUpdated', { session: updated, hasLiveStreamer: false })
    }
    return this.orchestrator.getSessionById(p.memberSessions[p.team.leaderMemberId])
  }
  async archive(id: string, archived = true, signal?: AbortSignal): Promise<void> {
    throwIfArchiveAborted(signal)
    let p = this.store.project(id)
    const leaderId = p.memberSessions[p.team.leaderMemberId]
    if (this.taskArchive && leaderId && this.orchestrator.getSessionById(leaderId)) {
      await this.taskArchive(leaderId, archived, signal)
      return
    }
    if (archived) this.assertArchivable(id, p)
    const permit = archived && !p.archivedAt ? await this.beforeArchive?.(this.session(leaderId), signal) : undefined
    throwIfArchiveAborted(signal)
    p = this.store.project(id)
    permit?.assertCurrent()
    if (archived) this.assertArchivable(id, p)
    this.applyTaskArchive(id, archived)
  }
  private deletableProject(id: string): TeamProject {
    const p = this.store.project(id)
    if (this.deleting.has(id) || this.worktreeStarts.has(id) || this.delivering.has(id) || Object.values(p.memberSessions).some(s => this.reservations.has(s) || isSessionBusy(this.orchestrator.getSessionById(s)?.status)) || !p.archivedAt && (!['completed', 'failed', 'interrupted'].includes(p.status) || p.status !== 'interrupted' && p.assignments.some(a => ACTIVE.has(a.status)))) throw new Error('team_still_running')
    return p
  }
  previewDeleteProject(id: string, signal?: AbortSignal) {
    const p = this.deletableProject(id)
    const leader = this.orchestrator.getSessionById(p.memberSessions[p.team.leaderMemberId])
    return this.orchestrator.previewTeamDeletion(id, leader ? sessionDisplayTitle(leader) : p.name, signal)
  }
  async deleteProject(id: string, confirmationId?: string): Promise<void> {
    const p = this.deletableProject(id)
    this.deleting.add(id)
    try {
      await this.orchestrator.deleteTeamSessions(id, confirmationId)
      await this.metricsStore.deleteProject(id)
      await this.boardStore.deleteProject(id)
      this.clearBoardTurns(p)
      this.store.deleteProject(id)
      this.boardLiveSnapshots.delete(id)
      this.deliveryEpochs.delete(id)
      this.deliveryLedger.delete(id)
      this.emit('changed')
    } catch (error) {
      const removed = Object.values(p.memberSessions).map(sid => this.orchestrator.getSessionById(sid)?.config.worktree).find(tree => tree?.removedAt)
      if (removed && p.worktree?.id === removed.id) { p.worktree = { ...removed }; this.save(p) }
      throw error
    } finally { this.deleting.delete(id) }
  }
  rename(id: string, name: string): void { const p = this.change(id, p => { p.name = teamText(name, 'project_name', 100) }); this.orchestrator.renameSession(p.memberSessions[p.team.leaderMemberId], p.name) }
  syncTaskTitle(id: string, title: string): void {
    const next = title.trim().slice(0, 100)
    if (!next) return
    const p = this.store.project(id)
    if (p.name === next) return
    p.name = next
    this.save(p, false)
  }
  memberSession(id: string, memberId: string): string { const p = this.store.project(id); const sid = p.memberSessions[memberId]; if (!sid) throw new Error('member_unavailable'); this.binding(sid); return sid }
  checkedPath(p: TeamProject, path: string): string {
    if (!isAbsolute(path) || !existsSync(path) || !statSync(path).isFile()) throw new Error('invalid_artifact_path')
    const real = realpathSync(path)
    const config = this.resolveConfig(this.session(p.memberSessions[p.team.leaderMemberId]).config, true)
    const roots = [...p.spaceRoots, ...(config.requirementDir ? [config.requirementDir] : [])]
    if (!roots.some(root => { const rel = relative(realpathSync(root), real); return !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel) })) throw new Error('invalid_artifact_path')
    return real
  }
  artifact(id: string, artifactId: string) { const p = this.store.project(id); const a = p.artifacts.find(a => a.id === artifactId); if (!a) throw new Error('artifact_not_found'); if (!a.snapshot && a.path) this.checkedPath(p, a.path); return a }
  private failProject(id: string, error: unknown, expectedEpoch?: number): void {
    // A delivery captured before a recovery/stop/rewind must never fail the
    // project it no longer belongs to.
    if (expectedEpoch !== undefined && this.deliveryEpoch(id) !== expectedEpoch) {
      this.emit('errorNotice', String(error))
      return
    }
    try {
      const saved = this.change(id, p => {
        this.reconcileDeliveryLedger(p)
        if (LIVE.has(p.status) && !p.archivedAt) { p.status = 'failed'; p.error = String(error) }
      })
      this.board(saved, { runId: saved.runId, roundIndex: saved.runId, kind: 'project_failed', fromMemberId: saved.team.leaderMemberId, title: '项目执行失败', detail: { error: String(error).slice(0, 4000) } })
    } catch { /* save() already recorded the storage failure and emitted its notice */ }
    this.emit('errorNotice', String(error))
  }
  private syncRuntime(id: string): void {
    if (this.storageFailures.has(id)) return
    const p = this.store.project(id)
    const before = JSON.stringify(p)
    const previousStatus = p.status
    const now = Date.now()
    const sessions = Object.values(p.memberSessions).map(sid => this.orchestrator.getSessionById(sid)).filter(Boolean) as Session[]
    const leader = sessions.find(s => s.id === p.memberSessions[p.team.leaderMemberId])
    const inFlight = this.delivering.has(id) || this.scheduling.has(id) || sessions.some(s => this.reservations.has(s.id))
    const running = LIVE.has(p.status) && !p.archivedAt && sessions.some(s => s.status === 'running')
    if (p.activeSince !== undefined) p.activeMs += Math.max(0, now - p.activeSince)
    p.activeSince = running ? now : undefined
    for (const a of p.assignments) if (a.runId === p.runId && !a.endedAt && ACTIVE.has(a.status)) {
      if (a.lastTick !== undefined) a.activeMs += Math.max(0, now - a.lastTick)
      const session = sessions.find(s => s.id === p.memberSessions[a.memberId])
      a.lastTick = running && session?.status === 'running' ? now : undefined
    }
    if (p.status === 'stopping' && !inFlight && !sessions.some(s => isSessionBusy(s.status))) {
      p.status = 'interrupted'
      for (const a of p.assignments) if (a.runId === p.runId && ACTIVE.has(a.status)) { a.status = 'cancelled'; a.endedAt ||= now; a.lastTick = undefined }
    } else if (LIVE.has(p.status) && !p.archivedAt) {
      const pendingUser = p.interactions.some(i => i.runId === p.runId && i.state === 'pending' && teamInteractionForUser(i, p.team.leaderMemberId))
      const waitingMembers = p.assignments.some(a => a.runId === p.runId && !a.endedAt && ACTIVE.has(a.status)) || sessions.some(s => s.id !== leader?.id && isSessionBusy(s.status))
      p.status = leader?.status === 'running' || leader?.status === 'queued' ? 'running' : pendingUser ? 'waiting_user' : waitingMembers ? 'waiting_members' : 'waiting_user'
    }
    if (JSON.stringify(p) !== before) this.save(p, previousStatus !== p.status)
    const runtime: Record<string, TeamMetricsRuntimeContext> = {}
    for (const session of sessions) {
      const member = p.team.members.find(item => p.memberSessions[item.id] === session.id)
      const assignment = member && member.id !== p.team.leaderMemberId
        ? p.assignments.find(item => item.memberId === member.id && item.runId === p.runId && item.status === 'running' && !item.endedAt)
        : undefined
      runtime[session.id] = {
        ...(assignment ? {
          assignmentId: assignment.id,
          attempt: assignment.attempt,
          ...(assignment.turnId ? { turnId: assignment.turnId } : {}),
          ...(assignment.startSeq !== undefined ? { startSeq: assignment.startSeq } : {})
        } : {}),
        confirmedAt: now,
        status: session.status
      }
    }
    const current = this.store.project(id)
    void this.metricsStore.syncRuntime(current, sessions, runtime)
    // Session status flips (queued → running, running → idle) reach the live
    // topology here even when nothing was persisted.
    this.notifyBoardLiveChange(current)
  }
  private tick(): void {
    if (this.recovering) return
    for (const project of this.store.catalog().projects) {
      if (this.storageFailures.has(project.id)) continue
      if (project.archivedAt || ['failed', 'completed', 'interrupted', 'initializing'].includes(project.status)) continue
      this.syncRuntime(project.id)
      this.maybeWakeLeaderOnAllIdle(project.id)
    }
    this.schedule()
  }

  saveTeam(input: TeamDefinitionInput): TeamDefinition {
    const candidate = prepareTeam(input, input.id ? this.store.team(input.id) : undefined)
    if (candidate.status === 'active') this.validateTeam(candidate)
    const saved = this.store.saveTeam(input)
    this.emit('changed')
    return saved
  }
  deleteTeam(id: string, revision: number): void {
    this.store.deleteTeam(teamText(id, 'team_id', 128), revision)
    this.emit('changed')
  }
}
