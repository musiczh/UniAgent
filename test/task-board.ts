import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { groupTaskBoardColumnItems, projectTaskBoard, projectTaskBoardQuestion, type TaskBoardColumnOrderState } from '../src/shared/taskBoard'
import { TaskLifecycleStore } from '../src/main/taskLifecycleStore'
import { TaskLifecycleService } from '../src/main/taskLifecycleService'
import { TaskBoardQuestionService } from '../src/main/taskBoardQuestion'
import { projectTaskDecisions } from '../src/shared/taskDecisions'
import type { Session } from '../src/shared/types'
import type { TaskDecision } from '../src/shared/taskDecisions'
import type { TeamProject } from '../src/shared/teamTypes'

const session = (id: string, extra: Partial<Session> = {}): Session => ({ id, title: id, createdAt: 1, status: 'idle', config: { agentId: 'codex', workdir: '/fixture' }, ...extra })
const decision = (type: TaskDecision['type'], priority: TaskDecision['priority']): TaskDecision => ({ id: type, version: '1', type, priority, blocking: false, title: type, status: 'open' })
const native = [decision('exception', 'medium'), decision('question', 'high'), decision('approval', 'high')]
const pending = session('pending', { taskState: { phase: 'active', version: 1, updatedAt: 1, awaitingAcceptance: true } })
const standby = session('standby', { taskState: { phase: 'standby', version: 2, updatedAt: 1, awaitingAcceptance: false } })
const verifying = session('verifying', { taskState: { phase: 'verifying', version: 2, updatedAt: 1, awaitingAcceptance: false } })
const stale = session('stale', { taskState: { phase: 'active', version: 3, updatedAt: 1, awaitingAcceptance: false, decisionHint: { count: 1, priority: 'high' } } })
const archives = Array.from({ length: 1000 }, (_, i) => session('archive-' + i, { archived: true }))
const active = Array.from({ length: 201 }, (_, i) => session('active-' + i, { createdAt: i + 1 }))
const leader = session('leader', { teamBinding: { isLeader: true } as Session['teamBinding'] })
const helper = session('helper', { config: { agentId: 'codex', workdir: '/fixture', assistantSnapshot: {} as Session['config']['assistantSnapshot'] } })
const sessions = [...active, ...archives, pending, pending, standby, verifying, stale, helper, leader, session('member', { teamBinding: {} as Session['teamBinding'] })]
const projection = projectTaskBoard(sessions, id => id === 'pending' ? native : [], {}, s => s.id === 'leader')
assert.equal(projectTaskBoardQuestion(sessions, id => id === 'pending' ? native : []), true)
assert.equal(projectTaskBoardQuestion(sessions, () => [decision('approval', 'high')]), false, 'approvals and unread task state are not questions')
assert.equal(projectTaskBoardQuestion([helper, leader, archives[0]], () => native), false, 'hidden and archived tasks do not affect the board button')
assert.equal(projectTaskBoardQuestion([pending], () => [{ ...decision('question', 'high'), status: 'submitting' }]), true, 'keep the icon until submission is confirmed')
assert.equal(projectTaskBoardQuestion([pending], () => [{ ...decision('question', 'high'), status: 'unknown' }]), true)
assert.equal(projectTaskBoardQuestion([leader], () => native, () => true), true, 'visible team leaders use the same question projection')
assert.equal(projection.columns.active.total, 202)
assert.equal(projection.columns.active.items.length, 30)
assert.equal(projection.columns.active.pages, 7)
assert.equal(projection.columns.decision.total, 2)
assert.equal(projection.columns.decision.items.find(s => s.id === 'pending')?.decisionCount, 3, 'one card for multiple decisions')
assert.equal(projection.columns.decision.items[0].priority, 'high')
assert.equal(projection.columns.decision.items.find(s => s.id === 'stale')?.status, '需处理 · 待读取核对')
assert.equal(projection.columns.standby.items[0].id, 'standby')
assert.equal(projection.columns.verifying.items[0].id, 'verifying')
assert.equal(projection.columns.verifying.items[0].status, '待验证')
assert.equal(projection.archivedCount, 1000); assert.equal(projection.columns.archived.items.length, 30)
assert.equal(JSON.stringify(projection).includes('approval_request'), false)
const quick = projectTaskBoard([
  session('running', { status: 'running' }), session('queued', { status: 'queued' }),
  session('done', { status: 'completed' }), session('readonly', { status: 'completed', readOnly: true }),
  session('fresh'), session('unknown', { status: 'completed', taskRegistration: { delivery: 'unknown' } as Session['taskRegistration'] }),
  pending, stale, standby, verifying, leader, session('old', { archived: true })
], id => id === 'pending' ? native : [], {}, () => true)
const entry = (id: string) => Object.values(quick.columns).flatMap(column => column.items).find(item => item.id === id)!
assert.equal(entry('running').canPause, true); assert.equal(entry('queued').canPause, true)
assert.equal(entry('done').canDecide, true); assert.equal(entry('done').canArchive, true); assert.equal(entry('done').executionStatus, 'completed')
for (const id of ['readonly', 'fresh', 'unknown', 'pending', 'stale', 'leader', 'old']) {
  assert.equal(entry(id).canDecide, false, id + ' cannot bypass task lifecycle checks')
  assert.equal(entry(id).canArchive, false, id + ' cannot archive without a valid team or task state')
}
assert.equal(entry('standby').canDecide, true); assert.equal(entry('standby').canArchive, true)
assert.equal(entry('verifying').canDecide, true); assert.equal(entry('verifying').canArchive, true)
assert.equal(projectTaskBoard([{ ...verifying, status: 'awaiting-approval' }], () => [decision('approval', 'high')]).columns.decision.total, 1, 'blocking approval overrides verifying')
assert.equal(projectTaskBoard([verifying], () => [], { pages: { verifying: 2 } }).columns.verifying.page, 0, 'verifying pagination validates and clamps')
const assistant = projectTaskBoard([session('assistant', { status: 'completed', config: { agentId: 'codex', workdir: '/fixture', assistantSnapshot: {} as Session['config']['assistantSnapshot'] } })], () => [])
assert.equal(assistant.columns.decision.total, 0, 'assistant snapshots stay off the task board')
for (const id of ['running', 'queued', 'done', 'readonly', 'fresh', 'unknown', 'pending', 'stale', 'standby', 'leader', 'old']) {
  assert.equal(entry(id).canDelete, true, id + ' retains the existing session deletion capability')
}
assert.equal(entry('leader').teamTask, true, 'team deletion must disclose that member sessions are included')
const queueHead = (patch: Record<string, unknown> = {}): Session['pendingQueue'] =>
  [{ id: 'head', prompt: '继续', acceptedAt: 1, state: 'pending', attempts: 1, ...patch }]
