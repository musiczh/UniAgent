import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TeamBoardStore } from '../src/main/teamBoardStore'
import { TeamService } from '../src/main/teamService'
import { TeamStore } from '../src/main/teamStore'
import { ProjectStore } from '../src/main/projectStore'
import { Orchestrator } from '../src/main/orchestrator'
import { SessionStore } from '../src/main/sessionStore'
import { teamRuntime } from '../src/main/teamRuntime'
import { projectTopologyAtSeq, teamBoardEntryCategory, teamBoardKindMeta, type TeamBoardIndexEntry } from '../src/shared/teamBoard'
import { DEFAULT_TEAM_LIMITS, DEFAULT_TEAM_RULES, type TeamProject } from '../src/shared/teamTypes'
import type { AgentDef, UAEvent } from '../src/shared/types'

const team = {
  id: 'team_board', revision: 1, name: 'Board team', description: '', rules: DEFAULT_TEAM_RULES, leaderMemberId: 'leader',
  members: [
    { id: 'leader', role: { id: 'r1', name: 'Leader', agentId: 'codex', permissionMode: 'full-access' } },
    { id: 'alpha', role: { id: 'r2', name: 'Alpha', agentId: 'codex', permissionMode: 'full-access' } },
    { id: 'beta', role: { id: 'r3', name: 'Beta', agentId: 'codex', permissionMode: 'full-access' } }
  ],
  limits: { maxRelayRounds: 2 }, status: 'active' as const, createdAt: 1, updatedAt: 1
}
const scratchProject = (id: string, extra: Partial<TeamProject> = {}): TeamProject => ({
  id, revision: 1, name: 'Board project', goal: '', spaceId: 'space', spaceRoots: ['/tmp'], teamId: team.id, team: { ...team } as any,
  memberSessions: { leader: 's-leader', alpha: 's-alpha', beta: 's-beta' }, runId: 1, status: 'running', phase: '', summary: '',
  sharedContext: { brief: '', decisions: [], openQuestions: [] }, assignments: [], inbox: [], inboxSeq: 0, handledInboxSeq: 0,
  interactions: [], artifacts: [], messages: [], previousResults: [], createdAt: 1, updatedAt: 1, activeMs: 0,
  ...extra
}) as TeamProject

// 1. Projection rules: newest edge per busy target, history collapses, parallel
//    edges survive, and replay uses exactly the entries up to the requested seq.
const entry = (seq: number, kind: string, from?: string, to?: string, status?: string): TeamBoardIndexEntry => ({
  seq, id: 'e' + seq, runId: 1, roundIndex: 1, ts: seq * 1000,
  category: teamBoardKindMeta(kind).category, kind,
  ...(from ? { fromMemberId: from } : {}), ...(to ? { toMemberId: to } : {}),
  ...(status ? { status } : {}), title: kind, hasDetail: false
})
const history: TeamBoardIndexEntry[] = [
  entry(1, 'dispatch', 'leader', 'alpha'),
  entry(2, 'member_started', undefined, 'alpha'),
  entry(3, 'dispatch', 'leader', 'beta'),
  entry(4, 'member_started', undefined, 'beta'),
  entry(5, 'peer_dispatch', 'alpha', 'beta', undefined),
  entry(6, 'member_finished', undefined, 'alpha', 'succeeded'),
  entry(7, 'ask_leader', 'beta', 'leader')
]
const live = projectTopologyAtSeq({ team }, history)
assert.deepEqual(live.edges.map(edge => [edge.fromMemberId, edge.toMemberId]), [
  ['alpha', 'beta'],
  ['beta', 'leader']
], 'the newest edge per busy target survives, including two unrelated parallel edges')
assert.equal(live.nodes.find(node => node.memberId === 'alpha')!.state, 'completed')
assert.equal(live.nodes.find(node => node.memberId === 'beta')!.state, 'running')
assert.equal(live.nodes.find(node => node.memberId === 'leader')!.state, 'running')
const beforeRework = projectTopologyAtSeq({ team }, history, 4)
assert.deepEqual(beforeRework.edges.map(edge => [edge.fromMemberId, edge.toMemberId]).sort(), [
  ['leader', 'alpha'],
  ['leader', 'beta']
].sort(), 'before the peer dispatch each member shows its own Leader edge')
assert.equal(beforeRework.nodes.find(node => node.memberId === 'alpha')!.state, 'running')
const withoutProject = projectTopologyAtSeq(undefined, history)
assert.deepEqual(withoutProject.nodes.map(node => node.memberId).sort(), ['alpha', 'beta', 'leader'], 'members are recoverable from entries alone')
assert.equal(teamBoardKindMeta('peer_dispatch').verb, '互派')
assert.equal(teamBoardKindMeta('deliver').category, 'communication')
assert.equal(teamBoardKindMeta('member_finished').category, 'activity')
assert.equal(teamBoardKindMeta('something_new').category, 'activity', 'unknown kinds stay renderable')
// A refused delivery and a system wakeup are both collaboration messages, not
// member activity lines, and both keep their own verb.
assert.deepEqual(
  { ...teamBoardKindMeta('deliver_rejected') },
  { category: 'communication', verb: '交付被拒', tone: 'amber', label: '交付被拒' },
  'a refused delivery is a communication row'
)
assert.deepEqual(
  { ...teamBoardKindMeta('all_idle_wakeup') },
  { category: 'communication', verb: '空闲唤醒', tone: 'amber', label: '全员空闲唤醒' },
  'the all-idle wakeup reads as a communication row with its own verb'
)
// Historical boards persisted `all_idle_wakeup` as `activity`; the view must use
// the current kind metadata instead of trusting the stored category.
assert.equal(teamBoardEntryCategory({ kind: 'all_idle_wakeup', category: 'activity' }), 'communication', 'historical wakeups migrate to communication on read')
assert.equal(teamBoardEntryCategory({ kind: 'deliver_rejected', category: 'activity' }), 'communication', 'kind metadata wins over a stale stored category')
assert.equal(teamBoardEntryCategory({ kind: 'member_started', category: 'communication' }), 'activity', 'a known kind always uses its current category')
assert.equal(teamBoardEntryCategory({ kind: 'something_new', category: 'communication' }), 'communication', 'an unknown kind falls back to the stored category')

