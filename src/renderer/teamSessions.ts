import type { Session } from '@shared/types'
import type { TeamProject } from '@shared/teamTypes'
export { teamCanArchive } from '@shared/sessionStatus'

/** Display the real Leader Session. Member runtime statuses never replace its native status. */
export function teamSessionRows(projects: TeamProject[], sessions: Session[]): Session[] {
  const leaders = new Set(projects.map(p => p.memberSessions[p.team.leaderMemberId]))
  return sessions.filter(s => leaders.has(s.id))
}
