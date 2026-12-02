import { useEffect, useMemo, useRef, useState } from 'react'
import type { TeamProject } from '@shared/teamTypes'
import { parseUndeliveredPayload } from '@shared/teamEventPrompt'
import {
  projectTopologyAtSeq,
  teamBoardEntryCategory,
  teamBoardKindMeta,
  type TeamBoardDetail,
  type TeamBoardIndexEntry,
  type TeamBoardMember,
  type TeamBoardProjectLike,
  type TeamBoardView,
  type TeamTopologyNode
} from '@shared/teamBoard'
import { TeamTaskList } from './TeamEventCard'
import './teamProcess.css'

export interface TeamProcessViewProps {
  projectId: string
  project?: TeamProject
  initialBoard?: TeamBoardView
  onOpenSession?: (sessionId: string, projectId: string) => void
  /** Bumped by the board header refresh so the process tab reloads too. */
  reloadKey?: number
}

type FeedFilter = 'all' | 'communication' | 'activity'

interface DetailState {
  detail: TeamBoardDetail
  nextOffset: number | null
}

const FILTERS: Array<[FeedFilter, string]> = [['all', '全部'], ['communication', '沟通'], ['activity', '状态']]
const PLAY_INTERVAL_MS = 900
type DetailTextField = 'summary' | 'prompt' | 'expectedOutput' | 'finalMessage' | 'question' | 'answer' | 'error'
const DETAIL_FIELDS: DetailTextField[] = ['summary', 'prompt', 'expectedOutput', 'finalMessage', 'question', 'answer', 'error']
/** A rejected delivery must show why it was rejected before its own content. */
const REJECTED_DETAIL_FIELDS: DetailTextField[] = ['error', ...DETAIL_FIELDS.filter(field => field !== 'error')]

const clock = (ts: number): string => ts ? new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—'

function relativeNodePosition(index: number, count: number): { x: number; y: number } {
  const angle = -Math.PI / 2 + index * (2 * Math.PI / count)
  return { x: Math.cos(angle), y: Math.sin(angle) }
}

function projectLike(project: TeamProject | undefined, members: TeamBoardMember[]): TeamBoardProjectLike {
  if (project) return project
  return {
    team: {
      leaderMemberId: members.find(member => member.isLeader)?.memberId || '',
      members: members.map(member => ({ id: member.memberId, role: { name: member.name } }))
    }
  }
}

function entrySummary(entry: TeamBoardIndexEntry): string {
  return entry.title || teamBoardKindMeta(entry.kind).label
}

/** Activity rows read "成员 开始运行" like the mockup instead of dumping a title. */
function statusLine(entry: TeamBoardIndexEntry, members: TeamBoardMember[]): string {
  const memberId = entry.toMemberId || entry.fromMemberId
  const name = members.find(member => member.memberId === memberId)?.name
  const meta = teamBoardKindMeta(entry.kind)
  if (name) return `${name} ${meta.verb}${entry.status && entry.status !== 'succeeded' && entry.status !== 'running' ? ` · ${entry.status}` : ''}`
  return entry.title || meta.label
}

function entrySessionId(entry: TeamBoardIndexEntry, members: TeamBoardMember[]): string | undefined {
  // A system wakeup is addressed to the Leader, so its session is the receiver.
  const target = entry.kind === 'dispatch' || entry.kind === 'peer_dispatch' || entry.kind === 'leader_steer' || entry.kind === 'leader_steer_plain' || entry.kind === 'all_idle_wakeup'
    ? entry.toMemberId
    : entry.fromMemberId
  return members.find(member => member.memberId === target)?.sessionId
}

function payloadDetail(payload: TeamBoardDetail): TeamBoardDetail {
  const detail: TeamBoardDetail = {}
  for (const field of DETAIL_FIELDS) {
    const value = payload[field]
    if (typeof value === 'string' && value) detail[field] = value
  }
  if (payload.artifactRefs?.length) detail.artifactRefs = [...payload.artifactRefs]
  return detail
}

