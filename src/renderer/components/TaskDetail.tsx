import { useContext, useRef, useState, type ReactNode } from 'react'
import { isToolSession, type Session, type UAEvent } from '@shared/types'
import { taskHasEndedRound, type TaskDecisionDisposition } from '@shared/taskLifecycle'
import { isTaskTitleEligible } from '@shared/taskTitle'
import { isSessionBusy, teamCanArchive, type SessionActivityStatus } from '@shared/sessionStatus'
import { isNativeTaskDecision } from '@shared/taskDecisions'
import { TurnStatusActionsContext, TurnStatusBar } from './EventStream'
import { SessionConversation } from './SessionConversation'
import { TaskDecisions, useTaskDecisions } from './TaskDecisions'
import { useTaskLifecycle } from './TaskDelivery'
import { QuickReplyComposerContext } from './QuickReplyComposerContext'
import { TeamSessionContext } from './TeamSessionExtras'
import './taskDetail.css'
import './workspaceBrowser.css'

/** Keep task actions and quick replies around the original conversation/composer. */
export function SessionTaskContent({ session, status, events, loading, children, composer, onArchived, onOpenFile }: {
  session: Session; status?: SessionActivityStatus; events: UAEvent[]; loading?: boolean; children?: ReactNode; composer?: ReactNode
  onArchived?: () => void; onOpenFile?: (path: string, line?: number) => void
}): JSX.Element {
  const host = useRef<HTMLElement>(null)
  const [replySelection, setReplySelection] = useState<{ sessionId: string; text: string; nonce: number }>()
  const replyNonce = useRef(0)
  const teamContext = useContext(TeamSessionContext)
  const teamProject = session.teamBinding && teamContext?.project.id === session.teamBinding.teamProjectId ? teamContext.project : undefined
  const isTeamLeader = !!session.teamBinding && !!teamProject &&
    (teamProject.memberSessions[teamProject.team.leaderMemberId] === session.id || teamProject.team.leaderMemberId === session.teamBinding.memberId) &&
    !session.config.managedPurpose && !session.config.assistantSnapshot && !session.config.initializationTargetAgentId && !isToolSession(session)
  const active = isTaskTitleEligible(session) || isTeamLeader
  const executionStatus = status || session.status
  const teamRevision = teamProject ? `${teamProject.revision}:${teamProject.status}:${teamProject.archivedAt ?? ''}` : ''
  const decisions = useTaskDecisions(session.id, active, `${session.status}:${executionStatus}:${teamRevision}`)
  const lifecycle = useTaskLifecycle(session, active, `${executionStatus}:${teamRevision}`)
  const snapshot = active && lifecycle.snapshot?.record.taskId === session.id ? lifecycle.snapshot : null
  const native = decisions.items.filter(isNativeTaskDecision)
  const sideRequests = native.filter(item => item.requestId?.startsWith('side:'))
  const teamPendingInteractions = !!teamProject && !teamProject.archivedAt &&
    teamProject.interactions.some(i => i.runId === teamProject.runId && i.state === 'pending')
  const teamBusy = !!teamProject && !teamProject.archivedAt && (
    ['initializing', 'running', 'stopping', 'waiting_members'].includes(teamProject.status) ||
    teamProject.status !== 'interrupted' && teamProject.assignments.some(a => a.runId === teamProject.runId && ['queued', 'running', 'blocked', 'cancelling'].includes(a.status)) ||
    ['ready', 'running', 'waiting_members', 'waiting_user'].includes(teamProject.status) && teamProject.inbox.some(e => e.runId === teamProject.runId && e.state === 'pending' && e.kind !== 'progress')
  )
  const busy = isSessionBusy(executionStatus) || !!snapshot?.busy || teamBusy || !!session.recovery && session.recovery.phase !== 'stopped'
  const record = snapshot?.record
  const archived = session.archived || record?.phase === 'archived' || !!teamProject?.archivedAt
  const standby = record?.phase === 'standby'
  const verifying = record?.phase === 'verifying'
  const failed = executionStatus === 'error' || executionStatus === 'interrupted' || executionStatus === 'cancelled' || teamProject?.status === 'failed'
  const canDecide = !session.readOnly && active && !archived && !busy && !native.length && !teamPendingInteractions && (!teamProject || teamCanArchive(teamProject)) && !!snapshot && !snapshot.pendingDecisions && !record?.decisionHint?.count && !session.taskState?.error && session.taskRegistration?.delivery !== 'unknown' && !loading && (taskHasEndedRound(session) || standby || verifying)
  async function decide(disposition: TaskDecisionDisposition): Promise<void> {
    try { await lifecycle.decide(disposition); if (disposition === 'archive') onArchived?.() } catch { /* The controller keeps the actionable error in place. */ }
  }
  function selectReply(text: string): void { setReplySelection({ sessionId: session.id, text, nonce: ++replyNonce.current }) }
  const decisionActions = active && !archived && !busy && !native.length && !teamPendingInteractions && (taskHasEndedRound(session) || standby || verifying)
    ? <div className="task-decision-actions">{!failed && canDecide && !lifecycle.pending && !standby && <button className="scope-button" onClick={() => { void decide('standby') }}>{verifying ? '待推进' : '暂存'}</button>}{!failed && canDecide && !lifecycle.pending && !verifying && <button className="scope-button" onClick={() => { void decide('verifying') }}>待验证</button>}<button className="scope-button primary" disabled={!canDecide || lifecycle.pending} onClick={() => { void decide('archive') }}>{failed ? '关闭任务' : '完成'}</button>{!failed && !!composer && session.quickReplies?.map((reply, index) => <button type="button" key={reply.text} className="scope-button quick-reply" disabled={!!session.readOnly || lifecycle.pending} aria-label={reply.text} aria-describedby={`quick-reply-${session.id}-${index}`} onClick={() => selectReply(reply.text)}><span>{reply.label}</span><span className="quick-reply-tooltip" id={`quick-reply-${session.id}-${index}`} role="tooltip">{reply.text}</span></button>)}</div>
    : null
  return <section className="session-task-content" aria-label="任务对话" data-task-id={session.id} ref={host}>
    {active && <div className="task-decision-notices">
      {(lifecycle.error || session.taskState?.error || decisions.error) && <p className="scope-error" role="alert">{lifecycle.error || session.taskState?.error || decisions.error}<button onClick={() => { lifecycle.refresh(); decisions.refresh() }}>刷新状态</button></p>}
      {session.taskRegistration?.delivery === 'unknown' && <p className="task-attention" role="status">首条输入的交付结果待确认，请先核对原对话，系统不会自动重发。</p>}
      {archived && <div className="task-standby"><p className="task-detail-muted">任务已归档，历史保留。恢复后可继续原任务。</p><button className="scope-button" disabled={lifecycle.pending || !!session.readOnly} onClick={() => { void lifecycle.archive(false) }}>恢复任务</button></div>}
      {standby && !archived && <p className="task-detail-muted task-standby">已暂定，任务保留在待推进。可在下方继续输入。</p>}
      {verifying && !archived && <p className="task-detail-muted task-standby">已移入待验证，任务保留在待验证。可在下方继续输入。</p>}
    </div>}
    <div className="task-shared-conversation">{children || <SessionConversation events={events} status={executionStatus} sessionId={session.id} readOnly={session.readOnly} onOpenFile={onOpenFile}/>}</div>
    {!!sideRequests.length && <div className="task-decision-extra"><p className="task-detail-muted">侧边对话待处理</p><TaskDecisions session={session} items={sideRequests} error={decisions.error} onRefresh={decisions.refresh} onOpenConversation={() => host.current?.querySelector<HTMLElement>('.composer-input')?.focus()}/></div>}
    <div className="task-shared-composer" hidden={!!archived}><QuickReplyComposerContext.Provider value={{ sessionId: session.id, selection: replySelection?.sessionId === session.id ? replySelection : undefined, onConsumed: nonce => setReplySelection(current => current?.nonce === nonce ? undefined : current) }}><TurnStatusActionsContext.Provider value={decisionActions}>{composer || (decisionActions && <TurnStatusBar events={events} status={executionStatus}/>)}</TurnStatusActionsContext.Provider></QuickReplyComposerContext.Provider></div>
  </section>
}
