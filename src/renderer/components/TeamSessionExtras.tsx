import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import type { AgentDef, Session } from '@shared/types'
import type { TeamArtifact, TeamProject } from '@shared/teamTypes'
import { formatTeamCost, formatTeamDuration, formatTeamTokens } from '@shared/teamMetrics'
import { codexWireModel } from '@shared/codexModelIdentity'
import { teamMemberStatus } from '../teamTimeline'
import { AgentIcon } from './AgentIcon'
import { UiIcon } from './Icons'
import { TeamAvatar } from './TeamManagement'
import { FileBrowser } from './FileBrowser'
import { Markdown } from './Markdown'
import { HtmlPreviewSessionContext } from './HtmlPreview'
import './teams.css'

export const TeamSessionContext = createContext<{ project: TeamProject; sessions: Session[]; agents: AgentDef[]; onOpenMember: (id: string) => void; openArtifact: (id: string) => void; onOpenMetrics?: (projectId: string) => void } | undefined>(undefined)

export function TeamSessionProvider({ project, sessions = [], agents = [], onOpenMember, onOpenMetrics, children }: { project?: TeamProject; sessions?: Session[]; agents?: AgentDef[]; onOpenMember: (id: string) => void; onOpenMetrics?: (projectId: string) => void; children: ReactNode }): JSX.Element {
  const [artifact, setArtifact] = useState<TeamArtifact | null>(null)
  const [error, setError] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const owner = useRef(project?.id)
  owner.current = project?.id
  useEffect(() => { setArtifact(null); setError('') }, [project?.id])
  useEffect(() => {
    if (artifact && !artifact.path) dialog.current?.showModal()
    return () => trigger.current?.focus()
  }, [artifact])
  const leader = project?.memberSessions[project.team.leaderMemberId] || ''
  const openArtifact = (id: string): void => {
    if (!project) return
    trigger.current = document.activeElement as HTMLElement
    setError('')
    const projectId = project.id
    void window.uniagent.teamArtifact(projectId, id).then(a => { if (owner.current === projectId) setArtifact(a) }).catch(e => { if (owner.current === projectId) setError(String(e)) })
  }
  return <TeamSessionContext.Provider value={project ? { project, sessions, agents, onOpenMember, openArtifact, onOpenMetrics } : undefined}>
    {children}
    {error && <div className="team-error" role="alert">{error}<button onClick={() => setError('')}>关闭</button></div>}
    {artifact?.path ? <FileBrowser sessionId={leader} workdir={project?.spaceRoots[0] || ''} rootPath={artifact.path.slice(0, artifact.path.lastIndexOf('/'))} focusPath={artifact.path} onClose={() => setArtifact(null)} /> : artifact && <dialog ref={dialog} className="team-modal team-artifact-dialog" aria-label={artifact.title} onCancel={() => setArtifact(null)} onClose={() => setArtifact(null)}>
      <div className="team-section-title"><h3>{artifact.title}</h3><button className="btn-ghost" aria-label="关闭成果" onClick={() => setArtifact(null)}>×</button></div>
      <HtmlPreviewSessionContext.Provider value={leader}><Markdown text={artifact.text || ''} /></HtmlPreviewSessionContext.Provider>
    </dialog>}
  </TeamSessionContext.Provider>
}

