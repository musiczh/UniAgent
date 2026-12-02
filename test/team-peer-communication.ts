import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TeamService } from '../src/main/teamService'
import { TeamStore } from '../src/main/teamStore'
import { ProjectStore } from '../src/main/projectStore'
import { Orchestrator } from '../src/main/orchestrator'
import { SessionStore } from '../src/main/sessionStore'
import { teamRuntime } from '../src/main/teamRuntime'
import { DEFAULT_TEAM_LIMITS, DEFAULT_TEAM_RULES } from '../src/shared/teamTypes'
import type { AgentDef, UAEvent } from '../src/shared/types'

const modes = [{ id: 'read-only', label: '只读' }, { id: 'full-access', label: '完全访问' }]
const agent: AgentDef = {
  id: 'codex', name: 'Codex', bin: 'codex', adapter: 'codex', icon: '', builtin: true, installed: true, models: [],
  capabilities: { modelSelect: true, reasoningEffort: true, streaming: true, steer: true, permissionModes: modes }
}
const flush = async () => { for (let i = 0; i < 16; i++) await new Promise<void>(resolve => setImmediate(resolve)) }
const NAMES: Record<string, string> = { leader: '北美大豆包', alpha: '代码执行员', beta: '代码审查员' }

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'team-peer-'))
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const spaces = new ProjectStore(root)
  const space = spaces.create({ name: 'Peer', primaryDirectory: workspace, additionalDirectories: [] })
  const agents = [agent]
  const orchestrator = new Orchestrator(id => agents.find(candidate => candidate.id === id), new SessionStore(join(root, 'sessions.json')), join(root, 'artifacts'), join(root, 'logs'), (cfg, validate) => spaces.resolveSessionConfig(cfg, validate))
  const starts: string[] = [], steers: string[] = [], sends: Array<{ sid: string; prompt: string }> = []
  const wakes: string[] = []
  const record = (sid: string, event: Omit<UAEvent, 'sessionId' | 'seq' | 'ts'>) => (orchestrator as any).record(sid, event)
  const status = (sid: string, value: string) => (orchestrator as any).setStatus(orchestrator.getSessionById(sid), value)
  orchestrator.sendTeamMessage = async (sid: string, prompt: string) => {
    assert.ok(!['running', 'awaiting-approval'].includes(orchestrator.getSessionById(sid)!.status), 'never start concurrent turns in one session')
    starts.push(sid); sends.push({ sid, prompt }); if (teamRuntime(sid)?.leader) wakes.push(prompt); status(sid, 'running')
    record(sid, { type: 'user_message', payload: { text: prompt } })
    record(sid, { type: 'turn_started', payload: { turnId: 'turn-' + starts.length } })
  }
  orchestrator.sendMessage = async (sid, prompt, attachments) => {
    if (!teamRuntime(sid)?.leader) return Orchestrator.prototype.sendMessage.call(orchestrator, sid, prompt, attachments)
    teamRuntime(sid)?.beforeUserTurn?.()
    if (orchestrator.getSessionById(sid)?.status === 'running') { record(sid, { type: 'user_message', payload: { text: prompt } }); return }
    await orchestrator.sendTeamMessage(sid, prompt, attachments)
  }
  orchestrator.steerTeamMessage = async (sid: string, prompt: string) => {
    assert.equal(orchestrator.getSessionById(sid)!.status, 'running')
    steers.push(prompt); if (teamRuntime(sid)?.leader) wakes.push(prompt)
  }
  orchestrator.respondToRequest = (sid, rid) => { record(sid, { type: 'approval_request', state: 'success', payload: { requestId: rid } }); status(sid, 'running'); return { handled: true, hasPendingRequests: false } }
  orchestrator.interrupt = (sid: string) => { status(sid, 'idle') }
  const store = new TeamStore(root)
  const service = new TeamService(orchestrator, spaces, () => agents, store)
  const notices: string[] = []; service.on('errorNotice', text => notices.push(text))
  const team = service.saveTeam({
    name: 'Peer team', description: '', rules: DEFAULT_TEAM_RULES, leaderMemberId: 'leader',
    members: (['leader', 'alpha', 'beta'] as const).map(id => ({ id, role: { id: 'role_' + id, name: NAMES[id], agentId: 'codex', permissionMode: 'full-access' } })),
    limits: { ...DEFAULT_TEAM_LIMITS }, status: 'active'
  })
  const created = await service.create({ teamId: team.id, spaceId: space.id, prompt: 'Cooperate' }); await flush()
  const project = () => store.project(created.id)
  const sid = (member: string) => created.memberSessions[member]
  const tool = (member: string, action: string, args: Record<string, unknown> = {}) => service.handleTool(teamRuntime(sid(member))!.token, 'uniagent_team', { action, ...args }) as Promise<any>
  const dispatch = async (member = 'alpha', extra: Record<string, unknown> = {}) => {
    const result = await tool('leader', 'dispatch', { requestId: 'req-' + project().assignments.length + '-' + Math.random().toString(36).slice(2, 6), memberId: member, title: 'Work ' + member, prompt: 'Analyse ' + member, ...extra })
    await flush(); return result
  }
  const finish = async (member: string, text = 'Result', state: UAEvent['state'] = 'success') => {
    for (let i = 0; i < 60 && project().assignments.some(a => a.memberId === member && a.status === 'queued' && !a.endedAt); i++) {
      (service as any).tick(); await flush()
    }
    const assignment = project().assignments.findLast(a => a.memberId === member && !a.endedAt)
    record(sid(member), { type: 'agent_message', state: 'success', payload: { text, phase: 'final' } })
    record(sid(member), { type: 'turn_completed', state, payload: { turnId: assignment?.turnId } })
    status(sid(member), 'idle'); await flush()
  }
  const board = () => service.getBoard(project().id)
  const boardEntry = (kind: string) => board().entries.findLast(entry => entry.kind === kind)
  const lastLeaderPrompt = () => wakes.at(-1) || ''
  return {
    root, workspace, spaces, space, orchestrator, store, service, team, created, project, sid, tool, dispatch, finish,
    starts, steers, sends, wakes, notices, record, status, board, boardEntry, lastLeaderPrompt,
    close: () => { service.close(); rmSync(root, { recursive: true, force: true }) }
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
let passed = 0
async function check(name: string, run: (f: Fixture) => Promise<void>): Promise<void> {
  if (process.env.UNIAGENT_TEAM_TEST_FILTER && !new RegExp(process.env.UNIAGENT_TEAM_TEST_FILTER).test(name)) return
  const f = await fixture()
  try { await run(f); passed++; console.log('PASS ' + name) } finally { f.close() }
}

await check('a member can dispatch a peer and the Leader context stays untouched', async f => {
  const first = await f.dispatch('alpha')
  const steersBefore = f.steers.length
  const result = await f.tool('alpha', 'dispatch', { requestId: 'peer-1', memberId: 'beta', title: '独立审查', prompt: '只依据需求审查改动', expectedOutput: '结论' })
  await flush()
  assert.equal(result.status, 'queued')
  assert.equal(result.relayRound, 0, 'the first advance inside a chain is round 0')
  const chained = f.project().assignments.find(a => a.id === result.assignmentId)!
  assert.equal(chained.fromMemberId, 'alpha')
  assert.equal(chained.parentAssignmentId, first.assignmentId)
  assert.equal(chained.rootAssignmentId, first.assignmentId, 'peer work joins the Leader dispatch chain')
  assert.equal(chained.memberId, 'beta')
  assert.equal(chained.permissionMode, 'full-access', 'peer dispatch never changes the receiving role permission')
  assert.equal(f.project().assignments.find(a => a.id === first.assignmentId)!.rootAssignmentId, first.assignmentId, 'the Leader dispatch is its own chain root')
  assert.ok(f.starts.includes(f.sid('beta')), 'the peer assignment starts in the fixed target session')
  const dispatchEntry = f.boardEntry('peer_dispatch')!
  assert.equal(dispatchEntry.fromMemberId, 'alpha')
  assert.equal(dispatchEntry.toMemberId, 'beta')
  assert.equal(dispatchEntry.assignmentId, result.assignmentId)
  assert.equal(dispatchEntry.relayRound, 0)
  assert.match(f.service.getBoardDetail(f.project().id, dispatchEntry.id).prompt || '', /只依据需求审查改动/)
  const prompt = (await f.orchestrator.getEvents(f.sid('beta'))).findLast(event => event.type === 'user_message')!.payload.text as string
  assert.match(prompt, /^\[团队派单\]\n/)
  const payload = JSON.parse(prompt.split('\n')[1])
  assert.deepEqual(Object.keys(payload).sort(), ['assignmentId', 'attempt', 'expectedOutput', 'fromMemberId', 'fromMemberName', 'goal', 'title'], 'peer assignments carry their real sender')
  assert.equal(payload.fromMemberName, '代码执行员')
  assert.equal(f.steers.length, steersBefore, 'peer work never steers the Leader')
  assert.ok(!f.project().inbox.some(event => event.state === 'pending' && event.kind !== 'progress'), 'peer work never queues a Leader wakeup')
})

await check('peer dispatch rejects self, the Leader, unknown members and foreign fields', async f => {
  await f.dispatch('alpha')
  await assert.rejects(f.tool('alpha', 'dispatch', { memberId: 'alpha', title: 'x', prompt: 'y' }), /cannot_dispatch_self/)
  await assert.rejects(f.tool('alpha', 'dispatch', { memberId: 'leader', title: 'x', prompt: 'y' }), /cannot_dispatch_leader/)
  await assert.rejects(f.tool('alpha', 'dispatch', { memberId: 'ghost', title: 'x', prompt: 'y' }), /member_unavailable/)
  await assert.rejects(f.tool('alpha', 'dispatch', { memberId: 'beta', title: 'x', prompt: 'y', expectedDelivererMemberId: 'beta' }), /unexpected_team_field/)
  await assert.rejects(f.tool('alpha', 'dispatch', { memberId: 'beta', title: 'x', prompt: 'y', artifactRefs: ['artifact_missing'] }), /artifact_not_authorized/)
  const first = await f.tool('alpha', 'dispatch', { requestId: 'peer-idem', memberId: 'beta', title: 'Review', prompt: 'Do it' })
  const again = await f.tool('alpha', 'dispatch', { requestId: 'peer-idem', memberId: 'beta', title: 'Review', prompt: 'Do it' })
  assert.equal(again.assignmentId, first.assignmentId, 'peer dispatch is idempotent by requestId')
  assert.ok(!f.project().assignments.some(a => a.memberId === 'ghost'), 'rejected dispatches never enqueue work')
})

await check('relay rework rounds are capped and handed back to the Leader', async f => {
  const leaderAssignment = await f.dispatch('alpha')
  await f.tool('alpha', 'dispatch', { memberId: 'beta', title: '审查', prompt: 'Review the change' })
  await flush()
  const firstRelay = await f.tool('beta', 'dispatch', { memberId: 'alpha', title: '返工', prompt: 'Fix the findings' })
  assert.equal(firstRelay.relayRound, 1, 'sending work back to an already executed member is rework round 1')
  await flush()
  const secondRelay = await f.tool('alpha', 'dispatch', { memberId: 'beta', title: '再审查', prompt: 'Review again' })
  assert.equal(secondRelay.relayRound, 2)
  await flush()
  await assert.rejects(f.tool('beta', 'dispatch', { memberId: 'alpha', title: '再返工', prompt: 'Fix again' }), /relay_round_limit_reached/)
  assert.equal(f.boardEntry('relay_limit_hit')?.fromMemberId, 'beta')
  assert.match(f.boardEntry('relay_limit_hit')?.title || '', /互派达到上限/)
  const escalation = f.project().inbox.find(event => event.kind === 'blocked')!
  assert.match(escalation.summary, /relay_limit_hit/)
  assert.match(escalation.summary, /"entryId":"board_/, 'the relay escalation points at its board entry')
  await flush()
  assert.ok(f.lastLeaderPrompt().includes('relay_limit_hit'), 'the Leader is woken to arbitrate the loop')
  f.store.change(f.project().id, p => { p.team.limits.maxRelayRounds = 0 })
  const unlimited = await f.tool('beta', 'dispatch', { memberId: 'alpha', title: '不限制返工', prompt: 'Fix again with no cap' })
  assert.equal(unlimited.relayRound, 3, '0 means the relay guard is disabled')
  assert.ok(leaderAssignment.assignmentId)
})

await check('ask_leader returns immediately and steer(questionId) answers with a race fallback', async f => {
  await f.dispatch('alpha')
  const asked = await f.tool('alpha', 'ask_leader', { question: '旧配置缺省互派上限时是否默认回退为 2 轮？', context: '旧团队数据' })
  assert.equal(asked.status, 'pending')
  assert.ok(asked.questionId)
  assert.equal(f.project().memberQuestions!.length, 1)
  assert.equal(f.project().memberQuestions![0].state, 'pending')
  const questionEntry = f.boardEntry('ask_leader')!
  assert.equal(questionEntry.questionId, asked.questionId)
  assert.equal(questionEntry.fromMemberId, 'alpha')
  assert.equal(questionEntry.toMemberId, 'leader')
  const questionEvent = f.project().inbox.find(event => event.kind === 'question')!
  assert.ok(questionEvent, 'the question is queued for the Leader without blocking the member')
  assert.match(questionEvent.summary, /"entryId":"board_/, 'the wakeup points at the board entry')
  assert.doesNotMatch(questionEvent.summary, /旧团队数据/, 'the question background stays in the level-2 board detail')
  const wakeupTitle = JSON.parse(questionEvent.summary).title as string
  assert.ok(wakeupTitle.length <= 80, 'only a short index title travels with the wakeup')
  await flush()
  assert.match(f.lastLeaderPrompt(), /member_question/, 'the Leader is woken for the asynchronous question')
  const steersBefore = f.steers.length
  const answered = await f.tool('leader', 'steer', { memberId: 'alpha', message: '确认默认 2 轮，0 为不限制', questionId: asked.questionId })
  assert.deepEqual(answered, { sent: true, memberId: 'alpha', questionId: asked.questionId, answered: true })
  assert.equal(f.steers.length, steersBefore + 1)
  assert.match(f.steers.at(-1)!, /^\[Leader 回复提问\]\n确认默认 2 轮/)
  assert.equal(f.project().memberQuestions![0].state, 'answered')
  assert.equal(f.project().memberQuestions![0].answer, '确认默认 2 轮，0 为不限制')
  const steerEntry = f.boardEntry('leader_steer')!
  assert.equal(steerEntry.questionId, asked.questionId)
  assert.equal(steerEntry.fromMemberId, 'leader')
  assert.equal(f.service.getBoardDetail(f.project().id, questionEntry.id).answer, '确认默认 2 轮，0 为不限制', 'the asked entry keeps the answer')
  assert.equal(f.board().entries.find(entry => entry.id === questionEntry.id)!.status, 'answered')
  await assert.rejects(f.tool('leader', 'steer', { memberId: 'alpha', message: '再回答', questionId: asked.questionId }), /question_already_answered/)
  await assert.rejects(f.tool('leader', 'steer', { memberId: 'alpha', message: 'x', questionId: 'question_missing' }), /question_not_found/)

  // Race: the member turn ends just before the Leader replies; the answer must
  // still be delivered by falling back to a normal turn.
  const second = await f.tool('alpha', 'ask_leader', { question: '第 1 轮上限是 2 吗？' })
  await f.finish('alpha', 'Waiting for the answer')
  const startsBefore = f.starts.filter(id => id === f.sid('alpha')).length
  await f.tool('leader', 'steer', { memberId: 'alpha', message: '是的，默认 2 轮', questionId: second.questionId })
  await flush()
  assert.equal(f.starts.filter(id => id === f.sid('alpha')).length, startsBefore + 1, 'the reply wakes the just-finished member instead of being lost')
  const fallbackPrompt = (await f.orchestrator.getEvents(f.sid('alpha'))).findLast(event => event.type === 'user_message')!.payload.text as string
  assert.match(fallbackPrompt, /^\[Leader 回复提问\]\n是的，默认 2 轮$/)
  assert.equal(f.project().memberQuestions!.find(question => question.id === second.questionId)!.state, 'answered')
})

await check('deliver records the chain now and wakes the Leader only after the member turn ends', async f => {
  const assignment = await f.dispatch('alpha')
  const file = join(f.workspace, 'deliver.md'); writeFileSync(file, '# Delivered')
  const result = await f.tool('alpha', 'deliver', { summary: '通信与面板已完成', result: '最终结果正文', artifactRefs: [file] })
  assert.equal(result.delivered, true)
  assert.equal(result.pendingUntilTurnEnd, true)
  const executing = f.project().assignments.find(a => a.id === assignment.assignmentId)!
  assert.equal(executing.deliveredToLeader, true)
  assert.equal(executing.deliveryEntryId, f.boardEntry('deliver')!.id)
  const deliverEntry = f.boardEntry('deliver')!
  assert.equal(deliverEntry.fromMemberId, 'alpha')
  assert.equal(deliverEntry.toMemberId, 'leader')
  const detail = f.service.getBoardDetail(f.project().id, deliverEntry.id)
  assert.equal(detail.summary, '通信与面板已完成')
  assert.equal(detail.finalMessage, '最终结果正文')
  assert.equal(detail.artifactRefs?.length, 1)
  await flush()
  assert.ok(!f.project().inbox.some(event => event.kind === 'result'), 'deliver does not interrupt the Leader while the member turn is still running')
  assert.equal(executing.status, 'running', 'the assignment is still running right after deliver')
  f.status(f.sid('leader'), 'running')
  await assert.rejects(f.tool('leader', 'complete', { summary: 'Done too early' }), /active_assignments|pending_results_undelivered/, 'the Leader cannot finish before the delivering turn ends')
  f.status(f.sid('leader'), 'idle')
  const inboxBefore = f.project().inboxSeq
  await f.finish('alpha', '最终结果正文')
  assert.equal(f.project().assignments.find(a => a.id === assignment.assignmentId)!.status, 'succeeded')
  const wakeup = f.project().inbox.find(event => event.kind === 'result')!
  assert.equal(f.project().inboxSeq, inboxBefore + 1, 'exactly one deferred delivery wakeup is queued')
  assert.equal(wakeup.assignmentId, assignment.assignmentId)
  assert.match(wakeup.summary, /member_deliver/)
  assert.doesNotMatch(wakeup.summary, /最终结果正文/, 'the wakeup never inlines the delivered body')
  assert.match(wakeup.summary, /"entryId":"board_/)
  assert.equal(f.boardEntry('member_finished')?.status, 'succeeded')
  await flush(); (f.service as any).tick(); await flush()
  await f.tool('leader', 'complete', { summary: '团队完成' })
  assert.equal(f.project().status, 'completed', 'the Leader can complete because the member turn already ended')
  assert.equal(f.boardEntry('project_completed')?.title, '团队完成')
})

await check('the all-idle fallback wakes the Leader once per member work cycle', async f => {
  await f.dispatch('alpha')
  await f.finish('leader', 'Waiting')
  assert.equal(f.project().status, 'waiting_members')
  const startsBefore = f.starts.length
  await f.finish('alpha', 'Member result without deliver')
  assert.deepEqual(f.starts.slice(startsBefore), [f.sid('leader')], 'all members idle with an undelivered chain wakes the Leader')
  assert.equal(f.boardEntry('all_idle_wakeup')?.toMemberId, 'leader')
  assert.match(f.lastLeaderPrompt(), /all_idle_wakeup/)
  const idleEvent = f.project().inbox.find(event => event.kind === 'wakeup')!
  assert.match(idleEvent.summary, /"entryId":"board_/, 'the fallback wakeup points at its board entry')
  assert.doesNotMatch(idleEvent.summary, /Member result without deliver/, 'the fallback wakeup never inlines member output')
  const afterWake = f.starts.length
  await f.finish('leader', 'Reviewed the board, nothing else to do')
  await flush()
  assert.equal(f.starts.length, afterWake, 'a Leader turn with no new member work does not trigger another wakeup')
  f.status(f.sid('leader'), 'running')
  await f.dispatch('beta')
  await f.finish('leader', 'Waiting for beta')
  const beforeBetaFinish = f.starts.length
  await f.finish('beta', 'Beta result')
  assert.deepEqual(f.starts.slice(beforeBetaFinish), [f.sid('leader')], 'new member work allows the fallback to wake the Leader again')
})

await check('the Leader receives only the incremental index and pages level-2 detail', async f => {
  const long = 'SECRET_PROMPT_' + 'x'.repeat(20000)
  await f.dispatch('alpha', { prompt: long })
  await f.finish('alpha', 'Member result')
  const prompt = f.lastLeaderPrompt()
  assert.doesNotMatch(prompt, /SECRET_PROMPT_/, 'the wakeup never inlines full prompts')
  const envelope = JSON.parse(prompt.split('\n')[1])
  assert.ok(Array.isArray(envelope.board) && envelope.board.length > 0, 'the wakeup carries an incremental index')
  assert.ok(envelope.board.every((entry: any) => entry.entryId && entry.kind && entry.title))
  assert.match(envelope.boardHint, /board/)

  const page = await f.tool('leader', 'board', { limit: 2 })
  assert.equal(page.entries.length, 2)
  assert.ok(page.total > 2)
  assert.ok(page.nextOffset, 'older pages are reachable with nextOffset')
  const older = await f.tool('leader', 'board', { limit: 2, offset: page.nextOffset })
  assert.equal(older.entries.length, 2)
  assert.notDeepEqual(older.entries.map((entry: any) => entry.id), page.entries.map((entry: any) => entry.id))
  const dispatchEntry = f.board().entries.find(entry => entry.kind === 'dispatch')!
  const detail = await f.tool('leader', 'board', { entryId: dispatchEntry.id })
  assert.equal(detail.prompt.slice(0, 13), 'SECRET_PROMPT')
  assert.equal(detail.nextOffset, 16000)
  const tail = await f.tool('leader', 'board', { entryId: dispatchEntry.id, offset: 16000 })
  assert.equal(tail.nextOffset, null)
  assert.ok(tail.prompt.length > 0)
  await assert.rejects(f.tool('leader', 'board', { entryId: dispatchEntry.id, offset: -1 }), /invalid_offset/)
  await assert.rejects(f.tool('leader', 'board', { entryId: 'board_missing' }), /board_entry_not_found/)
  await assert.rejects(f.tool('leader', 'board', { limit: 0 }), /invalid_limit/)
})

await check('member tools reject stopped projects and Leader-only actions', async f => {
  await assert.rejects(f.tool('alpha', 'board'), /invalid_team_action/)
  await assert.rejects(f.tool('alpha', 'unknown'), /invalid_team_action/)
  await f.service.stop(f.project().id); await flush()
  await assert.rejects(f.tool('alpha', 'deliver', { summary: 'late' }), /project_not_running|team_turn_not_running/)
})

await check('a Leader question reply never overwrites concurrent member progress', async f => {
  await f.dispatch('alpha')
  const asked = await f.tool('alpha', 'ask_leader', { question: '可以按方案 A 做吗？' })
  await flush()
  const originalSteer = f.orchestrator.steerTeamMessage
  let raced = false
  f.orchestrator.steerTeamMessage = async (sid: string, prompt: string) => {
    await originalSteer(sid, prompt)
    if (sid !== f.sid('alpha') || raced) return
    raced = true
    // The member turn finishes right after the reply lands but before the
    // Leader's steer call returns and saves its project snapshot.
    f.record(f.sid('alpha'), { type: 'agent_message', state: 'success', payload: { text: 'Done during the reply', phase: 'final' } })
    f.record(f.sid('alpha'), { type: 'turn_completed', state: 'success', payload: { turnId: f.project().assignments[0].turnId } })
    f.status(f.sid('alpha'), 'idle')
    await flush()
  }
  try {
    const result = await f.tool('leader', 'steer', { memberId: 'alpha', message: '可以，按方案 A', questionId: asked.questionId })
    assert.equal(result.answered, true)
  } finally { f.orchestrator.steerTeamMessage = originalSteer }
  assert.equal(raced, true)
  const assignment = f.project().assignments.find(a => a.memberId === 'alpha')!
  assert.equal(assignment.status, 'succeeded', 'the concurrent terminal event is not overwritten by the stale steer snapshot')
  assert.equal(assignment.result, 'Done during the reply')
  assert.ok(assignment.endedAt, 'the terminal timestamp survives')
  assert.equal(f.project().memberQuestions!.find(question => question.id === asked.questionId)!.state, 'answered', 'the question is still answered')
  assert.ok(f.board().entries.some(entry => entry.kind === 'member_finished'), 'the board kept the concurrent member finish')
})

await check('concurrent replies to the same question are delivered once', async f => {
  await f.dispatch('alpha')
  const asked = await f.tool('alpha', 'ask_leader', { question: '需要我继续吗？' })
  await flush()
  const originalSteer = f.orchestrator.steerTeamMessage
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let deliveries = 0
  f.orchestrator.steerTeamMessage = async (sid: string, prompt: string) => {
    if (sid === f.sid('alpha')) { deliveries += 1; await gate }
    await originalSteer(sid, prompt)
  }
  const first = f.tool('leader', 'steer', { memberId: 'alpha', message: '继续', questionId: asked.questionId })
  await flush()
  await assert.rejects(f.tool('leader', 'steer', { memberId: 'alpha', message: '重复回复', questionId: asked.questionId }), /question_reply_in_flight/)
  release()
  await first
  f.orchestrator.steerTeamMessage = originalSteer
  assert.equal(deliveries, 1, 'the reply is delivered exactly once')
  assert.equal(f.project().memberQuestions![0].state, 'answered')
  assert.equal(f.project().memberQuestions![0].answer, '继续')
})

await check('running work is attributed to the executing assignment, never the queued one', async f => {
  const running = await f.dispatch('alpha')
  const queued = await f.dispatch('alpha')
  assert.equal(f.project().assignments.find(a => a.id === queued.assignmentId)!.status, 'queued')
  await f.tool('alpha', 'ask_leader', { question: '排队单会不会抢走归属？' })
  assert.equal(f.project().memberQuestions![0].assignmentId, running.assignmentId, 'ask_leader attaches to the executing assignment')
  await f.tool('alpha', 'deliver', { summary: '执行中的单已完成' })
  const assignments = f.project().assignments
  assert.equal(assignments.find(a => a.id === running.assignmentId)!.deliveredToLeader, true, 'deliver marks the executing chain')
  assert.equal(assignments.find(a => a.id === queued.assignmentId)!.deliveredToLeader, undefined, 'the queued assignment is untouched')
  assert.equal(f.boardEntry('deliver')!.assignmentId, running.assignmentId)
})

await check('only the declared deliverer may close a chain', async f => {
  const dispatched = await f.dispatch('alpha', { expectedDelivererMemberId: 'beta' })
  const artifactsBefore = f.project().artifacts.length
  const file = join(f.workspace, 'rejected.md'); writeFileSync(file, '# Rejected delivery')
  let rejection: any
  try {
    await f.tool('alpha', 'deliver', { summary: '我提前交付', result: '提前的结果正文', artifactRefs: [file] })
    assert.fail('the undeclared member must not deliver')
  } catch (error) { rejection = error }
  assert.equal(rejection.message, 'unexpected_deliverer', 'the tool code stays the stable error message')
  assert.equal(rejection.details.expectedDelivererMemberId, 'beta')
  assert.equal(rejection.details.expectedDelivererName, '代码审查员', 'the rejection names the declared deliverer')
  assert.equal(rejection.details.actualMemberId, 'alpha')
  assert.equal(rejection.details.rootAssignmentId, dispatched.assignmentId, 'the rejection points at the chain root')
  assert.match(rejection.details.hint, /dispatch/, 'the hint tells the member how to hand the chain over')

  const assignment = f.project().assignments.find(a => a.id === dispatched.assignmentId)!
  assert.equal(assignment.deliveredToLeader, undefined, 'a rejected delivery never marks the chain')
  assert.equal(f.project().artifacts.length, artifactsBefore, 'a rejected delivery never registers artifacts')
  assert.ok(!f.board().entries.some(entry => entry.kind === 'deliver'), 'a rejected delivery never records a deliver entry')
  assert.equal(f.boardEntry('dispatch')!.assignmentId, dispatched.assignmentId)

  // The refusal is still observable: the panel keeps why, what and the result.
  const rejectedEntry = f.boardEntry('deliver_rejected')!
  assert.ok(rejectedEntry, 'the rejection leaves a board trace')
  assert.equal(rejection.details.boardEntryId, rejectedEntry.id, 'the error points at its board entry')
  assert.equal(rejectedEntry.category, 'communication')
  assert.equal(rejectedEntry.status, 'rejected')
  assert.equal(rejectedEntry.fromMemberId, 'alpha')
  assert.equal(rejectedEntry.toMemberId, 'leader')
  assert.equal(rejectedEntry.assignmentId, dispatched.assignmentId)
  assert.match(rejectedEntry.title, /^需由「代码审查员」交付：我提前交付$/)
  const rejectedDetail = f.service.getBoardDetail(f.project().id, rejectedEntry.id)
  assert.match(rejectedDetail.error || '', /本链路已指定由「代码审查员」（beta）交付，当前成员「代码执行员」无权直接交付/)
  assert.equal(rejectedDetail.summary, '我提前交付')
  assert.equal(rejectedDetail.finalMessage, '提前的结果正文')

  // A rejected delivery must not swallow the all-idle fallback: the Leader is
  // still woken and its incremental index carries the rejection.
  await f.finish('alpha', '提前结束，未交付')
  assert.equal(f.boardEntry('all_idle_wakeup')?.toMemberId, 'leader', 'a rejected delivery still ends in the all-idle wakeup')
  const envelope = JSON.parse(f.lastLeaderPrompt().split('\n')[1])
  assert.ok(envelope.board.some((entry: any) => entry.kind === 'deliver_rejected'), 'the Leader index carries the rejection')
})

await check('declared deliverer closes the chain downstream and resumeOf controls lock inheritance', async f => {
  await assert.rejects(f.dispatch('alpha', { expectedDelivererMemberId: '' }), /invalid_expected_deliverer_member_id/, 'an empty string must be rejected instead of acting as omitted')

  // First-hop is refused, hands off to the declared deliverer, and downstream delivery closes the whole chain.
  const firstHop = await f.dispatch('alpha', { expectedDelivererMemberId: 'beta' })
  await assert.rejects(f.tool('alpha', 'deliver', { summary: '首棒越权交付' }), /unexpected_deliverer/)
  const peer = await f.tool('alpha', 'dispatch', { memberId: 'beta', title: '下游交付', prompt: '完成并交付' })
  await f.finish('alpha', '已转交 beta')
  await flush()
  const delivered = await f.tool('beta', 'deliver', { summary: '下游完成交付', result: '最终审查结论' })
  assert.equal(delivered.delivered, true)
  const assignments = f.project().assignments
  assert.equal(assignments.find(a => a.id === firstHop.assignmentId)!.deliveredToLeader, true, 'downstream deliver marks the root assignment delivered')
  assert.equal(assignments.find(a => a.id === peer.assignmentId)!.deliveredToLeader, true, 'downstream deliver marks the peer assignment delivered')
  assert.equal(f.boardEntry('deliver')?.fromMemberId, 'beta')
  await f.finish('beta', '最终审查结论')
  await flush()

  // resumeOf inherits an existing lock when omitted and overrides it when specified.
  const locked = await f.dispatch('alpha', { expectedDelivererMemberId: 'alpha' })
  await f.finish('alpha', '第一轮结束')
  await f.tool('leader', 'dispatch', { memberId: 'alpha', title: '续做继承原锁', prompt: '继续', resumeOf: locked.assignmentId })
  await flush()
  assert.equal(f.project().assignments.find(a => a.id === locked.assignmentId)!.expectedDelivererMemberId, 'alpha', 'resumeOf inherits the existing lock when omitted')
  await f.finish('alpha', '第二轮结束')
  await f.tool('leader', 'dispatch', { memberId: 'alpha', title: '续做改锁下游', prompt: '转给 beta 交付', resumeOf: locked.assignmentId, expectedDelivererMemberId: 'beta' })
  await flush()
  assert.equal(f.project().assignments.find(a => a.id === locked.assignmentId)!.expectedDelivererMemberId, 'beta', 'explicit expectedDelivererMemberId overrides the inherited lock')
  const handoff = await f.tool('alpha', 'dispatch', { memberId: 'beta', title: '改锁后接棒', prompt: '交付给我' })
  await f.finish('alpha', '已转交')
  await flush()
  const unlocked = await f.tool('beta', 'deliver', { summary: '改锁后成功交付' })
  assert.equal(unlocked.delivered, true)
  assert.equal(f.project().assignments.find(a => a.id === locked.assignmentId)!.deliveredToLeader, true)
  assert.equal(f.project().assignments.find(a => a.id === handoff.assignmentId)!.deliveredToLeader, true)
})

console.log('team peer communication: ' + passed + ' scenarios passed')