// Neither new kind may draw a topology edge or move the Leader node: they carry
// no directed handoff, so the star keeps showing only real collaboration.
const rejectedAndIdle: TeamBoardIndexEntry[] = [
  entry(1, 'dispatch', 'leader', 'alpha'),
  entry(2, 'member_started', undefined, 'alpha'),
  entry(3, 'deliver_rejected', 'alpha', 'leader', 'rejected'),
  entry(4, 'all_idle_wakeup', undefined, 'leader')
]
const noFakeEdges = projectTopologyAtSeq({ team }, rejectedAndIdle)
assert.deepEqual(noFakeEdges.edges.map(edge => [edge.fromMemberId, edge.toMemberId]), [['leader', 'alpha']], 'a refused delivery and a system wakeup never fabricate a topology edge')
assert.equal(noFakeEdges.nodes.find(node => node.memberId === 'leader')!.state, 'idle', 'a system wakeup never marks the Leader running')
assert.equal(noFakeEdges.nodes.find(node => node.memberId === 'alpha')!.state, 'running', 'the member keeps the state of its real turn')

// Answered questions and member handoffs converge their old incoming edge.
const asked: TeamBoardIndexEntry[] = [
  entry(1, 'dispatch', 'leader', 'alpha'),
  entry(2, 'member_started', undefined, 'alpha'),
  { ...entry(3, 'ask_leader', 'alpha', 'leader'), questionId: 'q1' }
]
const openQuestion = projectTopologyAtSeq({ team }, asked)
assert.deepEqual(openQuestion.edges.map(edge => [edge.fromMemberId, edge.toMemberId]).sort(), [['alpha', 'leader'], ['leader', 'alpha']].sort(), 'an open question drives the Leader while the dispatch drives the member')
const answeredRun: TeamBoardIndexEntry[] = [...asked, { ...entry(4, 'leader_steer', 'leader', 'alpha'), questionId: 'q1' }]
assert.deepEqual(projectTopologyAtSeq({ team }, answeredRun).edges.map(edge => [edge.fromMemberId, edge.toMemberId]), [['leader', 'alpha']], 'an answered question stops driving the Leader and the reply takes over the member')
const handedOff = projectTopologyAtSeq({ team }, history, 5)
assert.deepEqual(handedOff.edges.map(edge => [edge.fromMemberId, edge.toMemberId]), [['alpha', 'beta']], 'a member handing the chain to a peer stops being the driven node')
// A new user round never revives the previous round edges.
const runTwo: TeamBoardIndexEntry[] = [...history, { ...entry(8, 'leader_started', 'leader'), runId: 2 }, { ...entry(9, 'leader_finished', 'leader'), runId: 2 }]
const nextRound = projectTopologyAtSeq({ team }, runTwo)
assert.deepEqual(nextRound.edges, [], 'cross-run replay never resurrects old edges')
assert.equal(nextRound.nodes.find(node => node.memberId === 'leader')!.state, 'idle')
console.log('PASS topology projection keeps only current active edges, converges answered/handoff edges and isolates runs')