const queuedBoard = (row: Session) => projectTaskBoard([row], () => [], {}, () => true)
const queuedItem = (board: ReturnType<typeof projectTaskBoard>, id: string) => Object.values(board.columns).flatMap(column => column.items).find(item => item.id === id)
const autoQueued = queuedBoard(session('auto-queued', { pendingQueue: queueHead() }))
assert.equal(autoQueued.columns.active.items[0].id, 'auto-queued', 'a queue that can still auto-dispatch keeps the card running')
assert.equal(queuedItem(autoQueued, 'auto-queued')?.canPause, true)
const idleUncertain = queuedBoard(session('idle-uncertain', { pendingQueue: queueHead({ deliveryUncertain: true }) }))
assert.equal(queuedItem(idleUncertain, 'idle-uncertain')?.canPause, false, 'an unknown provider receipt is never auto-dispatched')
const blockedCases: Array<[string, Partial<Session>, Session['status']]> = [
  ['blocked-error', { pendingQueue: queueHead() }, 'error'],
  ['uncertain', { pendingQueue: queueHead({ deliveryUncertain: true }) }, 'error'],
  ['unconfirmed', { pendingQueue: queueHead(), taskRegistration: { inputId: 'head', delivery: 'unknown' } as Session['taskRegistration'] }, 'error'],
  ['zcode-failed', { config: { agentId: 'zcode', workdir: '/fixture' }, pendingQueue: queueHead(),
    zcodeState: { deliveries: [{ queueItemId: 'head', phase: 'failed' }] } as unknown as Session['zcodeState'] }, 'error'],
  ['zcode-suspended', { config: { agentId: 'zcode', workdir: '/fixture' }, pendingQueue: queueHead(),
    zcodeState: { deliveries: [], suspendedAfterStop: true } as unknown as Session['zcodeState'] }, 'idle']
]
for (const [id, extra, status] of blockedCases) {
  const blocked = queuedBoard(session(id, { status, nativeSessionId: 'native-' + id, ...extra }))
  assert.equal(blocked.columns.active.items.some(item => item.id === id), false, id + ' is not a running card while its queue waits for the user')
  assert.equal(blocked.columns.decision.items.find(item => item.id === id)?.canPause, false, id + ' cannot be paused as if it were running')
}
const teamLeader = session('team-leader', { nativeSessionId: 'native-leader', teamBinding: { teamProjectId: 'tp_board', memberId: 'lead', isLeader: true },
  config: { agentId: 'codex', workdir: '/fixture', requirementId: 'req' }, taskMetadata: { title: '专家团交付标题' } as Session['taskMetadata'] })
