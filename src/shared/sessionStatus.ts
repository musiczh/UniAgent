import type { Session, SessionStatus } from './types'
import type { TeamProject } from './teamTypes'
import { teamInteractionForUser } from './teamQuestions'

/** A team can remain active between native Leader turns. Never send this state to a runner. */
export type SessionActivityStatus = SessionStatus | 'waiting_members'

export function isSessionBusy(status?: string): boolean {
  return status === 'running' || status === 'queued' || status === 'awaiting-approval' ||
    status === 'cancelling' || status === 'waiting_members'
}

/**
 * Queued input only keeps a task running while the host can still dispatch it by itself.
 * The queue is deliberately retained when a dispatch preparation fails, when the provider
 * receipt is unknown, or when ZCode rejected or suspended the delivery: those entries wait
 * for a human, so the session's real failure must stay visible instead of looking busy.
 */
export function hasAutoResumablePendingQueue(session: Session | undefined, status: string = session?.status || ''): boolean {
  if (!session) return false
  if (['error', 'interrupted', 'cancelled', 'archived'].includes(status)) return false
  if (session.config.agentId === 'zcode' && session.zcodeState?.suspendedAfterStop) return false
  const head = session.pendingQueue?.[0]
  if (!head || head.state !== 'pending') return false
  if (head.deliveryUncertain) return false
  if (session.taskRegistration?.delivery === 'unknown' && head.id === session.taskRegistration.inputId) return false
  if (session.config.agentId === 'zcode') {
    const receipt = session.zcodeState?.deliveries.filter(record => record.queueItemId === head.id).at(-1)
    if (receipt?.phase === 'failed' && !receipt.retryRequested) return false
  }
  return true
}

export function teamCanArchive(p: TeamProject): boolean {
  return !p.archivedAt && !['initializing', 'running', 'stopping'].includes(p.status)
    && !p.interactions.some(i => i.runId === p.runId && i.state === 'pending')
    && (p.status === 'interrupted' || !p.assignments.some(a => a.runId === p.runId && ['queued', 'running', 'blocked', 'cancelling'].includes(a.status)))
}

/** One display state for the sidebar, timer, transcript and stop action. */
export function sessionActivityStatus(session: Session, project?: TeamProject, sessions: readonly Session[] = []): SessionActivityStatus {
  const native = session.status
  if (!project || session.id !== project.memberSessions[project.team.leaderMemberId] ||
    project.archivedAt || !['ready', 'running', 'waiting_members', 'waiting_user', 'stopping'].includes(project.status) ||
    ['error', 'cancelled', 'interrupted', 'archived'].includes(native)) return native

  const members = new Set(Object.values(project.memberSessions).filter(id => id !== session.id))
  const pendingWork = project.assignments.some(a => a.runId === project.runId && !a.endedAt &&
    ['queued', 'running', 'blocked', 'cancelling'].includes(a.status)) ||
    sessions.some(s => members.has(s.id) && isSessionBusy(s.status)) ||
    project.inbox.some(e => e.runId === project.runId && e.state === 'pending' && e.kind !== 'progress')

  if (native === 'cancelling' || project.status === 'stopping') {
    return isSessionBusy(native) || pendingWork ? 'cancelling' : native
  }
  if (project.interactions.some(i => i.runId === project.runId && i.state === 'pending' &&
    teamInteractionForUser(i, project.team.leaderMemberId))) return 'awaiting-approval'
  if (isSessionBusy(native)) return native
  return pendingWork ? 'waiting_members' : native
}
