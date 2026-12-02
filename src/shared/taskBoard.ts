import type { Session } from './types'
import { isToolSession } from './types'
import { hasAutoResumablePendingQueue, sessionActivityStatus, teamCanArchive, type SessionActivityStatus } from './sessionStatus'
import type { TeamProject } from './teamTypes'
import { TASK_EXECUTION_LABELS, sessionDisplayTitle } from './task'
import type { TaskDecision } from './taskDecisions'
import { isNativeTaskDecision } from './taskDecisions'
import { taskHasEndedRound } from './taskLifecycle'
import { taskDisplayDescription, taskDisplayTitle } from './taskTitle'
import type { RouterRequest } from './router'
import type { WorktreeStatusBinding } from './sessionWorktreeStatus'

export const TASK_BOARD_COLUMNS = { active: '进行中', decision: '待决策', standby: '待推进', verifying: '待验证', archived: '已归档' } as const
export type TaskBoardColumn = keyof typeof TASK_BOARD_COLUMNS
export interface TaskBoardQuery { pages?: Partial<Record<TaskBoardColumn, number>>; includeArchived?: boolean; requirementId?: string }
export interface TaskBoardEntry {
  id: string; title: string; column: TaskBoardColumn | 'archived'; status: string; priority: 'high' | 'medium' | 'normal'
  description?: string
  attentionDetail?: string
  decisionCount: number; projectId?: string; requirementId?: string; updatedAt: number
  agentId?: string; executionStatus?: SessionActivityStatus; readOnly?: boolean; canPause?: boolean; canDecide?: boolean; canArchive?: boolean; canDelete?: boolean; teamTask?: boolean
  routerRequestId?: string; routerRequestVersion?: number
  worktree?: WorktreeStatusBinding
}
export interface TaskBoardPage { items: TaskBoardEntry[]; total: number; page: number; pages: number }
export interface TaskFocusEntry { id: string; title: string; readOnly: boolean; description?: string; updatedAt: number }
export interface TaskBoardSnapshot { columns: Record<TaskBoardColumn, TaskBoardPage>; focus: TaskFocusEntry[]; archived?: TaskBoardPage; archivedCount: number; updatedAt: number }
export interface TaskBoardSortKey { priority: TaskBoardEntry['priority']; updatedAt: number; id: string }
export interface TaskBoardGroupAnchor { anchorKey: TaskBoardSortKey; memberIds: Set<string> }
export type TaskBoardColumnOrderState = Map<string, TaskBoardGroupAnchor>
export interface TaskBoardGroupedSection<Scope extends { key: string }> { scope: Scope; items: TaskBoardEntry[] }

const PRIORITY_RANK: Record<TaskBoardEntry['priority'], number> = { high: 0, medium: 1, normal: 2 }

export function compareTaskBoardSortKey(a: TaskBoardSortKey, b: TaskBoardSortKey): number {
  return PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
}

/**
 * Keep existing column groups anchored when items vanish via archive/delete/move,
 * so surviving cards never jump below unrelated groups.
 */
export function groupTaskBoardColumnItems<Scope extends { key: string }>(
  items: readonly TaskBoardEntry[],
  scopeFor: (entry: TaskBoardEntry) => Scope,
  previous?: TaskBoardColumnOrderState
): { groups: Array<TaskBoardGroupedSection<Scope>>; nextState: TaskBoardColumnOrderState } {
  const buckets = new Map<string, TaskBoardGroupedSection<Scope>>()
  for (const item of items) {
    const scope = scopeFor(item)
    let bucket = buckets.get(scope.key)
    if (!bucket) {
      bucket = { scope, items: [] }
      buckets.set(scope.key, bucket)
    }
    bucket.items.push(item)
  }
  const anchored: Array<{ key: string; bucket: TaskBoardGroupedSection<Scope>; anchorKey: TaskBoardSortKey }> = []
  const nextState: TaskBoardColumnOrderState = new Map()
  for (const [key, bucket] of buckets) {
    const head = bucket.items[0]
    const topKey: TaskBoardSortKey = { priority: head.priority, updatedAt: head.updatedAt, id: head.id }
    const prior = previous?.get(key)
    const hasSurvivor = !!prior && bucket.items.some(item => prior.memberIds.has(item.id))
    const anchorKey = hasSurvivor && compareTaskBoardSortKey(prior.anchorKey, topKey) < 0 ? prior.anchorKey : topKey
    nextState.set(key, { anchorKey, memberIds: new Set(bucket.items.map(item => item.id)) })
    anchored.push({ key, bucket, anchorKey })
  }
  anchored.sort((a, b) => compareTaskBoardSortKey(a.anchorKey, b.anchorKey) || a.key.localeCompare(b.key))
  return { groups: anchored.map(entry => entry.bucket), nextState }
}