// 1b. Project terminal entries converge anything still busy, and the live-only
//     calibration corrects a lagging board tail without touching replay.
const statesOf = (projection: ReturnType<typeof projectTopologyAtSeq>): Record<string, string> =>
  Object.fromEntries(projection.nodes.map(node => [node.memberId, node.state]))
const stoppedRun = [...history, entry(8, 'project_stopped', 'leader')]
assert.deepEqual(statesOf(projectTopologyAtSeq({ team }, stoppedRun)), { leader: 'idle', alpha: 'completed', beta: 'idle' }, 'a stopped project closes every still-busy node')
const failedRun = [...history, entry(8, 'project_failed', 'leader')]
assert.deepEqual(statesOf(projectTopologyAtSeq({ team }, failedRun)), { leader: 'failed', alpha: 'completed', beta: 'idle' }, 'a failed project marks the Leader failed and idles every other busy node')
assert.deepEqual(projectTopologyAtSeq({ team }, failedRun).edges, [], 'terminal project entries keep no active edge')
assert.deepEqual(statesOf(projectTopologyAtSeq({ team }, [...history, entry(8, 'project_completed', 'leader')])), { leader: 'idle', alpha: 'completed', beta: 'idle' }, 'a completed project closes the star too')

// Running appears before its start entry: the startup window of a real session.
const awaitingStart = [entry(1, 'leader_started', 'leader'), entry(2, 'leader_finished', 'leader'), entry(3, 'dispatch', 'leader', 'alpha')]
assert.equal(statesOf(projectTopologyAtSeq({ team }, awaitingStart)).alpha, 'waiting', 'without a live state a dispatched member is 等待中')
const calibrated = projectTopologyAtSeq({ team }, awaitingStart, undefined, { liveMembers: [{ memberId: 'alpha', liveState: 'running' }] })
assert.equal(statesOf(calibrated).alpha, 'running', 'live running revives a member whose start entry has not landed yet')
assert.deepEqual(calibrated.edges.map(edge => edge.toMemberId), ['alpha'], 'the revived member keeps its driving edge visible')
// Live waiting never downgrades a running node; live idle cleans zombies only.
assert.equal(statesOf(projectTopologyAtSeq({ team }, history, undefined, { liveMembers: [{ memberId: 'beta', liveState: 'waiting' }] })).beta, 'running', 'live waiting never downgrades a running node')
const cleaned = projectTopologyAtSeq({ team }, history, undefined, { liveMembers: [{ memberId: 'beta', liveState: 'idle' }, { memberId: 'leader', liveState: 'idle' }] })
assert.equal(statesOf(cleaned).beta, 'idle', 'live idle clears a zombie running node')
assert.equal(statesOf(cleaned).leader, 'idle', 'live idle clears a zombie waiting node')
assert.equal(statesOf(cleaned).alpha, 'completed', 'live idle never overwrites a completed member')
assert.equal(statesOf(projectTopologyAtSeq({ team }, [entry(1, 'member_failed', undefined, 'beta')], undefined, { liveMembers: [{ memberId: 'beta', liveState: 'idle' }] })).beta, 'failed', 'live idle never overwrites a failed member')
const liveOnly = projectTopologyAtSeq({ team }, [], undefined, { liveMembers: [{ memberId: 'leader', liveState: 'running' }] })
assert.equal(statesOf(liveOnly).leader, 'running', 'a live state projects even with an empty board')
assert.equal(liveOnly.nodes.find(node => node.memberId === 'leader')!.lastEntrySeq, undefined, 'a live-only node never claims a board entry')
assert.deepEqual(projectTopologyAtSeq({ team }, history, 4), beforeRework, 'replay without live members keeps the exact previous projection')
console.log('PASS topology projection closes project terminals and only the live view calibrates a lagging board tail')

