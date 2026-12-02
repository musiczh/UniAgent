import { useEffect, useMemo, useRef, useState } from 'react'
import type { TeamDefinition, TeamProject } from '@shared/teamTypes'
import {
  combineTeamCostStatus,
  formatCacheHitRate,
  formatTeamCost,
  formatTeamDuration,
  formatTeamTokens,
  hasOpenTeamExecutionIntervals,
  recomputeTeamMetricsAt,
  selectMemberMetricsForScope,
  type TeamCostStatus,
  type TeamExecutionMetrics,
  type TeamMemberMetrics,
  type TeamMetricsOverview,
  type TeamMetricsOverviewRange,
  type TeamProjectMetrics,
  type TeamRoundMetrics
} from '@shared/teamMetrics'
import { UiIcon } from './Icons'
import { TeamProcessView } from './TeamProcessView'
import './teamMetrics.css'

type BoardView = 'project' | 'overview'
type BoardTab = 'process' | 'metrics'
type ChartMetric = 'duration' | 'tokens' | 'cost'

export interface TeamMetricsBoardProps {
  project?: TeamProject
  projectId?: string
  projects?: TeamProject[]
  teams?: TeamDefinition[]
  initialView?: BoardView
  embedded?: boolean
  onBack?: () => void
  onOpenSession?: (sessionId: string, projectId: string) => void
  onOpenProject?: (projectId: string) => void
  initialMetrics?: TeamProjectMetrics
  initialOverview?: TeamMetricsOverview
  /** 当前项目视角默认展示的大 Tab；数据看板内容保持原样。 */
  initialTab?: BoardTab
}

const EMPTY_SUMMARY = {
  wallActiveMs: 0, memberTotalMs: 0, waitingUserMs: 0, parallelism: 0,
  inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0,
  reasoningTokens: 0, totalTokens: 0, costUsd: 0, costStatus: 'exact' as TeamCostStatus,
  unpricedModels: [] as string[], credits: 0, tokensUnavailableCount: 0,
  missingUsageCount: 0, incompleteUsageCount: 0,
  roundCount: 0, executionCount: 0, assignmentCount: 0, activeMemberCount: 0, updatedAt: 0, lastActivityAt: 0
}

const statusLabel: Record<string, string> = {
  initializing: '初始化中', ready: '待开始', running: '运行中', waiting_members: '成员执行中',
  waiting_user: '等待用户', stopping: '停止中', interrupted: '已中断', failed: '失败', completed: '已完成'
}

const scopeLabel = (scope: 'all' | number): string => scope === 'all' ? '全部累计' : `第 ${scope} 轮`

const metricLabel: Record<ChartMetric, string> = {
  duration: '耗时',
  tokens: 'Token',
  cost: '费用'
}

function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

function formatRoundTimeRange(round: TeamRoundMetrics): string {
  const start = formatClock(round.startedAt)
  return round.endedAt ? `${start} – ${formatClock(round.endedAt)}` : `${start} 起`
}

function roundStatusTone(status: string): string {
  if (status === 'completed') return 'is-completed'
  if (status === 'running' || status === 'waiting_members') return 'is-running'
  if (status === 'failed') return 'is-failed'
  if (status === 'waiting_user') return 'is-waiting'
  return ''
}

function memberMetricValue(member: TeamMemberMetrics, metric: ChartMetric): number {
  if (metric === 'duration') return member.activeMs
  if (metric === 'tokens') return member.totalTokens
  return member.costUsd
}

/** Readable model name; the raw id may be an opaque route/envelope. */
function memberModelText(member: TeamMemberMetrics): string {
  return member.modelLabel || member.modelId || '默认模型'
}

function memberModelTitle(member: TeamMemberMetrics): string | undefined {
  const label = memberModelText(member)
  return member.modelId && member.modelId !== label ? member.modelId : undefined
}

function roundMetricValue(round: TeamRoundMetrics, metric: ChartMetric): number {
  if (metric === 'duration') return round.wallActiveMs
  if (metric === 'tokens') return round.totalTokens
  return round.costUsd
}

function formattedMetric(value: number, metric: ChartMetric, costStatus: TeamCostStatus = 'exact'): string {
  if (metric === 'duration') return formatTeamDuration(value)
  if (metric === 'tokens') return formatTeamTokens(value)
  return formatTeamCost(value, costStatus)
}

function MetricAvatar({ name, leader, index = 0 }: { name: string; leader?: boolean; index?: number }): JSX.Element {
  return <span className={`team-metrics-avatar tone-${index % 6}${leader ? ' is-leader' : ''}`} aria-hidden>{Array.from(name)[0] || '角'}</span>
}

function costHint(status: TeamCostStatus, unpricedModels: string[], credits: number, tokensUnavailableCount: number, missingUsageCount = 0, incompleteUsageCount = 0): string {
  const parts: string[] = []
  if (status === 'partial') parts.push(`部分未计价${unpricedModels.length ? `：${unpricedModels.slice(0, 2).join('、')}` : ''}`)
  if (status === 'unavailable') parts.push(unpricedModels.length ? `未计价：${unpricedModels.slice(0, 2).join('、')}` : '暂无可用美元计价')
  if (credits > 0) parts.push(`${credits.toFixed(2)} Credits`)
  if (tokensUnavailableCount > 0) parts.push(`${tokensUnavailableCount} 次无 Token 计数`)
  if (missingUsageCount > 0) parts.push(`${missingUsageCount} 次执行缺少用量`)
  if (incompleteUsageCount > 0) parts.push(`${incompleteUsageCount} 次用量不完整`)
  return parts.join(' · ') || '按当前模型价格估算'
}