const worker = session('team-worker', { status: 'running', teamBinding: { teamProjectId: 'tp_board', memberId: 'worker' } })
const team = { id: 'tp_board', team: { leaderMemberId: 'lead' }, memberSessions: { lead: teamLeader.id, worker: worker.id },
  runId: 2, status: 'waiting_members', assignments: [], interactions: [], inbox: [] } as TeamProject
const assignment = { runId: team.runId, status: 'running' } as TeamProject['assignments'][number]
const teamBoard = (project: TeamProject, { lead = teamLeader, members = [worker], requirementId }: {
  lead?: Session; members?: Session[]; requirementId?: string
} = {}) => projectTaskBoard([lead, ...members], () => [], { requirementId }, s => s.id === lead.id, [], [project])
for (const status of ['idle', 'completed'] as const) {
  for (const requirementId of [undefined, 'req']) {
    const board = teamBoard({ ...team, assignments: [assignment] }, { lead: { ...teamLeader, status }, requirementId })
    assert.deepEqual(board.columns.active.items.map(item => item.id), [teamLeader.id], 'a native Leader round can end while the team is still working')
    assert.equal(board.columns.decision.total, 0)
    assert.equal(board.columns.active.items[0].decisionCount, 0)
    assert.equal(board.columns.active.items[0].executionStatus, 'waiting_members')
    assert.equal(board.columns.active.items[0].status, '等待组员交付')
    assert.equal(board.columns.active.items[0].canPause, true, 'a running team Leader can stop the whole project from the board')
  }
}
assert.equal(teamBoard(team).columns.active.total, 1, 'a running member keeps the team active while assignment metadata catches up')
const finished = { ...assignment, status: 'succeeded' as const, endedAt: 10 }
const finishedTeam = { ...team, status: 'waiting_user' as const, assignments: [finished] }
const pendingResult = { runId: team.runId, state: 'pending', kind: 'result' } as TeamProject['inbox'][number]
assert.equal(teamBoard({ ...finishedTeam, inbox: [pendingResult] }, { members: [] }).columns.active.total, 1, 'member results awaiting delivery keep the team active')
assert.equal(teamBoard({ ...finishedTeam, inbox: [pendingResult] }, { members: [] }).columns.active.items[0].canArchive, false)
assert.equal(teamBoard({ ...finishedTeam, inbox: [pendingResult] }, { members: [] }).columns.active.items[0].canDecide, false)
const finishedBoard = teamBoard(finishedTeam, { members: [] })
assert.equal(finishedBoard.columns.decision.total, 1, 'after the team stops working the native round is ready for decision')
assert.equal(finishedBoard.columns.decision.items[0].canDecide, true, 'a finished team Leader uses the ordinary task lifecycle')
assert.equal(finishedBoard.columns.decision.items[0].canArchive, true, 'idle waiting_user team cards can be archived directly')
assert.equal(finishedBoard.columns.decision.items[0].title, '专家团交付标题', 'visible team cards use the task title projection')
const approval = { runId: team.runId, memberId: 'worker', state: 'pending', kind: 'native_approval' } as TeamProject['interactions'][number]
const approvalBoard = teamBoard({ ...team, assignments: [assignment], interactions: [approval] })
assert.equal(approvalBoard.columns.decision.total, 1, 'an actual user approval takes priority over waiting for members')
assert.equal(approvalBoard.columns.decision.items[0].canArchive, false, 'pending user interactions disable team archive')
assert.equal(approvalBoard.columns.decision.items[0].canDecide, false, 'pending user interactions disable every lifecycle action')
assert.equal(teamBoard({ ...team, assignments: [assignment], interactions: [{ ...approval, kind: 'native_question' }] }).columns.active.total, 1, 'questions from members to their Leader stay active')
assert.equal(teamBoard({ ...team, status: 'completed', assignments: [finished] }, { members: [] }).columns.decision.items[0].canArchive, true)
assert.equal(teamBoard({ ...team, status: 'failed', assignments: [] }, { lead: { ...teamLeader, status: 'error' }, members: [] }).columns.decision.items[0].canArchive, true)
assert.equal(teamBoard({ ...team, status: 'interrupted', assignments: [assignment] }, { lead: { ...teamLeader, status: 'interrupted' }, members: [] }).columns.decision.items[0].canArchive, true)
for (const blockedStatus of ['initializing', 'running', 'stopping'] as const) {
  assert.equal(teamBoard({ ...team, status: blockedStatus, assignments: [] }, { members: [] }).columns.decision.items[0].canArchive, false, blockedStatus + ' team cannot be archived')
}
assert.equal(teamBoard({ ...team, archivedAt: 1, assignments: [] }, { members: [] }).columns.archived.items[0].canArchive, false)
assert.equal(teamBoard({ ...team, assignments: [assignment] }, { lead: { ...teamLeader, archived: true } }).columns.archived.total, 1)
assert.equal(teamBoard({ ...team, status: 'waiting_user', assignments: [] }, { lead: { ...teamLeader, status: 'completed', taskState: { phase: 'verifying', version: 1, updatedAt: 1, awaitingAcceptance: false } }, members: [] }).columns.verifying.total, 1, 'team leader can enter verifying')
const teamStandby = teamBoard({ ...finishedTeam }, { lead: { ...teamLeader, taskState: { phase: 'standby', version: 1, updatedAt: 1, awaitingAcceptance: false } }, members: [] }).columns.standby.items[0]
assert.equal(teamStandby.canDecide, true); assert.equal(teamStandby.canArchive, true)
const missingTeam = session('missing-team', { status: 'running', teamBinding: { teamProjectId: 'tp_missing', memberId: 'lead', isLeader: true } })
const missingEntry = projectTaskBoard([missingTeam], () => [], {}, () => true).columns.active.items[0]
assert.equal(missingEntry.canPause, false, 'a team card without a project cannot pause the missing project')
const historicalLeader = { ...teamLeader, teamBinding: { teamProjectId: 'tp_board', memberId: 'lead' } }
const historicalTitle = projectTaskBoard([historicalLeader], () => [], {}, () => true, [], [{ ...finishedTeam, memberSessions: { lead: historicalLeader.id, worker: worker.id } }]).columns.decision.items[0].title
assert.equal(historicalTitle, '专家团交付标题', 'legacy visible team fixtures still project task metadata titles')
for (const item of Object.values(quick.columns).flatMap(column => column.items)) assert.equal(item.agentId, 'codex', 'every task card projects its execution Agent identity')
const customAgent = projectTaskBoard([session('custom-agent', { config: { agentId: 'company-agent', workdir: '/fixture' } })], () => []).columns.active.items[0]
assert.equal(customAgent.agentId, 'company-agent', 'custom Agent IDs are preserved without guessing their brand')
const oldReportOnly = projectTaskBoard([session('old-report-only', { taskState: { phase: 'active', version: 1, updatedAt: 1, awaitingAcceptance: true } })], () => []).columns.active.items[0]
assert.equal(oldReportOnly.id, 'old-report-only')
assert.equal(oldReportOnly.decisionCount, 0, 'old report summaries create no acceptance reminder')
assert.equal(oldReportOnly.canDecide, false, 'old reports do not replace an ended native round')
const paged = projectTaskBoard(sessions, () => [], { pages: { active: 999, archived: 1 }, includeArchived: true })
assert.equal(paged.columns.active.page, 6); assert.equal(paged.archived?.items.length, 30); assert.equal(paged.archived?.page, 1)
for (const query of [null, [], { pages: { active: -1 } }, { pages: { active: 1.1 } }, { pages: { x: 1 } }, { includeArchived: 'yes' }, { random: 1 }]) assert.throws(() => projectTaskBoard([], () => [], query as any), /无效/)