export function taskBoardSessions(sessions: Session[], visibleTeam: (session: Session) => boolean, requests: Iterable<RouterRequest>, requirementId?: string): Iterable<Session> {
  const committing = new Set([...requests].filter(request => request.state === 'committing').map(request => request.requestId))
  const unique = new Map<string, Session>()
  for (const session of sessions) {
    if (isToolSession(session) || session.config.managedPurpose || session.config.assistantSnapshot || session.teamBinding && !visibleTeam(session)) continue
    if (session.taskRegistration && committing.has(session.taskRegistration.requestId)) continue
    if (requirementId && session.config.requirementId !== requirementId) continue
    const previous = unique.get(session.id)
    if (!previous || (session.updatedAt || session.createdAt) >= (previous.updatedAt || previous.createdAt)) unique.set(session.id, session)
  }
  return unique.values()
}

export function projectTaskBoardQuestion(sessions: Session[], decisions: (id: string) => readonly TaskDecision[], visibleTeam: (session: Session) => boolean = () => false, requests: readonly RouterRequest[] = []): boolean {
  for (const session of taskBoardSessions(sessions, visibleTeam, requests)) {
    if (!session.archived && session.taskState?.phase !== 'archived' && decisions(session.id).some(decision => decision.type === 'question')) return true
  }
  return false
}

