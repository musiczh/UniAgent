import { createContext } from 'react'
import type { TeamAssignmentStatus } from '@shared/teamTypes'
import { parseTeamAssignmentPrompt, type ParsedTeamAssignmentPrompt, type ParsedTeamAssignmentPayload } from '@shared/teamAssignmentPrompt'
import { UiIcon } from './Icons'
import { Markdown } from './Markdown'

export interface TeamAssignmentDisplayContextValue {
  sender: string
  recipient: string
  statusByAssignmentKey: Record<string, TeamAssignmentStatus>
}

export const TeamAssignmentDisplayContext = createContext<TeamAssignmentDisplayContextValue | undefined>(undefined)

const permissionLabels: Record<string, string> = {
  plan: '计划模式',
  'read-only': '只读',
  ask: '请求批准',
  'approve-for-me': '自动批准',
  'auto-edit': '自动编辑',
  'full-access': '完全访问',
}

function shown(value: string | number | undefined, empty = '—'): string {
  if (value === undefined) return empty
  return String(value)
}

function ContextDetails({ payload }: { payload: ParsedTeamAssignmentPayload }): JSX.Element {
  const shared = payload.sharedContext
  return <details className="team-assignment-more">
    <summary><span className="team-assignment-caret"><UiIcon name="chevron-right" size={13} /></span>任务上下文 / 技术详情</summary>
    <dl className="team-assignment-more-body">
      <div className="team-assignment-more-row"><dt>派单编号</dt><dd className="mono">{shown(payload.assignmentId)}</dd></div>
      <div className="team-assignment-more-row"><dt>项目修订</dt><dd>{payload.revision === undefined ? '—' : `第 ${payload.revision} 版`}</dd></div>
      {payload.contextRefs !== undefined && <div className="team-assignment-more-row"><dt>上下文引用</dt><dd>{payload.contextRefs.length ? payload.contextRefs.join('、') : '无'}</dd></div>}
      <div className="team-assignment-more-row"><dt>项目摘要</dt><dd className="pre">{payload.projectSummary === undefined ? '—' : payload.projectSummary || '（空）'}</dd></div>
      <div className="team-assignment-more-row"><dt>共享概要</dt><dd className="pre">{shared === undefined ? '—' : shared.brief || '（空）'}</dd></div>
      {shared?.decisions !== undefined && <div className="team-assignment-more-row"><dt>已确认结论</dt><dd className="pre">{shared.decisions.length ? shared.decisions.join('\n') : '无'}</dd></div>}
      {shared?.openQuestions !== undefined && <div className="team-assignment-more-row"><dt>开放问题</dt><dd className="pre">{shared.openQuestions.length ? shared.openQuestions.join('\n') : '无'}</dd></div>}
    </dl>
  </details>
}

export function TeamAssignmentCard({ parsed, context }: { parsed: Exclude<ParsedTeamAssignmentPrompt, { kind: 'not-assignment' }>; context: TeamAssignmentDisplayContextValue }): JSX.Element {
  const payload: ParsedTeamAssignmentPayload = parsed.kind === 'parsed' ? parsed.payload : {}
  const title = payload.title || (parsed.kind === 'invalid' ? '派单原文' : '未命名任务')
  const statusKey = payload.assignmentId && payload.attempt !== undefined
    ? `${payload.assignmentId}:${payload.attempt}`
    : payload.assignmentId
  const status = parsed.kind === 'invalid' ? 'invalid' : statusKey ? context.statusByAssignmentKey[statusKey] || 'dispatched' : 'dispatched'
  // A peer dispatch carries its real sender; only Leader dispatches fall back to
  // the project Leader name from the display context.
  const sender = payload.fromMemberName || context.sender
  return <div className="card team-assignment-wrap">
    <details className={`team-assignment${parsed.kind === 'invalid' ? ' is-fallback' : ''}`} data-state={status} data-assignment-id={payload.assignmentId} data-from-member-id={payload.fromMemberId} aria-label="团队派单">
      <summary className="team-assignment-head">
        <span className={`team-assignment-icon${parsed.kind === 'invalid' ? ' warn' : ''}`}><UiIcon name={parsed.kind === 'invalid' ? 'alert-circle' : 'users'} size={15} /></span>
        <span className="team-assignment-verb">{payload.fromMemberId ? '组员互派' : '团队派单'}</span>
        <span className="team-assignment-title" title={title}>{title}</span>
        <span className="team-assignment-toggle"><span className="team-assignment-label-closed">查看详情</span><span className="team-assignment-label-open">收起详情</span><span className="team-assignment-caret"><UiIcon name="chevron-right" size={13} /></span></span>
      </summary>
      <div className="team-assignment-body">
        {parsed.kind === 'invalid' ? <>
          <div className="team-assignment-fallback-note">无法解析为结构化派单，按原文显示</div>
          <div className="team-assignment-raw">{parsed.raw.slice('[团队派单]'.length).trimStart()}</div>
        </> : <>
          <div className="team-assignment-route"><span className="team-assignment-from">{sender}</span><UiIcon name="arrow-right" size={16} /><span className="team-assignment-to">你 · {context.recipient}</span></div>
          <h3 className="team-assignment-full-title">{title}</h3>
          <div className="team-assignment-goal"><div className="team-assignment-goal-label">任务目标</div><div className="team-assignment-goal-body"><Markdown text={payload.goal ?? '—'} /></div></div>
          <dl className="team-assignment-facts">
            <div className="team-assignment-fact"><dt>预期交付</dt><dd><Markdown text={payload.expectedOutput ?? '—'} /></dd></div>
            <div className="team-assignment-fact"><dt>权限</dt><dd>{payload.permissionMode ? permissionLabels[payload.permissionMode] || payload.permissionMode : '—'}</dd></div>
            <div className="team-assignment-fact"><dt>尝试</dt><dd>{payload.attempt === undefined ? '—' : `第 ${payload.attempt} 次`}</dd></div>
          </dl>
          <ContextDetails payload={payload} />
          {parsed.footer && <div className="team-assignment-footer">{parsed.footer}</div>}
        </>}
      </div>
    </details>
  </div>
}

export function teamAssignmentCardForText(text: unknown, context: TeamAssignmentDisplayContextValue): JSX.Element | null {
  const parsed = parseTeamAssignmentPrompt(text)
  return parsed.kind === 'not-assignment' ? null : <TeamAssignmentCard parsed={parsed} context={context} />
}