const root = await mkdtemp(join(tmpdir(), 'task-board-'))
try {
  const s = session('durable'), store = new TaskLifecycleStore(root)
  const service = (target: Session, current: TaskLifecycleStore) => new TaskLifecycleService(current, { session: () => target, busy: () => false, pending: () => 0, reserve: () => () => {}, mirrorArchive: (_id, archived) => { target.archived = archived; return target }, publish: () => {} })
  const first = service(s, store)
  await store.hydrate([s])
  await first.noteDecisions(s.id, []); assert.equal(first.snapshot(s.id).record.version, 0, 'ordinary status creates no journal entry')
  await Promise.all([first.noteDecisions(s.id, native), first.noteDecisions(s.id, native)])
  assert.equal(first.snapshot(s.id).record.version, 1, 'concurrent same hint writes once')
  assert.deepEqual(s.taskState?.decisionHint, { count: 2, priority: 'high' })
  const restored = session(s.id), secondStore = new TaskLifecycleStore(root); await secondStore.hydrate([restored])
  const second = service(restored, secondStore)
  assert.equal(projectTaskBoard([restored], () => []).columns.decision.total, 1, 'restart retains a pending reminder without replaying full logs')
  const sourceLogs: Record<string, any[]> = {}
  const mainQuestion = { sessionId: restored.id, seq: 1, ts: 1, type: 'approval_request', state: 'pending',
    payload: { requestId: 'question', kind: 'question', params: { questions: [{ id: 'scope', question: '继续吗？' }] } } }
  let readFailure = true, loads = 0, release!: () => void
  const sourceSessions = [restored, session('hidden', { config: { agentId: 'codex', workdir: '/fixture', managedPurpose: 'router' },
    taskState: { ...restored.taskState! } }), session('plain')]
  const questions = new TaskBoardQuestionService({
    sessions: () => sourceSessions, decisions: id => projectTaskDecisions(sourceSessions.find(row => row.id === id)!, sourceLogs[id] || []),
    visibleTeam: () => false, requests: async () => [],
    loadEvents: async id => {
      loads++
      assert.equal(id, restored.id, 'restore only relevant visible pending sources')
      if (readFailure) throw Error('history read failed')
      await new Promise<void>(resolve => { release = resolve })
      sourceLogs[id] = [mainQuestion]
    }
  })
  await assert.rejects(questions.read(), /history read failed/)
  readFailure = false
  const firstRead = questions.read(), secondRead = questions.read()
  assert.equal(firstRead, secondRead, 'concurrent navigation requests share history recovery')
  for (let i = 0; i < 10 && !release; i++) await Promise.resolve()
  release()
  assert.equal(await firstRead, true, 'previously viewed unanswered questions return after restart')
  assert.equal(loads, 2, 'failed history reads can be retried')
  const side = [{ ...mainQuestion, sessionId: 'plain', payload: { ...mainQuestion.payload, requestId: 'side-question' } }]
  assert.equal(projectTaskBoardQuestion([sourceSessions[2]], id => projectTaskDecisions(sourceSessions[2], [], side)), true)
  const asyncSide = [{ ...side[0], type: 'agent_message', state: 'success', payload: { id: 'async-side', delivery: 'async',
    questions: [{ id: 'scope', question: '继续吗？' }] } }]
  assert.equal(projectTaskBoardQuestion([sourceSessions[2]], id => projectTaskDecisions(sourceSessions[2], [], asyncSide)), true)
  await assert.rejects(second.archive(s.id, true), /待决策/)
  await second.noteDecisions(s.id, [])
  assert.equal(restored.taskState?.decisionHint, undefined)
  await second.archive(s.id, true)
  assert.equal(projectTaskBoard([restored], () => []).archivedCount, 1)
} finally { await rm(root, { recursive: true, force: true }) }