const root = mkdtempSync(join(tmpdir(), 'team-board-'))
try {
  // 2. Lazy load: constructing the store touches no disk, and a project without a
  //    file gets a synthesized read-only replay from its assignments.
  const store = new TeamBoardStore(root)
  const boardRoot = join(root, 'team-board')
  assert.equal(existsSync(boardRoot), false, 'the board store must not prepare files at startup')
  const legacy = scratchProject('tp_legacy', {
    assignments: [{
      id: 'a1', runId: 1, memberId: 'alpha', requestId: 'r1', requestFingerprint: 'x', title: 'Legacy work', prompt: 'Do the legacy work',
      contextRefs: [], expectedOutput: 'Result', status: 'succeeded', attempt: 1,
      history: [], result: 'Legacy result', summary: '', artifactRefs: [], createdAt: 10, dispatchedAt: 10, startedAt: 20, endedAt: 30, activeMs: 10
    }]
  })
  const synthesized = store.view(legacy)
  assert.deepEqual(synthesized.entries.map(item => item.kind), ['dispatch', 'member_started', 'member_finished'], 'legacy projects replay from assignments')
  assert.equal(synthesized.entries[0].fromMemberId, 'leader')
  assert.equal(store.detail(legacy, synthesized.entries[0].id).prompt, 'Do the legacy work')
  assert.equal(store.detail(legacy, synthesized.entries[2].id).finalMessage, 'Legacy result')
  assert.equal(store.lastSeq(legacy), 3)

  // 3. Appending keeps seq order, derives category, trims detail and emits changes.
  const changed: Array<{ projectId: string; entry: TeamBoardIndexEntry }> = []
  store.on('changed', payload => changed.push(payload))
  const first = store.record(legacy, { runId: 1, roundIndex: 1, kind: 'deliver', fromMemberId: 'alpha', toMemberId: 'leader', title: '交付', detail: { summary: 'done', finalMessage: 'y'.repeat(20000) } })
  assert.equal(first.seq, 4)
  assert.equal(first.category, 'communication')
  assert.equal(first.hasDetail, true)
  assert.equal(changed.length, 1)
  assert.equal(changed[0].projectId, legacy.id)
  const detail = store.detail(legacy, first.id)
  assert.equal(detail.nextOffset, 16000, 'long level-2 text is windowed')
  assert.equal(store.detail(legacy, first.id, 16000).nextOffset, null)
  assert.throws(() => store.detail(legacy, 'board_missing'), /board_entry_not_found/)
  assert.throws(() => store.detail(legacy, first.id, -1), /invalid_offset/)
  store.patchDetail(legacy, first.id, { answer: 'ack' }, { status: 'answered', title: '已回复' })
  assert.equal(store.detail(legacy, first.id).answer, 'ack')
  assert.equal(store.view(legacy).entries.at(-1)!.status, 'answered')
  assert.equal(store.view(legacy).entries.at(-1)!.title, '已回复')
  // Leader-only activity does not count as work for the all-idle guard.
  store.record(legacy, { runId: 1, roundIndex: 1, kind: 'leader_started', fromMemberId: 'leader', title: 'Leader' })
  const workSeq = store.lastWorkSeq(legacy)
  assert.equal(workSeq, first.seq, 'leader bookkeeping does not advance the work watermark')
  assert.ok(store.lastSeq(legacy) > workSeq)

  // 4. Persistence is atomic and readable by a new store instance.
  await store.flush()
  const file = join(boardRoot, 'tp_legacy.json')
  assert.ok(existsSync(file))
  const persisted = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(persisted.entries.length, store.view(legacy).entries.length)
  const reopened = new TeamBoardStore(root)
  assert.deepEqual(reopened.view(legacy).entries.map(item => item.kind), store.view(legacy).entries.map(item => item.kind))
  assert.equal(reopened.detail(legacy, first.id).answer, 'ack', 'level-2 detail survives a restart')
  assert.equal(reopened.view(legacy).entries.length > 3, true, 'persisted boards are not re-synthesized')
  await reopened.deleteProject(legacy.id)
  assert.equal(existsSync(file), false, 'deleting a project deletes its board file')

  // Deleting while a debounced/in-flight write is queued must not resurrect the
  // file (it carries conversation text), and real delete errors must surface.
  const deleting = scratchProject('tp_delete')
  store.record(deleting, { runId: 1, roundIndex: 1, kind: 'dispatch', fromMemberId: 'leader', toMemberId: 'alpha', title: '删除前写入' })
  const flushing = store.flush()
  await store.deleteProject(deleting.id)
  await flushing.catch(() => {})
  await new Promise<void>(resolve => setTimeout(resolve, 320))
  assert.equal(existsSync(join(boardRoot, 'tp_delete.json')), false, 'an in-flight write can not recreate a deleted board file')
  assert.throws(() => store.record(deleting, { runId: 1, roundIndex: 1, kind: 'deliver', fromMemberId: 'alpha', toMemberId: 'leader', title: '迟到的写入' }), /board_project_deleted/)
  const blocked = join(boardRoot, 'tp_blocked.json')
  mkdirSync(blocked)
  await assert.rejects(store.deleteProject('tp_blocked'), /EPERM|EISDIR|ENOTDIR|EACCES/, 'non-ENOENT delete errors are surfaced')
  rmSync(blocked, { recursive: true, force: true })
  await reopened.close()
  await store.close()
} finally { rmSync(root, { recursive: true, force: true }) }

