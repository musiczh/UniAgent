import { projectTaskBoardQuestion, taskBoardSessions } from '../shared/taskBoard'
import type { TaskDecision } from '../shared/taskDecisions'
import type { RouterRequest } from '../shared/router'
import type { Session } from '../shared/types'

export class TaskBoardQuestionService {
  private pending?: Promise<boolean>

  constructor(private deps: {
    sessions: () => Session[]
    decisions: (id: string) => readonly TaskDecision[]
    loadEvents: (id: string) => Promise<unknown>
    visibleTeam: (session: Session) => boolean
    requests: () => Promise<RouterRequest[]>
  }) {}

  read(): Promise<boolean> {
    this.pending ||= this.readSources().finally(() => { this.pending = undefined })
    return this.pending
  }

  private async readSources(): Promise<boolean> {
    const requests = await this.deps.requests()
    for (const session of taskBoardSessions(this.deps.sessions(), this.deps.visibleTeam, requests)) {
      if (session.archived || session.taskState?.phase === 'archived') continue
      if (session.taskState?.decisionHint?.count || session.status === 'awaiting-approval') {
        await this.deps.loadEvents(session.id)
      }
    }
    return projectTaskBoardQuestion(this.deps.sessions(), this.deps.decisions, this.deps.visibleTeam, requests)
  }
}
