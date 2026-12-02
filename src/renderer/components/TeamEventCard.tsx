import { Fragment, useContext } from 'react'
import type { ReactNode } from 'react'
import type { ParsedTeamEventPrompt, TeamEventItemDetail, TeamEventPromptPayload, TeamUndeliveredTask } from '@shared/teamEventPrompt'
import { parseTeamEventItemDetail, teamTaskStatusLabel } from '@shared/teamEventPrompt'
import { TeamSessionContext } from './TeamSessionExtras'
import { UiIcon } from './Icons'
import './teamEventCard.css'

type TeamEventItem = NonNullable<TeamEventPromptPayload['events']>[number]

/** Inbox kinds that the runtime writes as plain text keep their legacy wording. */
const PLAIN_LABELS: Record<string, { title: string; tone: string }> = {
  result: { title: '成员交付', tone: 'green' },
  blocked: { title: '成员受阻', tone: 'amber' },
  progress: { title: '进度更新', tone: 'blue' },
  user: { title: '用户补充', tone: 'grey' },
  recovery: { title: '项目恢复', tone: 'blue' },
  interaction: { title: '询问已处理', tone: 'blue' },
}

const EVENT_TITLES: Record<TeamEventItemDetail['kind'], { title: string; tone: string }> = {
  all_idle_wakeup: { title: '全员空闲唤醒', tone: 'amber' },
  member_question: { title: '成员提问', tone: 'amber' },
  relay_limit_hit: { title: '互派达到上限', tone: 'orange' },
  member_deliver: { title: '成员交付', tone: 'green' },
  recovery: { title: '项目恢复', tone: 'blue' },
  interaction: { title: '询问已处理', tone: 'blue' },
  unknown_json: { title: '状态同步', tone: 'grey' },
  plain: { title: '状态同步', tone: 'grey' },
}

const STATUS_TONES: Record<string, string> = {
  queued: 'is-queued',
  running: 'is-running',
  blocked: 'is-blocked',
  succeeded: 'is-succeeded',
  failed: 'is-failed',
  cancelling: 'is-running',
  cancelled: 'is-cancelled',
  interrupted: 'is-interrupted',
}

interface TeamEventRow {
  item: TeamEventItem
  detail: TeamEventItemDetail
  title: string
  tone: string
  member?: string
}

function Fact({ label, mono, children }: { label: string; mono?: boolean; children: ReactNode }): JSX.Element {
  return <div><dt>{label}</dt><dd className={mono ? 'mono' : undefined}>{children}</dd></div>
}

/** Wakeup/recovery events carry their dispatch ids inside the task lists. */
function rowAssignmentIds(row: TeamEventRow): string[] {
  if (row.item.assignmentId) return [row.item.assignmentId]
  const detail = row.detail
  if (detail.kind === 'all_idle_wakeup') {
    return detail.undelivered.flatMap(task => task.assignmentId ? [task.assignmentId] : [])
  }
  if (detail.kind === 'recovery') {
    return detail.interrupted.flatMap(task => task.assignmentId ? [task.assignmentId] : [])
  }
  return 'assignmentId' in detail && detail.assignmentId ? [detail.assignmentId] : []
}

/**
 * Shared quiet task list: member pill + title (+ inline rework round) + the one
 * right-hand status dot. Used by both the event card and the process view.
 */
export function TeamTaskList({ tasks, resolveMemberName }: {
  tasks: TeamUndeliveredTask[]
  resolveMemberName?: (memberId: string | undefined) => string | undefined
}): JSX.Element {
  return <div className="te-task-list">
    {tasks.map((task, index) => {
      const status = teamTaskStatusLabel(task.status)
      return <div className="te-task-row" key={task.assignmentId || index}>
        <span className="te-member-pill">{task.member || resolveMemberName?.(task.memberId) || '组员'}</span>
        <span className="te-task-copy">{task.title}
          {task.relayRound ? <span className="te-task-inline-note">返工第 {task.relayRound} 轮</span> : null}
        </span>
        {status && <span className={`te-status ${STATUS_TONES[task.status || ''] || 'is-queued'}`}>{status}</span>}
      </div>
    })}
  </div>
}

