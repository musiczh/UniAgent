/**
 * The two-level team board is the single event source for the Leader (index +
 * on-demand detail) and for the 运行过程 observability view. Index entries stay
 * tiny so a replay of hundreds of steps remains cheap to transport and render.
 */
export type TeamBoardCategory = 'communication' | 'activity'

export interface TeamBoardIndexEntry {
  seq: number
  id: string
  runId: number
  roundIndex: number
  ts: number
  category: TeamBoardCategory
  kind: string
  fromMemberId?: string
  toMemberId?: string
  assignmentId?: string
  attempt?: number
  relayRound?: number
  questionId?: string
  title: string
  status?: string
  hasDetail: boolean
}

export interface TeamBoardDetail {
  prompt?: string
  expectedOutput?: string
  finalMessage?: string
  question?: string
  answer?: string
  summary?: string
  error?: string
  artifactRefs?: string[]
}

export interface TeamBoardMember {
  memberId: string
  name: string
  isLeader: boolean
  sessionId?: string
  /**
   * Runtime state of the member at snapshot time. Attached by the main process
   * so the live view can calibrate its topology; archived replays never use it.
   */
  liveState?: TeamTopologyState
}

export interface TeamBoardView {
  projectId: string
  runId: number
  members: TeamBoardMember[]
  entries: TeamBoardIndexEntry[]
  lastSeq: number
}

export interface TeamBoardDetailPayload extends TeamBoardDetail {
  entryId: string
  nextOffset: number | null
}

export interface TeamBoardKindMeta {
  category: TeamBoardCategory
  /** Short verb shown between the route endpoints (派单 / 互派 / 提问 …). */
  verb: string
  /** Tint used by the stream dot and the topology edge. */
  tone: 'blue' | 'cyan' | 'amber' | 'purple' | 'green' | 'grey'
  label: string
}

const KIND_META: Record<string, TeamBoardKindMeta> = {
  dispatch: { category: 'communication', verb: '派单', tone: 'purple', label: '派单' },
  peer_dispatch: { category: 'communication', verb: '互派', tone: 'cyan', label: '组员互派' },
  ask_leader: { category: 'communication', verb: '提问', tone: 'amber', label: '异步提问' },
  leader_steer: { category: 'communication', verb: '回复', tone: 'blue', label: 'Leader 回复' },
  leader_steer_plain: { category: 'communication', verb: '补充', tone: 'blue', label: 'Leader 补充' },
  deliver: { category: 'communication', verb: '交付', tone: 'green', label: '主动交付' },
  deliver_rejected: { category: 'communication', verb: '交付被拒', tone: 'amber', label: '交付被拒' },
  member_started: { category: 'activity', verb: '开始运行', tone: 'blue', label: '开始运行' },
  member_finished: { category: 'activity', verb: '已完成', tone: 'green', label: '已完成' },
  member_failed: { category: 'activity', verb: '执行失败', tone: 'grey', label: '执行失败' },
  leader_started: { category: 'activity', verb: '开始回复', tone: 'amber', label: 'Leader 开始' },
  leader_finished: { category: 'activity', verb: '本轮结束', tone: 'grey', label: 'Leader 结束' },
  assignment_cancelled: { category: 'activity', verb: '已取消', tone: 'grey', label: '已取消' },
  relay_limit_hit: { category: 'activity', verb: '互派熔断', tone: 'amber', label: '互派上限' },
  all_idle_wakeup: { category: 'communication', verb: '空闲唤醒', tone: 'amber', label: '全员空闲唤醒' },
  project_created: { category: 'activity', verb: '创建项目', tone: 'grey', label: '创建项目' },
  project_completed: { category: 'activity', verb: '团队完成', tone: 'green', label: '团队完成' },
  project_failed: { category: 'activity', verb: '项目失败', tone: 'grey', label: '项目失败' },
  project_stopped: { category: 'activity', verb: '已停止', tone: 'grey', label: '已停止' },
  project_resumed: { category: 'activity', verb: '已恢复', tone: 'blue', label: '已恢复' }
}

const FALLBACK_KIND_META: TeamBoardKindMeta = { category: 'activity', verb: '动态', tone: 'grey', label: '动态' }

export function teamBoardKindMeta(kind: string): TeamBoardKindMeta {
  return KIND_META[kind] || { ...FALLBACK_KIND_META, label: kind, verb: kind }
}

/**
 * Effective category of a board entry. Historical entries were persisted with
 * their old category (e.g. `all_idle_wakeup` used to be `activity`), so views
 * must read the current kind metadata instead of trusting the stored field.
 */
export function teamBoardEntryCategory(entry: Pick<TeamBoardIndexEntry, 'kind' | 'category'>): TeamBoardCategory {
  return KIND_META[entry.kind]?.category ?? entry.category
}

/** Node state words stay short: the star graph shows one word per member. */
export type TeamTopologyState = 'running' | 'waiting' | 'idle' | 'completed' | 'failed'