// Same-column group order stability when items vanish via archive/delete/move.
{
  const scopeFor = (entry: { requirementId?: string; projectId?: string }) =>
    entry.requirementId ? { key: 'requirement:' + entry.requirementId } : { key: 'space:' + (entry.projectId || 'default') }
  const orderedSessions = [
    session('a-new', { status: 'completed', updatedAt: 100, config: { agentId: 'codex', workdir: '/fixture', requirementId: 'req-a' } }),
    session('b-mid', { status: 'completed', updatedAt: 80, config: { agentId: 'codex', workdir: '/fixture', requirementId: 'req-b' } }),
    session('c-mid', { status: 'completed', updatedAt: 60, config: { agentId: 'codex', workdir: '/fixture', requirementId: 'req-c' } }),
    session('a-old', { status: 'completed', updatedAt: 20, config: { agentId: 'codex', workdir: '/fixture', requirementId: 'req-a' } }),
    session('a-backfill', { status: 'completed', updatedAt: 10, config: { agentId: 'codex', workdir: '/fixture', requirementId: 'req-a' } })
  ]
  const initialBoard = projectTaskBoard(orderedSessions.slice(0, 4), () => [], {}, () => true)
  const initialGrouped = groupTaskBoardColumnItems(initialBoard.columns.decision.items, scopeFor)
  assert.deepEqual(initialGrouped.groups.map(g => g.scope.key), ['requirement:req-a', 'requirement:req-b', 'requirement:req-c'])
  assert.deepEqual(initialGrouped.groups.flatMap(g => g.items.map(i => i.id)), ['a-new', 'a-old', 'b-mid', 'c-mid'])

  // Idempotency with identical snapshot.
  const idempotent = groupTaskBoardColumnItems(initialBoard.columns.decision.items, scopeFor, initialGrouped.nextState)
  assert.deepEqual(idempotent.groups.map(g => g.scope.key), ['requirement:req-a', 'requirement:req-b', 'requirement:req-c'])

  // Archive top item `a-new`: `a-old` (and group A) must stay anchored at the top above B and C.
  let state: TaskBoardColumnOrderState = idempotent.nextState
  const afterTopGone = projectTaskBoard(orderedSessions.slice(1, 4), () => [], {}, () => true)
  const keptOrder = groupTaskBoardColumnItems(afterTopGone.columns.decision.items, scopeFor, state)
  assert.deepEqual(keptOrder.groups.map(g => g.scope.key), ['requirement:req-a', 'requirement:req-b', 'requirement:req-c'])
  assert.deepEqual(keptOrder.groups.flatMap(g => g.items.map(i => i.id)), ['a-old', 'b-mid', 'c-mid'])
  state = keptOrder.nextState

  // Remove the last surviving card of group A (`a-old`), leaving only B and C.
  const withoutA = projectTaskBoard(orderedSessions.slice(1, 3), () => [], {}, () => true)
  const droppedA = groupTaskBoardColumnItems(withoutA.columns.decision.items, scopeFor, state)
  assert.deepEqual(droppedA.groups.map(g => g.scope.key), ['requirement:req-b', 'requirement:req-c'])
  state = droppedA.nextState

  // An older backfilled card from emptied group A naturally lands at the bottom, not jumping back to top.
  const withBackfill = projectTaskBoard([orderedSessions[1], orderedSessions[2], orderedSessions[4]], () => [], {}, () => true)
  const backfilled = groupTaskBoardColumnItems(withBackfill.columns.decision.items, scopeFor, state)
  assert.deepEqual(backfilled.groups.map(g => g.scope.key), ['requirement:req-b', 'requirement:req-c', 'requirement:req-a'])
  state = backfilled.nextState

  // A genuinely newer/higher-priority arrival in group C floats above group B.
  const cFresh = session('c-fresh', { status: 'awaiting-approval', updatedAt: 200, config: { agentId: 'codex', workdir: '/fixture', requirementId: 'req-c' } })
  const withFreshC = projectTaskBoard([orderedSessions[1], orderedSessions[2], orderedSessions[4], cFresh], () => [], {}, () => true)
  const floatedC = groupTaskBoardColumnItems(withFreshC.columns.decision.items, scopeFor, state)
  assert.deepEqual(floatedC.groups.map(g => g.scope.key), ['requirement:req-c', 'requirement:req-b', 'requirement:req-a'])
}
console.log('PASS four columns, priority/dedup, cached pending reminder, helper/team filtering, 1000 archived paged rows, invalid queries, durable concurrent hint updates and same-column order stability')