function EventBody({ row, resolveMemberName }: {
  row: TeamEventRow
  resolveMemberName: (memberId: string | undefined) => string | undefined
}): JSX.Element {
  const { detail } = row
  switch (detail.kind) {
    case 'all_idle_wakeup':
      return <>
        <p className="te-desc">{detail.note}</p>
        {detail.undelivered.length > 0 && <TeamTaskList tasks={detail.undelivered} resolveMemberName={resolveMemberName} />}
        {detail.truncated && detail.undelivered.length > 0 && <p className="te-hint">部分任务信息未完整保存</p>}
      </>
    case 'member_question':
      return <div className="te-quote">{detail.title}</div>
    case 'relay_limit_hit': {
      const from = detail.member || resolveMemberName(detail.fromMemberId) || '发起人'
      const to = detail.toMember || resolveMemberName(detail.toMemberId) || '接收人'
      const note = detail.limit !== undefined
        ? `返工已达 ${detail.limit} 轮上限${detail.requestedRound !== undefined ? `（第 ${detail.requestedRound} 轮触发）` : ''}，已转交 Leader 裁决`
        : '返工轮次达到上限，已转交 Leader 裁决'
      return <>
        <div className="te-route-box">
          <span className="te-route-members">{from}<span className="te-route-arrow">→</span>{to}</span>
          {detail.title && <span className="te-task-copy">{detail.title}</span>}
        </div>
        <p className="te-desc">{note}</p>
      </>
    }
    case 'member_deliver': {
      const status = teamTaskStatusLabel(detail.status)
      return <>
        {detail.title && <p className="te-desc">{detail.title}</p>}
        {(status || detail.artifactRefs.length > 0) && <div className="te-meta-row">
          {status && <span className={`te-status ${STATUS_TONES[detail.status || ''] || 'is-queued'}`}>{status}</span>}
          {detail.artifactRefs.length > 0 && <span className="te-artifact-pill">
            <UiIcon name="file" size={12} /><span>{detail.artifactRefs.length} 份交付产物</span>
          </span>}
        </div>}
      </>
    }
    case 'recovery':
      return <>
        <p className="te-desc">{detail.note}</p>
        {detail.interrupted.length > 0 && <TeamTaskList
          tasks={detail.interrupted.map(task => ({ ...task, status: 'interrupted' }))}
          resolveMemberName={resolveMemberName}
        />}
      </>
    case 'interaction':
      return <p className="te-desc">{`${resolveMemberName(detail.memberId) || '组员'}的${detail.note}`}</p>
    case 'unknown_json':
      return <p className="te-desc">{detail.note}</p>
    default:
      return <p className="te-desc">{detail.text}</p>
  }
}