export interface TeamTopologyNode {
  memberId: string
  name: string
  isLeader: boolean
  state: TeamTopologyState
  /** Short Chinese word rendered under the member name. */
  stateLabel: string
  lastEntrySeq?: number
}

export interface TeamTopologyEdge {
  id: string
  fromMemberId: string
  toMemberId: string
  kind: string
  verb: string
  tone: TeamBoardKindMeta['tone']
  entryId: string
  seq: number
  title: string
  /** Chain / question identity the edge is currently driving. */
  assignmentId?: string
  questionId?: string
}

export interface TeamTopologyProjection {
  seq: number
  nodes: TeamTopologyNode[]
  edges: TeamTopologyEdge[]
}

export interface TeamTopologyProjectionOptions {
  /**
   * Live-only runtime states. Omitted by historical replay so a scrubber never
   * mixes "what actually ran" with "what is running right now".
   */
  liveMembers?: readonly Pick<TeamBoardMember, 'memberId' | 'liveState'>[]
}

const STATE_LABEL: Record<TeamTopologyState, string> = {
  running: '运行中',
  waiting: '等待中',
  idle: '待命',
  completed: '已完成',
  failed: '异常'
}

const BUSY_STATES: TeamTopologyState[] = ['running', 'waiting']
const COMMUNICATION_KINDS = new Set(['dispatch', 'peer_dispatch', 'ask_leader', 'leader_steer', 'leader_steer_plain', 'deliver'])

/** Minimal project shape the projection needs; TeamProject satisfies it. */
export interface TeamBoardProjectLike {
  team: { leaderMemberId: string; members: ReadonlyArray<{ id: string; role: { name: string } }> }
}

function boardProjectionMembers(project: TeamBoardProjectLike | undefined, entries: readonly TeamBoardIndexEntry[]): TeamBoardMember[] {
  const members: TeamBoardMember[] = []
  const seen = new Set<string>()
  for (const member of project?.team?.members || []) {
    members.push({ memberId: member.id, name: member.role.name, isLeader: member.id === project?.team?.leaderMemberId })
    seen.add(member.id)
  }
  for (const entry of entries) {
    for (const memberId of [entry.fromMemberId, entry.toMemberId]) {
      if (memberId && !seen.has(memberId)) { seen.add(memberId); members.push({ memberId, name: memberId, isLeader: false }) }
    }
  }
  return members
}

/**
 * Pure projection of the star topology at one board seq.
 *
 * Rules (kept intentionally small so replay and live view always agree):
 * - a node's state is the last activity/communication entry that touched it;
 * - a project terminal entry converges whatever was still busy;
 * - an edge is the newest message into a target node and is only drawn while
 *   that target is still busy (running/waiting), so finished stages disappear;
 * - independent parallel edges (different targets) stay visible together.
 *
 * `options.liveMembers` is a live-view-only calibration: the runtime session
 * state corrects a board tail that has not caught up (startup window, a missing
 * `turn_completed`, or a stale `leader_finished`).
 */