export function projectTaskBoard(sessions: Session[], decisions: (id: string) => readonly TaskDecision[], query: TaskBoardQuery = {}, visibleTeam: (session: Session) => boolean = () => false, routerRequests: readonly RouterRequest[] = [], teamProjects: readonly TeamProject[] = []): TaskBoardSnapshot {
  if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).some(key => !['pages','includeArchived','requirementId'].includes(key)) ||
    query.includeArchived !== undefined && typeof query.includeArchived !== 'boolean' ||
    query.requirementId !== undefined && (typeof query.requirementId !== 'string' || !query.requirementId || query.requirementId.length > 200) ||
    query.pages !== undefined && (!query.pages || typeof query.pages !== 'object' || Array.isArray(query.pages) || Object.entries(query.pages).some(([key, page]) => !['active','decision','standby','verifying','archived'].includes(key) || !Number.isSafeInteger(page) || page! < 0))) throw new Error('无效看板分页参数')
  const rows: Record<TaskBoardColumn | 'archived', TaskBoardEntry[]> = { active: [], decision: [], standby: [], verifying: [], archived: [] }
  const focus: TaskFocusEntry[] = []
  const requests = new Map<string, RouterRequest>()
  const teams = new Map(teamProjects.map(project => [project.id, project]))
  for (const request of routerRequests) if (!requests.has(request.requestId) || requests.get(request.requestId)!.version <= request.version) requests.set(request.requestId, request)
  for (const session of taskBoardSessions(sessions, visibleTeam, requests.values(), query.requirementId)) {
    const teamProject = session.teamBinding ? teams.get(session.teamBinding.teamProjectId) : undefined
    const archived = session.archived || session.taskState?.phase === 'archived' || !!teamProject?.archivedAt
    const activity = !archived && session.teamBinding ? sessionActivityStatus(session, teamProject, sessions) : session.status
    const awaitingApproval = activity === 'awaiting-approval'
    const pending = archived ? [] : decisions(session.id)
    const hint = archived ? undefined : session.taskState?.decisionHint
    const native = pending.filter(isNativeTaskDecision)
    const stale = (hint?.count || 0) > native.length
    const displayTitle = session.teamBinding && teamProject ? taskDisplayTitle(session) : sessionDisplayTitle(session)
    if (!archived && (native.length || stale || session.status === 'awaiting-approval')) focus.push({ id: session.id, title: displayTitle, readOnly: !!session.readOnly, description: taskDisplayDescription(session), updatedAt: session.updatedAt || session.createdAt })
    const running = ['running','queued','cancelling','waiting_members'].includes(activity) || hasAutoResumablePendingQueue(session, activity) || !!session.recovery && session.recovery.phase !== 'stopped'
    const standby = session.taskState?.phase === 'standby'
    const verifying = session.taskState?.phase === 'verifying'
    const outcome = !standby && !verifying && activity === session.status && taskHasEndedRound(session)
    const count = archived ? 0 : Math.max(native.length, hint?.count || 0) + (outcome || pending.some(d => d.type === 'exception') || session.taskState?.error ? 1 : 0)
    const priority = pending.some(d => d.priority === 'high') || stale && hint?.priority === 'high' ? 'high' : count ? 'medium' : 'normal'
    const blocked = awaitingApproval || native.some(d => d.blocking) || stale && !running
    const column = archived ? 'archived' : blocked || session.taskState?.error ? 'decision' : running ? 'active' : native.length || outcome ? 'decision' : verifying ? 'verifying' : standby ? 'standby' : 'active'
    const focusDecision = pending.find(d => d.priority === 'high') || pending[0]
    let status: string
    if (archived) status = '已归档'
    else if (session.taskState?.error) status = '状态待确认'
    else if (stale) status = '需处理 · 待读取核对'
    else if (focusDecision) status = focusDecision.status !== 'open' ? '响应结果待确认' : focusDecision.type === 'question' && !focusDecision.blocking ? '需回答 · 执行继续' : focusDecision.title
    else if (awaitingApproval) status = '需处理 · 待读取核对'
    else if (column === 'verifying') status = '待验证'
    else if (column === 'standby') status = '暂缓推进'
    else if (column === 'decision') status = '待你决定'
    else if (activity === 'waiting_members') status = '等待组员交付'
    else status = session.taskRegistration?.phase === 'provisioning' ? '准备任务' : TASK_EXECUTION_LABELS[activity]
    const readOnly = !!(session.readOnly || session.config.assistantSnapshot)
    const teamPendingInteractions = !!teamProject && !archived && teamProject.interactions.some(i => i.runId === teamProject.runId && i.state === 'pending')
    const teamBusy = !!teamProject && !archived && (
      ['initializing', 'running', 'stopping', 'waiting_members'].includes(teamProject.status) ||
      teamProject.status !== 'interrupted' && teamProject.assignments.some(a => a.runId === teamProject.runId && ['queued', 'running', 'blocked', 'cancelling'].includes(a.status)) ||
      ['ready', 'running', 'waiting_members', 'waiting_user'].includes(teamProject.status) && teamProject.inbox.some(e => e.runId === teamProject.runId && e.state === 'pending' && e.kind !== 'progress')
    )
    const teamReady = !session.teamBinding || !!teamProject && !teamBusy && !teamPendingInteractions && teamCanArchive(teamProject)
    const canDecide = !readOnly && teamReady && !archived && !running && !blocked && !native.length && !hint?.count && !session.taskState?.error && session.taskRegistration?.delivery !== 'unknown' && (taskHasEndedRound(session) || standby || verifying)
    const canArchive = canDecide
    const item: TaskBoardEntry = { id: session.id, title: displayTitle, column,
      description: session.taskMetadata?.description?.trim() || undefined,
      attentionDetail: focusDecision?.detail,
      status, priority: !archived && awaitingApproval ? 'high' : priority, decisionCount: !archived && awaitingApproval ? Math.max(1, count) : count,
      projectId: session.config.projectId, requirementId: session.config.requirementId, updatedAt: session.updatedAt || session.createdAt,
      agentId: session.config.agentId, executionStatus: activity, readOnly, canDelete: true, teamTask: !!session.teamBinding,
      ...(session.config.worktree ? { worktree: { id: session.config.worktree.id, state: session.config.worktree.state, removedAt: session.config.worktree.removedAt, lastError: session.config.worktree.lastError, workdir: session.config.worktree.workdir, baseRef: session.config.worktree.baseRef, branch: session.config.worktree.branch } } : {}),
      canPause: !readOnly && (!session.teamBinding || !!teamProject) && !archived && activity !== 'cancelling' && session.status !== 'cancelling' && running,
      canDecide,
      canArchive }
    rows[item.column].push(item)
  }
  for (const request of requests.values()) {
    if (request.state === 'bound' || request.state === 'cancelled') continue
    const requirementId = request.scope.kind === 'requirement' ? request.scope.requirementId : undefined
    if (query.requirementId && requirementId !== query.requirementId) continue
    rows.active.push({ id: 'router:' + request.requestId, routerRequestId: request.requestId, routerRequestVersion: request.version,
      title: request.prompt.trim().replace(/\s+/g, ' ').slice(0, 160) || '自动归属任务', column: 'active',
      status: request.state === 'needs_input' ? '待确认' : request.state === 'failed' ? '路由失败' : '路由中',
      priority: 'normal', decisionCount: 0, requirementId, projectId: request.scope.kind === 'space' ? request.scope.projectId : undefined,
      updatedAt: request.updatedAt, readOnly: true, canPause: false, canDecide: false, canDelete: request.state === 'failed' })
  }
  const page = (key: keyof typeof rows): TaskBoardPage => {
    const items = rows[key].sort(compareTaskBoardSortKey)
    const pages = Math.max(1, Math.ceil(items.length / 30)), current = Math.min(query.pages?.[key] || 0, pages - 1)
    return { items: items.slice(current * 30, (current + 1) * 30), total: items.length, page: current, pages }
  }
  const archived = page('archived')
  return { columns: { active: page('active'), decision: page('decision'), standby: page('standby'), verifying: page('verifying'), archived }, focus, archived: query.includeArchived === false ? undefined : archived, archivedCount: rows.archived.length, updatedAt: Date.now() }
}