export function TeamEventCard({ parsed, hideDeliveries = false }: {
  parsed: Exclude<ParsedTeamEventPrompt, { kind: 'not-event' }>
  hideDeliveries?: boolean
}): JSX.Element | null {
  // Safe outside a team session: no provider simply means ids cannot be mapped.
  const team = useContext(TeamSessionContext)
  const resolveMemberName = (memberId: string | undefined): string | undefined => {
    if (!memberId) return undefined
    return team?.project.team.members.find(member => member.id === memberId)?.role.name
  }
  if (parsed.kind === 'invalid') return <div className="team-event-notice">
    <article className="team-event-card is-invalid" aria-label="团队数据解析失败">
      <header className="team-event-head"><UiIcon name="alert-circle" size={15} /><strong className="te-head-title">团队数据解析失败</strong></header>
      <details className="team-event-more">
        <summary><UiIcon name="chevron-right" size={13} /><span>查看原文</span></summary>
        <pre className="team-event-raw">{parsed.raw}</pre>
      </details>
    </article>
  </div>

  const { payload } = parsed
  // Member delivery rows already own their reports; only other team updates need this card.
  const events = payload.events?.filter(item => !hideDeliveries ||
    !item.assignmentId || !['result', 'blocked'].includes(item.kind || ''))
  if (payload.events?.length && !events?.length) return null
  const rows: TeamEventRow[] = (events || []).map(item => {
    const detail = parseTeamEventItemDetail(item.kind, item.summary)
    const label = detail.kind === 'plain'
      ? PLAIN_LABELS[item.kind || ''] || EVENT_TITLES.plain
      : EVENT_TITLES[detail.kind]
    const member = detail.kind === 'member_question' || detail.kind === 'member_deliver'
      ? detail.member || resolveMemberName(detail.memberId)
      : undefined
    return { item, detail, title: label.title, tone: label.tone, ...(member ? { member } : {}) }
  })
  const single = rows.length === 1
  const rounds = [
    payload.runId === undefined ? '' : `第 ${payload.runId} 轮`,
    payload.revision === undefined ? '' : `修订第 ${payload.revision} 版`,
  ].filter(Boolean).join(' · ')

  return <div className="team-event-notice">
    <article className="team-event-card" aria-label="团队动态">
      <header className="team-event-head">
        <UiIcon name="users" size={15} /><strong className="te-head-title">团队动态</strong>
        {single ? <>
          <span className="te-head-sep">·</span>
          <span className="te-head-kind"><span className={`te-dot tone-${rows[0].tone}`} />{rows[0].title}</span>
          {rows[0].member && <span className="te-member-pill">{rows[0].member}</span>}
        </> : rows.length > 1 ? <>
          <span className="te-head-sep">·</span>
          <span className="te-head-kind">{rows.length} 条</span>
        </> : null}
      </header>
      <div className="team-event-list">
        {rows.length ? rows.map((row, index) => <section className="team-event-item" key={row.item.eventId || index}>
          {!single && <div className="team-event-item-head">
            <span className="team-event-kind"><span className={`te-dot tone-${row.tone}`} />{row.title}</span>
            {row.member && <span className="te-member-pill">{row.member}</span>}
          </div>}
          <EventBody row={row} resolveMemberName={resolveMemberName} />
        </section>) : <p className="team-event-empty">{events ? '暂无事件' : '未提供事件列表'}</p>}
      </div>
      <details className="team-event-more">
        <summary><UiIcon name="chevron-right" size={13} /><span>技术详情</span></summary>
        <dl className="team-event-facts">
          {rounds && <Fact label="事件轮次">{rounds}</Fact>}
          {payload.summary && <Fact label="项目摘要">{payload.summary}</Fact>}
          {payload.projectId && <Fact label="项目编号" mono>{payload.projectId}</Fact>}
          {payload.inboxSeq !== undefined && <Fact label="收件序号">{payload.inboxSeq}</Fact>}
          {rows.map((row, index) => {
            const entryId = 'entryId' in row.detail ? row.detail.entryId : undefined
            const questionId = row.detail.kind === 'member_question' ? row.detail.questionId : undefined
            const assignmentIds = rowAssignmentIds(row)
            const attempt = row.item.attempt ?? ('attempt' in row.detail ? row.detail.attempt : undefined)
            return <Fragment key={row.item.eventId || index}>
              {rows.length > 1 && <Fact label={`事件 ${index + 1}`}>{row.title}</Fact>}
              {row.item.eventId && <Fact label="事件编号" mono>
                {row.item.eventId}{row.item.seq !== undefined ? `（序号 ${row.item.seq}）` : ''}
              </Fact>}
              {entryId && <Fact label="面板条目" mono>{entryId}</Fact>}
              {questionId && <Fact label="提问编号" mono>{questionId}</Fact>}
              {assignmentIds.length > 0 && <Fact label="派单编号" mono>{assignmentIds.join('、')}</Fact>}
              {attempt !== undefined && <Fact label="尝试次数">{`第 ${attempt} 次`}</Fact>}
              {row.item.resultRef && <Fact label="成果引用" mono>{row.item.resultRef}</Fact>}
              {row.detail.kind === 'unknown_json' && <div>
                <dt>原始数据</dt>
                <dd><pre className="team-event-raw">{row.detail.raw}</pre></dd>
              </div>}
            </Fragment>
          })}
        </dl>
      </details>
    </article>
  </div>
}