function mergeDetail(previous: TeamBoardDetail | undefined, next: TeamBoardDetail): TeamBoardDetail {
  const merged: TeamBoardDetail = { ...(previous || {}) }
  for (const field of DETAIL_FIELDS) {
    const value = next[field]
    if (typeof value === 'string' && value) merged[field] = (merged[field] || '') + value
  }
  const refs = [...new Set([...(merged.artifactRefs || []), ...(next.artifactRefs || [])])]
  if (refs.length) merged.artifactRefs = refs
  return merged
}

const DETAIL_LABELS: Record<string, string> = {
  summary: '摘要',
  prompt: '正文 / 背景',
  expectedOutput: '预期交付',
  finalMessage: '最终输出',
  question: '提问',
  answer: '回复',
  error: '错误'
}

/**
 * Google-style, low-noise process view: a star topology of the current active
 * edges on the left, a replay scrubber at the bottom and a quiet collaboration
 * feed on the right. Everything is derived from the two-level team board.
 */
export function TeamProcessView({ projectId, project, initialBoard, onOpenSession, reloadKey: externalReloadKey = 0 }: TeamProcessViewProps): JSX.Element {
  const [board, setBoard] = useState<TeamBoardView | undefined>(initialBoard)
  const [details, setDetails] = useState<Record<string, DetailState>>({})
  const [detailLoading, setDetailLoading] = useState<Record<string, boolean>>({})
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [filter, setFilter] = useState<FeedFilter>('all')
  const [cursor, setCursor] = useState<number | null>(null)
  const [playing, setPlaying] = useState(false)
  const [error, setError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [size, setSize] = useState({ width: 520, height: 452 })
  const stageRef = useRef<HTMLDivElement | null>(null)
  const feedRef = useRef<HTMLDivElement | null>(null)
  const loadingRef = useRef(false)
  const pendingReloadRef = useRef(false)
  // Live snapshots must follow the project itself: a project that just started or
  // just ended can move before the adapter writes its next board entry.
  const liveProjectKey = initialBoard === undefined ? `${project?.status || ''}:${project?.revision ?? ''}` : ''

  useEffect(() => {
    if (initialBoard !== undefined) { setBoard(initialBoard); return }
    let cancelled = false
    loadingRef.current = true
    window.uniagent.teamBoard(projectId)
      .then(value => { if (!cancelled) { setBoard(value); setError('') } })
      .catch(reason => { if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason)) })
      .finally(() => {
        if (cancelled) { loadingRef.current = false; return }
        loadingRef.current = false
        // Never lose a change that landed while the snapshot was in flight.
        if (pendingReloadRef.current) { pendingReloadRef.current = false; setReloadKey(key => key + 1) }
      })
    return () => { cancelled = true; loadingRef.current = false }
  }, [projectId, reloadKey, externalReloadKey, initialBoard, liveProjectKey])

  useEffect(() => window.uniagent.onTeamBoardChanged(({ projectId: changed }) => {
    if (changed !== projectId || initialBoard !== undefined) return
    if (loadingRef.current) { pendingReloadRef.current = true; return }
    setReloadKey(key => key + 1)
  }), [projectId, initialBoard])

  useEffect(() => {
    const element = stageRef.current
    if (!element) return
    const measure = (): void => {
      const width = element.clientWidth
      const height = element.clientHeight
      if (width > 0 && height > 0) setSize({ width, height })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const entries = board?.entries || []
  const members = board?.members || project?.team.members.map(member => ({
    memberId: member.id, name: member.role.name, isLeader: member.id === project.team.leaderMemberId,
    ...(project.memberSessions[member.id] ? { sessionId: project.memberSessions[member.id] } : {})
  })) || []
  const liveIndex = Math.max(0, entries.length - 1)
  const activeIndex = entries.length ? (cursor === null ? liveIndex : Math.min(Math.max(cursor, 0), liveIndex)) : 0
  const live = cursor === null
  const activeSeq = entries[activeIndex]?.seq
  // Historical replay stays pure: live runtime states are only applied live.
  const topology = useMemo(
    () => projectTopologyAtSeq(projectLike(project, members), entries, activeSeq, live ? { liveMembers: members } : undefined),
    [project, members, entries, activeSeq, live]
  )
  const visibleEntries = useMemo(() => {
    const sliced = entries.slice(0, activeIndex + 1)
    const filtered = filter === 'all' ? sliced : sliced.filter(entry => teamBoardEntryCategory(entry) === filter)
    return filtered.slice().reverse()
  }, [entries, activeIndex, filter])

  useEffect(() => {
    if (!playing) return
    const timer = setInterval(() => {
      setCursor(current => {
        const base = current === null ? liveIndex : current
        const next = base + 1
        if (next > liveIndex) { setPlaying(false); return liveIndex }
        return next
      })
    }, PLAY_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [playing, liveIndex])

  const selectedEntry = entries.find(entry => entry.id === selectedId)

  function loadDetail(entryId: string, offset = 0): void {
    setDetailLoading(current => ({ ...current, [entryId]: true }))
    window.uniagent.teamBoardDetail(projectId, entryId, offset > 0 ? offset : undefined)
      .then(payload => {
        setDetails(current => {
          const previous = current[entryId]
          return {
            ...current,
            [entryId]: {
              detail: offset > 0 ? mergeDetail(previous?.detail, payloadDetail(payload)) : payloadDetail(payload),
              nextOffset: typeof payload.nextOffset === 'number' ? payload.nextOffset : null
            }
          }
        })
      })
      .catch(() => setDetails(current => ({ ...current, [entryId]: { detail: current[entryId]?.detail || {}, nextOffset: null } })))
      .finally(() => setDetailLoading(current => ({ ...current, [entryId]: false })))
  }

  useEffect(() => {
    if (!selectedId) return
    const entry = entries.find(item => item.id === selectedId)
    if (!entry?.hasDetail || details[selectedId]) return
    loadDetail(selectedId)
  }, [selectedId, projectId, details, entries])

  useEffect(() => {
    if (!selectedId) return
    const frame = requestAnimationFrame(() => {
      feedRef.current?.querySelector<HTMLElement>('[data-entry-id="' + selectedId + '"]')?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
    })
    return () => cancelAnimationFrame(frame)
  }, [selectedId, filter])

  const positions = useMemo(() => {
    const centerX = size.width / 2
    const centerY = size.height / 2
    const leader = topology.nodes.find(node => node.isLeader)
    const others: TeamTopologyNode[] = topology.nodes.filter(node => !node.isLeader)
    const positions = new Map<string, { x: number; y: number }>()
    if (leader) positions.set(leader.memberId, { x: centerX, y: centerY })
    const radiusX = Math.max(110, size.width / 2 - 96)
    const radiusY = Math.max(84, size.height / 2 - 62)
    others.forEach((node, index) => {
      const unit = relativeNodePosition(index, others.length)
      positions.set(node.memberId, { x: centerX + unit.x * radiusX, y: centerY + unit.y * radiusY })
    })
    return positions
  }, [topology.nodes, size])

  const nodeHalfExtent = (memberId: string): { width: number; height: number } => {
    const name = topology.nodes.find(node => node.memberId === memberId)?.name || ''
    return { width: Math.min(104, 64 + Math.max(0, Array.from(name).length - 5) * 7), height: 28 }
  }
  const edgeGeometry = useMemo(() => topology.edges.map(edge => {
    const from = positions.get(edge.fromMemberId)
    const to = positions.get(edge.toMemberId)
    if (!from || !to) return undefined
    const dx = to.x - from.x
    const dy = to.y - from.y
    const length = Math.hypot(dx, dy) || 1
    const ux = dx / length
    const uy = dy / length
    const exit = (memberId: string): number => {
      const half = nodeHalfExtent(memberId)
      return Math.min(half.width / Math.max(0.05, Math.abs(ux)), half.height / Math.max(0.05, Math.abs(uy))) + 9
    }
    const pad = Math.max(30, Math.min(length * 0.45, (exit(edge.fromMemberId) + exit(edge.toMemberId)) / 2))
    const start = { x: from.x + ux * pad, y: from.y + uy * pad }
    const end = { x: to.x - ux * pad, y: to.y - uy * pad }
    const bend = Math.min(38, length * 0.14)
    const chordMid = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 }
    const candidates = [
      { x: chordMid.x - uy * bend, y: chordMid.y + ux * bend },
      { x: chordMid.x + uy * bend, y: chordMid.y - ux * bend }
    ]
    const center = positions.get(topology.nodes.find(node => node.isLeader)?.memberId || '') || { x: size.width / 2, y: size.height / 2 }
    const distance = (point: { x: number; y: number }): number => Math.hypot(point.x - center.x, point.y - center.y)
    const control = distance(candidates[0]) >= distance(candidates[1]) ? candidates[0] : candidates[1]
    const curveMid = { x: (start.x + 2 * control.x + end.x) / 4, y: (start.y + 2 * control.y + end.y) / 4 }
    const bulge = { x: control.x - chordMid.x, y: control.y - chordMid.y }
    const bulgeLength = Math.hypot(bulge.x, bulge.y) || 1
    const label = { x: curveMid.x + bulge.x / bulgeLength * 18, y: curveMid.y + bulge.y / bulgeLength * 18 }
    return { edge, d: `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${control.x.toFixed(1)} ${control.y.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`, label, start, end }
  }).filter((item): item is NonNullable<typeof item> => !!item), [topology.edges, positions, size])

  const runningCount = topology.nodes.filter(node => node.state === 'running').length
  const activeEntry = entries[activeIndex]

  /**
   * Selecting an entry from an edge always succeeds: when the current filter
   * hides the target row, fall back to 全部 before scrolling/highlighting it.
   */
  function selectEntry(entryId: string): void {
    const target = entries.find(entry => entry.id === entryId)
    setSelectedId(entryId)
    if (target && filter !== 'all' && teamBoardEntryCategory(target) !== filter) setFilter('all')
  }

  function detailFor(entry: TeamBoardIndexEntry): JSX.Element | undefined {
    if (selectedId !== entry.id) return undefined
    const state = details[entry.id]
    return <EntryDetail
      entry={entry}
      detail={state?.detail || {}}
      nextOffset={state?.nextOffset ?? null}
      loading={!!detailLoading[entry.id]}
      onLoadMore={() => { if (state?.nextOffset !== null && state?.nextOffset !== undefined) loadDetail(entry.id, state.nextOffset) }}
      sessionId={entrySessionId(entry, members)}
      members={members}
      onOpenSession={onOpenSession ? sessionId => onOpenSession(sessionId, projectId) : undefined}
    />
  }

  return <section className="team-process" aria-label="团队运行过程">
    {error && <div className="team-metrics-error" role="alert">{error}</div>}
    <div className="team-process-workspace">
      <div className="team-process-topo">
        <div className="team-process-topo-overlay">
          <span className="team-process-live-pill"><i />{runningCount ? `${runningCount} 个成员运行中` : '暂无成员运行'}</span>
          <span className="team-process-hint-pill">点击连线查看详情</span>
        </div>
        <div className="team-process-stage" ref={stageRef}>
          <svg className="team-process-edges" width={size.width} height={size.height} viewBox={`0 0 ${size.width} ${size.height}`} role="group" aria-label="当前活跃协作连线">
            {edgeGeometry.map(({ edge, d, label, start, end }) => {
              const edgeLabel = `${members.find(member => member.memberId === edge.fromMemberId)?.name || edge.fromMemberId} 到 ${members.find(member => member.memberId === edge.toMemberId)?.name || edge.toMemberId}：${edge.verb}`
              return <g
                key={edge.id}
                className={`team-process-edge tone-${edge.tone}${selectedEntry?.id === edge.entryId ? ' is-selected' : ''}`}
                data-edge-id={edge.id}
                data-entry-id={edge.entryId}
                data-from={edge.fromMemberId}
                data-to={edge.toMemberId}
                role="button"
                tabIndex={0}
                aria-label={edgeLabel}
                onClick={() => selectEntry(edge.entryId)}
                onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectEntry(edge.entryId) } }}
              >
                <path className="team-process-edge-hit" d={d} />
                <path className="team-process-edge-glow" d={d} />
                <path className="team-process-edge-line" d={d} />
                <circle className="team-process-edge-dot" cx={start.x} cy={start.y} r={2.6} />
                <circle className="team-process-edge-dot" cx={end.x} cy={end.y} r={3.4} />
                <g className="team-process-edge-label" transform={`translate(${label.x.toFixed(1)} ${label.y.toFixed(1)})`}>
                  <rect x={-31} y={-11} width={62} height={22} rx={11} />
                  <text textAnchor="middle" dy="3.5">{edge.verb}</text>
                </g>
              </g>
            })}
          </svg>
          {topology.nodes.map(node => {
            const position = positions.get(node.memberId)
            if (!position) return null
            return <div
              key={node.memberId}
              className={`team-process-node state-${node.state}${node.isLeader ? ' is-leader' : ''}`}
              style={{ left: position.x, top: position.y }}
              data-member-id={node.memberId}
              data-state={node.state}
              title={`${node.name} · ${node.stateLabel}`}
            >
              <span className="team-process-node-avatar">{Array.from(node.name)[0] || '员'}</span>
              <span className="team-process-node-copy"><strong>{node.name}</strong><small>{node.stateLabel}</small></span>
            </div>
          })}
          {!topology.nodes.length && <div className="team-process-empty">还没有协作记录</div>}
        </div>
        <div className="team-process-playback">
          <button type="button" className="team-process-play" aria-label={playing ? '暂停回放' : '开始回放'} title={playing ? '暂停回放' : '按时间顺序回放'} onClick={() => {
            if (playing) { setPlaying(false); return }
            if (entries.length) { setCursor(current => current === null ? 0 : current >= liveIndex ? 0 : current); setPlaying(true) }
          }}>{playing ? '❚❚' : '▶'}</button>
          <div className="team-process-scrubber">
            <div className="team-process-scrubber-meta">
              <strong>{activeEntry ? entrySummary(activeEntry) : '暂无协作动态'}</strong>
              <span>{entries.length ? `${activeIndex + 1} / ${entries.length} · ${clock(activeEntry?.ts || 0)}` : '0 / 0'}</span>
            </div>
            <input
              type="range"
              min={0}
              max={Math.max(0, liveIndex)}
              step={1}
              value={activeIndex}
              disabled={!entries.length}
              aria-label="回放进度"
              onChange={event => { setCursor(Number(event.target.value)); setPlaying(false) }}
            />
          </div>
          <button type="button" className={'team-process-live-toggle' + (live ? ' is-live' : '')} aria-label="回到实时" aria-pressed={live} onClick={() => { setCursor(null); setPlaying(false) }}><i />实时</button>
        </div>
      </div>

      <div className="team-process-feed-pane">
        <div className="team-process-feed-head">
          <h3>协作动态</h3>
          <div className="team-process-filters" role="group" aria-label="协作动态筛选">
            {FILTERS.map(([value, label]) => <button key={value} type="button" className={filter === value ? 'is-active' : ''} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}
          </div>
        </div>
        <div className="team-process-feed" ref={feedRef}>
          {visibleEntries.map(entry => {
            const meta = teamBoardKindMeta(entry.kind)
            const selected = selectedId === entry.id
            return teamBoardEntryCategory(entry) === 'activity'
              ? <div
                className={'team-process-status' + (entry.hasDetail ? ' is-expandable' : '') + (selected ? ' is-selected' : '')}
                key={entry.id}
                data-entry-id={entry.id}
                data-kind={entry.kind}
                {...(entry.hasDetail ? {
                  role: 'button',
                  tabIndex: 0,
                  'aria-expanded': selected,
                  onClick: () => selectEntry(entry.id),
                  onKeyDown: (event: React.KeyboardEvent) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectEntry(entry.id) } }
                } : {})}
              >
                <i className={`tone-${meta.tone}`} />
                <span>{statusLine(entry, members)}</span>
                <span className="team-process-time">{clock(entry.ts)}</span>
                {selected && detailFor(entry)}
              </div>
              : <div
                className={'team-process-item' + (selected ? ' is-selected' : '')}
                key={entry.id}
                data-entry-id={entry.id}
                data-kind={entry.kind}
                role="button"
                tabIndex={0}
                aria-expanded={selected}
                onClick={() => selectEntry(entry.id)}
                onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectEntry(entry.id) } }}
              >
                <div className="team-process-item-top">
                  <i className={`tone-${meta.tone}`} />
                  <span className="team-process-route">
                    <span>{members.find(member => member.memberId === entry.fromMemberId)?.name || entry.fromMemberId || (entry.kind === 'all_idle_wakeup' ? '系统' : '—')}</span>
                    <em>→</em>
                    <span>{members.find(member => member.memberId === entry.toMemberId)?.name || entry.toMemberId || '—'}</span>
                  </span>
                  <span className={`team-process-verb tone-${meta.tone}`}>{meta.verb}</span>
                  <span className="team-process-time">{clock(entry.ts)}</span>
                </div>
                <div className="team-process-item-summary">{entrySummary(entry)}</div>
                {selected && detailFor(entry)}
              </div>
          })}
          {!visibleEntries.length && <div className="team-process-empty">还没有协作动态。派单、互派、提问、交付和成员状态都会出现在这里。</div>}
        </div>
      </div>
    </div>
  </section>
}

