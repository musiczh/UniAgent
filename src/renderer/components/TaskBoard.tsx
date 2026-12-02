import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AgentDef, Project } from '@shared/types'
import type { Requirement } from '@shared/requirementTypes'
import type { TeamProject } from '@shared/teamTypes'
import { groupTaskBoardColumnItems, TASK_BOARD_COLUMNS, type TaskBoardColumn, type TaskBoardColumnOrderState, type TaskBoardEntry, type TaskBoardPage, type TaskBoardQuery, type TaskBoardSnapshot } from '@shared/taskBoard'
import { readBrowserValue, saveBrowserValue } from '../scopeBrowser'
import { clearSessionDeletionError, useSessionDeletions } from '../sessionDeletion'
import { ClockIcon, UiIcon } from './Icons'
import { isArchiveCancelled } from '@shared/worktreeArchive'
import { TaskFocusQueue } from './TaskFocusQueue'
import { WorktreeStatusBadge } from './WorktreeStatusBadge'
import { AgentIcon } from './AgentIcon'
import './workspaceBrowser.css'
import './taskBoard.css'
import { useLayoutMotion } from '../conversationMotion'

const columnOrderStates = new Map<string, TaskBoardColumnOrderState>()

export function resetTaskBoardOrderStateForTests(): void {
  columnOrderStates.clear()
}

export function TaskBoard({ projects, requirements, teamProjects, agents, attentionBySession, unreadBySession, sideUnreadBySession = {}, onOpenTask, onOpenRouter, onOpenRequirement, onDeleteTask, onCreate }: {
  projects: Project[]; requirements: Requirement[]; teamProjects?: readonly TeamProject[]; agents?: AgentDef[]; attentionBySession?: Record<string, string>; unreadBySession?: Record<string, unknown>; sideUnreadBySession?: Record<string, unknown>; onOpenTask: (id: string) => void | Promise<void>; onOpenRouter?: (requestId: string) => void | Promise<void>; onOpenRequirement?: (id: string) => void; onDeleteTask: (id: string) => Promise<void>; onCreate: () => void
}): JSX.Element {
  return <section className="task-board" aria-label="任务看板">
    <div className="main-panel-head settings-head"><span className="main-panel-title">任务看板</span></div>
    <div className="task-board-content"><div className="scope-heading"><div><h1>任务看板</h1><p>先处理问题，再决定任务如何推进</p></div><button className="scope-button primary" onClick={onCreate}><UiIcon name="plus" size={14}/>新建任务</button></div>
      <TaskBoardWorkspace projects={projects} requirements={requirements} teamProjects={teamProjects} agents={agents} attentionBySession={attentionBySession} unreadBySession={unreadBySession} sideUnreadBySession={sideUnreadBySession} onOpenTask={onOpenTask} onOpenRouter={onOpenRouter} onOpenRequirement={onOpenRequirement} onDeleteTask={onDeleteTask}/>
    </div>
  </section>
}

type CardAction = 'pause' | 'standby' | 'verifying' | 'archive' | 'delete'
type CardActionPhase = 'checking' | 'worktree' | 'archiving' | 'updating' | 'cancelling'
type PendingCardAction = { action: CardAction; phase: CardActionPhase; requestId: string }
type CollapsibleColumn = 'standby' | 'verifying' | 'archived'

const ARCHIVE_PHASE_LABELS: Record<CardActionPhase, string> = {
  checking: '正在核对状态…',
  worktree: '正在检查工作树…',
  archiving: '正在归档…',
  updating: '正在处理…',
  cancelling: '正在取消…'
}

function actionAllowed(entry: TaskBoardEntry, action: CardAction): boolean {
  if (action === 'delete') return !!entry.canDelete
  if (action === 'pause') return !!entry.canPause
  return !!entry.canDecide
}

type BoardScope = { key: string; kind: 'space' | 'requirement' | 'router'; name: string; id?: string }