// 5. TeamService records the whole lifecycle and broadcasts board changes.
const modes = [{ id: 'read-only', label: '只读' }, { id: 'full-access', label: '完全访问' }]
const agent: AgentDef = { id: 'codex', name: 'Codex', bin: 'codex', adapter: 'codex', icon: '', builtin: true, installed: true, models: [], capabilities: { modelSelect: true, reasoningEffort: true, streaming: true, steer: true, permissionModes: modes } }
const flush = async () => { for (let i = 0; i < 16; i++) await new Promise<void>(resolve => setImmediate(resolve)) }
const serviceRoot = mkdtempSync(join(tmpdir(), 'team-board-service-'))
try {
  const workspace = join(serviceRoot, 'workspace'); mkdirSync(workspace)
  const spaces = new ProjectStore(serviceRoot)
  const space = spaces.create({ name: 'Board', primaryDirectory: workspace, additionalDirectories: [] })
  const agents = [agent]
  const orchestrator = new Orchestrator(id => agents.find(candidate => candidate.id === id), new SessionStore(join(serviceRoot, 'sessions.json')), join(serviceRoot, 'artifacts'), join(serviceRoot, 'logs'), (cfg, validate) => spaces.resolveSessionConfig(cfg, validate))
  const record = (sid: string, event: Omit<UAEvent, 'sessionId' | 'seq' | 'ts'>) => (orchestrator as any).record(sid, event)
  const status = (sid: string, value: string) => (orchestrator as any).setStatus(orchestrator.getSessionById(sid), value)
  orchestrator.sendTeamMessage = async (sid: string, prompt: string) => {
    status(sid, 'running'); record(sid, { type: 'user_message', payload: { text: prompt } }); record(sid, { type: 'turn_started', payload: { turnId: 'turn-' + Math.random() } })
  }
  orchestrator.sendMessage = async (sid, prompt, attachments) => {
    if (!teamRuntime(sid)?.leader) return Orchestrator.prototype.sendMessage.call(orchestrator, sid, prompt, attachments)
    teamRuntime(sid)?.beforeUserTurn?.()
    if (orchestrator.getSessionById(sid)?.status === 'running') { record(sid, { type: 'user_message', payload: { text: prompt } }); return }
    await orchestrator.sendTeamMessage(sid, prompt, attachments)
  }
  orchestrator.steerTeamMessage = async (sid: string, prompt: string) => { record(sid, { type: 'user_message', payload: { text: prompt, appendedToTurn: true } }) }
  orchestrator.interrupt = (sid: string) => { status(sid, 'idle') }
  const teamStore = new TeamStore(serviceRoot)
  const service = new TeamService(orchestrator, spaces, () => agents, teamStore)
  const changes: Array<{ projectId: string; entry?: { kind: string } }> = []
  service.on('boardChanged', payload => changes.push(payload as any))
  const saved = service.saveTeam({
    name: 'Board team', description: '', rules: DEFAULT_TEAM_RULES, leaderMemberId: 'leader',
    members: (['leader', 'alpha', 'beta'] as const).map(id => ({ id, role: { id: 'role_' + id, name: id, agentId: 'codex', permissionMode: 'full-access' } })),
    limits: { ...DEFAULT_TEAM_LIMITS }, status: 'active'
  })
  const created = await service.create({ teamId: saved.id, spaceId: space.id, prompt: 'Board lifecycle' }); await flush()
  const project = () => teamStore.project(created.id)
  const sid = (member: string) => created.memberSessions[member]
  const tool = (action: string, args: Record<string, unknown> = {}) => service.handleTool(teamRuntime(sid('leader'))!.token, 'uniagent_team', { action, ...args }) as Promise<any>
  const kinds = () => service.getBoard(project().id).entries.map(item => item.kind)
  assert.ok(kinds().includes('project_created'), 'creating a project records a board entry')
  assert.ok(kinds().includes('leader_started'), 'the first Leader turn is recorded')
  const view = service.getBoard(project().id)
  assert.deepEqual(view.members.map(member => [member.memberId, member.isLeader, member.sessionId]), [
    ['leader', true, sid('leader')], ['alpha', false, sid('alpha')], ['beta', false, sid('beta')]
  ])
  assert.equal(view.lastSeq, view.entries.at(-1)!.seq)

  const dispatched = await tool('dispatch', { requestId: 'life-1', memberId: 'alpha', title: 'Lifecycle work', prompt: 'Do the work', expectedDelivererMemberId: 'alpha' })
  await flush()
  assert.ok(kinds().includes('dispatch'))
  assert.equal(project().assignments.find(a => a.id === dispatched.assignmentId)!.expectedDelivererMemberId, 'alpha')
  assert.ok(kinds().includes('member_started'), 'starting an assignment records the start')
  const assignment = project().assignments.find(a => a.id === dispatched.assignmentId)!
  status(sid('leader'), 'idle')
  record(sid('alpha'), { type: 'agent_message', state: 'success', payload: { text: 'Final member output', phase: 'final' } })
  record(sid('alpha'), { type: 'turn_completed', state: 'success', payload: { turnId: assignment.turnId } })
  status(sid('alpha'), 'idle'); await flush()
  const finished = service.getBoard(project().id).entries.findLast(item => item.kind === 'member_finished')!
  assert.equal(finished.status, 'succeeded')
  assert.equal(service.getBoardDetail(project().id, finished.id).finalMessage, 'Final member output', 'the final message lives in the level-2 detail')
  assert.ok(changes.some(change => change.projectId === project().id && change.entry?.kind === 'member_finished'), 'board changes are broadcast')

  // Deliver and finish the chain, then complete the project.
  status(sid('alpha'), 'running')
  await service.handleTool(teamRuntime(sid('alpha'))!.token, 'uniagent_team', { action: 'deliver', summary: '交付完成', result: 'Final member output' })
  await flush()
  assert.ok(kinds().includes('deliver'))
  status(sid('alpha'), 'idle'); await flush()
  status(sid('leader'), 'running')
  await tool('complete', { summary: 'Team done' })
  assert.ok(kinds().includes('project_completed'))
  assert.equal(project().status, 'completed')

  status(sid('leader'), 'idle'); status(sid('alpha'), 'idle'); status(sid('beta'), 'idle')
  await flush(); (service as any).tick(); await flush()
  await service.flushMetrics()
  const boardFile = join(serviceRoot, 'team-board', project().id + '.json')
  assert.ok(existsSync(boardFile), 'the debounced board write reaches disk on flush')
  await service.deleteProject(project().id)
  assert.equal(existsSync(boardFile), false, 'deleting a team project cleans its board')
  service.close()
} finally { rmSync(serviceRoot, { recursive: true, force: true }) }