function EntryDetail({ entry, detail, nextOffset, loading, onLoadMore, sessionId, members, onOpenSession }: {
  entry: TeamBoardIndexEntry
  detail: TeamBoardDetail
  nextOffset: number | null
  loading: boolean
  onLoadMore: () => void
  sessionId?: string
  members: TeamBoardMember[]
  onOpenSession?: (sessionId: string) => void
}): JSX.Element {
  const facts: string[] = []
  if (entry.relayRound) facts.push(`返工第 ${entry.relayRound} 轮`)
  if (entry.attempt && entry.attempt > 1) facts.push(`第 ${entry.attempt} 次尝试`)
  if (detail.artifactRefs?.length) facts.push(`${detail.artifactRefs.length} 个产物`)
  const fields = (entry.kind === 'deliver_rejected' ? REJECTED_DETAIL_FIELDS : DETAIL_FIELDS).filter(field => typeof detail[field] === 'string' && (detail[field] as string).length > 0)
  const promptLabel = entry.kind === 'ask_leader' ? '背景' : '派单正文'
  // The board keeps the wakeup payload as JSON in `summary` (cut at 4000 chars);
  // render the same structured list the event card uses instead of printing it.
  const undelivered = entry.kind === 'all_idle_wakeup' ? parseUndeliveredPayload(detail.summary) : undefined
  return <>
    {fields.length
      ? <div className="team-process-detail-fields">
        {fields.map(field => <div className="team-process-detail-field" key={field}>
          <span className="team-process-detail-label">{field === 'prompt' ? promptLabel : DETAIL_LABELS[field]}</span>
          {field === 'summary' && undelivered?.structured
            ? <>
              {undelivered.tasks.length > 0 && <TeamTaskList
                tasks={undelivered.tasks}
                resolveMemberName={memberId => members.find(member => member.memberId === memberId)?.name}
              />}
              {undelivered.truncated && <p className="te-hint">部分任务信息未完整保存</p>}
              {!undelivered.truncated && undelivered.tasks.length === 0 && <div className="team-process-detail">暂无未交付任务明细</div>}
            </>
            : <div className="team-process-detail">{detail[field]}</div>}
        </div>)}
      </div>
      : <div className="team-process-detail">暂无更多细节</div>}
    {!!detail.artifactRefs?.length && <div className="team-process-detail-artifacts">产物：{detail.artifactRefs.join('、')}</div>}
    {nextOffset !== null && <button type="button" className="team-process-more" disabled={loading} onClick={onLoadMore}>{loading ? '加载中…' : '加载更多'}</button>}
    <div className="team-process-detail-foot">
      <span>{facts.join(' · ') || '协作记录'}</span>
      {sessionId && onOpenSession && <button type="button" className="team-process-open" onClick={event => { event.stopPropagation(); onOpenSession(sessionId) }}>查看会话 →</button>}
    </div>
  </>
}