export function TaskBoardWorkspace({ projects, requirements, teamProjects, agents = [], attentionBySession = {}, unreadBySession = {}, sideUnreadBySession = {}, onOpenTask, onOpenRouter, onOpenRequirement, onDeleteTask, requirementId }: {
  projects: Project[]; requirements: Requirement[]; teamProjects?: readonly TeamProject[]; agents?: AgentDef[]; attentionBySession?: Record<string, string>; unreadBySession?: Record<string, unknown>; sideUnreadBySession?: Record<string, unknown>; onOpenTask: (id: string) => void | Promise<void>; onOpenRouter?: (requestId: string) => void | Promise<void>; onOpenRequirement?: (id: string) => void; onDeleteTask: (id: string) => Promise<void>; requirementId?: string
}): JSX.Element {
  const key = 'ua.taskBoard.' + (requirementId || 'all')
  const deletion = useSessionDeletions()
  const [pages, setPages] = useState<TaskBoardQuery['pages']>(() => {
    const value = readBrowserValue<TaskBoardQuery['pages']>(key + '.pages', {})
    return Object.fromEntries(Object.entries(value || {}).filter(([name, page]) => name in TASK_BOARD_COLUMNS && Number.isSafeInteger(page) && page! >= 0))
  })
  const [data, setData] = useState<TaskBoardSnapshot | null>(null)
  const motionRef = useRef<HTMLDivElement>(null)
  useLayoutMotion(motionRef, !!data, '.task-board-columns [data-motion-key]', true, '.task-board-card-progress')
  const [error, setError] = useState('')
  const [openError, setOpenError] = useState('')
  const [opening, setOpening] = useState(false)
  const [archiveWidth, setArchiveWidth] = useState(() => readBrowserValue<boolean>(key + '.archiveWidth', false) === true)
  const [standbyCollapsed, setStandbyCollapsed] = useState(() => readBrowserValue<boolean>(key + '.collapsed.standby', false) === true)
  const [verifyingCollapsed, setVerifyingCollapsed] = useState(() => readBrowserValue<boolean>(key + '.collapsed.verifying', false) === true)
  const isCollapsed = (id: TaskBoardColumn): boolean => id === 'archived' ? !archiveWidth : id === 'standby' ? standbyCollapsed : id === 'verifying' ? verifyingCollapsed : false
  const toggleColumn = (id: CollapsibleColumn): void => {
    if (id === 'archived') { const next = !archiveWidth; saveBrowserValue(key + '.archiveWidth', next); setArchiveWidth(next); return }
    if (id === 'standby') { const next = !standbyCollapsed; saveBrowserValue(key + '.collapsed.standby', next); setStandbyCollapsed(next); return }
    const next = !verifyingCollapsed; saveBrowserValue(key + '.collapsed.verifying', next); setVerifyingCollapsed(next)
  }
  const actionLocks = useRef(new Set<string>())
  const activeActionHandles = useRef(new Map<string, { requestId: string; cancelled: boolean }>())
  const actionIds = useRef(new Map<string, { fingerprint: string; id: string }>())
  const [pendingActions, setPendingActions] = useState(() => new Map<string, PendingCardAction>())
  const [loading, setLoading] = useState(true)
  const boardQueryRef = useRef<TaskBoardQuery>({})
  boardQueryRef.current = { pages, includeArchived: archiveWidth, ...(requirementId ? { requirementId } : {}) }
  const boardLoadRef = useRef<{ live: boolean; ticket: number; timer?: ReturnType<typeof setTimeout> }>({ live: true, ticket: 0 })

  const loadBoardSnapshot = useCallback(async (commit = true): Promise<TaskBoardSnapshot | undefined> => {
    const state = boardLoadRef.current
    if (state.timer) { clearTimeout(state.timer); state.timer = undefined }
    const request = ++state.ticket
    setLoading(true)
    try {
      const value = await window.uniagent.getTaskBoard(boardQueryRef.current)
      if (!value?.columns) throw new Error('看板数据暂不可用')
      if (!state.live || request !== state.ticket) return undefined
      if (commit) { setData(value); setError(''); setLoading(false) }
      return value
    } catch (reason) {
      if (state.live && request === state.ticket) { setError(String(reason)); setLoading(false) }
      return undefined
    }
  }, [])

  const refresh = useCallback(() => { void loadBoardSnapshot(true) }, [loadBoardSnapshot])

  useEffect(() => {
    const state = boardLoadRef.current
    state.live = true
    const schedule = () => {
      if (!state.timer) state.timer = setTimeout(() => { state.timer = undefined; void loadBoardSnapshot(true) }, 100)
    }
    void loadBoardSnapshot(true)
    const off = window.uniagent.onTaskBoardChanged(schedule)
    return () => { state.live = false; if (state.timer) { clearTimeout(state.timer); state.timer = undefined } off() }
  }, [pages, requirementId, archiveWidth, loadBoardSnapshot])

  function setCardPending(id: string, next?: PendingCardAction): void {
    setPendingActions(previous => {
      const updated = new Map(previous)
      if (next) updated.set(id, next)
      else updated.delete(id)
      return updated
    })
  }

  function updateCardPhase(id: string, phase: CardActionPhase): void {
    setPendingActions(previous => {
      const current = previous.get(id)
      if (!current || current.phase === phase) return previous
      const updated = new Map(previous)
      updated.set(id, { ...current, phase })
      return updated
    })
  }

  function cancelCardAction(id: string): void {
    const handle = activeActionHandles.current.get(id)
    if (!handle || handle.cancelled) return
    handle.cancelled = true
    updateCardPhase(id, 'cancelling')
    void Promise.resolve(window.uniagent.cancelTaskAction?.(handle.requestId)).catch(() => {})
  }

  function changePage(column: TaskBoardColumn, page: number): void {
    const next = { ...pages, [column]: page }
    saveBrowserValue(key + '.pages', next); saveBrowserValue(key + '.scroll.' + column, 0); setPages(next)
  }
  async function openTask(id: string, routing = false): Promise<void> {
    if (opening) return
    setOpening(true); setOpenError('')
    try {
      if (routing) {
        if (!onOpenRouter) throw new Error('RouterAgent 入口暂不可用')
        await onOpenRouter(id)
      } else await onOpenTask(id)
    } catch (reason) { setOpenError(String(reason)) } finally { setOpening(false) }
  }
  async function act(entry: TaskBoardEntry, action: 'pause' | 'standby' | 'verifying' | 'archive'): Promise<void> {
    if (actionLocks.current.has(entry.id) || !actionAllowed(entry, action)) return
    const requestId = crypto.randomUUID()
    const handle = { requestId, cancelled: false }
    actionLocks.current.add(entry.id)
    activeActionHandles.current.set(entry.id, handle)
    const initialPhase: CardActionPhase = action === 'archive' ? 'checking' : 'updating'
    setCardPending(entry.id, { action, phase: initialPhase, requestId })
    setOpenError('')
    let committedSnapshot: TaskBoardSnapshot | undefined
    let refreshed = false
    try {
      if (action === 'pause') await window.uniagent.interrupt(entry.id)
      else {
        const snapshot = await window.uniagent.getTaskState(entry.id, requestId)
        if (handle.cancelled) return
        if (!snapshot?.record) throw new Error('任务状态暂不可用，请刷新后重试')
        if (snapshot.busy || snapshot.pendingDecisions || snapshot.record.decisionHint?.count) throw new Error('任务仍在执行或等待回答/授权，请先处理')
        if (action === 'archive' && !handle.cancelled) updateCardPhase(entry.id, entry.worktree ? 'worktree' : 'archiving')
        const input = { expectedVersion: snapshot.record.version, inputRevision: snapshot.inputRevision, turnRevision: snapshot.turnRevision, disposition: action }
        const fingerprint = JSON.stringify(input)
        if (actionIds.current.get(entry.id)?.fingerprint !== fingerprint) actionIds.current.set(entry.id, { fingerprint, id: crypto.randomUUID() })
        const result = await window.uniagent.decideTask(entry.id, { ...input, actionId: actionIds.current.get(entry.id)!.id }, requestId)
        if (handle.cancelled) return
        if (result?.record.phase !== (action === 'archive' ? 'archived' : action)) throw new Error('任务状态已变化，请核对最新结果')
      }
      if (!handle.cancelled) {
        committedSnapshot = await loadBoardSnapshot(false)
        refreshed = true
      }
    } catch (reason) {
      if (!handle.cancelled && !isArchiveCancelled(reason)) setOpenError(String(reason).includes('team_still_running') ? 'agent团队仍在执行或有待处理事项，请先处理后归档' : String(reason))
    }
    finally {
      actionLocks.current.delete(entry.id)
      if (activeActionHandles.current.get(entry.id) === handle) activeActionHandles.current.delete(entry.id)
      if (committedSnapshot) { setData(committedSnapshot); setError(''); setLoading(false) }
      setCardPending(entry.id)
      if (!refreshed) refresh()
    }
  }
  async function remove(entry: TaskBoardEntry): Promise<void> {
    if (actionLocks.current.has(entry.id) || !entry.canDelete) return
    if (entry.routerRequestId && !window.confirm('删除这条路由失败记录？\n\n确认后将从任务看板移除这条失败记录。Router 对话和诊断历史仍会保留。')) return
    const requestId = crypto.randomUUID()
    actionLocks.current.add(entry.id)
    setCardPending(entry.id, { action: 'delete', phase: 'updating', requestId })
    setOpenError('')
    let committedSnapshot: TaskBoardSnapshot | undefined
    let refreshed = false
    try {
      if (entry.routerRequestId) {
        if (entry.routerRequestVersion === undefined) throw new Error('路由记录版本暂不可用，请刷新后重试')
        const result = await window.uniagent.cancelRouterInput(entry.routerRequestId, entry.routerRequestVersion)
        if (result?.state !== 'cancelled') throw new Error('路由记录已变化，请核对最新结果')
      } else await onDeleteTask(entry.id)
      committedSnapshot = await loadBoardSnapshot(false)
      refreshed = true
    } catch (reason) { setOpenError(String(reason)) }
    finally {
      actionLocks.current.delete(entry.id)
      if (committedSnapshot) { setData(committedSnapshot); setError(''); setLoading(false) }
      setCardPending(entry.id)
      if (!refreshed) refresh()
    }
  }
  const scopeFor = (entry: TaskBoardEntry): BoardScope => {
    if (entry.requirementId) {
      const requirement = requirements.find(item => item.id === entry.requirementId)
      return { key: 'requirement:' + entry.requirementId, kind: 'requirement', name: requirement?.name || '原需求', id: requirement?.id }
    }
    return entry.routerRequestId && !entry.projectId ? { key: 'router', kind: 'router', name: '自动归属' }
      : { key: 'space:' + (entry.projectId || 'default'), kind: 'space', name: projects.find(item => item.id === entry.projectId || !entry.projectId && item.isDefault)?.name || '原项目' }
  }
  const card = (entry: TaskBoardEntry) => {
    const agent = agents.find(agent => agent.id === entry.agentId)
    const deciding = entry.column === 'decision'
    const pendingAction = pendingActions.get(entry.id)
    const pending = !!pendingAction
    const archiving = pendingAction?.action === 'archive'
    const routing = !!entry.routerRequestId
    const running = routing ? entry.status === '路由中' : entry.canPause || ['running', 'queued', 'cancelling', 'waiting_members'].includes(entry.executionStatus || '')
    const unreadKind = unreadBySession[entry.id]
    const sideUnread = unreadKind === 'side' || !!sideUnreadBySession[entry.id]
    // A task still spinning has not produced a result yet; only its side conversation can
    // carry a newly read reply. Finished tasks show main and side dots as before.
    const unread = entry.column !== 'archived'
      ? (running ? (sideUnread ? 'side' : undefined) : (unreadKind === 'main' || unreadKind === 'side' ? unreadKind : sideUnread ? 'side' : undefined))
      : undefined
    const unreadLabel = unread === 'side' ? '侧边对话有新回复' : '有新回复'
    const attention = entry.column !== 'archived' && attentionBySession[entry.id]
    const attentionLabel = attention ? `${attention}\n${entry.attentionDetail || entry.status}` : ''
    const actions: CardAction[] = entry.readOnly ? [] : entry.column === 'active' ? entry.canPause ? ['pause'] : [] : deciding ? ['standby', 'verifying', 'archive'] : entry.column === 'standby' ? ['verifying', 'archive'] : entry.column === 'verifying' ? ['standby', 'archive'] : []
    if (entry.canDelete) actions.push('delete')
    const compactProgress = !entry.description && !entry.worktree
    return <article key={entry.id} className={`task-board-card ${entry.priority}${archiving ? ' is-archiving' : ''}`} data-task-id={entry.id} data-card-column={entry.column} data-motion-key={`task:${entry.id}`}>
      <button type="button" className="task-board-card-open" disabled={opening || archiving} title={routing ? '打开 RouterAgent' : undefined} onClick={() => { void openTask(entry.routerRequestId || entry.id, routing) }}>
        <div className="task-board-card-heading"><span className="task-board-agent">{routing ? <UiIcon name="router" size={15}/> : entry.teamTask ? <UiIcon name="users" size={15}/> : <AgentIcon agentId={entry.agentId} adapter={agent?.adapter}/>}</span><strong>{entry.title}</strong><span className="task-board-card-status">{(running || routing) && <span className={`task-board-indicator${deciding || routing && !running ? ' decision' : ''}`} title={entry.status + (entry.decisionCount > 1 ? ` · ${entry.decisionCount} 项` : '')} role="img" aria-label={entry.status}>{running ? <span className="si-spinner"/> : <UiIcon name={entry.status === '待确认' ? 'question' : 'alert-circle'} size={13}/>}</span>}{routing && <span className="task-board-routing-label">{entry.status}</span>}{attention && <span className="task-board-attention" role="img" aria-label={attentionLabel} title={attentionLabel}><UiIcon name="alert-circle" size={13}/></span>}{unread && <span className="task-board-unread" role="img" aria-label={unreadLabel} title={unreadLabel}/>}</span></div>
        {entry.description && <p className="task-board-card-description" title={entry.description}>{entry.description}</p>}
      </button>
      {entry.worktree && <WorktreeStatusBadge key={`${entry.id}:${entry.worktree.id}`} sessionId={entry.id} worktree={entry.worktree} compact/>}
      {!!actions.length && <div className="task-board-card-actions" role="group" aria-label="任务快捷操作">{actions.map(action => {
        const label = action === 'delete' ? routing ? '删除失败记录' : '删除任务' : action === 'pause' ? '暂停任务' : action === 'standby' ? (entry.column === 'verifying' ? '移回待推进' : '待定') : action === 'verifying' ? '待验证' : '归档'
        const allowed = actionAllowed(entry, action)
        return <button key={action} type="button" className={`task-board-card-action ${action}`} data-action={action} aria-label={label + '：' + entry.title} title={!allowed ? '请先处理回答/授权或核对任务状态' : action === 'pause' ? '暂停任务：停止本轮并清空待发送队列，保留记录' : label} disabled={pending || !allowed} onClick={() => { void (action === 'delete' ? remove(entry) : act(entry, action)) }}>{action === 'pause' ? <svg width="13" height="13" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" aria-hidden><path d="M8 5v14M16 5v14"/></svg> : action === 'standby' ? <ClockIcon size={13}/> : <UiIcon name={action === 'delete' ? 'trash' : action === 'verifying' ? 'shield' : 'archive'} size={13}/>}</button>
      })}</div>}
      {archiving && pendingAction && <div className={`task-board-card-progress${compactProgress ? ' is-compact' : ''}`} role="status" aria-live="polite">
        <div className="task-board-card-progress-status"><span className="si-spinner" aria-hidden="true"/><span>{ARCHIVE_PHASE_LABELS[pendingAction.phase]}</span></div>
        <button type="button" className="task-board-card-cancel" data-action="cancel-archive" aria-label={'取消归档：' + entry.title} disabled={pendingAction.phase === 'cancelling'} onClick={() => cancelCardAction(entry.id)}>{pendingAction.phase === 'cancelling' ? '取消中' : '取消'}</button>
      </div>}
    </article>
  }
  const visiblePage = (id: TaskBoardColumn) => {
    const page = data?.columns[id]
    if (!page) return undefined
    const items = page.items.filter(entry => !deletion.hiddenIds.has(entry.id))
    return { ...page, items, total: Math.max(0, page.total - (page.items.length - items.length)) }
  }
  const columnEntries = Object.entries(TASK_BOARD_COLUMNS) as Array<[TaskBoardColumn, string]>
  const gridTemplateColumns = columnEntries.map(([id]) => isCollapsed(id) ? '42px' : 'minmax(0, 1fr)').join(' ')
  return <div className="task-board-workspace" ref={motionRef}>
    {(error || openError || deletion.error) && <div className="task-board-error" role="alert">{openError || deletion.error || '更新暂时中断，保留最近已知状态。'}{data && <span>最近更新 {new Date(data.updatedAt).toLocaleTimeString()}</span>}<button className="scope-link" onClick={() => { setOpenError(''); clearSessionDeletionError(); refresh() }}>重试</button></div>}
    {!data && !error && <p className="scope-muted" role="status">正在读取任务状态…</p>}
    <TaskFocusQueue entries={(data?.focus || []).filter(entry => !deletion.hiddenIds.has(entry.id))} teamProjects={teamProjects} onRefresh={refresh} onOpenTask={openTask}/>
    <div className={`task-board-columns${archiveWidth ? ' archive-expanded' : ''}`} style={{ gridTemplateColumns }}>{columnEntries.map(([id, title]) => <BoardColumn key={id} boardKey={key} id={id} scrollKey={key + '.scroll.' + id} title={title} page={visiblePage(id)} loading={loading} render={card} scopeFor={requirementId ? undefined : scopeFor} onOpenRequirement={onOpenRequirement} onPage={page => changePage(id, page)} collapsible={id === 'standby' || id === 'verifying' || id === 'archived'} collapsed={isCollapsed(id)} onToggleWidth={() => { if (id === 'standby' || id === 'verifying' || id === 'archived') toggleColumn(id) }}/>)}</div>
  </div>
}

function BoardColumn({ boardKey, id, scrollKey, title, page, loading, render, scopeFor, onOpenRequirement, onPage, collapsible, collapsed, onToggleWidth }: { boardKey: string; id: TaskBoardColumn; scrollKey: string; title: string; page?: TaskBoardPage; loading: boolean; render: (entry: TaskBoardEntry) => JSX.Element; scopeFor?: (entry: TaskBoardEntry) => BoardScope; onOpenRequirement?: (id: string) => void; onPage: (page: number) => void; collapsible: boolean; collapsed: boolean; onToggleWidth: () => void }): JSX.Element {
  const scroll = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!scroll.current || !page) return
    const value = readBrowserValue(scrollKey, 0)
    scroll.current.scrollTop = Number.isFinite(value) ? value : 0
  }, [scrollKey, page?.page, !!page, collapsed])
  const orderKey = `${boardKey}:${id}:${page?.page ?? 0}`
  const grouped = scopeFor && page ? groupTaskBoardColumnItems(page.items, scopeFor, columnOrderStates.get(orderKey)) : undefined
  useLayoutEffect(() => {
    if (grouped) columnOrderStates.set(orderKey, grouped.nextState)
  }, [grouped, orderKey])
  const expandLabel = id === 'archived' ? '展开已归档列' : `展开${title}列`
  const collapseLabel = id === 'archived' ? '横向收起归档列' : `横向收起${title}列`
  return <section className="task-board-column" aria-label={title} data-column={id}>
    {collapsed ? <button type="button" className="archive-rail" data-motion-key={`column:${id}`} aria-label={expandLabel} title={expandLabel} aria-expanded={false} onClick={onToggleWidth}><UiIcon name="chevron-left" size={15}/>{id === 'standby' ? <ClockIcon size={15}/> : <UiIcon name={id === 'verifying' ? 'shield' : 'archive'} size={15}/>}<strong>{title}</strong><span>{page?.total ?? 0}</span></button> : <>
      <header data-motion-key={`column:${id}`}><h2>{title}</h2><span>{page?.total ?? 0}</span>{collapsible && <button type="button" className="archive-width-toggle" aria-label={collapseLabel} title={collapseLabel} onClick={onToggleWidth}><UiIcon name="chevron-right" size={15}/></button>}</header>
      <div ref={scroll} className="task-board-column-scroll" onScroll={event => saveBrowserValue(scrollKey, event.currentTarget.scrollTop)}>
        {grouped ? grouped.groups.map(({ scope, items }) => {
          const head = <><UiIcon name={scope.kind === 'requirement' ? 'file' : scope.kind === 'router' ? 'router' : 'folder'} size={12}/><span title={scope.name}>{scope.name}</span></>
          const headProps = { className: `task-board-group-head ${scope.kind}`, 'data-scope-kind': scope.kind, 'data-motion-key': `group:${id}:${scope.key}` }
          return <section key={scope.key} className="task-board-group">{scope.id && onOpenRequirement
            ? <button type="button" {...headProps} title={'打开需求 ' + scope.name} aria-label={'打开需求 ' + scope.name} onClick={() => onOpenRequirement(scope.id!)}>{head}</button>
            : <div {...headProps}>{head}</div>}{items.map(render)}</section>
        }) : page?.items.map(render)}{page && !page.total && <p className="task-board-empty" data-motion-key={`empty:${id}`}>{id === 'decision' ? '暂无待决策事项' : id === 'standby' ? '暂定的任务会保留在这里' : id === 'verifying' ? '待验证的任务会保留在这里' : id === 'archived' ? '暂无已归档任务' : '暂无进行中的任务'}</p>}
      </div>{page && <Pagination title={title} page={page} loading={loading} onPage={onPage}/>}
    </>}
  </section>
}
function Pagination({ title, page, loading, onPage }: { title: string; page: TaskBoardPage; loading: boolean; onPage: (page: number) => void }): JSX.Element | null {
  if (page.pages <= 1) return null
  return <div className="task-board-pagination"><button aria-label={title + '上一页'} disabled={loading || page.page === 0} onClick={() => onPage(page.page - 1)}><UiIcon name="chevron-left" size={14}/></button><span>{page.page + 1} / {page.pages}</span><button aria-label={title + '下一页'} disabled={loading || page.page + 1 >= page.pages} onClick={() => onPage(page.page + 1)}><UiIcon name="chevron-right" size={14}/></button></div>
}