export function TeamArtifacts({ ids }: { ids: string[] }): JSX.Element | null {
  const context = useContext(TeamSessionContext)
  if (!context) return null
  const artifacts = context.project.artifacts.filter(a => ids.includes(a.id))
  return artifacts.length ? <div className="team-delivery-artifacts">{artifacts.map(a => <button className="team-delivery-artifact" key={a.id} onClick={() => context.openArtifact(a.id)}>
    <span className="team-delivery-icon"><UiIcon name="file" size={15} /></span><span className="team-delivery-copy"><span>{a.title}</span><small>{a.snapshot ? '固定版本' : '成员交付'} · {new Date(a.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small></span><UiIcon name="chevron-right" size={13} />
  </button>)}</div> : null
}

const labels: Record<string, string> = { idle: '待命', running: '进行中', queued: '待执行', blocked: '等待 Leader', waiting_user: '等待 Leader', succeeded: '已交付', failed: '失败', cancelling: '停止中', cancelled: '已取消', interrupted: '已中断', 'awaiting-approval': '待授权' }
export function TeamSummary({ onOpenTeam }: { onOpenTeam?: (id: string) => void }): JSX.Element | null {
  const context = useContext(TeamSessionContext)
  const [resumeError, setResumeError] = useState('')
  if (!context) return null
  const { project: p, sessions, agents, onOpenMember, onOpenMetrics } = context
  const metrics = p.metricsSummary
  return <div className="sum-sec team-session-summary"><button type="button" className="sum-h team-summary-heading" disabled={!onOpenTeam} title={`打开 ${p.team.name} 详情`} onClick={() => onOpenTeam?.(p.team.id)}><span>agent团队 · {p.team.name}</span><UiIcon name="chevron-right" size={12} /></button>
    <div className="team-summary-metrics">
      <div className="team-summary-metrics-grid">
        <div className="team-summary-metric"><span>活跃耗时</span><strong>{metrics ? formatTeamDuration(metrics.wallActiveMs) : '—'}</strong></div>
        <div className="team-summary-metric"><span>总 Token</span><strong>{metrics ? formatTeamTokens(metrics.totalTokens) : '—'}</strong></div>
        <div className="team-summary-metric"><span>估算费用</span><strong>{metrics ? formatTeamCost(metrics.costUsd, metrics.costStatus) : '—'}</strong></div>
      </div>
      <button type="button" className="team-summary-board-link" disabled={!onOpenMetrics} onClick={() => onOpenMetrics?.(p.id)}>打开观测看板（每轮 / 成员明细）<UiIcon name="chevron-right" size={12} /></button>
    </div>
    <div className="team-progress-roles">{p.team.members.map(m => {
      const leader = m.id === p.team.leaderMemberId
      const sid = p.memberSessions[m.id]
      const session = sessions.find(s => s.id === sid)
      const status = teamMemberStatus(p, m.id, session)
      const agentId = session?.config?.agentId || m.role.agentId
      const agent = agents.find(a => a.id === agentId)
      const model = session?.config?.model || m.role.model
      const modelLabel = session?.agentContract?.models.find(m => m.id === model)?.label
        || agent?.models.find(m => m.id === model)?.label
        || ((agent?.adapter === 'codex' || agentId === 'codex') ? codexWireModel({ model }) : model)
        || '默认模型'
      const identity = `${agent?.name || agentId} · ${modelLabel}`
      const micro = metrics?.byMember?.[m.id]
      const content = <><TeamAvatar name={m.role.name} leader={leader} /><span className="team-progress-role-copy"><strong title={m.role.name}>{m.role.name}</strong>{micro && <small className="team-member-micro-metrics">{formatTeamDuration(micro.activeMs)} · {formatTeamTokens(micro.totalTokens)} · {formatTeamCost(micro.costUsd, micro.costStatus)}</small>}</span><span className="team-progress-role-model" title={identity} aria-label={identity}><AgentIcon agentId={agentId} adapter={agent?.adapter} size={10} /><span>{modelLabel}</span></span><span className="team-muted">{leader ? 'Leader' : labels[status] || status}</span>{!leader && <UiIcon name="chevron-right" size={12} />}</>
      return leader ? <div className="team-progress-role team-leader-identity" key={m.id}>{content}</div> : <button className="team-progress-role team-member-row-with-metrics" key={m.id} disabled={!sid} onClick={() => onOpenMember(sid)}>{content}</button>
    })}</div>
    {!!p.artifacts.length && <details><summary>交付材料 · {p.artifacts.length} 份</summary><TeamArtifacts ids={p.artifacts.map(a => a.id)} /></details>}
    {p.legacyMessagesArchived && !!p.messages.length && <details><summary>回退前的旧版团队对话</summary>{p.messages.map(m => <div key={m.id}><strong>{m.kind === 'user' ? '用户' : 'Leader'}</strong><Markdown text={m.text} /></div>)}</details>}
    {resumeError && <p className="team-error" role="alert">{resumeError}</p>}
    {p.error && <p className="team-error">{p.error}</p>}
    {!p.archivedAt && ['failed', 'interrupted'].includes(p.status) && <button className="set-mini-btn" onClick={() => { setResumeError(''); void window.uniagent.resumeTeamProject(p.id).catch(e => setResumeError(String(e))) }}>恢复协作</button>}
  </div>
}