console.log('PASS team board: lazy load, legacy replay, level-2 paging, persistence and lifecycle integration')

// 6. Turn-start projection: adapters without `payload.turnId` must record every
//    round, duplicated starts inside one turn must not add a second round, and
//    the board snapshot must carry the live member state for the topology.
const turnRoot = mkdtempSync(join(tmpdir(), 'team-board-turns-'))
try {
  const workspace = join(turnRoot, 'workspace'); mkdirSync(workspace)
  const spaces = new ProjectStore(turnRoot)
  const space = spaces.create({ name: 'Turns', primaryDirectory: workspace, additionalDirectories: [] })
  const agents = [agent]
  const orchestrator = new Orchestrator(id => agents.find(candidate => candidate.id === id), new SessionStore(join(turnRoot, 'sessions.json')), join(turnRoot, 'artifacts'), join(turnRoot, 'logs'), (cfg, validate) => spaces.resolveSessionConfig(cfg, validate))
  const record = (sid: string, event: Omit<UAEvent, 'sessionId' | 'seq' | 'ts'>) => (orchestrator as any).record(sid, event)
  const status = (sid: string, value: string) => (orchestrator as any).setStatus(orchestrator.getSessionById(sid), value)
  // The fixture drives every native turn itself: real `turn_started` events come
  // from the adapters, so the stub only moves the session state.
  orchestrator.sendTeamMessage = async (sid: string, prompt: string) => {
    status(sid, 'running'); record(sid, { type: 'user_message', payload: { text: prompt } })
  }
  orchestrator.sendMessage = async (sid, prompt, attachments) => {
    if (!teamRuntime(sid)?.leader) return Orchestrator.prototype.sendMessage.call(orchestrator, sid, prompt, attachments)
    teamRuntime(sid)?.beforeUserTurn?.()
    if (orchestrator.getSessionById(sid)?.status === 'running') { record(sid, { type: 'user_message', payload: { text: prompt } }); return }
    await orchestrator.sendTeamMessage(sid, prompt, attachments)
  }
  orchestrator.steerTeamMessage = async (sid: string, prompt: string) => { record(sid, { type: 'user_message', payload: { text: prompt, appendedToTurn: true } }) }
  orchestrator.interrupt = (sid: string) => { status(sid, 'idle') }
  const teamStore = new TeamStore(turnRoot)
  const service = new TeamService(orchestrator, spaces, () => agents, teamStore)
  const saved = service.saveTeam({
    name: 'Turn team', description: '', rules: DEFAULT_TEAM_RULES, leaderMemberId: 'leader',
    members: (['leader', 'alpha', 'beta'] as const).map(id => ({ id, role: { id: 'role_' + id, name: id, agentId: 'codex', permissionMode: 'full-access' } })),
    limits: { ...DEFAULT_TEAM_LIMITS }, status: 'active'
  })
  const created = await service.create({ teamId: saved.id, spaceId: space.id, prompt: 'Turn projection' }); await flush()
  const project = () => teamStore.project(created.id)
  const sid = (member: string) => created.memberSessions[member]
  const kinds = () => service.getBoard(project().id).entries.map(item => item.kind)
  const starts = (kind: string) => kinds().filter(item => item === kind).length
  const liveOf = (memberId: string) => service.getBoard(project().id).members.find(member => member.memberId === memberId)?.liveState
  const leaderBusy = () => status(sid('leader'), 'running')
  const turnStart = (member: string, payload: Record<string, unknown> = {}) => record(sid(member), { type: 'turn_started', payload })
  const turnEnd = (member: string, payload: Record<string, unknown> = {}) => record(sid(member), { type: 'turn_completed', state: 'success', payload })

  // P1: a member runtime change must invalidate the open live board even when
  // the project status/revision and the board entries do not move.
  status(sid('leader'), 'queued'); await flush()
  const waitingBoard = service.getBoard(project().id)
  assert.equal(waitingBoard.members.find(member => member.memberId === 'leader')?.liveState, 'waiting', 'a queued Leader turn reads as 等待中')
  assert.equal(project().status, 'running', 'the project is running while the Leader turn is queued')
  const liveRevision = project().revision
  const liveKinds = service.getBoard(project().id).entries.map(item => item.kind)
  const runtimeChanges: Array<{ projectId: string; runtimeChanged?: boolean }> = []
  service.on('boardChanged', payload => { if ((payload as any)?.runtimeChanged) runtimeChanges.push(payload as any) })
  status(sid('leader'), 'running')
  assert.equal(project().status, 'running', 'the queued → running transition keeps the project running')
  assert.equal(project().revision, liveRevision, 'a runtime-only change does not bump the project revision')
  assert.deepEqual(service.getBoard(project().id).entries.map(item => item.kind), liveKinds, 'a runtime-only change writes no board entry')
  assert.deepEqual(runtimeChanges.map(change => [change.projectId, change.runtimeChanged]), [[project().id, true]], 'the live board is invalidated once for the open view')
  assert.equal(service.getBoard(project().id).members.find(member => member.memberId === 'leader')?.liveState, 'running', 'the snapshot already reports the running Leader')
  ;(service as any).tick()
  ;(service as any).syncRuntime(project().id)
  await flush()
  assert.equal(runtimeChanges.length, 1, 'an unchanged live fingerprint never repeats boardChanged')

  // Startup window: the project runs before any adapter turn entry exists.
  assert.equal(project().status, 'running', 'creating a project starts the Leader turn')
  const startBoard = service.getBoard(project().id)
  assert.deepEqual(startBoard.members.map(member => [member.memberId, member.liveState]), [
    ['leader', 'running'], ['alpha', 'idle'], ['beta', 'idle']
  ], 'the live board snapshot shows the running Leader before its first entry')
  assert.equal(projectTopologyAtSeq(project(), startBoard.entries, undefined, { liveMembers: startBoard.members }).nodes.find(node => node.memberId === 'leader')!.state, 'running', 'the live topology is running during the startup window')
  assert.equal(projectTopologyAtSeq(project(), startBoard.entries).nodes.find(node => node.memberId === 'leader')!.state, 'idle', 'the same board tail stays 待命 without live calibration')

  // ACP-style adapter: only `payload.id`, consecutive rounds must all be recorded.
  turnStart('leader', { id: 'antigravity-turn-1' })
  assert.equal(starts('leader_started'), 1, 'a turn with only a native id is recorded once')
  turnStart('leader', { id: 'antigravity-turn-1' })
  assert.equal(starts('leader_started'), 1, 'the same native turn id never duplicates its round')
  turnEnd('leader'); status(sid('leader'), 'idle'); await flush()
  assert.equal(starts('leader_finished'), 1, 'the first Leader round closes')
  leaderBusy(); turnStart('leader', { id: 'antigravity-turn-2' })
  assert.equal(starts('leader_started'), 2, 'the second round of a no-turnId adapter is recorded instead of being swallowed')
  turnEnd('leader'); status(sid('leader'), 'idle'); await flush()

  // Codex exec / Claude init: neither `turnId` nor `id`.
  leaderBusy(); turnStart('leader'); turnStart('leader')
  assert.equal(starts('leader_started'), 3, 'a token-less adapter records its round once')
  turnEnd('leader'); status(sid('leader'), 'idle'); await flush()
  leaderBusy(); turnStart('leader')
  assert.equal(starts('leader_started'), 4, 'the next token-less round is a new round')
  turnEnd('leader'); status(sid('leader'), 'idle'); await flush()

  // Same turn seen twice: Codex AppServer connect start + turn/start.
  leaderBusy(); turnStart('leader'); turnStart('leader', { turnId: 'codex-turn-1' }); turnStart('leader', { turnId: 'codex-turn-1' })
  assert.equal(starts('leader_started'), 5, 'a connection-level start plus the real turn/start stays one round')
  turnEnd('leader', { turnId: 'codex-turn-1' }); status(sid('leader'), 'idle'); await flush()
  // Claude: the turn id arrives first, then `system/init` repeats the start.
  leaderBusy(); turnStart('leader', { turnId: 'claude-turn-1' }); turnStart('leader')
  assert.equal(starts('leader_started'), 6, 'a token-less system/init inside the same turn never adds a round')
  turnEnd('leader', { turnId: 'claude-turn-1' }); status(sid('leader'), 'idle'); await flush()
  // ZCode replays a history row after the turn already ended.
  leaderBusy(); turnStart('leader', { turnId: 'zcode-turn-1' })
  assert.equal(starts('leader_started'), 7, 'a replayed history row records its round once')
  turnEnd('leader', { turnId: 'zcode-turn-1' }); status(sid('leader'), 'idle'); await flush()
  turnStart('leader', { turnId: 'zcode-turn-1' })
  assert.equal(starts('leader_started'), 7, 'a replayed row after the terminal event is ignored')
  assert.equal(starts('leader_finished'), 7, 'every distinct Leader turn closed exactly once')

  // Member turns: two assignments in one run, both started with `payload.id` only.
  leaderBusy(); status(sid('beta'), 'awaiting-approval')
  assert.equal(liveOf('leader'), 'running', 'a busy Leader session reads as 运行中')
  assert.equal(liveOf('beta'), 'waiting', 'a queued/awaiting session reads as 等待中')
  const dispatch = (requestId: string, title: string) => service.handleTool(teamRuntime(sid('leader'))!.token, 'uniagent_team', { action: 'dispatch', requestId, memberId: 'alpha', title, prompt: title, expectedDelivererMemberId: 'alpha' }) as Promise<any>
  const first = await dispatch('turn-1', 'First member turn'); await flush()
  assert.equal(project().assignments.find(a => a.id === first.assignmentId)!.status, 'running', 'the dispatch starts the member turn')
  assert.equal(liveOf('alpha'), 'running', 'a running member session reads as 运行中')
  turnStart('alpha', { id: 'antigravity-turn-2' })
  assert.equal(starts('member_started'), 1, 'a member turn with only a native id is recorded')
  turnStart('alpha', { id: 'antigravity-turn-2' })
  assert.equal(starts('member_started'), 1, 'the same member native turn id never duplicates')
  await service.handleTool(teamRuntime(sid('alpha'))!.token, 'uniagent_team', { action: 'deliver', summary: '第一次交付', result: 'First result' })
  record(sid('alpha'), { type: 'agent_message', state: 'success', payload: { text: 'First member output', phase: 'final' } })
  turnEnd('alpha')
  status(sid('alpha'), 'idle'); status(sid('leader'), 'idle')
  assert.equal(liveOf('leader'), 'waiting', 'a pending member delivery keeps the idle Leader 等待中')
  await flush()
  assert.equal(project().assignments.find(a => a.id === first.assignmentId)!.status, 'succeeded', 'the member turn reaches its terminal state')
  const second = await dispatch('turn-2', 'Second member turn')
  assert.equal(liveOf('alpha'), 'waiting', 'a queued dispatch keeps its idle member 等待中')
  await flush()
  turnStart('alpha', { id: 'antigravity-turn-3' })
  assert.equal(starts('member_started'), 2, 'the next member turn of a no-turnId adapter is recorded instead of being swallowed')
  record(sid('alpha'), { type: 'agent_message', state: 'success', payload: { text: 'Second member output', phase: 'final' } })
  turnEnd('alpha'); status(sid('alpha'), 'idle'); await flush()
  assert.equal(starts('member_finished'), 2, 'both member turns closed')

  // Completed project: every live state falls back to 待命.
  status(sid('leader'), 'running')
  await service.handleTool(teamRuntime(sid('leader'))!.token, 'uniagent_team', { action: 'complete', summary: 'Turn projection done' })
  status(sid('leader'), 'idle'); status(sid('alpha'), 'idle'); status(sid('beta'), 'idle')
  assert.equal(project().status, 'completed')
  assert.deepEqual(service.getBoard(project().id).members.map(member => [member.memberId, member.liveState]), [
    ['leader', 'idle'], ['alpha', 'idle'], ['beta', 'idle']
  ], 'a completed project reports no running member')
  service.close()
} finally { rmSync(turnRoot, { recursive: true, force: true }) }

console.log('PASS team board turn projection: token-less rounds, same-turn dedup and live member state')