export function projectTopologyAtSeq(
  project: TeamBoardProjectLike | undefined,
  entries: readonly TeamBoardIndexEntry[],
  targetSeq?: number,
  options?: TeamTopologyProjectionOptions
): TeamTopologyProjection {
  const sorted = [...entries].sort((left, right) => left.seq - right.seq)
  const seq = targetSeq === undefined ? (sorted.at(-1)?.seq ?? 0) : targetSeq
  const upToSeq = sorted.filter(entry => entry.seq <= seq)
  // A new user round resets the star: never resurrect an edge from a previous run.
  const runId = upToSeq.at(-1)?.runId
  const visible = runId === undefined ? upToSeq : upToSeq.filter(entry => entry.runId === runId)
  const members = boardProjectionMembers(project, visible)
  const states = new Map<string, { state: TeamTopologyState; seq: number }>()
  const setState = (memberId: string | undefined, state: TeamTopologyState, entrySeq: number): void => {
    if (!memberId) return
    const current = states.get(memberId)
    if (current && current.seq > entrySeq) return
    states.set(memberId, { state, seq: entrySeq })
  }
  /** A terminal project entry must never leave a node stuck in running/waiting. */
  const convergeBusy = (entrySeq: number, next: (memberId: string) => TeamTopologyState): void => {
    for (const [memberId, current] of states) {
      if (!BUSY_STATES.includes(current.state)) continue
      states.set(memberId, { state: next(memberId), seq: entrySeq })
    }
  }
  for (const entry of visible) {
    switch (entry.kind) {
      case 'leader_started': setState(entry.fromMemberId || entry.toMemberId, 'running', entry.seq); break
      case 'leader_finished': setState(entry.fromMemberId || entry.toMemberId, 'idle', entry.seq); break
      case 'member_started': setState(entry.toMemberId || entry.fromMemberId, 'running', entry.seq); break
      case 'member_finished': setState(entry.toMemberId || entry.fromMemberId, entry.status === 'failed' ? 'failed' : 'completed', entry.seq); break
      case 'member_failed': setState(entry.toMemberId || entry.fromMemberId, 'failed', entry.seq); break
      case 'assignment_cancelled': setState(entry.toMemberId || entry.fromMemberId, 'idle', entry.seq); break
      // The adapter may stop emitting before the final turn event, so the
      // project terminal entry closes whatever was still busy.
      case 'project_stopped':
      case 'project_completed': convergeBusy(entry.seq, () => 'idle'); break
      case 'project_failed': {
        const leaderMemberId = project?.team?.leaderMemberId
        convergeBusy(entry.seq, memberId => memberId === leaderMemberId || memberId === entry.fromMemberId ? 'failed' : 'idle')
        break
      }
      // A dispatch to a member that is already running is queued behind its
      // current turn, so the running state wins; an idle target is waiting.
      case 'dispatch':
      case 'peer_dispatch':
        if (states.get(entry.toMemberId || '')?.state !== 'running') setState(entry.toMemberId, 'waiting', entry.seq)
        break
      case 'deliver': setState(entry.toMemberId, 'running', entry.seq); break
      case 'ask_leader': setState(entry.toMemberId, 'running', entry.seq); break
      case 'leader_steer':
      case 'leader_steer_plain':
        if (states.get(entry.toMemberId || '')?.state !== 'running') setState(entry.toMemberId, 'waiting', entry.seq)
        break
      default: break
    }
  }
  // Live view only: the real session state wins over a lagging board tail.
  // `idle` deliberately never overrides `completed`/`failed` so the member's own
  // result for the current round stays visible.
  const liveOnly = new Set<string>()
  for (const live of options?.liveMembers || []) {
    const current = states.get(live.memberId)
    if (live.liveState === 'running') {
      if (current?.state === 'running') continue
      if (!current) liveOnly.add(live.memberId)
      states.set(live.memberId, { state: 'running', seq: current?.seq ?? 0 })
    } else if (live.liveState === 'waiting') {
      if (current?.state === 'running' || current?.state === 'waiting') continue
      if (!current) liveOnly.add(live.memberId)
      states.set(live.memberId, { state: 'waiting', seq: current?.seq ?? 0 })
    } else if (live.liveState === 'idle' && current && BUSY_STATES.includes(current.state)) {
      states.set(live.memberId, { state: 'idle', seq: current.seq })
    }
  }
  // A member that was dispatched to but never started shows 等待中; once it has
  // any terminal activity the newest activity wins (handled above by seq order).
  const nodes: TeamTopologyNode[] = members.map(member => {
    const state = states.get(member.memberId)?.state ?? 'idle'
    // A live-only state has no board entry behind it, so it must not claim one.
    const lastEntrySeq = liveOnly.has(member.memberId) ? undefined : states.get(member.memberId)?.seq
    return {
      memberId: member.memberId,
      name: member.name,
      isLeader: member.isLeader,
      state,
      stateLabel: STATE_LABEL[state],
      ...(lastEntrySeq !== undefined ? { lastEntrySeq } : {})
    }
  })
  // A member that hands the chain onward (peer dispatch) stops being the driven
  // node: its incoming edge is superseded by the new edge leaving it. A question
  // that the Leader already answered stops driving the Leader.
  const handoffAt = new Map<string, number>()
  const answeredQuestions = new Set<string>()
  for (const entry of visible) {
    if (entry.kind === 'peer_dispatch' && entry.fromMemberId) {
      handoffAt.set(entry.fromMemberId, Math.max(handoffAt.get(entry.fromMemberId) ?? -1, entry.seq))
    }
    if (entry.kind === 'leader_steer' && entry.questionId) answeredQuestions.add(entry.questionId)
  }
  const newestInto = new Map<string, TeamBoardIndexEntry>()
  for (const entry of visible) {
    if (!COMMUNICATION_KINDS.has(entry.kind)) continue
    if (!entry.fromMemberId || !entry.toMemberId) continue
    if (entry.kind === 'ask_leader' && entry.questionId && answeredQuestions.has(entry.questionId)) continue
    if ((handoffAt.get(entry.toMemberId) ?? -1) > entry.seq) continue
    newestInto.set(entry.toMemberId, entry)
  }
  const edges: TeamTopologyEdge[] = []
  for (const [targetId, entry] of newestInto) {
    const target = states.get(targetId)
    if (!target || !BUSY_STATES.includes(target.state)) continue
    const meta = teamBoardKindMeta(entry.kind)
    edges.push({
      id: entry.id + ':edge',
      fromMemberId: entry.fromMemberId!,
      toMemberId: targetId,
      kind: entry.kind,
      verb: meta.verb,
      tone: meta.tone,
      entryId: entry.id,
      seq: entry.seq,
      title: entry.title,
      ...(entry.assignmentId ? { assignmentId: entry.assignmentId } : {}),
      ...(entry.questionId ? { questionId: entry.questionId } : {})
    })
  }
  edges.sort((left, right) => left.seq - right.seq)
  return { seq, nodes, edges }
}