export function TeamMetricsBoard({
  project,
  projectId,
  projects = [],
  teams = [],
  initialView,
  embedded = false,
  onBack,
  onOpenSession,
  onOpenProject,
  initialMetrics,
  initialOverview,
  initialTab
}: TeamMetricsBoardProps): JSX.Element {
  const firstProjectId = project?.id || projectId
  const [view, setView] = useState<BoardView>(initialView || (firstProjectId ? 'project' : 'overview'))
  const [tab, setTab] = useState<BoardTab>(initialTab || 'process')
  const [activeProjectId, setActiveProjectId] = useState<string | undefined>(firstProjectId)
  const [metrics, setMetrics] = useState<TeamProjectMetrics | undefined>(initialMetrics)
  const [overview, setOverview] = useState<TeamMetricsOverview | undefined>(initialOverview)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [scope, setScope] = useState<'all' | number>('all')
  const [chartMetric, setChartMetric] = useState<ChartMetric>('duration')
  const [range, setRange] = useState<TeamMetricsOverviewRange>('all')
  const [teamFilter, setTeamFilter] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [hoveredRound, setHoveredRound] = useState<{ roundIndex: number; memberId?: string; left: number; width: number } | null>(null)
  const boardRef = useRef<HTMLElement | null>(null)
  const chartRef = useRef<HTMLDivElement | null>(null)
  const loadingRef = useRef(false)
  const suppressChangeUntil = useRef(0)
  const pendingReloadRef = useRef(false)

  useEffect(() => {
    setView(initialView || (firstProjectId ? 'project' : 'overview'))
    setTab(initialTab || 'process')
    setActiveProjectId(firstProjectId)
    setScope('all')
    setHoveredRound(null)
  }, [initialView, firstProjectId, initialTab])

  useEffect(() => {
    // The process tab reads the team board, not the metrics store.
    if (view === 'project' && tab !== 'metrics') return
    let cancelled = false
    loadingRef.current = true
    setLoading(true)
    setError('')
    suppressChangeUntil.current = Date.now() + 500
    const request = view === 'project'
      ? activeProjectId
        ? window.uniagent.teamMetrics(activeProjectId).then(value => {
          if (!cancelled) { setMetrics(value); setScope(current => current === 'all' || value.rounds.some(round => round.roundIndex === current) ? current : 'all') }
        })
        : Promise.reject(new Error('缺少团队项目'))
      : window.uniagent.teamMetricsOverview({ range, ...(teamFilter ? { teamId: teamFilter } : {}) }).then(value => {
        if (!cancelled) setOverview(value)
      })
    void request.catch(reason => { if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason)) })
      .finally(() => {
        if (cancelled) { loadingRef.current = false; return }
        loadingRef.current = false
        setLoading(false)
        // A change arriving during the request or inside the suppression window
        // must still end with one fresh snapshot.
        if (pendingReloadRef.current) { pendingReloadRef.current = false; setReloadKey(key => key + 1) }
      })
    return () => { cancelled = true; loadingRef.current = false }
  }, [view, activeProjectId, range, teamFilter, reloadKey, tab])

  useEffect(() => {
    // Flush a deferred refresh as soon as no request is running and the
    // post-load suppression window has passed.
    const flushPending = (): void => {
      if (!pendingReloadRef.current || loadingRef.current) return
      const wait = Math.max(0, suppressChangeUntil.current - Date.now())
      if (wait > 0) { setTimeout(flushPending, wait + 20); return }
      pendingReloadRef.current = false
      setReloadKey(key => key + 1)
    }
    return window.uniagent.onTeamMetricsChanged(({ projectId: changedProjectId }) => {
      const relevant = view === 'overview' || changedProjectId === activeProjectId
      if (!relevant) return
      if (loadingRef.current || Date.now() < suppressChangeUntil.current) {
        pendingReloadRef.current = true
        flushPending()
        return
      }
      setReloadKey(key => key + 1)
    })
  }, [view, activeProjectId])

  useEffect(() => {
    const live = hasOpenTeamExecutionIntervals(metrics)
    if (!live) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [metrics])

  const liveMetrics = useMemo(() => metrics ? recomputeTeamMetricsAt(metrics, Math.max(now, metrics.updatedAt)) : undefined, [metrics, now])
  const selectedMembers = liveMetrics ? selectMemberMetricsForScope(liveMetrics, scope) : []
  const selectedSummary = liveMetrics?.summary || metrics?.summary || EMPTY_SUMMARY
  const rounds = liveMetrics?.rounds || metrics?.rounds || []
  // The live project wins over the metrics snapshot: the 数据看板 refresh is
  // skipped while 运行过程 is open, so `metrics.status` can lag an entire round.
  const activeProject = (activeProjectId ? projects.find(item => item.id === activeProjectId) : undefined) ||
    (project && (!activeProjectId || project.id === activeProjectId) ? project : undefined)
  const matchedMetrics = metrics && (!activeProjectId || metrics.projectId === activeProjectId) ? metrics : undefined
  const projectName = activeProject?.name || matchedMetrics?.projectName || '团队项目'
  const teamName = activeProject?.team.name || matchedMetrics?.teamName || 'Agent Team'
  const projectStatus = activeProject?.status || matchedMetrics?.status || ''
  const totalActive = selectedMembers.reduce((sum, member) => sum + member.activeMs, 0)
  const totalTokens = selectedMembers.reduce((sum, member) => sum + member.totalTokens, 0)
  const totalCost = selectedMembers.reduce((sum, member) => sum + member.costUsd, 0)
  const totalCostStatus = combineTeamCostStatus(selectedMembers.map(member => member.costStatus))
  const totalCredits = selectedMembers.reduce((sum, member) => sum + member.credits, 0)
  const totalUnavailable = selectedMembers.reduce((sum, member) => sum + member.tokensUnavailableCount, 0)
  const totalUnpriced = [...new Set(selectedMembers.flatMap(member => member.unpricedModels))].sort()
  const cacheRate = formatCacheHitRate(selectedSummary.cachedInputTokens, selectedSummary.inputTokens)
  const memberColorIndex = new Map((metrics?.members || []).map((member, index) => [member.memberId, index % 6]))
  const teamOptions = [...new Map([
    ...teams.map(team => [team.id, team.name] as const),
    ...projects.map(item => [item.teamId, item.team.name] as const),
    ...(overview?.projects || []).map(item => [item.teamId, item.teamName] as const)
  ]).entries()]

  function refresh(): void {
    setReloadKey(key => key + 1)
  }

  function openOverview(): void {
    setView('overview')
    setError('')
  }

  function openProject(id: string): void {
    if (onOpenProject) onOpenProject(id)
    else {
      setActiveProjectId(id)
      setView('project')
      setScope('all')
    }
  }

  function openSession(sessionId?: string, id = activeProjectId): void {
    if (sessionId && id && onOpenSession) onOpenSession(sessionId, id)
  }

  if (view === 'overview') {
    const summary = overview?.summary
    return <section className={`team-metrics-board${embedded ? ' is-embedded' : ''}`} aria-label="全部团队项目观测看板">
      <header className="team-metrics-head">
        {onBack && <button type="button" className="team-metrics-icon-btn" onClick={onBack} title="返回" aria-label="返回"><UiIcon name="back" size={16} /></button>}
        <div className="team-metrics-head-copy"><h2>Agent Team 观测看板</h2><p>全部团队项目 · 跨项目耗时、Token 与费用对比</p></div>
        <div className="team-metrics-head-actions">
          <div className="team-metrics-seg" role="group" aria-label="看板视角">
            <button type="button" disabled={!activeProjectId} onClick={() => setView('project')}>当前项目</button>
            <button type="button" className="active" onClick={openOverview}>全部团队项目</button>
          </div>
          <button type="button" className="team-metrics-icon-btn" onClick={refresh} disabled={loading} title="刷新观测数据" aria-label="刷新观测数据"><UiIcon name="refresh" size={15} /></button>
        </div>
      </header>
      {error && <div className="team-metrics-error" role="alert">{error}</div>}
      <div className="team-metrics-body">
        <div className="team-metrics-filter-row">
          <div className="team-metrics-seg" role="group" aria-label="时间范围">
            {([['all', '全部时间'], ['7d', '近 7 天'], ['30d', '近 30 天']] as const).map(([value, label]) =>
              <button type="button" key={value} className={range === value ? 'active' : ''} onClick={() => setRange(value)}>{label}</button>)}
          </div>
          <label className="team-metrics-select-label">团队
            <select value={teamFilter} onChange={event => setTeamFilter(event.target.value)}>
              <option value="">全部团队</option>
              {teamOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <span className="team-metrics-filter-note">{loading ? '正在汇总…' : summary ? `更新于 ${new Date(summary.updatedAt || Date.now()).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : ''}</span>
        </div>
        <div className="team-metrics-kpi-grid">
          <MetricKpi label="团队项目数" value={String(summary?.projectCount || 0)} unit="个" detail={`覆盖 ${summary?.teamCount || 0} 个团队模板 · ${summary?.roundCount || 0} 轮`} />
          <MetricKpi label="总活跃耗时" value={formatTeamDuration(summary?.wallActiveMs || 0)} detail={`成员工时 ${formatTeamDuration(summary?.memberTotalMs || 0)} · 并行 ${summary?.parallelism ? summary.parallelism.toFixed(1) + '×' : '1.0×'}`} />
          <MetricKpi label="总 Token 消耗" value={formatTeamTokens(summary?.totalTokens || 0)} detail={`缓存命中 ${formatCacheHitRate(summary?.cachedInputTokens || 0, summary?.inputTokens || 0)}`} />
          <MetricKpi label="总估算费用" value={formatTeamCost(summary?.costUsd || 0, summary?.costStatus || 'exact')} detail={costHint(summary?.costStatus || 'exact', summary?.unpricedModels || [], summary?.credits || 0, summary?.tokensUnavailableCount || 0, summary?.missingUsageCount || 0, summary?.incompleteUsageCount || 0)} />
        </div>
        <div className="team-metrics-panel team-metrics-table-panel">
          <table className="team-metrics-table">
            <thead><tr><th>团队项目</th><th>团队模板</th><th className="num">轮次 / 派单</th><th className="num">活跃耗时</th><th className="num">总 Token</th><th className="num">估算费用</th><th className="num">操作</th></tr></thead>
            <tbody>
              {(overview?.projects || []).map(item => <tr key={item.projectId}>
                <td><span className="team-metrics-cell-primary">{item.projectName}</span><span className="team-metrics-cell-sub">{statusLabel[item.status] || item.status}</span></td>
                <td>{item.teamName}</td>
                <td className="num">{item.roundCount} 轮 · {item.assignmentCount} 派单</td>
                <td className="num">{formatTeamDuration(item.wallActiveMs)}</td>
                <td className="num">{formatTeamTokens(item.totalTokens)}</td>
                <td className="num" title={costHint(item.costStatus, item.unpricedModels, item.credits, item.tokensUnavailableCount, item.missingUsageCount, item.incompleteUsageCount)}>{formatTeamCost(item.costUsd, item.costStatus)}</td>
                <td className="num"><span className="team-metrics-row-actions">{item.leaderSessionId && onOpenSession && <button type="button" onClick={() => openSession(item.leaderSessionId, item.projectId)}>打开对话</button>}<button type="button" onClick={() => openProject(item.projectId)}>查看详情 <UiIcon name="chevron-right" size={12} /></button></span></td>
              </tr>)}
              {!loading && !(overview?.projects || []).length && <tr><td colSpan={7} className="team-metrics-empty">当前范围还没有团队项目观测数据</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  }

  const maxRoundValue = Math.max(0, ...rounds.map(round => roundMetricValue(round, chartMetric)))
  const sortedMembers = [...selectedMembers].sort((a, b) => memberMetricValue(b, chartMetric) - memberMetricValue(a, chartMetric))
  const scopeTotal = sortedMembers.reduce((sum, member) => sum + memberMetricValue(member, chartMetric), 0)
  const currentRound = typeof scope === 'number' ? rounds.find(round => round.roundIndex === scope) : undefined
  const currentTotalLabel = scope === 'all' ? '团队累计合计' : `${scopeLabel(scope)}合计`
  const scopeSummary = currentRound ? {
    ...selectedSummary,
    wallActiveMs: currentRound.wallActiveMs,
    memberTotalMs: currentRound.memberTotalMs,
    waitingUserMs: currentRound.waitingUserMs,
    parallelism: currentRound.parallelism,
    inputTokens: currentRound.inputTokens,
    outputTokens: currentRound.outputTokens,
    cachedInputTokens: currentRound.cachedInputTokens,
    cacheCreationInputTokens: currentRound.cacheCreationInputTokens,
    reasoningTokens: currentRound.reasoningTokens,
    totalTokens: currentRound.totalTokens,
    costUsd: currentRound.costUsd,
    costStatus: currentRound.costStatus,
    unpricedModels: currentRound.unpricedModels,
    credits: currentRound.credits,
    tokensUnavailableCount: currentRound.tokensUnavailableCount,
    missingUsageCount: currentRound.missingUsageCount,
    incompleteUsageCount: currentRound.incompleteUsageCount,
    executionCount: currentRound.executionCount,
    assignmentCount: currentRound.assignmentCount
  } : selectedSummary
  const scopeCacheRate = formatCacheHitRate(scopeSummary.cachedInputTokens, scopeSummary.inputTokens)
  const projectBack = initialView === 'overview' ? () => setView('overview') : onBack

  function computeTooltipPosition(barCol: HTMLElement, roundIndex: number): { left: number; width: number } {
    const chartEl = chartRef.current
    if (!chartEl) return { left: 54, width: 304 }
    const chartRect = chartEl.getBoundingClientRect()
    const boardRect = boardRef.current?.getBoundingClientRect()
    const minLeft = (boardRect ? boardRect.left - chartRect.left : 0) + 12
    const maxRight = (boardRect ? boardRect.right - chartRect.left : chartRect.width) - 12
    const availableWidth = Math.max(220, maxRight - minLeft)
    const width = Math.min(304, availableWidth)
    const stackEl = barCol.querySelector('.team-metrics-bar-stack') || barCol
    const stackRect = stackEl.getBoundingClientRect()
    const gap = 12
    const rightLeft = stackRect.right - chartRect.left + gap
    const leftLeft = stackRect.left - chartRect.left - gap - width
    const idx = rounds.findIndex(item => item.roundIndex === roundIndex)
    const preferRight = rounds.length <= 1 || idx < Math.ceil(rounds.length / 2)
    let left: number
    if (preferRight) {
      if (rightLeft + width <= maxRight) left = rightLeft
      else if (leftLeft >= minLeft) left = leftLeft
      else left = Math.max(minLeft, Math.min(maxRight - width, rightLeft))
    } else {
      if (leftLeft >= minLeft) left = leftLeft
      else if (rightLeft + width <= maxRight) left = rightLeft
      else left = Math.max(minLeft, Math.min(maxRight - width, leftLeft))
    }
    return { left: Math.round(left), width: Math.round(width) }
  }

  function showRoundHover(barCol: HTMLElement, roundIndex: number, memberId?: string): void {
    const pos = computeTooltipPosition(barCol, roundIndex)
    setHoveredRound({ roundIndex, ...(memberId ? { memberId } : {}), ...pos })
  }

  const activeHoveredRound = hoveredRound ? rounds.find(round => round.roundIndex === hoveredRound.roundIndex) : undefined

  return <section ref={boardRef} className={`team-metrics-board${embedded ? ' is-embedded' : ''}`} aria-label="团队观测看板">
    <header className="team-metrics-head">
      {projectBack && <button type="button" className="team-metrics-icon-btn" onClick={projectBack} title={initialView === 'overview' ? '返回全部团队项目' : '返回'} aria-label={initialView === 'overview' ? '返回全部团队项目' : '返回'}><UiIcon name="back" size={16} /></button>}
      <div className="team-metrics-head-copy">
        <h2>团队观测看板</h2>
        <p>{projectName} · {teamName}</p>
      </div>
      {projectStatus && <span className={`team-metrics-status status-${projectStatus}`}><i />{statusLabel[projectStatus] || projectStatus}</span>}
      <div className="team-metrics-head-actions">
        <div className="team-metrics-primary-tabs" role="tablist" aria-label="观测看板视图">
          <button type="button" role="tab" aria-selected={tab === 'process'} className={tab === 'process' ? 'is-active' : ''} onClick={() => setTab('process')}>{tab === 'process' && <i />}运行过程</button>
          <button type="button" role="tab" aria-selected={tab === 'metrics'} className={tab === 'metrics' ? 'is-active' : ''} onClick={() => setTab('metrics')}>{tab === 'metrics' && <i />}数据看板</button>
        </div>
        <div className="team-metrics-seg" role="group" aria-label="看板视角">
          <button type="button" className="active" onClick={() => setView('project')}>当前项目</button>
          <button type="button" onClick={openOverview}>全部团队项目</button>
        </div>
        <button type="button" className="team-metrics-icon-btn" onClick={refresh} disabled={loading} title="刷新观测数据" aria-label="刷新观测数据"><UiIcon name="refresh" size={15} /></button>
      </div>
    </header>
    {error && <div className="team-metrics-error" role="alert">{error}</div>}
    {tab === 'process' ? <TeamProcessView projectId={activeProjectId || project?.id || ''} project={activeProject} onOpenSession={onOpenSession} reloadKey={reloadKey} /> : <div className="team-metrics-body">
      <div className="team-metrics-kpi-grid">
        <MetricKpi label="累计活跃耗时" badge={selectedSummary.parallelism > 0 ? `并行 ${selectedSummary.parallelism.toFixed(1)}×` : undefined}
          value={formatTeamDuration(selectedSummary.wallActiveMs)}
          detail={`成员总工时 ${formatTeamDuration(selectedSummary.memberTotalMs)} · 等待人工 ${formatTeamDuration(selectedSummary.waitingUserMs)}`}
          sub="不含等待用户与授权时间" />
        <MetricKpi label="累计 Token 消耗" badge={`缓存命中 ${cacheRate}`} value={formatTeamTokens(selectedSummary.totalTokens)}
          detail={`输入 ${formatTeamTokens(selectedSummary.inputTokens)} · 输出 ${formatTeamTokens(selectedSummary.outputTokens)}`}
          sub={`命中缓存 ${formatTeamTokens(selectedSummary.cachedInputTokens)} · 推理 ${formatTeamTokens(selectedSummary.reasoningTokens)}`} />
        <MetricKpi label="累计估算费用" badge={selectedSummary.costStatus === 'partial' ? '部分计价' : selectedSummary.costStatus === 'unavailable' ? '未计价' : '已计价'}
          value={formatTeamCost(selectedSummary.costUsd, selectedSummary.costStatus)}
          detail={costHint(selectedSummary.costStatus, selectedSummary.unpricedModels, selectedSummary.credits, selectedSummary.tokensUnavailableCount, selectedSummary.missingUsageCount, selectedSummary.incompleteUsageCount)}
          sub={selectedSummary.credits > 0 ? 'Credits 与美元费用分开展示' : '优先采用适配器费用，缺失时按模型价格估算'} />
        <MetricKpi label="协作规模" value={`${selectedSummary.roundCount}`} unit="轮"
          detail={`Leader 唤醒 ${selectedSummary.executionCount - selectedSummary.assignmentCount} 次 · 成员派单 ${selectedSummary.assignmentCount} 次`}
          sub={`均耗 ${formatTeamDuration(selectedSummary.roundCount ? selectedSummary.wallActiveMs / selectedSummary.roundCount : 0)} · 均费 ${formatTeamCost(selectedSummary.roundCount ? selectedSummary.costUsd / selectedSummary.roundCount : 0, selectedSummary.costStatus)}`} />
      </div>

      <div className="team-metrics-two-col">
        <div className="team-metrics-panel">
          <div className="team-metrics-panel-head">
            <div><h3>每轮对比趋势</h3><p>按成员堆叠，悬浮查看明细，点击柱子联动下方成员视图</p></div>
            <div className="team-metrics-seg compact" role="group" aria-label="趋势指标">
              {([['duration', '耗时'], ['tokens', 'Token'], ['cost', '费用']] as const).map(([value, label]) =>
                <button type="button" key={value} className={chartMetric === value ? 'active' : ''} onClick={() => setChartMetric(value)}>{label}</button>)}
            </div>
          </div>
          <div ref={chartRef} className="team-metrics-chart" aria-label="每轮成员消耗堆叠柱状图">
            <div className="team-metrics-chart-grid"><span>{formattedMetric(maxRoundValue, chartMetric)}</span><span>{formattedMetric(maxRoundValue / 2, chartMetric)}</span><span>0</span></div>
            <div className="team-metrics-bars" onMouseLeave={() => setHoveredRound(null)}>
              {rounds.map(round => {
                const total = roundMetricValue(round, chartMetric)
                const stackTotal = round.members.reduce((sum, member) => sum + memberMetricValue(member, chartMetric), 0)
                const height = maxRoundValue > 0 ? Math.max(total > 0 ? 4 : 0, total / maxRoundValue * 100) : 0
                const isHovered = hoveredRound?.roundIndex === round.roundIndex
                return <button type="button" className={`team-metrics-bar-col${scope === round.roundIndex ? ' selected' : ''}${isHovered ? ' is-hovered' : ''}`} key={`${round.runId}:${round.roundIndex}`}
                  onClick={() => setScope(round.roundIndex)}
                  onMouseEnter={event => showRoundHover(event.currentTarget, round.roundIndex)}
                  onFocus={event => showRoundHover(event.currentTarget, round.roundIndex)}
                  onBlur={event => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                      setHoveredRound(current => current?.roundIndex === round.roundIndex ? null : current)
                    }
                  }}
                  aria-label={`${scopeLabel(round.roundIndex)} ${metricLabel[chartMetric]} ${formattedMetric(total, chartMetric, round.costStatus)}`}>
                  <span className="team-metrics-bar-value">{formattedMetric(total, chartMetric, round.costStatus)}</span>
                  <span className="team-metrics-bar-stack" style={{ height: `${height}%` }}>
                    {round.members.map(member => {
                      const value = memberMetricValue(member, chartMetric)
                      const segment = stackTotal > 0 ? value / stackTotal * 100 : 0
                      return value > 0
                        ? <i key={member.memberId} className={`tone-${memberColorIndex.get(member.memberId) || 0}`} style={{ height: `${segment}%` }}
                          onMouseEnter={event => {
                            const barCol = event.currentTarget.closest('.team-metrics-bar-col') as HTMLElement | null
                            if (barCol) showRoundHover(barCol, round.roundIndex, member.memberId)
                          }}
                          onMouseLeave={() => setHoveredRound(current => current?.roundIndex === round.roundIndex ? { ...current, memberId: undefined } : current)} />
                        : null
                    })}
                  </span>
                  <span className="team-metrics-bar-label">第 {round.roundIndex} 轮</span>
                </button>
              })}
              {!rounds.length && <div className="team-metrics-empty">还没有轮次数据</div>}
            </div>
            {activeHoveredRound && hoveredRound && <RoundBarTooltip
              round={activeHoveredRound}
              metric={chartMetric}
              selected={scope === activeHoveredRound.roundIndex}
              highlightedMemberId={hoveredRound.memberId}
              memberColorIndex={memberColorIndex}
              left={hoveredRound.left}
              width={hoveredRound.width}
            />}
          </div>
          <div className="team-metrics-legend">
            {selectedMembers.map(member => <span key={member.memberId}><i className={`tone-${memberColorIndex.get(member.memberId) || 0}`} />{member.name}{member.isLeader ? ' (Leader)' : ''}</span>)}
          </div>
        </div>

        <div className="team-metrics-panel">
          <div className="team-metrics-panel-head">
            <div><h3>成员消耗占比</h3><p>按当前指标排序 · 联动下方明细表</p></div>
            <RoundScopePicker scope={scope} rounds={rounds} metric={chartMetric} onChange={setScope} />
          </div>
          <div className="team-metrics-share-list">
            {sortedMembers.map(member => {
              const value = memberMetricValue(member, chartMetric)
              const percent = scopeTotal > 0 ? value / scopeTotal * 100 : 0
              const colorIndex = memberColorIndex.get(member.memberId) || 0
              return <div className="team-metrics-share-row" key={member.memberId}>
                <div className="team-metrics-share-top">
                  <MetricAvatar name={member.name} leader={member.isLeader} index={colorIndex} />
                  <strong>{member.name}</strong>
                  {member.isLeader && <span className="team-metrics-role-tag">Leader</span>}
                  <span className="team-metrics-share-meta" title={memberModelTitle(member)}>{member.agentId} · {memberModelText(member)}</span>
                  <b>{formattedMetric(value, chartMetric, member.costStatus)}</b><span>{percent.toFixed(1)}%</span>
                </div>
                <div className="team-metrics-share-track"><i className={`tone-${colorIndex}`} style={{ width: `${percent}%` }} /></div>
                <div className="team-metrics-share-sub"><span>耗时 {formatTeamDuration(member.activeMs)}</span><span>Token {formatTeamTokens(member.totalTokens)}</span><span>{member.assignmentCount} 次派单</span></div>
              </div>
            })}
            {!sortedMembers.length && <div className="team-metrics-empty">当前口径还没有成员数据</div>}
          </div>
        </div>
      </div>

      <div>
        <div className="team-metrics-section-head"><h3>成员观测明细</h3><span>口径：{scopeLabel(scope)}</span><em>点击成员可直接查看对应会话</em></div>
        <div className="team-metrics-panel team-metrics-table-panel">
          <table className="team-metrics-table">
            <thead><tr><th>成员 / 模型</th><th className="num">执行次数</th><th className="num">执行耗时</th><th className="num">输入 / 命中缓存</th><th className="num">输出 Token</th><th className="num">总 Token</th><th className="num">估算费用</th><th className="num">操作</th></tr></thead>
            <tbody>
              {selectedMembers.map(member => {
                const timeShare = totalActive > 0 ? member.activeMs / totalActive * 100 : 0
                const tokenShare = totalTokens > 0 ? member.totalTokens / totalTokens * 100 : 0
                const costShare = totalCost > 0 ? member.costUsd / totalCost * 100 : 0
                return <tr key={member.memberId}>
                  <td><div className="team-metrics-member-cell"><MetricAvatar name={member.name} leader={member.isLeader} index={memberColorIndex.get(member.memberId) || 0} /><div><span className="team-metrics-cell-primary">{member.name}{member.isLeader && <span className="team-metrics-role-tag">Leader</span>}</span><span className="team-metrics-cell-sub" title={memberModelTitle(member)}>{member.agentId} · {memberModelText(member)}</span></div></div></td>
                  <td className="num"><span className="team-metrics-cell-primary">{member.executionCount} 次</span><span className="team-metrics-cell-sub">{member.assignmentCount} 派单{member.reworkCount ? ` · 返工 ${member.reworkCount}` : ''}</span></td>
                  <td className="num"><span className="team-metrics-cell-primary">{formatTeamDuration(member.activeMs)}</span><span className="team-metrics-cell-sub">占工时 {timeShare.toFixed(1)}%</span></td>
                  <td className="num"><span className="team-metrics-cell-primary">{formatTeamTokens(member.inputTokens)}</span><span className="team-metrics-cell-sub">缓存 {formatTeamTokens(member.cachedInputTokens)} ({formatCacheHitRate(member.cachedInputTokens, member.inputTokens)})</span></td>
                  <td className="num">{formatTeamTokens(member.outputTokens)}</td>
                  <td className="num"><span className="team-metrics-cell-primary">{formatTeamTokens(member.totalTokens)}</span><span className="team-metrics-cell-sub">{tokenShare.toFixed(1)}%</span></td>
                  <td className="num" title={costHint(member.costStatus, member.unpricedModels, member.credits, member.tokensUnavailableCount, member.missingUsageCount, member.incompleteUsageCount)}><span className="team-metrics-cell-primary">{formatTeamCost(member.costUsd, member.costStatus)}</span><span className="team-metrics-cell-sub">{costShare.toFixed(1)}%{member.credits ? ` · ${member.credits.toFixed(2)} Credits` : ''}</span></td>
                  <td className="num"><button type="button" className="team-metrics-link" disabled={!member.sessionId || !onOpenSession} onClick={() => openSession(member.sessionId)}>{member.isLeader ? '主对话' : '查看会话'} <UiIcon name="chevron-right" size={11} /></button></td>
                </tr>
              })}
              {!selectedMembers.length && <tr><td colSpan={8} className="team-metrics-empty">当前口径还没有成员数据</td></tr>}
              <tr className="team-metrics-total-row"><td>{currentTotalLabel}</td><td className="num">{selectedMembers.reduce((sum, member) => sum + member.executionCount, 0)} 次</td><td className="num">{formatTeamDuration(scopeSummary.wallActiveMs)}<span>工时合计 {formatTeamDuration(scopeSummary.memberTotalMs)}</span></td><td className="num">{formatTeamTokens(scopeSummary.inputTokens)}<span>缓存 {formatTeamTokens(scopeSummary.cachedInputTokens)} ({scopeCacheRate})</span></td><td className="num">{formatTeamTokens(scopeSummary.outputTokens)}</td><td className="num">{formatTeamTokens(totalTokens)}</td><td className="num" title={costHint(totalCostStatus, totalUnpriced, totalCredits, totalUnavailable, scopeSummary.missingUsageCount, scopeSummary.incompleteUsageCount)}>{formatTeamCost(totalCost, totalCostStatus)}</td><td className="num">—</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <div>
        <div className="team-metrics-section-head"><h3>每轮执行明细</h3><span>按用户发起轮次归组 · 展开查看成员与执行步</span></div>
        <div className="team-metrics-round-list">
          {[...rounds].reverse().map(round => <details className={`team-metrics-round-card${scope === round.roundIndex ? ' is-selected' : ''}`} key={`${round.runId}:${round.roundIndex}`}>
            <summary onClick={() => setScope(round.roundIndex)}>
              <span className="team-metrics-round-index">第 {round.roundIndex} 轮</span>
              <span className="team-metrics-round-prompt">{round.promptPreview || '未记录输入摘要'}</span>
              <span className="team-metrics-round-stat"><b>{formatTeamDuration(round.wallActiveMs)}</b><small>工时 {formatTeamDuration(round.memberTotalMs)}</small></span>
              <span className="team-metrics-round-stat"><b>{formatTeamTokens(round.totalTokens)}</b><small>入 {formatTeamTokens(round.inputTokens)} · 出 {formatTeamTokens(round.outputTokens)}</small></span>
              <span className="team-metrics-round-stat"><b>{formatTeamCost(round.costUsd, round.costStatus)}</b><small>{round.executionCount} 次执行</small></span>
              <span className="team-metrics-avatar-stack">{round.members.filter(member => member.executionCount > 0).map(member => <MetricAvatar key={member.memberId} name={member.name} leader={member.isLeader} index={memberColorIndex.get(member.memberId) || 0} />)}</span>
              <UiIcon name="chevron-right" size={14} />
            </summary>
            <div className="team-metrics-round-detail">
              <div className="team-metrics-round-detail-head"><span>本轮成员与执行步明细（按开始时间排序）</span><span>{round.endedAt ? `${new Date(round.startedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} – ${new Date(round.endedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : '进行中'}</span></div>
              <table className="team-metrics-step-table">
                <thead><tr><th>成员</th><th>类型 / 任务标题</th><th className="num">耗时</th><th className="num">输入（缓存）</th><th className="num">输出</th><th className="num">费用</th></tr></thead>
                <tbody>{[...round.executions].sort((a, b) => a.startedAt - b.startedAt).map(execution => <ExecutionRow key={execution.id} execution={execution} round={round} />)}</tbody>
              </table>
            </div>
          </details>)}
          {!rounds.length && <div className="team-metrics-panel team-metrics-empty">还没有轮次数据</div>}
        </div>
      </div>
    </div>}
  </section>
}

function RoundBarTooltip({
  round,
  metric,
  selected,
  highlightedMemberId,
  memberColorIndex,
  left,
  width
}: {
  round: TeamRoundMetrics
  metric: ChartMetric
  selected: boolean
  highlightedMemberId?: string
  memberColorIndex: Map<string, number>
  left: number
  width: number
}): JSX.Element {
  const activeMembers = round.members
    .filter(member => member.executionCount > 0 || member.totalTokens > 0 || member.activeMs > 0 || member.costUsd > 0)
    .sort((a, b) => memberMetricValue(b, metric) - memberMetricValue(a, metric) || b.totalTokens - a.totalTokens || b.executionCount - a.executionCount)
  const metricSum = activeMembers.reduce((sum, member) => sum + memberMetricValue(member, metric), 0)
  const costNote = round.costStatus === 'partial'
    ? '部分计价'
    : round.costStatus === 'unavailable'
      ? '未计价'
      : round.credits > 0 ? `${round.credits.toFixed(2)} Credits` : '已计价'
  const durationNote = round.parallelism > 1.05
    ? `并行 ${round.parallelism.toFixed(1)}×`
    : `工时 ${formatTeamDuration(round.memberTotalMs)}`
  return <div className="team-metrics-chart-tooltip" role="tooltip" style={{ left: `${left}px`, width: `${width}px` }}>
    <div className="tm-tip-head">
      <span className="tm-tip-title">
        第 {round.roundIndex} 轮
        <span className={`tm-tip-status ${roundStatusTone(round.status)}`}>{statusLabel[round.status] || round.status}</span>
      </span>
      <span className="tm-tip-time">{formatRoundTimeRange(round)} · {round.executionCount} 次执行</span>
    </div>
    {round.promptPreview && <div className="tm-tip-prompt">{round.promptPreview}</div>}

    <div className="tm-tip-summary">
      <div className={`tm-tip-stat${metric === 'duration' ? ' is-active' : ''}`}>
        <span>活跃耗时</span>
        <b>{formatTeamDuration(round.wallActiveMs)}</b>
        <small>{durationNote}</small>
      </div>
      <div className={`tm-tip-stat${metric === 'tokens' ? ' is-active' : ''}`}>
        <span>总 Token</span>
        <b>{formatTeamTokens(round.totalTokens)}</b>
        <small>缓存命中 {formatCacheHitRate(round.cachedInputTokens, round.inputTokens)}</small>
      </div>
      <div className={`tm-tip-stat${metric === 'cost' ? ' is-active' : ''}`}>
        <span>估算费用</span>
        <b>{formatTeamCost(round.costUsd, round.costStatus)}</b>
        <small>{costNote}</small>
      </div>
    </div>

    <div className="tm-tip-divider" />
    <div className="tm-tip-list-head">
      <span>成员明细（{activeMembers.length} 人）</span>
      <span>{metricLabel[metric]} / 占比</span>
    </div>
    <div className="tm-tip-members">
      {activeMembers.map(member => {
        const value = memberMetricValue(member, metric)
        const percent = metricSum > 0 ? value / metricSum * 100 : 0
        const colorIndex = memberColorIndex.get(member.memberId) || 0
        const cacheRate = formatCacheHitRate(member.cachedInputTokens, member.inputTokens)
        const countLabel = member.isLeader
          ? `${member.executionCount} 唤醒`
          : `${member.assignmentCount || member.executionCount} 派单`
        const subParts = metric === 'duration'
          ? [
            `Token ${formatTeamTokens(member.totalTokens)}${cacheRate !== '—' ? ` (缓 ${cacheRate})` : ''}`,
            formatTeamCost(member.costUsd, member.costStatus),
            countLabel
          ]
          : metric === 'tokens'
            ? [
              `入 ${formatTeamTokens(member.inputTokens)}${cacheRate !== '—' ? ` (缓 ${cacheRate})` : ''}`,
              `出 ${formatTeamTokens(member.outputTokens)}`,
              formatTeamDuration(member.activeMs),
              formatTeamCost(member.costUsd, member.costStatus)
            ]
            : [
              `耗时 ${formatTeamDuration(member.activeMs)}`,
              `Token ${formatTeamTokens(member.totalTokens)}`,
              countLabel
            ]
        if (member.credits > 0) subParts.push(`${member.credits.toFixed(2)} Credits`)
        return <div className={`tm-tip-member${highlightedMemberId === member.memberId ? ' is-highlight' : ''}`} key={member.memberId}>
          <div className="tm-tip-member-top">
            <i className={`tm-tip-dot tone-${colorIndex}`} />
            <span className="tm-tip-member-name">
              {member.name}
              {member.isLeader && <span className="tm-tip-leader-badge">Leader</span>}
            </span>
            <span className="tm-tip-member-val">{formattedMetric(value, metric, member.costStatus)}</span>
            <span className="tm-tip-member-pct">{percent.toFixed(1)}%</span>
          </div>
          <div className="tm-tip-member-sub">{subParts.join(' · ')}</div>
        </div>
      })}
      {!activeMembers.length && <div className="tm-tip-empty">本轮暂无成员消耗明细</div>}
    </div>

    <div className="tm-tip-foot">
      <span>输入 {formatTeamTokens(round.inputTokens)} · 输出 {formatTeamTokens(round.outputTokens)}{round.waitingUserMs > 0 ? ` · 等人工 ${formatTeamDuration(round.waitingUserMs)}` : ''}</span>
      <span>{selected ? '当前已选中本轮口径' : '点击柱子锁定口径'}</span>
    </div>
  </div>
}

function RoundScopePicker({
  scope,
  rounds,
  metric,
  onChange
}: {
  scope: 'all' | number
  rounds: TeamRoundMetrics[]
  metric: ChartMetric
  onChange: (scope: 'all' | number) => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (!open) return
    rootRef.current?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]')?.focus({ preventScroll: true })
    const onPointerDown = (event: MouseEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  function select(next: 'all' | number): void {
    onChange(next)
    setOpen(false)
    triggerRef.current?.focus()
  }

  const isScoped = scope !== 'all'
  return <div
    ref={rootRef}
    className="team-metrics-scope-picker"
    onKeyDown={event => {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      if (!open) { setOpen(true); return }
      const options = [...(rootRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') || [])]
      if (!options.length) return
      const index = options.findIndex(option => option === document.activeElement)
      const next = event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? options.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length
      options[next]?.focus()
    }}
  >
    <button
      ref={triggerRef}
      type="button"
      className={`team-metrics-scope-trigger${isScoped ? ' is-scoped' : ''}${open ? ' is-open' : ''}`}
      aria-label="成员统计轮次"
      aria-haspopup="listbox"
      aria-expanded={open}
      onClick={() => setOpen(value => !value)}
    >
      <span>{scopeLabel(scope)}</span>
      {!isScoped && rounds.length > 0 && <span className="team-metrics-scope-count">{rounds.length} 轮</span>}
      <UiIcon name="chevron-down" size={12} className="team-metrics-scope-caret" />
    </button>
    {open && <div className="team-metrics-scope-popover" role="listbox" aria-label="成员统计轮次">
      <button
        type="button"
        role="option"
        aria-selected={scope === 'all'}
        className={`team-metrics-scope-option${scope === 'all' ? ' is-selected' : ''}`}
        onClick={() => select('all')}
      >
        <span className="team-metrics-scope-option-label">全部累计</span>
        <span className="team-metrics-scope-option-meta">{rounds.length ? `共 ${rounds.length} 轮` : '暂无轮次'}</span>
        {scope === 'all' && <UiIcon name="check" size={12} className="team-metrics-scope-check" />}
      </button>
      {rounds.length > 0 && <>
        <div className="team-metrics-scope-sep" role="separator" />
        <div className="team-metrics-scope-list">
          {rounds.map(round => {
            const selected = scope === round.roundIndex
            const value = roundMetricValue(round, metric)
            return <button
              key={`${round.runId}:${round.roundIndex}`}
              type="button"
              role="option"
              aria-selected={selected}
              className={`team-metrics-scope-option${selected ? ' is-selected' : ''}`}
              onClick={() => select(round.roundIndex)}
            >
              <span className="team-metrics-scope-option-label">第 {round.roundIndex} 轮</span>
              <span className="team-metrics-scope-option-meta">{formattedMetric(value, metric, round.costStatus)}</span>
              {selected && <UiIcon name="check" size={12} className="team-metrics-scope-check" />}
            </button>
          })}
        </div>
      </>}
    </div>}
  </div>
}

function MetricKpi({ label, value, unit, badge, detail, sub }: { label: string; value: string; unit?: string; badge?: string; detail: string; sub?: string }): JSX.Element {
  return <div className="token-stat-card team-metrics-kpi"><div className="team-metrics-kpi-label"><span>{label}</span>{badge && <i>{badge}</i>}</div><div className="token-stat-value">{value}{unit && <small>{unit}</small>}</div><div className="token-stat-detail" title={detail}>{detail}</div>{sub && <div className="team-metrics-kpi-sub">{sub}</div>}</div>
}

function ExecutionRow({ execution, round }: { execution: TeamExecutionMetrics; round: TeamRoundMetrics }): JSX.Element {
  const member = round.members.find(item => item.memberId === execution.memberId)
  return <tr>
    <td><strong>{member?.name || execution.memberId}</strong></td>
    <td><span className={`team-metrics-kind ${execution.kind}`}>{execution.kind === 'leader_turn' ? 'Leader 调度' : `派单 #${execution.attempt || 1}`}</span>{execution.title || (execution.kind === 'leader_turn' ? '拆解执行计划并派发' : '成员执行')}</td>
    <td className="num">{formatTeamDuration(execution.activeMs)}</td>
    <td className="num">{formatTeamTokens(execution.inputTokens)} ({formatTeamTokens(execution.cachedInputTokens)})</td>
    <td className="num">{formatTeamTokens(execution.outputTokens)}</td>
    <td className="num" title={execution.missingUsageCount ? '该执行没有有效用量事件' : execution.incompleteUsageCount ? '该执行用量不完整' : execution.unpricedModels.length ? `未计价：${execution.unpricedModels.join('、')}` : undefined}>{formatTeamCost(execution.costUsd, execution.costStatus)}</td>
  </tr>
}
