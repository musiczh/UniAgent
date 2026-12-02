import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, symlinkSync, renameSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { TeamService, defaultTeamProjectName } from '../src/main/teamService'
import { TeamStore } from '../src/main/teamStore'
import { DeepSeekEventStore } from '../src/main/deepseekEventStore'
import { ProjectStore } from '../src/main/projectStore'
import { Orchestrator } from '../src/main/orchestrator'
import { AppServerRunner } from '../src/main/appServerAdapter'
import { configureAssistantContextRuntime } from '../src/main/assistant/context'
import { configureProjectMemoryRuntime } from '../src/main/projectMemoryRuntime'
import { TurnRunner } from '../src/main/adapter'
import { GrokACPRunner } from '../src/main/grokACPRunner'
import { KimiWebRunner } from '../src/main/kimiWebRunner'
import { DeepSeekHostRunner } from '../src/main/deepseekHostRunner'
import { QoderRunner } from '../src/main/qoderRunner'
import { ZCodeRunner } from '../src/main/zcode/runner'
import { ACPConnection, ACPRemoteError } from '../src/main/acp/acpConnection'
import { AppServerRpcClient } from '../src/main/appServerTransport'
import { TaskLifecycleService } from '../src/main/taskLifecycleService'
import { TaskLifecycleStore } from '../src/main/taskLifecycleStore'
import { taskTurnRevision } from '../src/shared/taskLifecycle'
import { buildCommand } from '../src/main/adapter'
import { SessionStore } from '../src/main/sessionStore'
import { TEAM_EXECUTION, teamRuntime } from '../src/main/teamRuntime'
import { prepareRequirementTurn } from '../src/main/requirementRuntime'
import { DEFAULT_TEAM_LIMITS, DEFAULT_TEAM_RULES } from '../src/shared/teamTypes'
import { splitFeishuContext } from '../src/shared/feishuContext'
import { LEADER_TEAM_TOOLS, MEMBER_TEAM_TOOLS, TEAM_TOOLS } from '../src/shared/teamTools'
import type { AgentDef, UAEvent } from '../src/shared/types'
import { ANTIGRAVITY_PERMISSION_MODES } from '../src/shared/antigravity'

// The real stores, orchestrator event log, ACLs and scheduler run here. Only the
// external Agent transport is replaced so races and failures are deterministic.
const agent: AgentDef = { id: 'codex', name: 'Codex', bin: 'codex', adapter: 'codex', icon: '', builtin: true, installed: true, models: [], capabilities: { modelSelect: true, reasoningEffort: true, streaming: true, steer: true, permissionModes: [{ id: 'read-only', label: 'Read only' }, { id: 'full-access', label: 'Full access' }] } }
const antigravity: AgentDef = { id: 'antigravity', name: 'Antigravity', bin: 'agy', adapter: 'antigravity', installed: true, models: [], capabilities: { protocol: 'acp', startupSystemPrompt: true, steer: true, permissionModes: ANTIGRAVITY_PERMISSION_MODES } }
const deepseek: AgentDef = { id: 'deepseek', name: 'DeepSeek Harness', bin: 'dsh', adapter: 'deepseek', icon: '', installed: true, models: [], capabilities: { protocol: 'web', modelSelect: true, reasoningEffort: true, steer: false, permissionModes: [{ id: 'full-access', label: 'Full access' }, { id: 'read-only', label: 'Read only' }] } }
type MemberAgents = Partial<Record<'leader' | 'alpha' | 'beta', AgentDef>>
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(r => setImmediate(r)) }
const waitFor = async (predicate: () => boolean, label: string, attempts = 200) => {
  for (let i = 0; i < attempts; i++) { if (predicate()) return; await flush() }
  assert.ok(predicate(), label)
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
async function fixture(memberAgents: MemberAgents = {}, extraAgents: AgentDef[] = []) {
  const root = mkdtempSync(join(tmpdir(), 'team-contract-'))
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const spaces = new ProjectStore(root)
  const space = spaces.create({ name: 'Test', primaryDirectory: workspace, additionalDirectories: [] })
  const agents = [agent, ...Object.values(memberAgents), ...extraAgents]
  const orchestrator = new Orchestrator(id => agents.find(candidate => candidate.id === id), new SessionStore(join(root, 'sessions.json')), join(root, 'artifacts'), join(root, 'logs'), (cfg, validate) => spaces.resolveSessionConfig(cfg, validate))
  const starts: string[] = [], steers: string[] = [], answers: string[] = [], answerPayloads: unknown[] = [], sentPermissions: Array<string | undefined> = []
  const record = (sid: string, event: Omit<UAEvent, 'sessionId' | 'seq' | 'ts'>) => (orchestrator as any).record(sid, event)
  const status = (sid: string, value: string) => (orchestrator as any).setStatus(orchestrator.getSessionById(sid), value)
  orchestrator.sendTeamMessage = async (...args: any[]) => {
    const [sid, prompt, attachments, , permissionMode] = args
    assert.ok(!['running', 'awaiting-approval'].includes(orchestrator.getSessionById(sid)!.status), 'never start concurrent turns in one session')
    starts.push(sid); sentPermissions.push(permissionMode); status(sid, 'running'); record(sid, { type: 'user_message', payload: { text: prompt, attachments } }); record(sid, { type: 'turn_started', payload: { turnId: 'turn-' + starts.length } })
  }
  orchestrator.sendMessage = async (sid, prompt, attachments) => {
    if (!teamRuntime(sid)?.leader) return Orchestrator.prototype.sendMessage.call(orchestrator, sid, prompt, attachments)
    teamRuntime(sid)?.beforeUserTurn?.()
    if (orchestrator.getSessionById(sid)?.status === 'running') {
      record(sid, { type: 'user_message', payload: { text: prompt, attachments } }); return
    }
    await orchestrator.sendTeamMessage(sid, prompt, attachments)
  }
  orchestrator.steerTeamMessage = async (sid, prompt) => { assert.equal(orchestrator.getSessionById(sid)!.status, 'running'); steers.push(prompt) }
  orchestrator.respondToRequest = (sid, rid, answer) => { answers.push(sid + ':' + rid); answerPayloads.push(answer); record(sid, { type: 'approval_request', state: 'success', payload: { requestId: rid } }); status(sid, 'running'); return { handled: true, hasPendingRequests: false } }
  orchestrator.interrupt = sid => { status(sid, 'idle') }
  const store = new TeamStore(root)
  const service = new TeamService(orchestrator, spaces, () => agents, store)
  const notices: string[] = []; service.on('errorNotice', text => notices.push(text))
  const input = { name: 'Team', description: '', rules: DEFAULT_TEAM_RULES, leaderMemberId: 'leader', members: (['leader', 'alpha', 'beta'] as const).map(id => {
    const selected = memberAgents[id] || agent
    return { id, role: { id: 'role_' + id, name: id, agentId: selected.id, permissionMode: selected.capabilities.permissionModes[0].id } }
  }), limits: { ...DEFAULT_TEAM_LIMITS }, status: 'active' as const }
  const team = service.saveTeam(input)
  const p = await service.create({ teamId: team.id, spaceId: space.id, prompt: 'Analyse' }); await flush()
  const project = () => store.project(p.id)
  const sid = (member: string) => p.memberSessions[member]
  const tool = (member: string, action: string, args: any = {}) => service.handleTool(teamRuntime(sid(member))!.token, 'uniagent_team', { action, ...args }) as Promise<any>
  const dispatch = async (member = 'alpha', extra: Record<string, unknown> = {}) => { const result = await tool('leader', 'dispatch', { requestId: 'req-' + project().assignments.length + '-' + Math.random().toString(36).slice(2, 6), memberId: member, title: 'Work ' + member, prompt: 'Analyse', ...extra }); await flush(); (service as any).tick(); await flush(); return result }
  const finish = async (member: string, text = 'Result', state: UAEvent['state'] = 'success') => {
    // The scheduler coalesces drains; give a queued attempt a bounded chance to start.
    for (let i = 0; i < 50 && project().assignments.some(a => a.memberId === member && a.status === 'queued' && !a.endedAt); i++) {
      (service as any).tick(); await flush()
    }
    const a = project().assignments.findLast(a => a.memberId === member && !a.endedAt)
    record(sid(member), { type: 'agent_message', state: 'success', payload: { text, phase: 'final' } })
    record(sid(member), { type: 'turn_completed', state, payload: { turnId: a?.turnId } }); status(sid(member), 'idle'); await flush()
  }
  return { root, workspace, spaces, space, orchestrator, store, service, input, team, project, sid, tool, dispatch, finish, starts, steers, answers, answerPayloads, notices, sentPermissions, record, status, close: () => {
    service.close()
    // close() flushes metrics/board stores asynchronously; retry so a late
    // atomic write can never turn a green run into a spurious ENOTEMPTY.
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 })
  } }
}
let passed = 0
/** A pending Leader inbox event, the way a member result reaches delivery. */
function pendingInbox(f: Awaited<ReturnType<typeof fixture>>, kind: 'recovery' | 'wakeup' | 'result', summary: string): void {
  f.store.change(f.project().id, p => {
    p.inboxSeq += 1
    p.inbox.push({ eventId: `event-${kind}-${p.inboxSeq}`, seq: p.inboxSeq, runId: p.runId, kind, summary, state: 'pending' })
  })
}
async function check(name: string, run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>, memberAgents?: MemberAgents, extraAgents?: AgentDef[]) {
  if (process.env.UNIAGENT_TEAM_TEST_FILTER && !new RegExp(process.env.UNIAGENT_TEAM_TEST_FILTER).test(name)) return
  const f = await fixture(memberAgents, extraAgents)
  try { await run(f); passed++; console.log('PASS ' + name) } finally { f.close() }
}

await check('Antigravity Leader saves, dispatches and resumes after member delivery', async f => {
  assert.equal(f.service.catalog().unavailableReasons[f.team.id], undefined)
  assert.equal(f.orchestrator.getSessionById(f.sid('leader'))!.config.agentId, 'antigravity')
  assert.match(teamRuntime(f.sid('leader'))!.instructions, /uniagent_team/)
  assert.doesNotMatch(teamRuntime(f.sid('leader'))!.instructions, /创建子 Agent|send_team_message|answer_member_question|update_team_project|review_team_task/)
  const assignment = await f.dispatch()
  await f.finish('leader')
  const starts = f.starts.filter(sid => sid === f.sid('leader')).length
  await f.finish('alpha', 'Codex member delivery')
  assert.ok(f.starts.filter(sid => sid === f.sid('leader')).length > starts, 'member results continue the fixed Antigravity Leader Session')
  assert.equal(f.project().assignments.find(a => a.id === assignment.assignmentId)!.result, 'Codex member delivery')
}, { leader: antigravity })

await check('member instructions stay scoped and allow native subagents', async f => {
  const instructions = teamRuntime(f.sid('alpha'))!.instructions
  assert.match(instructions, /只执行 Leader 当前派单/)
  assert.doesNotMatch(instructions, /send_team_message|answer_member_question|update_team_project|review_team_task|不创建子 Agent|不创建原生子 Agent/)
  assert.match(instructions, /subagent/)
})

await check('steer reaches every steer-capable member including Antigravity, with no delivery ledger', async f => {
  const assignment = await f.dispatch()
  const context = await f.tool('leader', 'context')
  assert.equal(context.members.find((member: any) => member.memberId === 'alpha').directMessageSupported, true)
  assert.equal(context.members.find((member: any) => member.memberId === 'leader').directMessageSupported, false)
  const sent = await f.tool('leader', 'steer', { memberId: 'alpha', message: 'New constraint' })
  assert.deepEqual(sent, { sent: true, memberId: 'alpha' })
  assert.equal(f.steers.length, 1)
  assert.match(f.steers[0], /^\[Leader 补充\]\nNew constraint$/)
  assert.equal(f.project().assignments.length, 1, 'steering never creates a new assignment')
  assert.equal(f.project().communications?.length || 0, 0, 'steering no longer persists a communication ledger')
  await assert.rejects(f.tool('leader', 'steer', { memberId: 'alpha' }), /invalid_message/)
  await assert.rejects(f.tool('leader', 'steer', { memberId: 'leader', message: 'hi' }), /member_unavailable/)
  await assert.rejects(f.tool('leader', 'steer', { memberId: 'missing', message: 'hi' }), /member_unavailable/)
  f.status(f.sid('alpha'), 'awaiting-approval')
  await assert.rejects(f.tool('leader', 'steer', { memberId: 'alpha', message: 'hi' }), /member_awaiting_response/)
  f.status(f.sid('alpha'), 'idle')
  await assert.rejects(f.tool('leader', 'steer', { memberId: 'alpha', message: 'hi' }), /team_turn_not_running/)
  assert.equal(f.project().assignments[0].id, assignment.assignmentId)
}, { alpha: antigravity })

await check('Antigravity team requires system instructions and preserves role restrictions', async f => {
  const input = structuredClone(f.input)
  input.members[0].role.agentId = 'antigravity'
  input.members[0].role.permissionMode = 'ask'
  const supported = antigravity.capabilities.startupSystemPrompt
  antigravity.capabilities.startupSystemPrompt = false
  try { assert.throws(() => f.service.saveTeam(input), /Antigravity 当前版本不支持启动系统指令/) }
  finally { antigravity.capabilities.startupSystemPrompt = supported }
  const stripped = f.service.saveTeam({ ...input, members: input.members.map(member => member.id === 'leader' ? { ...member, role: { ...member.role, skills: [] } } : member) })
  assert.equal(f.store.team(stripped.id).members.find(member => member.id === 'leader')!.role.skills, undefined, 'team seats drop role Skill restrictions')
}, { alpha: antigravity })

await check('team seats keep role descriptions and drop Skills/tool restrictions', async f => {
  const input = structuredClone(f.input)
  input.name = 'Described team'
  input.members = input.members.map(member => member.id === 'alpha' ? { ...member, role: {
    id: 'role_described', name: 'alpha', agentId: 'codex', permissionMode: 'full-access',
    instructions: '负责综合与最终交付', skills: [], toolPolicy: { mode: 'allow-only', tools: ['read_file'] }
  } } : member)
  const team = f.service.saveTeam(input)
  const saved = f.store.team(team.id).members.find(member => member.id === 'alpha')!.role
  assert.equal(saved.instructions, '负责综合与最终交付')
  assert.equal(saved.skills, undefined, 'team seats do not carry role Skill restrictions')
  assert.equal(saved.toolPolicy, undefined, 'team seats do not carry role tool restrictions')
  assert.equal(f.service.catalog().unavailableReasons[team.id], undefined)
  const p = await f.service.create({ teamId: team.id, spaceId: f.space.id, prompt: 'Described team' }); await flush()
  const member = p.memberSessions.alpha
  assert.match(teamRuntime(member)!.instructions, /uniagent_team/)
  const assignment = await f.service.handleTool(teamRuntime(p.memberSessions.leader)!.token, 'uniagent_team', {
    action: 'dispatch', requestId: 'described-dispatch', memberId: 'alpha', title: 'Work', prompt: 'Analyse'
  }) as any
  await flush()
  assert.equal(f.store.project(p.id).assignments.find(a => a.id === assignment.assignmentId)!.status, 'running')
})

await check('non-steer agents cannot join an active team and old drafts stay editable', async f => {
  const input = structuredClone(f.input)
  input.name = 'Legacy team'
  input.members = input.members.map(member => member.id === 'alpha' ? { ...member, role: { ...member.role, agentId: 'deepseek' } } : member)
  assert.throws(() => f.service.saveTeam(input), /alpha: 当前 Agent 不支持运行中补充（steer），暂不可加入团队/)
  // The same legacy draft still saves, so the user can open and repair the team.
  const draft = f.service.saveTeam({ ...input, status: 'draft' })
  assert.equal(f.store.team(draft.id).members.find(member => member.id === 'alpha')!.role.agentId, 'deepseek')
  assert.match(f.service.catalog().unavailableReasons[draft.id] || '', /alpha/)
  const context = await f.tool('leader', 'context')
  assert.equal(context.members.find((member: any) => member.memberId === 'alpha').directMessageSupported, true)
}, {}, [deepseek])

await check('create hook observes fixed member Sessions before the team starts', async f => {
  let observed: ReturnType<typeof f.project> | undefined
  let leaderStatus: string | undefined
  const project = await f.service.create({ teamId: f.team.id, spaceId: f.space.id, prompt: 'Hooked team' }, created => {
    observed = created
    const leaderId = created.memberSessions[created.team.leaderMemberId]
    leaderStatus = f.orchestrator.getSessionById(leaderId)?.status
  })
  assert.ok(observed, 'the hook runs once after fixed member Sessions exist')
  assert.equal(observed!.status, 'initializing', 'the hook runs before ready/running state is emitted')
  assert.equal(leaderStatus, 'draft', 'the Leader Session exists but has not started')
  assert.equal(f.store.project(project.id).status, 'running')
})

await check('team Leader identity, title ownership and legacy recovery stay aligned', async f => {
  const projectId = f.project().id
  const leaderId = f.sid('leader')
  const memberId = f.sid('alpha')
  const leader = f.orchestrator.getSessionById(leaderId)!
  const member = f.orchestrator.getSessionById(memberId)!
  assert.equal(leader.teamBinding?.isLeader, true)
  assert.equal(leader.titleLocked, undefined, 'new team Leaders participate in task naming')
  assert.equal(member.teamBinding?.isLeader, undefined)
  assert.equal(member.titleLocked, true, 'member sub-sessions remain title-locked')

  const revision = f.project().revision
  const longTitle = '长标题'.repeat(80)
  f.service.syncTaskTitle(projectId, '  ' + longTitle + '  ')
  assert.equal(f.project().name, [...longTitle].slice(0, 100).join(''), 'task title projection is trimmed and limited to 100 characters')
  assert.equal(f.project().revision, revision, 'title synchronization never bumps the project revision')
  f.service.rename(projectId, '手动团队标题')
  assert.equal(f.project().name, '手动团队标题')
  assert.equal(leader.title, '手动团队标题')
  assert.equal(leader.titleLocked, true)

  f.store.saveProject({ ...f.project(), name: defaultTeamProjectName(f.project().goal) }, false)
  delete leader.taskMetadata
  leader.titleLocked = true
  await f.service.recover()
  assert.equal(leader.titleLocked, false, 'an unchanged legacy Leader name unlocks task title recovery')

  f.store.saveProject({ ...f.project(), name: '用户自定义旧标题' }, false)
  delete leader.taskMetadata
  leader.titleLocked = false
  await f.service.recover()
  assert.equal(leader.title, '用户自定义旧标题')
  assert.equal(leader.titleLocked, true, 'a manually named legacy Leader stays preserved')
  assert.equal(member.titleLocked, true)

  f.store.saveProject({ ...f.project(), name: '待同步旧名称' }, false)
  leader.taskMetadata = {
    formatVersion: 1, taskId: leaderId, version: 2, configVersion: 0, title: '生成后的团队任务标题', description: '描述',
    source: 'generated', generationState: 'ready', contextGeneration: 1, clarificationCount: 0, attempts: 1
  }
  await f.service.recover()
  assert.equal(f.project().name, '生成后的团队任务标题', 'recovery copies an existing task title into the project name')
  assert.equal(f.project().revision > revision, true)

  leader.teamBinding = { teamProjectId: projectId, memberId: 'leader' }
  member.teamBinding = { teamProjectId: projectId, memberId: 'alpha', isLeader: true }
  const sessionFile = join(f.root, 'sessions.json')
  const sessionStore = new SessionStore(sessionFile)
  sessionStore.saveOrThrow(f.orchestrator.managedSessions())
  const legacySessionFile = readFileSync(sessionFile, 'utf8')
  const updates: string[] = []
  const onSessionUpdated = ({ session }: { session: { id: string } }) => { updates.push(session.id) }
  f.orchestrator.on('sessionUpdated', onSessionUpdated)
  await f.service.recover()
  f.orchestrator.off('sessionUpdated', onSessionUpdated)
  assert.equal(leader.teamBinding?.isLeader, true)
  assert.equal(member.teamBinding?.isLeader, undefined, 'recovery clears stale member Leader flags')
  assert.equal(readFileSync(sessionFile, 'utf8') === legacySessionFile, true, 'deriving team identities at startup must not rewrite the full session index')
  assert.deepEqual(updates, [], 'startup identity repair must not publish per-session updates')
  sessionStore.saveOrThrow(f.orchestrator.managedSessions())
  assert.equal(sessionStore.load().find(row => row.id === leaderId)?.teamBinding?.isLeader, true)

  for (const sessionId of Object.values(f.project().memberSessions)) f.status(sessionId, 'idle')
  const preview = f.orchestrator.previewTeamDeletion.bind(f.orchestrator)
  let previewTitle = ''
  f.orchestrator.previewTeamDeletion = async (_id, title) => { previewTitle = title; return { confirmationId: 'preview', title, team: true, worktrees: [] } }
  try { await f.service.previewDeleteProject(projectId) } finally { f.orchestrator.previewTeamDeletion = preview }
  assert.equal(previewTitle, '生成后的团队任务标题', 'the delete preview uses the latest task display title')
})

await check('team creation defaults to local and honors an enabled worktree preference', async f => {
  const choices: boolean[] = []
  ;(f.service as any).worktrees.defaultSelection = async (_space: unknown, _selection: unknown, enabled: boolean) => { choices.push(enabled); return undefined }
  await f.service.create({ teamId: f.team.id, spaceId: f.space.id, prompt: 'Default local' })
  f.service.configureDefaultWorktree(() => true)
  await f.service.create({ teamId: f.team.id, spaceId: f.space.id, prompt: 'Enabled worktree' })
  assert.deepEqual(choices, [false, true])
})

await check('orphaned team projects can recover, archive and delete', async f => {
  await f.dispatch('alpha')
  for (const sessionId of Object.values(f.project().memberSessions)) (f.orchestrator as any).removeSessionOwner(sessionId)
  await f.service.recover()
  assert.equal(f.project().status, 'interrupted')
  assert.equal(f.project().assignments[0].status, 'interrupted')
  await f.service.archive(f.project().id)
  assert.ok(f.project().archivedAt)
  await f.service.deleteProject(f.project().id)
  assert.throws(() => f.project(), /team_project_not_found/)
})

await check('team archive waits for the shared check, rejects transitional statuses and publishes session updates', async f => {
  await f.service.stop(f.project().id)
  for (const status of ['initializing', 'running', 'stopping'] as const) {
    f.store.saveProject({ ...f.project(), status })
    await assert.rejects(f.service.archive(f.project().id), /team_still_running/)
  }
  f.store.saveProject({ ...f.project(), status: 'interrupted' })
  let release!: () => void
  f.service.configureArchiveCheck(async session => {
    assert.equal(session.id, f.sid('leader'))
    await new Promise<void>(resolve => { release = resolve })
    return { assertCurrent: () => {} }
  })
  const updated: Array<{ id: string; archived?: boolean }> = []
  f.orchestrator.on('sessionUpdated', ({ session }) => updated.push({ id: session.id, archived: session.archived }))
  const archive = f.service.archive(f.project().id)
  await flush(); assert.equal(f.project().archivedAt, undefined)
  f.status(f.sid('leader'), 'running'); release()
  await assert.rejects(archive, /team_still_running/)
  assert.equal(f.project().archivedAt, undefined)
  f.status(f.sid('leader'), 'idle')
  const next = f.service.archive(f.project().id); await flush(); release(); await next
  assert.ok(f.project().archivedAt)
  assert.equal(updated.filter(item => item.archived === true).length, 3, 'archiving a team emits sessionUpdated for all member sessions')
  await f.service.archive(f.project().id, false)
  assert.equal(f.project().archivedAt, undefined)
  assert.equal(updated.filter(item => item.archived === false).length, 3, 'unarchiving a team emits sessionUpdated for all member sessions')
})

await check('archive merge messages keep the original team Leader and input identity', async f => {
  const calls: any[][] = []
  f.orchestrator.sendMessage = async (...args: any[]) => { calls.push(args) }
  await f.service.send(f.project().id, '合并归档前的改动', undefined, 'archive-input')
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], f.sid('leader'))
  assert.deepEqual(calls[0][5], { routedInputId: 'archive-input' })
  assert.equal(calls[0][4], false)
})

await check('recovery writes session metadata only when team state differs', async f => {
  f.service.rename(f.project().id, f.project().name)
  const store = (f.orchestrator as unknown as { store: SessionStore }).store
  const save = store.save.bind(store)
  let writes = 0
  store.save = sessions => { writes++; save(sessions) }
  await f.service.recover()
  assert.equal(writes, 0, 'unchanged team recovery must not rewrite the full session list')
  const member = f.orchestrator.getSessionById(f.sid('alpha'))!
  member.archived = true
  await f.service.recover()
  assert.equal(member.archived, false, 'recovery still reconciles a stale archive flag')
  assert.equal(writes, 1, 'only the changed member requires a session write')
})

await check('failed member cleanup keeps the team project for retry', async f => {
  f.service.stop(f.project().id); (f.service as any).tick(); await flush()
  const original = f.orchestrator.deleteTeamSessions.bind(f.orchestrator)
  f.orchestrator.deleteTeamSessions = async () => { throw new Error('worktree cleanup failed') }
  await assert.rejects(f.service.deleteProject(f.project().id), /worktree cleanup failed/)
  assert.ok(f.project(), 'the team record is not removed before member cleanup succeeds')
  f.orchestrator.deleteTeamSessions = original
  await f.service.deleteProject(f.project().id)
  assert.throws(() => f.project(), /team_project_not_found/)
})

await check('recovery yields during disk writes and publishes one complete catalog', async f => {
  const save = f.store.saveRecoveredProject.bind(f.store)
  let release!: () => void
  const disk = new Promise<void>(resolve => { release = resolve })
  let writes = 0, notifications = 0
  f.store.saveRecoveredProject = async project => { writes++; await disk; return save(project) }
  f.store.saveProject = () => { throw new Error('recovery must not write synchronously') }
  f.service.on('changed', () => { notifications++ })
  const starts = f.starts.length
  const recovery = f.service.recover()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(writes, 1)
  assert.equal(notifications, 0, 'no partial catalogs are published while recovery is pending')
  ;(f.service as any).tick()
  await flush()
  assert.equal(f.starts.length, starts, 'recovery must not dispatch persisted work while yielding')
  release()
  await recovery
  assert.equal(writes, 1, 'each recovered project is persisted only once')
  assert.equal(notifications, 1, 'one complete catalog replaces per-project notifications')
  assert.equal(new TeamStore(f.root).project(f.project().id).status, 'interrupted')
})

await check('invalid teams, frozen snapshots, project isolation and persistent dedicated roles', async f => {
  for (const patch of [{ leaderMemberId: '' }, { members: f.input.members.slice(0, 1) }, { members: [f.input.members[0], f.input.members[0]] }]) assert.throws(() => f.service.saveTeam({ ...f.input, ...patch }))
  f.service.saveTeam({ ...f.input, id: f.team.id, revision: f.team.revision, name: 'Changed template' })
  assert.equal(f.project().team.name, 'Team')
  const attachment = {kind:'file' as const,path:join(f.workspace,'facts.txt'),name:'facts.txt'}
  await f.service.send(f.project().id, 'Attached context', [attachment]); await flush()
  assert.deepEqual((await f.orchestrator.getEvents(f.sid('leader'))).findLast(e => e.type === 'user_message')?.payload.attachments, [attachment])
  const other = await f.service.create({ teamId: f.team.id, spaceId: f.space.id, prompt: 'Other' }); await flush()
  assert.notEqual(other.memberSessions.alpha, f.sid('alpha'))
  assert.equal(new TeamStore(f.root).project(f.project().id).team.members.length, 3)
  assert.throws(() => readFileSync(join(f.root, 'roles.json')), /ENOENT/)
})

await check('the team MCP surface is one tool with role-split actions', async f => {
  assert.deepEqual(TEAM_TOOLS.map(tool => tool.name), ['uniagent_team'])
  assert.equal(TEAM_TOOLS, LEADER_TEAM_TOOLS, 'the compatibility export is the Leader surface')
  assert.deepEqual(MEMBER_TEAM_TOOLS.map(tool => tool.name), ['uniagent_team'])
  const leaderSchema = LEADER_TEAM_TOOLS[0].inputSchema as any
  assert.deepEqual(leaderSchema.required, ['action'])
  assert.deepEqual(leaderSchema.properties.action.enum, ['context', 'board', 'dispatch', 'steer', 'cancel', 'complete'])
  assert.deepEqual(Object.keys(leaderSchema.properties).sort(), ['action', 'artifactId', 'artifactRefs', 'assignmentId', 'cursor', 'deliveryToken', 'entryId', 'expectedDelivererMemberId', 'expectedOutput', 'limit', 'memberId', 'message', 'offset', 'prompt', 'questionId', 'reason', 'requestId', 'resumeOf', 'sections', 'summary', 'title'].sort())
  // The optional lock defaults to an unrestricted chain; its description must say
  // so, otherwise a Leader pins the first-hop member and deadlocks the chain.
  const delivererSchema = leaderSchema.properties.expectedDelivererMemberId
  assert.equal(delivererSchema.type, 'string')
  assert.match(delivererSchema.description, /省略该字段（不要传空字符串）/, 'the schema documents omitting the field and warns against empty strings')
  assert.match(delivererSchema.description, /整条互派链路/, 'the schema scopes the lock to the whole relay chain')
  assert.match(delivererSchema.description, /不要填首棒成员/, 'the schema warns against pinning the first-hop member')
  assert.match(delivererSchema.description, /resumeOf 续做时省略会沿用原值/, 'the schema documents lock inheritance across resumeOf')
  const memberSchema = MEMBER_TEAM_TOOLS[0].inputSchema as any
  assert.deepEqual(memberSchema.required, ['action'])
  assert.deepEqual(memberSchema.properties.action.enum, ['dispatch', 'ask_leader', 'deliver'])
  assert.deepEqual(Object.keys(memberSchema.properties).sort(), ['action', 'artifactRefs', 'context', 'expectedOutput', 'memberId', 'prompt', 'question', 'requestId', 'result', 'summary', 'title'].sort())
  await assert.rejects(f.service.handleTool('bad', 'uniagent_team', { action: 'context' }), /not_team_session/)
  await assert.rejects(f.tool('alpha', 'context'), /invalid_team_action/, 'members cannot read the Leader context')
  await assert.rejects(f.tool('alpha', 'complete', { summary: 'x' }), /invalid_team_action/)
  await assert.rejects(f.service.handleTool(teamRuntime(f.sid('leader'))!.token, 'get_team_context', {}), /unknown_team_tool/)
  await assert.rejects(f.tool('leader', 'unknown'), /invalid_team_action/)
  await assert.rejects(f.tool('leader', 'ask_leader', { question: 'x' }), /unexpected_team_field/, 'Leader actions never accept member-only fields')
  await assert.rejects(f.tool('alpha', 'dispatch', { memberId: 'beta', title: 'x', prompt: 'y' }), /team_turn_not_running/, 'member peer dispatch requires an active member turn')
  await assert.rejects(f.tool('alpha', 'deliver', { summary: 'done' }), /team_turn_not_running/)
  await assert.rejects(f.tool('leader', 'context', { sections: ['interactions'] }), /invalid_sections/)
  await assert.rejects(f.tool('leader', 'context', { members: true }), /unexpected_team_field/)
  const context = await f.tool('leader', 'context')
  assert.deepEqual(Object.keys(context).sort(), ['artifacts', 'assignments', 'goal', 'inbox', 'memberId', 'members', 'name', 'nextCursor', 'phase', 'projectId', 'revision', 'runId', 'sharedContext', 'status', 'summary'].sort())
})

await check('dispatch idempotency, member ACL, auto delivery and real terminal', async f => {
  const first = await f.dispatch('alpha')
  const beta = await f.tool('leader', 'dispatch', { requestId: 'req-explicit', memberId: 'beta', title: 'Work beta', prompt: 'Analyse' })
  assert.notEqual(first.assignmentId, beta.assignmentId)
  await assert.rejects(f.tool('leader', 'dispatch', { requestId: 'req-explicit', memberId: 'beta', title: 'Different', prompt: 'Analyse' }), /request_id_conflict/)
  assert.equal((await f.tool('leader', 'dispatch', { requestId: 'req-explicit', memberId: 'beta', title: 'Work beta', prompt: 'Analyse' })).assignmentId, beta.assignmentId)
  assert.equal(f.starts.filter(s => s === f.sid('alpha')).length, 1, 'idempotent dispatch never starts a second turn')
  await assert.rejects(f.orchestrator.sendMessage(f.sid('alpha'), 'Bypass'), /team_session_requires_project_route/)
  assert.equal(f.starts.filter(s => s === f.sid('alpha')).length, 1)
  await f.finish('alpha', 'Confirmed')
  assert.equal(f.project().assignments.find(a => a.id === first.assignmentId)!.status, 'succeeded')
  assert.equal(f.project().assignments.find(a => a.id === first.assignmentId)!.result, 'Confirmed')
  assert.ok(!f.steers.some(text => text.includes('Confirmed')), 'a member result no longer interrupts the Leader context')
  assert.ok(f.project().inbox.every(event => event.kind !== 'result'), 'member completion does not queue a Leader inbox wakeup')
  const memberEntry = f.service.getBoard(f.project().id).entries.find(entry => entry.kind === 'member_finished')!
  assert.equal(f.service.getBoardDetail(f.project().id, memberEntry.id).finalMessage, 'Confirmed', 'the level-2 board keeps the member final message')
  const terminal = (await f.orchestrator.getEvents(f.sid('alpha'))).findLast(e => e.type === 'turn_completed')!
  const seq = f.project().inboxSeq; f.orchestrator.emit('event', terminal); assert.equal(f.project().inboxSeq, seq)
})

await check('dispatch keeps role permissions and only prompt constrains the work', async f => {
  f.store.change(f.project().id, p => { p.team.members.find(m => m.id === 'alpha')!.role.permissionMode = 'full-access' })
  const session = f.orchestrator.getSessionById(f.sid('alpha'))!
  session.config.permissionMode = 'full-access'
  session.nativeSessionId = 'full-access-thread'
  await assert.rejects(f.dispatch('alpha', { permissionMode: 'read-only' }), /unexpected_team_field/)
  const first = await f.dispatch('alpha', { prompt: 'Only inspect files; do not edit them.' })
  for (let i = 0; i < 50 && f.project().assignments.find(a => a.id === first.assignmentId)!.status === 'queued'; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
    await flush()
  }
  assert.equal(first.permissionMode, 'full-access')
  assert.equal(f.sentPermissions.at(-1), undefined)
  assert.match((await f.orchestrator.getEvents(session.id)).findLast(e => e.type === 'user_message')!.payload.text, /Only inspect files/)
  const sendMessage = f.orchestrator.sendMessage
  let command: ReturnType<typeof buildCommand> | undefined
  agent.capabilities.streaming = false
  f.orchestrator.sendMessage = async () => { command = buildCommand(agent, session.config, 'next', session.nativeSessionId) }
  try { await Orchestrator.prototype.sendTeamMessage.call(f.orchestrator, session.id, 'next', undefined, 'next') } finally { f.orchestrator.sendMessage = sendMessage; agent.capabilities.streaming = true }
  assert.equal(session.config.permissionMode, 'full-access')
  assert.equal(session.nativeSessionId, 'full-access-thread')
  assert.ok(command?.args.includes('full-access-thread'))
  await f.dispatch('alpha')
  assert.equal(f.project().assignments.at(-1)?.permissionMode, 'full-access', 'omitting permission uses the role limit')
  await assert.rejects(f.dispatch('beta', { permissionMode: 'full-access' }), /unexpected_team_field/)
})

await check('other sessions in the same workspace do not block this team project', async f => {
  const external = (f.orchestrator as any).createSessionRecord({ agentId: 'codex', projectId: f.space.id, workdir: f.workspace, permissionMode: 'full-access' }, 'external').session
  f.status(external.id, 'running')
  await f.dispatch('alpha')
  assert.equal(f.project().assignments[0].status, 'running')
  assert.ok(f.starts.includes(f.sid('alpha')))
})

await check('queued assignments record the same-session wait reason', async f => {
  await f.dispatch('alpha')
  await f.dispatch('alpha')
  const queued = f.project().assignments.findLast(a => a.memberId === 'alpha')!
  assert.equal(queued.status, 'queued')
  assert.match(queued.summary, /等待原因：.*上一项任务/)
})

await check('only the relay guard is stored and no time or quota limit cancels work', async f => {
  assert.deepEqual(f.project().team.limits, { maxRelayRounds: 2 })
  await f.dispatch('alpha'); await f.dispatch('beta')
  f.store.change(f.project().id, p => { p.activeMs = Number.MAX_SAFE_INTEGER; for (const a of p.assignments) a.activeMs = Number.MAX_SAFE_INTEGER })
  ;(f.service as any).tick()
  assert.deepEqual(f.project().assignments.map(a => a.status), ['running', 'running'])
  assert.equal(f.project().status, 'running')
  assert.ok(f.project().assignments.every(a => a.error === undefined), 'elapsed time never marks a task as timed out')
})

await check('a stalled project does not block another team project scheduler', async f => {
  const other = await f.service.create({ teamId: f.team.id, spaceId: f.space.id, prompt: 'Other project' }); await flush()
  const originalGetEvents = f.orchestrator.getEvents.bind(f.orchestrator)
  let release!: () => void
  const stalled = new Promise<void>(resolve => { release = resolve })
  f.orchestrator.getEvents = async id => { if (id === f.sid('alpha')) await stalled; return originalGetEvents(id) }
  try {
    await f.dispatch('alpha')
    await f.service.handleTool(teamRuntime(other.memberSessions.leader)!.token, 'uniagent_team', { action: 'dispatch', requestId: 'other-1', memberId: 'alpha', title: 'Other work', prompt: 'Analyse other' })
    await flush()
    assert.equal(f.store.project(other.id).assignments[0].status, 'running')
  } finally {
    release()
    await flush()
  }
})

await check('resumeOf creates a new attempt for succeeded, failed and blocked deliveries without review', async f => {
  const a = await f.dispatch('alpha'); await f.dispatch('beta')
  await f.finish('alpha', 'First conclusion'); await f.finish('beta', 'Failure details', 'failed')
  assert.equal(f.project().assignments[0].status, 'succeeded')
  assert.equal(f.project().assignments[1].status, 'failed')
  const artifacts = [...f.project().assignments[0].artifactRefs]
  const resumed = await f.tool('leader', 'dispatch', { requestId: 'rework', resumeOf: a.assignmentId, memberId: 'alpha', title: 'Work alpha', prompt: 'Add evidence', reason: '补齐边界' })
  assert.equal(resumed.attempt, 2)
  const current = f.project().assignments[0]
  assert.equal(current.attempt, 2)
  assert.equal(current.reason, '补齐边界')
  assert.equal(current.history[0].result, 'First conclusion')
  assert.deepEqual(current.history[0].artifactRefs, artifacts, 'earlier attempt retains its artifacts')
  assert.deepEqual(current.artifactRefs, [])
  await f.finish('alpha', 'Confirmed evidence')
  assert.equal(f.project().assignments[0].status, 'succeeded')
  assert.equal(f.project().assignments[0].result, 'Confirmed evidence')
  const third = await f.tool('leader', 'dispatch', { requestId: 'rework-again', resumeOf: a.assignmentId, memberId: 'alpha', title: 'Work alpha', prompt: 'More evidence', reason: '再次返工' })
  assert.equal(third.attempt, 3, 'a succeeded attempt can always be resumed for rework')
  await assert.rejects(f.tool('leader', 'dispatch', { requestId: 'while-running', resumeOf: a.assignmentId, memberId: 'alpha', title: 'Work alpha', prompt: 'More' }), /assignment_not_resumable/)
})

await check('completion needs no revision or watermark and clears the delivered inbox', async f => {
  const a = await f.dispatch(); await f.finish('alpha', 'Delivered')
  f.status(f.sid('leader'), 'running')
  assert.equal(f.project().inbox.filter(e => e.state !== 'consumed').length, 0, 'delivery consumes its own inbox events')
  assert.equal(f.project().handledInboxSeq, f.project().inboxSeq)
  const file = join(f.workspace, 'final.md'); writeFileSync(file, '# Final')
  await assert.rejects(f.tool('leader', 'complete', { summary: 'Done', expectedRevision: 1 }), /unexpected_team_field/)
  await assert.rejects(f.tool('leader', 'complete', { summary: 'Done', artifactRefs: [join(f.root, 'outside.md')] }), /invalid_artifact_path/)
  const result = await f.tool('leader', 'complete', { summary: 'Done with evidence', artifactRefs: [file] })
  assert.equal(result.status, 'completed')
  assert.ok(f.project().finalResult?.deliveredAt, 'persist final delivery time for chronological group chat')
  assert.equal(f.project().status, 'completed')
  const artifact = f.project().artifacts.find(item => item.id === f.project().finalResult?.artifactRefs[0])!
  assert.equal(artifact.path, realpathSync(file))
  assert.equal(artifact.snapshot, undefined, 'final artifacts reference the workspace path without a disk copy')
  assert.equal(a.assignmentId, f.project().assignments[0].id)
  f.status(f.sid('leader'), 'idle')
  await assert.rejects(f.tool('leader', 'complete', { summary: 'Late' }), /project_not_running|team_turn_not_running/)
})

await check('completion is refused while a member delivery is still undelivered', async f => {
  const assignment = await f.dispatch()
  // Block the asynchronous delivery so the delivered result stays queued.
  f.status(f.sid('leader'), 'awaiting-approval')
  await f.tool('alpha', 'deliver', { summary: 'Late member result' })
  await f.finish('alpha', 'Late member result')
  assert.equal(f.project().assignments[0].status, 'succeeded')
  assert.equal(f.project().assignments[0].deliveredToLeader, true, 'deliver marks the chain delivered')
  const pending = f.project().inbox.find(event => event.assignmentId === assignment.assignmentId)!
  assert.equal(pending.kind, 'result')
  assert.equal(pending.state, 'pending', 'the delivery is queued while the Leader cannot receive it')
  f.status(f.sid('leader'), 'running')
  await assert.rejects(f.tool('leader', 'complete', { summary: 'Done too early' }), /pending_results_undelivered/)
  assert.equal(f.project().status, 'running', 'the project must not complete before the Leader receives the result')
  assert.equal(f.project().inbox.find(event => event.eventId === pending.eventId)!.state, 'pending', 'the undelivered result is preserved instead of consumed')
  ;(f.service as any).schedule(); await flush(); (f.service as any).tick(); await flush()
  assert.equal(f.project().inbox.find(event => event.eventId === pending.eventId)!.state, 'consumed', 'the scheduled delivery reaches the Leader')
  assert.ok(f.steers.some(text => text.includes('Late member result')), 'the Leader actually saw the delivered result')
  await f.tool('leader', 'complete', { summary: 'Done after delivery' })
  assert.equal(f.project().status, 'completed')
})

await check('completion rejects active assignments, pending user approvals and queued Leader input', async f => {
  const a = await f.dispatch()
  f.status(f.sid('leader'), 'running')
  await assert.rejects(f.tool('leader', 'complete', { summary: 'Done' }), /active_assignments/)
  f.service.stop(f.project().id); await flush()
  f.store.change(f.project().id, p => { p.status = 'running' })
  f.status(f.sid('leader'), 'running')
  f.record(f.sid('alpha'), { type: 'approval_request', state: 'pending', payload: { requestId: 'perm', kind: 'command' } })
  await flush()
  assert.equal(f.project().interactions.filter(i => i.state === 'pending').length, 1)
  await assert.rejects(f.tool('leader', 'complete', { summary: 'Done' }), /pending_interactions/)
  f.store.change(f.project().id, p => { p.interactions.forEach(i => { i.state = 'expired' }) })
  await Orchestrator.prototype.sendMessage.call(f.orchestrator, f.sid('leader'), 'Follow up')
  await assert.rejects(f.tool('leader', 'complete', { summary: 'Done' }), /leader_input_pending/)
  assert.equal(f.project().assignments.find(item => item.id === a.assignmentId)!.status, 'cancelled')
})

await check('stop fence preserves interrupted state and never restarts queued work', async f => {
  await f.dispatch('alpha'); await f.dispatch('alpha', { requestId: 'queued' })
  f.service.stop(f.project().id); (f.service as any).tick(); await flush()
  assert.equal(f.project().status, 'interrupted'); assert.equal(f.starts.filter(s => s === f.sid('alpha')).length, 1)
  await f.finish('alpha', 'Late'); assert.equal(f.project().status, 'interrupted')
  await f.finish('leader', 'Late failure', 'failed'); assert.equal(f.project().status, 'interrupted', 'late Leader failure cannot reopen a stopped project')
})

await check('member native questions are declined silently while native approvals still reach the user', async f => {
  await f.dispatch('alpha')
  f.record(f.sid('alpha'), { type: 'approval_request', state: 'pending', payload: { requestId: 'member-q', kind: 'question', method: 'item/tool/requestUserInput', params: { questions: [{ id: 'scope', question: 'Scope?' }] } } })
  await flush()
  assert.deepEqual(f.answers, [f.sid('alpha') + ':member-q'])
  assert.deepEqual(f.answerPayloads[0], { action: 'decline', message: '团队模式下请勿使用原生提问弹窗，请直接把问题写在回复中结束本轮，由 Leader 解答后再继续。' }, 'every member question is declined with the validation-passing decline action')
  assert.equal(f.project().interactions.length, 0, 'auto-declined member questions are not persisted')
  assert.ok(!f.project().inbox.some(e => e.kind === 'interaction'), 'auto-declined member questions never enter the Leader inbox')
  f.record(f.sid('alpha'), { type: 'approval_request', state: 'pending', payload: { requestId: 'member-approval', kind: 'command', params: { command: 'rm -rf dist' } } })
  await flush()
  const approval = f.project().interactions.find(i => i.requestId === 'member-approval')
  assert.equal(approval?.kind, 'native_approval')
  assert.equal(approval?.state, 'pending')
  assert.equal(f.answers.length, 1, 'real permission approvals stay pending for the user')
  await f.service.respond(f.project().id, approval!.id, approval!.revision, { decision: 'decline' })
  await flush()
  assert.equal(f.project().interactions.find(i => i.id === approval!.id)!.state, 'answered', 'the user still handles member permission approvals')
  f.answers.length = 0
  f.record(f.sid('alpha'), { type: 'approval_request', state: 'pending', payload: { requestId: 'claude-q', kind: 'question', method: 'claude/canUseTool', params: { questions: [{ id: 'q', question: 'Which?' }] } } })
  await flush()
  assert.deepEqual(f.answerPayloads.at(-1), { action: 'decline', message: '团队模式下请勿使用原生提问弹窗，请直接把问题写在回复中结束本轮，由 Leader 解答后再继续。' })
  f.record(f.sid('alpha'), { type: 'approval_request', state: 'pending', payload: { requestId: 'acp-q', kind: 'question', method: 'grok/question', params: { questions: [{ id: 'q', question: 'Which?' }] } } })
  await flush()
  assert.deepEqual(f.answerPayloads.at(-1), { action: 'decline', message: '团队模式下请勿使用原生提问弹窗，请直接把问题写在回复中结束本轮，由 Leader 解答后再继续。' }, 'all adapters receive the same explicit decline action')

})

await check('context is scoped per member, paginates long artifacts and rejects foreign references', async f => {
  const a = await f.dispatch('alpha'); await f.finish('alpha', 'SECRET_' + 'x'.repeat(20000)); await f.dispatch('beta')
  const artifact = f.project().artifacts[0]
  const leaderContext = await f.tool('leader', 'context')
  assert.equal(leaderContext.artifacts.length, 1)
  assert.equal((await f.tool('leader', 'context', { artifactId: artifact.id })).nextOffset, 16000)
  assert.deepEqual((await f.tool('leader', 'context', { artifactId: artifact.id, offset: 16000 })).nextOffset, null)
  await assert.rejects(f.tool('leader', 'context', { artifactId: 'artifact_unknown' }), /artifact_not_authorized/)
  await assert.rejects(f.tool('leader', 'context', { cursor: '-1' }), /invalid_pagination/)
  const outside = join(f.root, 'outside'); writeFileSync(outside, 'outside'); symlinkSync(outside, join(f.workspace, 'escape'))
  assert.throws(() => f.service.checkedPath(f.project(), join(f.workspace, 'escape')), /invalid_artifact_path/)
  await f.finish('beta')
  assert.ok(a.assignmentId)
})

await check('dispatch no longer accepts or emits contextRefs; pre-read context belongs in the prompt', async f => {
  const assignment = await f.dispatch('alpha')
  await assert.rejects(f.dispatch('beta', { contextRefs: [assignment.assignmentId] }), /unexpected_team_field/, 'dispatch must reject the removed contextRefs parameter')
  assert.equal(f.project().assignments.length, 1, 'a rejected reference never enqueues a task')
  const prompt = (await f.orchestrator.getEvents(f.sid('alpha'))).findLast(event => event.type === 'user_message')!.payload.text as string
  assert.match(prompt, /^\[团队派单\]\n/)
  const payload = JSON.parse(prompt.split('\n')[1])
  assert.equal('contextRefs' in payload, false, 'the new dispatch envelope never emits contextRefs')
  assert.deepEqual(Object.keys(payload).sort(), ['assignmentId', 'attempt', 'expectedOutput', 'goal', 'title'])
  await f.finish('alpha', 'Published result')
  const artifact = f.project().artifacts.find(item => item.assignmentId === assignment.assignmentId)!
  assert.equal((await f.tool('leader', 'context', { artifactId: artifact.id })).text, 'Published result', 'the Leader can still read artifacts through its own context tool')
})

await check('restart freezes work, expires native requests and resumes only the Leader', async f => {
  await f.dispatch('alpha'); await f.finish('alpha', 'Keep this'); await f.dispatch('beta')
  f.record(f.sid('beta'), { type: 'approval_request', state: 'pending', payload: { requestId: 'req_1_9', kind: 'command', params: {} } })
  for (const id of Object.values(f.project().memberSessions)) f.status(id, 'idle')
  const count = f.starts.length
  await f.service.recover(); await flush()
  assert.equal(f.project().status, 'interrupted'); assert.equal(f.project().assignments[1].status, 'interrupted')
  assert.equal(f.project().interactions[0].state, 'expired'); assert.equal(f.starts.length, count)
  f.service.resume(f.project().id); await flush()
  assert.deepEqual(f.starts.slice(count), [f.sid('leader')]); assert.equal(f.project().assignments[0].result, 'Keep this')
  const recoveryEvent = f.project().inbox.find(e => e.kind === 'recovery')
  assert.ok(recoveryEvent?.summary.includes(f.project().assignments[1].id), 'recovery summary lists interrupted assignment directly so Leader need not probe context')
  assert.doesNotMatch(recoveryEvent?.summary || '', /retryOf/)
  assert.equal(new TeamStore(f.root).project(f.project().id).memberSessions.alpha, f.sid('alpha'))
})

await check('storage failure prevents dispatch, preserves disk state and resumes after repair', async f => {
  const dir = join(f.root, 'team-projects'), backup = dir + '-backup'
  renameSync(dir, backup); writeFileSync(dir, 'disk failure fixture')
  const count = f.starts.length
  await assert.rejects(f.dispatch(), /EEXIST|ENOTDIR/); await flush()
  assert.equal(f.starts.length, count); assert.equal(f.project().assignments.length, 0); assert.ok(f.notices.length)
  rmSync(dir); renameSync(backup, dir)
  f.service.stop(f.project().id); (f.service as any).tick(); f.service.resume(f.project().id); await flush()
  assert.equal(f.project().status, 'waiting_user', 'resuming with no interrupted assignments stays idle waiting for user instead of waking Leader')
  await f.service.send(f.project().id, 'Continue after repair'); await flush()
  await f.dispatch(); assert.equal(f.project().assignments.length, 1)
})

await check('task permissions do not serialize the Leader and different member sessions', async f => {
  f.orchestrator.getSessionById(f.sid('leader'))!.config.permissionMode = 'full-access'
  f.store.change(f.project().id, p => { p.team.members.find(m => m.id === 'alpha')!.role.permissionMode = 'full-access' })
  f.orchestrator.getSessionById(f.sid('alpha'))!.config.permissionMode = 'full-access'
  await f.dispatch('alpha')
  await f.dispatch('beta')
  assert.deepEqual(f.project().assignments.map(a => a.status), ['running', 'running'])
  assert.deepEqual(f.sentPermissions.slice(-2), [undefined, undefined])
  assert.equal(f.orchestrator.getSessionById(f.sid('leader'))!.status, 'running')
  await f.finish('leader', 'Waiting for members')
  const starts = f.starts.length
  await f.service.send(f.project().id, 'Additional context'); await flush()
  assert.deepEqual(f.starts.slice(starts), [f.sid('leader')], 'user input starts the idle Leader while members are running')
  await f.finish('leader', 'Waiting for results')
  await f.finish('beta', 'Member result')
  assert.equal(f.orchestrator.getSessionById(f.sid('leader'))!.status, 'idle', 'a single member result no longer interrupts the idle Leader while another member is running')
  await f.finish('alpha', 'Alpha result')
  assert.equal(f.orchestrator.getSessionById(f.sid('leader'))!.status, 'running', 'the all-idle fallback wakes the Leader once nothing else runs')
  assert.equal(f.project().assignments[0].status, 'succeeded')
})

await check('different members run in parallel while one member keeps a single queue', async f => {
  f.orchestrator.getSessionById(f.sid('leader'))!.config.permissionMode = 'full-access'
  f.store.change(f.project().id, p => { for (const m of p.team.members) m.role.permissionMode = 'full-access' })
  await f.dispatch('alpha')
  await f.dispatch('beta')
  assert.deepEqual(f.project().assignments.map(a => a.status), ['running', 'running'], 'no project-wide concurrency limit remains')
  await f.dispatch('alpha')
  assert.deepEqual(f.project().assignments.map(a => a.status), ['running', 'running', 'queued'])
  assert.match(f.project().assignments[2].summary, /上一项任务/)
  await f.finish('alpha')
  assert.deepEqual(f.project().assignments.map(a => a.status), ['succeeded', 'running', 'running'])
  assert.equal(f.starts.filter(s => s === f.sid('alpha')).length, 2)
})

await check('a cancelling assignment keeps its session slot until the turn actually ends', async f => {
  f.orchestrator.getSessionById(f.sid('leader'))!.config.permissionMode = 'full-access'
  f.store.change(f.project().id, p => { for (const m of p.team.members) m.role.permissionMode = 'full-access' })
  f.orchestrator.interrupt = sid => { f.status(sid, 'cancelling') }
  const a = await f.dispatch('alpha')
  await f.dispatch('alpha')
  await f.tool('leader', 'cancel', { assignmentId: a.assignmentId, reason: 'Change task' }); await flush()
  assert.deepEqual(f.project().assignments.map(a => a.status), ['cancelling', 'queued'])
  assert.equal(f.starts.filter(s => s === f.sid('alpha')).length, 1)
  await f.finish('alpha', 'Partial result', 'cancelled')
  assert.deepEqual(f.project().assignments.map(a => a.status), ['cancelled', 'running'])
  assert.equal(f.starts.filter(s => s === f.sid('alpha')).length, 2)
  assert.equal(f.project().assignments[0].error, 'Change task')
})

await check('cancel accepts a memberId, is idempotent and records the reason', async f => {
  const a = await f.dispatch('alpha')
  const cancelled = await f.tool('leader', 'cancel', { memberId: 'alpha', reason: 'Stop it' })
  assert.equal(cancelled.assignmentId, a.assignmentId)
  assert.equal(cancelled.status, 'cancelling', 'a running turn settles through its terminal event')
  await f.finish('alpha', '', 'cancelled')
  assert.equal(f.project().assignments[0].status, 'cancelled')
  assert.equal(f.project().assignments[0].error, 'Stop it')
  assert.equal((await f.tool('leader', 'cancel', { assignmentId: a.assignmentId })).status, 'cancelled')
  await assert.rejects(f.tool('leader', 'cancel', {}), /assignment_required/)
  await assert.rejects(f.tool('leader', 'cancel', { assignmentId: 'nope' }), /assignment_not_found/)
})

await check('legacy quota and timeout fields load but are no longer enforced', async f => {
  f.store.change(f.project().id, p => { Object.assign(p.team.limits, { maxAssignments: 1, taskMinutes: 1, runMinutes: 1, concurrency: 1 }) })
  const first = await f.dispatch('alpha')
  await f.dispatch('beta')
  assert.equal(f.project().assignments.filter(a => a.runId === f.project().runId).length, 2, 'the retired assignment quota never blocks a dispatch')
  f.store.change(f.project().id, p => { const item = p.assignments.find(a => a.id === first.assignmentId)!; item.activeMs = 600000 })
  ;(f.service as any).tick()
  const project = f.project()
  assert.equal(project.assignments.find(a => a.id === first.assignmentId)!.status, 'running')
  assert.notEqual(project.status, 'interrupted', 'the retired project timeout never stops the team')
})

await check('Leader failure keeps the provider error visible for recovery', async f => {
  f.record(f.sid('leader'), { type: 'error', state: 'failed', payload: { message: 'usageLimitExceeded: account quota exhausted' } })
  await f.finish('leader', '', 'failed')
  assert.equal(f.project().status, 'failed')
  assert.match(f.project().error!, /usageLimitExceeded/)
})

await check('creation failure after session allocation reconciles without starting work', async f => {
  const save = f.store.saveProject.bind(f.store)
  let injected = false
  f.store.saveProject = (p, semantic) => {
    if (p.id !== f.project().id && p.status === 'ready' && !injected) { injected = true; throw new Error('creation save failure') }
    return save(p, semantic)
  }
  const starts = f.starts.length
  await assert.rejects(f.service.create({ teamId: f.team.id, spaceId: f.space.id, prompt: 'Interrupted creation' }), /creation save failure/)
  const created = f.store.catalog().projects.find(p => p.id !== f.project().id)!
  assert.equal(created.status, 'failed')
  await f.service.recover(); await flush()
  assert.equal(f.starts.length, starts)
  for (const sid of Object.values(created.memberSessions)) assert.equal(f.service.binding(sid).p.id, created.id)
})

await check('notification save failure never silently replays the accepted turn', async f => {
  await f.finish('leader', 'Waiting')
  const save = f.store.saveProject.bind(f.store)
  let injected = false
  f.store.saveProject = (p, semantic) => {
    if (!injected && p.inbox.some(e => e.summary === 'New input' && e.state === 'consumed')) { injected = true; throw new Error('delivery save failure') }
    return save(p, semantic)
  }
  const starts = f.starts.length
  f.store.change(f.project().id, p => {
    p.inboxSeq += 1
    p.inbox.push({ eventId: 'new-input', seq: p.inboxSeq, runId: p.runId, kind: 'progress', summary: 'New input', state: 'pending' })
  })
  ;(f.service as any).schedule(); await flush()
  assert.equal(f.project().status, 'failed'); assert.equal(f.starts.length, starts + 1)
  f.status(f.sid('leader'), 'idle'); await f.service.recover(); await flush()
  assert.equal(f.starts.length, starts + 1)
  f.service.resume(f.project().id); await flush()
  assert.equal(f.starts.length, starts + 2)
})

await check('idle Leader waits silently across five-minute intervals and resumes on member delivery', async f => {
  await f.dispatch('alpha')
  await f.finish('leader', 'Waiting')
  assert.equal(f.project().status, 'waiting_members')
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    const count = f.starts.length
    for (const elapsed of [299000, 1001, 300000, 300001, 600000]) {
      now += elapsed; (f.service as any).tick(); await flush()
      assert.equal(f.starts.length, count, 'elapsed waiting time must not wake the Leader')
      assert.equal(f.project().status, 'waiting_members')
      assert.ok(!f.project().inbox.some(e => e.kind === 'progress'))
    }
    await f.finish('alpha', 'Member result')
    assert.deepEqual(f.starts.slice(count), [f.sid('leader')], 'the all-idle fallback still wakes the Leader')
    assert.equal(f.project().inbox.at(-1)?.kind, 'wakeup')
    assert.equal(f.project().inbox.at(-1)?.state, 'consumed', 'delivery consumes the inbox event immediately')
    f.service.stop(f.project().id); await flush()
    now += 600000; (f.service as any).tick(); await flush()
    assert.equal(f.starts.length, count + 1, 'stopped projects never wake the Leader')
    assert.equal(f.project().status, 'interrupted')
  } finally { Date.now = realNow }
})

await check('stopping while a member start is awaiting events fences the start and resume', async f => {
  const getEvents = f.orchestrator.getEvents.bind(f.orchestrator)
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  f.orchestrator.getEvents = async id => { if (id === f.sid('alpha')) await pending; return getEvents(id) }
  await f.dispatch('alpha')
  f.service.stop(f.project().id); (f.service as any).tick()
  assert.equal(f.project().status, 'stopping')
  assert.throws(() => f.service.resume(f.project().id), /not_resumable|still_running/)
  release(); await flush(); (f.service as any).tick()
  assert.equal(f.project().status, 'interrupted')
  assert.equal(f.starts.filter(sid => sid === f.sid('alpha')).length, 0)
})

await check('a storage failure in a member start fails only that assignment', async f => {
  const getEvents = f.orchestrator.getEvents.bind(f.orchestrator)
  f.orchestrator.getEvents = async id => {
    if (id === f.sid('alpha')) throw new Error('history_write_queue_full')
    return getEvents(id)
  }
  const alpha = await f.tool('leader', 'dispatch', { requestId: 'alpha-history-broken', memberId: 'alpha', title: 'Alpha work', prompt: 'Analyse' }) as any
  const beta = await f.tool('leader', 'dispatch', { requestId: 'beta-history-healthy', memberId: 'beta', title: 'Beta work', prompt: 'Analyse' }) as any
  await flush(); (f.service as any).tick(); await flush()
  const saved = f.project()
  const alphaItem = saved.assignments.find(a => a.id === alpha.assignmentId)!
  assert.equal(alphaItem.status, 'failed', 'a failed history read must not leave the assignment queued')
  assert.equal(alphaItem.summary, '启动失败')
  assert.match(alphaItem.error || '', /history_write_queue_full/)
  assert.ok(alphaItem.endedAt, 'the failed start is terminal')
  assert.equal(alphaItem.lastTick, undefined)
  assert.equal(f.starts.filter(sid => sid === f.sid('alpha')).length, 0, 'the failed start never opens a cancelled turn')
  assert.equal(saved.assignments.find(a => a.id === beta.assignmentId)!.status, 'running', 'the sibling assignment still starts')
  const failedEntries = f.service.boardStore.indexSince(saved, 0, 100).filter(entry => entry.kind === 'member_failed')
  assert.equal(failedEntries.length, 1)
  assert.equal(failedEntries[0].assignmentId, alpha.assignmentId)
  assert.equal(failedEntries[0].toMemberId, 'alpha')
  assert.equal(failedEntries[0].attempt, alphaItem.attempt)
  assert.equal(failedEntries[0].status, 'failed')
  const failureDetail = f.service.boardStore.detail(saved, failedEntries[0].id)
  assert.equal(failureDetail.summary, '启动失败')
  assert.match(failureDetail.error || '', /history_write_queue_full/)
  assert.ok(f.project().inbox.some(e => e.kind === 'result' && /启动失败/.test(e.summary) && /history_write_queue_full/.test(e.summary)), 'the Leader gets a result event')
  assert.ok(f.notices.some(text => /history_write_queue_full/.test(text)))
  await flush()
  assert.ok(f.starts.some(sid => sid === f.sid('leader')), 'the failure wakes the Leader')
  const notices = f.notices.filter(text => /history_write_queue_full/.test(text)).length
  for (let i = 0; i < 3; i++) { (f.service as any).tick(); await flush() }
  assert.equal(f.notices.filter(text => /history_write_queue_full/.test(text)).length, notices, 'a terminal failure is never re-reported on later ticks')
  assert.equal(f.project().assignments.find(a => a.id === alpha.assignmentId)!.status, 'failed')
})

await check('a failing space check fails the assignment instead of retrying forever', async f => {
  f.status(f.sid('alpha'), 'running')
  const queued = await f.tool('leader', 'dispatch', { requestId: 'space-broken', memberId: 'alpha', title: 'Space work', prompt: 'Analyse' }) as any
  await flush(); (f.service as any).tick(); await flush()
  assert.equal(f.project().assignments.find(a => a.id === queued.assignmentId)!.status, 'queued', 'a busy member keeps the assignment queued')
  const checkSpace = (f.service as any).checkSpace.bind(f.service)
  let failNext = true
  ;(f.service as any).checkSpace = (p: any) => {
    if (failNext) { failNext = false; throw new Error('team_space_roots_changed') }
    return checkSpace(p)
  }
  f.status(f.sid('alpha'), 'idle')
  ;(f.service as any).tick(); await flush()
  const item = f.project().assignments.find(a => a.id === queued.assignmentId)!
  assert.equal(item.status, 'failed', 'a space error must not leave the assignment stuck in queued')
  assert.equal(item.summary, '启动失败')
  assert.match(item.error || '', /team_space_roots_changed/)
  assert.ok(item.endedAt)
  assert.equal(f.starts.filter(sid => sid === f.sid('alpha')).length, 0)
  const notices = f.notices.filter(text => /team_space_roots_changed/.test(text)).length
  assert.equal(notices, 1)
  for (let i = 0; i < 3; i++) { (f.service as any).tick(); await flush() }
  assert.equal(f.notices.filter(text => /team_space_roots_changed/.test(text)).length, notices, 'the failure is reported exactly once')
  assert.equal(f.project().assignments.find(a => a.id === queued.assignmentId)!.status, 'failed')
})

// resumeOf reuses the assignment id with a new attempt. A stale start of the old
// attempt (late success or late failure) must never touch the new attempt.
for (const lateFailure of [true, false]) {
  const label = lateFailure ? 'rejection' : 'resolution'
  await check(`a stale start's late ${label} never contaminates the resumed attempt`, async f => {
    const getEvents = f.orchestrator.getEvents.bind(f.orchestrator)
    let parked: { resolve: () => void; reject: (error: Error) => void } | undefined
    f.orchestrator.getEvents = async id => {
      if (id === f.sid('alpha') && parked === undefined) {
        await new Promise<void>((resolve, reject) => { parked = { resolve, reject } })
      }
      return getEvents(id)
    }
    const first = (f.service as any).dispatch(f.project(), { action: 'dispatch', requestId: 'stale-first', memberId: 'alpha', title: 'First attempt', prompt: 'Analyse' }) as any
    await flush()
    assert.ok(parked, 'the first attempt is parked in history hydration')
    const parkedStart = parked!
    assert.equal(f.project().assignments.find(a => a.id === first.assignmentId)!.status, 'queued')
    assert.equal(f.starts.filter(sid => sid === f.sid('alpha')).length, 0)
    // Settle the stale attempt, then cancel and resume to attempt 2 in the same tick:
    // the old continuation resumes only after the new attempt already exists.
    if (lateFailure) parkedStart.reject(new Error('history_write_queue_full'))
    else parkedStart.resolve()
    ;(f.service as any).cancel(f.project(), { action: 'cancel', assignmentId: first.assignmentId, reason: 'resume with a new attempt' })
    const second = (f.service as any).dispatch(f.project(), { action: 'dispatch', requestId: 'stale-second', memberId: 'alpha', title: 'Second attempt', resumeOf: first.assignmentId, prompt: 'Analyse' }) as any
    assert.equal(second.assignmentId, first.assignmentId, 'resumeOf reuses the assignment id')
    await flush(); (f.service as any).tick(); await flush()
    const resumed = f.project().assignments.find(a => a.id === first.assignmentId)!
    assert.equal(resumed.attempt, 2)
    assert.equal(resumed.status, 'running', 'the resumed attempt starts normally')
    assert.equal(resumed.error, undefined, 'the stale attempt never writes its error into the resumed one')
    assert.ok(!resumed.endedAt)
    assert.equal(f.starts.filter(sid => sid === f.sid('alpha')).length, 1)
    assert.equal(f.notices.filter(text => /history_write_queue_full/.test(text)).length, 0)
    const failed = f.service.boardStore.indexSince(f.project(), 0, 200).filter(entry => entry.kind === 'member_failed')
    assert.deepEqual(failed, [], 'a stale attempt never records a failure for the live one')
  })
}

await check('a hung history read times out while sibling members keep starting', async f => {
  // Dispatch/save work is real (a few fsync-backed saves), so keep the deadline
  // well above setup latency while still far below the default 15s.
  f.service.configureStartTimeoutMs(400)
  const getEvents = f.orchestrator.getEvents.bind(f.orchestrator)
  f.orchestrator.getEvents = async id => {
    if (id === f.sid('alpha')) await new Promise<void>(() => {}) // never settles
    return getEvents(id)
  }
  const alpha = await f.tool('leader', 'dispatch', { requestId: 'alpha-hung', memberId: 'alpha', title: 'Alpha hung', prompt: 'Analyse' }) as any
  const beta = await f.tool('leader', 'dispatch', { requestId: 'beta-fine', memberId: 'beta', title: 'Beta fine', prompt: 'Analyse' }) as any
  await flush()
  assert.equal(f.project().assignments.find(a => a.id === beta.assignmentId)!.status, 'running', 'a hung sibling never blocks a healthy start')
  const parkedAlpha = f.project().assignments.find(a => a.id === alpha.assignmentId)!
  assert.equal(parkedAlpha.status, 'queued', 'alpha stays parked in hydration: ' + String(parkedAlpha.error))
  // A real idle Leader: the only way it runs again is the timeout failure wakeup.
  await f.finish('leader')
  const before = f.starts.length
  await new Promise(resolve => setTimeout(resolve, 600))
  await flush()
  const item = f.project().assignments.find(a => a.id === alpha.assignmentId)!
  assert.equal(item.status, 'failed', 'the hung start times out into a terminal failure')
  assert.equal(item.summary, '启动失败')
  assert.match(item.error || '', /assignment_start_timeout/)
  assert.ok(item.endedAt)
  assert.equal(f.starts.filter(sid => sid === f.sid('alpha')).length, 0, 'a timed out start never opens a turn')
  assert.ok(f.service.boardStore.indexSince(f.project(), 0, 200).some(entry => entry.kind === 'member_failed' && entry.assignmentId === alpha.assignmentId))
  await flush()
  assert.ok(f.starts.slice(before).some(sid => sid === f.sid('leader')), 'the timeout wakes the Leader with a real turn')
  const failureEvent = f.project().inbox.find(e => e.kind === 'result' && /assignment_start_timeout/.test(e.summary))
  assert.ok(failureEvent, 'the failure is queued for the Leader')
  assert.equal(failureEvent!.state, 'consumed', 'the woken Leader consumes the failure event')
})

await check('stop settles a permanently hung history read without releasing it', async f => {
  const getEvents = f.orchestrator.getEvents.bind(f.orchestrator)
  f.orchestrator.getEvents = async id => {
    if (id === f.sid('alpha')) await new Promise<void>(() => {}) // never settles, no release()
    return getEvents(id)
  }
  const dispatched = await f.tool('leader', 'dispatch', { requestId: 'stop-hung', memberId: 'alpha', title: 'Hung start', prompt: 'Analyse' }) as any
  await flush()
  assert.equal(f.project().assignments.find(a => a.id === dispatched.assignmentId)!.status, 'queued')
  assert.equal((f.service as any).reservations.size, 1, 'the parked start holds the session reservation')
  f.service.stop(f.project().id); (f.service as any).tick()
  assert.equal(f.project().status, 'stopping', 'stop keeps its synchronous status')
  assert.throws(() => f.service.resume(f.project().id), /not_resumable|still_running/)
  await flush()
  assert.equal(f.project().status, 'interrupted', 'the aborted hydration releases the project without a release()')
  assert.equal((f.service as any).reservations.size, 0, 'a hung start never keeps a session reserved')
  assert.equal(f.starts.filter(sid => sid === f.sid('alpha')).length, 0)
})

const deepseekSteer: AgentDef = { ...deepseek, capabilities: { ...deepseek.capabilities, steer: true } }
await check('a stalled read on the shared DeepSeek worker never times out a healthy sibling behind it', async f => {
  await (f.orchestrator as any).deepseekEvents.close()
  const sharedStore = new DeepSeekEventStore(join(f.root, 'deepseek', 'events'), undefined, undefined, 300)
  const realCreate = (sharedStore as any).createWorker.bind(sharedStore)
  let droppedAlphaLoad = false
  ;(sharedStore as any).createWorker = () => {
    const worker = realCreate()
    const realPost = worker.postMessage.bind(worker)
    worker.postMessage = (message: any) => {
      if (!droppedAlphaLoad && message.kind === 'load' && message.sessionId === f.sid('alpha')) {
        droppedAlphaLoad = true
        return
      }
      realPost(message)
    }
    return worker
  }
  ;(f.orchestrator as any).deepseekEvents = sharedStore
  f.service.configureStartTimeoutMs(300)
  const seed = (sid: string, seq: number, text: string): UAEvent =>
    ({ sessionId: sid, seq, ts: seq, type: 'agent_message', state: 'success', payload: { id: 'seed-' + seq, text } })
  const keepAlive = setInterval(() => {}, 50)
  try {
    await sharedStore.replace(f.sid('alpha'), [seed(f.sid('alpha'), 10, 'alpha prior')])
    await sharedStore.replace(f.sid('beta'), [seed(f.sid('beta'), 20, 'beta prior')])
    for (const sid of [f.sid('alpha'), f.sid('beta')]) {
      ;(f.orchestrator as any).events.set(sid, [])
      ;(f.orchestrator as any).deepseekHistoryLoaded.delete(f.orchestrator.getSessionById(sid))
    }
    const alpha = await f.tool('leader', 'dispatch', { requestId: 'shared-alpha', memberId: 'alpha', title: 'Alpha stalled', prompt: 'Analyse' }) as any
    const beta = await f.tool('leader', 'dispatch', { requestId: 'shared-beta', memberId: 'beta', title: 'Beta healthy', prompt: 'Analyse' }) as any
    await flush()
    for (let i = 0; i < 40; i++) {
      const a = f.project().assignments.find(item => item.id === alpha.assignmentId)!
      const b = f.project().assignments.find(item => item.id === beta.assignmentId)!
      if (a.status === 'failed' && b.status === 'running') break
      await new Promise(resolve => setTimeout(resolve, 40))
      await flush()
    }
    const alphaItem = f.project().assignments.find(item => item.id === alpha.assignmentId)!
    const betaItem = f.project().assignments.find(item => item.id === beta.assignmentId)!
    assert.equal(alphaItem.status, 'failed')
    assert.match(alphaItem.error || '', /history_worker_timeout/)
    assert.equal(betaItem.status, 'running', 'a healthy sibling behind a stalled worker read still loads and starts: ' + String(betaItem.error))
    assert.equal(betaItem.startSeq, 20, 'the healthy sibling reads its real prior transcript')
    assert.ok((await sharedStore.load(f.sid('beta'))).some(e => e.payload.text === 'beta prior'))
  } finally {
    clearInterval(keepAlive)
    await sharedStore.close().catch(() => undefined)
  }
}, { alpha: deepseekSteer, beta: deepseekSteer })

await check('closing the team service stops pending hydrations without recording start failures', async f => {
  const getEvents = f.orchestrator.getEvents.bind(f.orchestrator)
  f.orchestrator.getEvents = async id => {
    if (id === f.sid('alpha')) await new Promise<void>(() => {})
    return getEvents(id)
  }
  const dispatched = await f.tool('leader', 'dispatch', { requestId: 'close-hung', memberId: 'alpha', title: 'Hung on close', prompt: 'Analyse' }) as any
  await flush()
  assert.equal(f.project().assignments.find(a => a.id === dispatched.assignmentId)!.status, 'queued')
  f.service.close()
  await flush()
  const item = f.project().assignments.find(a => a.id === dispatched.assignmentId)!
  assert.equal(item.status, 'queued', 'shutdown must not mark unstarted assignments as failed')
  assert.equal(item.error, undefined)
  assert.equal(f.service.boardStore.indexSince(f.project(), 0, 200).some(entry => entry.kind === 'member_failed'), false)
  assert.equal(f.project().inbox.some(e => e.kind === 'result' && /启动失败/.test(e.summary)), false)
})

await check('multiple stalled reads on the shared DeepSeek worker never starve a healthy member behind them', async f => {
  await (f.orchestrator as any).deepseekEvents.close()
  const sharedStore = new DeepSeekEventStore(join(f.root, 'deepseek', 'events'), undefined, undefined, 300)
  const realCreate = (sharedStore as any).createWorker.bind(sharedStore)
  ;(sharedStore as any).createWorker = () => {
    const worker = realCreate()
    const realPost = worker.postMessage.bind(worker)
    worker.postMessage = (message: any) => {
      if (message.kind === 'load' && /^s_stall_\d+$/.test(String(message.sessionId || ''))) return
      realPost(message)
    }
    return worker
  }
  ;(f.orchestrator as any).deepseekEvents = sharedStore
  f.service.configureStartTimeoutMs(300)
  const keepAlive = setInterval(() => {}, 50)
  try {
    await sharedStore.replace(f.sid('beta'), [
      { sessionId: f.sid('beta'), seq: 20, ts: 20, type: 'agent_message', state: 'success', payload: { id: 'seed-20', text: 'beta prior' } }
    ])
    ;(f.orchestrator as any).events.set(f.sid('beta'), [])
    ;(f.orchestrator as any).deepseekHistoryLoaded.delete(f.orchestrator.getSessionById(f.sid('beta')))
    const stalled = ['s_stall_1', 's_stall_2', 's_stall_3'].map(id =>
      assert.rejects(sharedStore.load(id), /history_worker_timeout/)
    )
    const beta = await f.tool('leader', 'dispatch', { requestId: 'behind-three-stalls', memberId: 'beta', title: 'Beta behind three stalls', prompt: 'Analyse' }) as any
    await flush()
    for (let i = 0; i < 60; i++) {
      if (f.project().assignments.find(item => item.id === beta.assignmentId)!.status === 'running') break
      await new Promise(resolve => setTimeout(resolve, 40))
      await flush()
    }
    await Promise.all(stalled)
    const betaItem = f.project().assignments.find(item => item.id === beta.assignmentId)!
    assert.equal(betaItem.status, 'running', 'three stalled predecessors must not starve a healthy member: ' + String(betaItem.error))
    assert.equal(betaItem.startSeq, 20)
    assert.equal(f.starts.filter(sid => sid === f.sid('beta')).length, 1)
    assert.ok((await sharedStore.load(f.sid('beta'))).some(e => e.payload.text === 'beta prior'))
  } finally {
    clearInterval(keepAlive)
    await sharedStore.close().catch(() => undefined)
  }
}, { alpha: deepseekSteer, beta: deepseekSteer })

await check('closing the team service does not start a member whose hydration resolved in the same tick', async f => {
  const getEvents = f.orchestrator.getEvents.bind(f.orchestrator)
  let resolveEvents!: () => void
  f.orchestrator.getEvents = async id => {
    if (id === f.sid('alpha')) await new Promise<void>(resolve => { resolveEvents = resolve })
    return getEvents(id)
  }
  const dispatched = await f.tool('leader', 'dispatch', { requestId: 'close-race', memberId: 'alpha', title: 'Close race', prompt: 'Analyse' }) as any
  await flush()
  assert.ok(resolveEvents, 'hydration is pending')
  // Settle hydration right before close() in the same tick so its continuation
  // runs after close() has flipped `closed = true`.
  resolveEvents()
  f.service.close()
  await flush()
  const item = f.project().assignments.find(a => a.id === dispatched.assignmentId)!
  assert.equal(item.status, 'queued', 'a hydration resolving right before close must not transition to running')
  assert.equal(item.error, undefined)
  assert.equal(f.starts.filter(sid => sid === f.sid('alpha')).length, 0, 'sendTeamMessage must not fire after close()')
})

await check('timer accrues real elapsed milliseconds and stops at final delivery', async f => {
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  try {
    ;(f.service as any).syncRuntime(f.project().id)
    const baseline = f.project().activeMs
    now += 1234; (f.service as any).tick(); await flush()
    assert.equal(f.project().activeMs - baseline, 1234)
    const file = join(f.workspace, 'final.md'); writeFileSync(file, '# Final')
    f.status(f.sid('leader'), 'running')
    await assert.rejects(f.tool('leader', 'complete', { summary: 'Done', artifactRefs: [join(f.root, 'outside.md')] }), /invalid_artifact_path/)
    await f.tool('leader', 'complete', { summary: 'Done', artifactRefs: [file] })
    assert.equal(f.project().activeSince, undefined)
    const finalMs = f.project().activeMs
    now += 7000; (f.service as any).tick(); await flush()
    assert.equal(f.project().activeMs, finalMs)
  } finally { Date.now = realNow }
})

await check('pending member approvals keep the team waiting for the user without timed Leader wakeups', async f => {
  await f.dispatch('alpha'); await f.finish('leader', 'Waiting')
  const realNow = Date.now; let now = realNow(); Date.now = () => now
  try {
    f.record(f.sid('alpha'), { type: 'approval_request', state: 'pending', payload: { requestId: 'approval', kind: 'command' } })
    f.status(f.sid('alpha'), 'awaiting-approval'); await flush()
    assert.equal(f.project().status, 'waiting_user')
    const count = f.starts.length
    now += 600000; (f.service as any).tick(); await flush()
    assert.equal(f.starts.length, count)
    assert.ok(!f.project().inbox.some(e => e.kind === 'progress'))
  } finally { Date.now = realNow }
})

await check('stop attempts every role even if one interrupt fails and prevents late delivery wakeups', async f => {
  await f.dispatch('alpha'); await f.dispatch('beta'); await f.dispatch('alpha')
  const interrupted: string[] = []
  f.orchestrator.interrupt = sid => { interrupted.push(sid); if (sid === f.sid('leader')) throw Error('transport unavailable'); f.status(sid, 'idle') }
  const count = f.starts.length
  f.service.stop(f.project().id); await flush()
  assert.deepEqual(interrupted, Object.values(f.project().memberSessions))
  assert.equal(f.project().status, 'stopping')
  assert.ok(f.notices.some(n => n.includes('transport unavailable')))
  await f.finish('leader', 'Late'); await f.finish('alpha', 'Late member')
  ;(f.service as any).tick(); await flush()
  assert.equal(f.project().status, 'interrupted')
  assert.equal(f.starts.length, count)
  assert.ok(f.project().assignments.every(a => a.endedAt))
})

await check('deleting a template checks its revision and preserves existing projects', async f => {
  assert.throws(() => f.service.deleteTeam(f.team.id, f.team.revision + 1), /revision_conflict/)
  f.service.deleteTeam(f.team.id, f.team.revision)
  assert.equal(f.service.catalog().teams.length, 0)
  const saved = new TeamStore(f.root)
  assert.equal(saved.catalog().teams.length, 0)
  assert.equal(saved.project(f.project().id).team.name, 'Team')
  assert.ok(f.orchestrator.getSessionById(f.sid('leader')))
})

await check('steering revalidates project space and requirement before transport', async f => {
  await f.dispatch()
  const steers = f.steers.length
  ;(f.service as any).resolveConfig = () => { throw new Error('requirement_archived') }
  await assert.rejects(f.tool('leader', 'steer', { memberId: 'alpha', message: 'New scope' }), /requirement_archived/)
  assert.equal(f.steers.length, steers)
})

await check('requirement validation precedes project allocation and reach every member session', async f => {
  const projects = f.service.catalog().projects.length
  ;(f.service as any).resolveConfig = (config: any) => { if (config.requirementId === 'missing') throw new Error('requirement_missing'); return f.spaces.resolveSessionConfig(config, true) }
  await assert.rejects(f.service.create({ teamId: f.team.id, spaceId: f.space.id, requirementId: 'missing', prompt: 'Test' }), /requirement_missing/)
  assert.equal(f.service.catalog().projects.length, projects)
  const p = await f.service.create({ teamId: f.team.id, spaceId: f.space.id, requirementId: 'req-valid', prompt: 'Test' })
  assert.equal(p.requirementId, 'req-valid')
  for (const sid of Object.values(p.memberSessions)) assert.equal(f.orchestrator.getSessionById(sid)!.config.requirementId, 'req-valid')
  await flush()
})

await check('trusted initial input keeps Feishu source separate from project goal', async f => {
  const send = f.orchestrator.sendMessage
  let input: any[] = []
  f.orchestrator.sendMessage = async (...args) => { input = args; return send(...args) }
  const p = await f.service.create({ teamId: f.team.id, spaceId: f.space.id, prompt: 'Clean goal' }, undefined, { prompt: 'Clean goal with bridge context', source: 'feishu' })
  assert.equal(p.goal, 'Clean goal')
  assert.equal(p.name, 'Clean goal')
  assert.equal(input[1], 'Clean goal with bridge context')
  assert.deepEqual(input[5], { source: 'feishu' })
})

await check('Feishu Leader delivery renews turn permission without changing machine provenance', async f => {
  const sid = f.sid('leader')
  f.record(sid, { type: 'user_message', payload: { text: 'Feishu goal', source: 'feishu' } })
  const first = f.orchestrator.getFeishuSendTurn(sid)
  assert.ok(first)
  await f.finish('leader', 'Waiting for delivery')
  assert.equal(f.orchestrator.getFeishuSendTurn(sid), undefined, 'the finished turn cannot send')
  f.orchestrator.sendMessage = async (id, prompt, attachments, _context, _plan, bubble) => {
    f.status(id, 'running')
    f.record(id, { type: 'user_message', payload: { text: prompt, attachments, source: bubble?.source } })
  }
  await Orchestrator.prototype.sendTeamMessage.call(f.orchestrator, sid, 'Member delivery', undefined, '处理团队消息')
  const next = f.orchestrator.getFeishuSendTurn(sid)
  assert.ok(next)
  assert.notEqual(next, first, 'old uploads retain an expired turn identity')
  const input = (await f.orchestrator.getEvents(sid)).at(-1)!
  assert.equal(input.payload.source, 'mcp')
  assert.equal(splitFeishuContext(input.payload.text)?.text, 'Member delivery')
  f.record(sid, { type: 'user_message', payload: { text: 'Desktop takeover', source: 'app' } })
  await Orchestrator.prototype.sendTeamMessage.call(f.orchestrator, sid, 'Later delivery')
  assert.equal(f.orchestrator.getFeishuSendTurn(sid), undefined, 'desktop input revokes continuation')
  assert.equal(splitFeishuContext((await f.orchestrator.getEvents(sid)).at(-1)!.payload.text), undefined)
  f.record(f.sid('alpha'), { type: 'user_message', payload: { text: 'Member input', source: 'mcp' } })
  assert.equal(f.orchestrator.getFeishuSendTurn(f.sid('alpha')), undefined, 'members cannot inherit Leader permission')
})

for (const end of ['stop', 'complete', 'fail', 'archive'] as const) {
  await check('Feishu team continuation is revoked on ' + end, async f => {
    const sid = f.sid('leader')
    f.record(sid, { type: 'user_message', payload: { text: 'Feishu goal', source: 'feishu' } })
    await f.finish('leader', 'Waiting')
    if (end === 'complete') {
      f.status(sid, 'running')
      await f.tool('leader', 'complete', { summary: 'Done' })
    } else if (end === 'fail') {
      f.record(sid, { type: 'turn_completed', state: 'failed', payload: {} })
    } else if (end === 'archive') {
      await f.service.archive(f.project().id)
      await f.service.archive(f.project().id, false)
    } else f.service.stop(f.project().id)
    f.status(sid, 'running')
    f.record(sid, { type: 'user_message', payload: { text: 'Late delivery', source: 'mcp' } })
    assert.equal(f.orchestrator.getFeishuSendTurn(sid), undefined)
  })
}

await check('ordinary Leader queue blocks delivery while member input stays protected', async f => {
  await Orchestrator.prototype.sendMessage.call(f.orchestrator, f.sid('leader'), 'Follow up')
  const item = f.orchestrator.getQueue(f.sid('leader'))[0]
  assert.equal(item.prompt, 'Follow up')
  assert.equal(f.orchestrator.teamDeliveryBlocked(f.sid('leader')), true)
  f.orchestrator.editQueueItem(f.sid('leader'), item.id, 'Edited follow up')
  assert.equal(f.orchestrator.getQueue(f.sid('leader'))[0].prompt, 'Edited follow up')
  f.orchestrator.dequeue(f.sid('leader'), item.id)
  assert.equal(f.orchestrator.teamDeliveryBlocked(f.sid('leader')), false)
  await assert.rejects(f.orchestrator.forceSend(f.sid('alpha'), 'Bypass'), /team_member_read_only/)
})

await check('stopping during Plan preparation never starts a Leader turn', async f => {
  f.status(f.sid('leader'), 'idle')
  let release!: () => void
  let preparing!: () => void
  const started = new Promise<void>(resolve => { preparing = resolve })
  ;(f.orchestrator as any).ensureStreamerForNativeAction = () => ({ setCollaborationMode: () => { preparing(); return new Promise<void>(resolve => { release = resolve }) } })
  const pending = Orchestrator.prototype.sendMessage.call(f.orchestrator, f.sid('leader'), 'Plan after stop', undefined, undefined, true)
  await started
  Orchestrator.prototype.interrupt.call(f.orchestrator, f.sid('leader'))
  release()
  await assert.rejects(pending, /team_start_cancelled/)
  assert.ok(!(await f.orchestrator.getEvents(f.sid('leader'))).some(e => e.type === 'user_message' && e.payload.text === 'Plan after stop'))
})

await check('TeamService integrates with TaskLifecycleService for busy/pending gates, standby, unified archive/restore and crash recovery', async f => {
  const lifecycleDir = join(f.root, 'task-lifecycle')
  const lifecycleStore = new TaskLifecycleStore(lifecycleDir)
  await lifecycleStore.hydrate(f.orchestrator.managedSessions())
  const leaderId = f.sid('leader'), memberId = f.sid('alpha'), projectId = f.project().id
  const leaderBinding = (id: string) => {
    const s = f.orchestrator.getSessionById(id)
    if (!s?.teamBinding) return undefined
    try { const b = f.service.binding(id); return b.leader ? b : undefined } catch { return undefined }
  }
  const isBusy = (id: string) => {
    const b = leaderBinding(id)
    return f.orchestrator.hasActiveSessionWork(id) || (!!b && f.service.isProjectBusy(b.p.id))
  }
  const pendingCount = (id: string) => {
    const native = f.orchestrator.taskDecisions(id).filter(d => ['question', 'approval', 'plan'].includes(d.type)).length
    const b = leaderBinding(id)
    return b ? Math.max(native, f.service.pendingInteractionCount(b.p.id)) : native
  }
  const turnRev = (id: string) => {
    const base = taskTurnRevision(f.orchestrator.getSessionById(id)!, f.orchestrator.loadedSessionEvents(id))
    const b = leaderBinding(id)
    return b ? JSON.stringify([base, b.p.status, b.p.runId, b.p.inboxSeq, !!b.p.archivedAt]) : base
  }
  let beforeArchiveCalls = 0
  const lifecycle = new TaskLifecycleService(lifecycleStore, {
    session: id => f.orchestrator.getSessionById(id),
    isTeamLeader: id => !!leaderBinding(id),
    busy: isBusy,
    pending: pendingCount,
    reserve: id => f.orchestrator.reserveTaskMutation(id),
    turnRevision: turnRev,
    mirrorArchive: (id, archived) => {
      const b = leaderBinding(id)
      return b ? f.service.applyTaskArchive(b.p.id, archived) : f.orchestrator.applyTaskArchive(id, archived)
    },
    publish: session => f.orchestrator.publishTaskState(session),
    beforeArchive: async () => { beforeArchiveCalls++; return { inputRevision: lifecycle.snapshot(leaderId).inputRevision, turnRevision: turnRev(leaderId), assertCurrent: () => {} } }
  })
  f.orchestrator.configureTaskArchive((id, archived) => lifecycle.archive(id, archived))
  f.service.configureTaskArchive(async (id, archived) => { await lifecycle.archive(id, archived) })
  const accepted: Promise<void>[] = []
  f.orchestrator.on('taskInputAccepted', (id: string) => { accepted.push(lifecycle.inputAccepted(id)) })

  assert.equal(f.service.isProjectBusy(projectId), true, 'running leader makes project busy')
  await f.dispatch('alpha')
  await f.finish('leader', 'Waiting for alpha')
  assert.equal(f.project().status, 'waiting_members')
  assert.equal(f.service.isProjectBusy(projectId), true, 'waiting_members keeps project busy')
  await f.finish('alpha', 'Alpha done')
  await f.finish('leader', 'Ready for review')
  assert.equal(f.project().status, 'waiting_user')
  assert.equal(f.service.isProjectBusy(projectId), false)
  assert.equal(f.service.pendingInteractionCount(projectId), 0)

  const snap = () => lifecycle.snapshot(leaderId)
  f.record(memberId, { type: 'approval_request', state: 'pending', payload: { requestId: 'life-approval', kind: 'command' } })
  f.status(memberId, 'awaiting-approval')
  await flush()
  assert.equal(f.service.pendingInteractionCount(projectId), 1)
  const blockedSnap = snap()
  await assert.rejects(lifecycle.decide(leaderId, { actionId: 's1', expectedVersion: blockedSnap.record.version, inputRevision: blockedSnap.inputRevision, turnRevision: blockedSnap.turnRevision, disposition: 'standby' }), /等待回答/)
  const pending = f.project().interactions.find(i => i.requestId === 'life-approval')!
  await f.service.respond(projectId, pending.id, pending.revision, { decision: 'accept' })
  await flush()
  f.status(memberId, 'idle')
  await f.finish('leader', 'All settled')
  assert.equal(f.service.pendingInteractionCount(projectId), 0)
  assert.equal(f.service.isProjectBusy(projectId), false)

  await assert.rejects(lifecycle.decide(memberId, { actionId: 'm1', expectedVersion: 0, inputRevision: 'x', turnRevision: 'y', disposition: 'standby' }), /agent团队管理入口/)
  await assert.rejects(lifecycle.archive(memberId, true), /agent团队管理入口/)

  const standbySnap = snap()
  await lifecycle.decide(leaderId, { actionId: 'standby-1', expectedVersion: standbySnap.record.version, inputRevision: standbySnap.inputRevision, turnRevision: standbySnap.turnRevision, disposition: 'standby' })
  assert.equal(snap().record.phase, 'standby')
  assert.equal(f.project().archivedAt, undefined, 'standby does not archive team project')

  await f.service.send(projectId, 'Continue work')
  f.orchestrator.emit('taskInputAccepted', leaderId)
  await Promise.all(accepted)
  await flush()
  await f.finish('leader', 'Continued work done')
  assert.equal(snap().record.phase, 'active', 'follow-up input returns team leader from standby to active')

  const archiveSnap = snap()
  await lifecycle.decide(leaderId, { actionId: 'archive-1', expectedVersion: archiveSnap.record.version, inputRevision: archiveSnap.inputRevision, turnRevision: archiveSnap.turnRevision, disposition: 'archive' })
  assert.equal(beforeArchiveCalls, 1, 'beforeArchive runs once during decide archive')
  assert.ok(f.project().archivedAt, 'decide(archive) sets TeamProject.archivedAt')
  assert.equal(snap().record.phase, 'archived')
  for (const sid of Object.values(f.project().memberSessions)) assert.equal(f.orchestrator.getSessionById(sid)?.archived, true)

  await f.service.archive(projectId, false)
  assert.equal(f.project().archivedAt, undefined)
  assert.equal(snap().record.phase, 'active', 'teams.archive(false) restores TaskLifecycle phase')
  for (const sid of Object.values(f.project().memberSessions)) assert.equal(f.orchestrator.getSessionById(sid)?.archived, false)

  await f.service.archive(projectId, true)
  assert.equal(beforeArchiveCalls, 2, 'teams.archive(true) delegates through taskLifecycle once')
  assert.ok(f.project().archivedAt)
  assert.equal(snap().record.phase, 'archived')
  for (const sid of Object.values(f.project().memberSessions)) assert.equal(f.orchestrator.getSessionById(sid)?.archived, true)

  // Crash window recovery: TaskLifecycleStore persisted phase=archived before TeamProject saved archivedAt.
  f.store.saveProject({ ...f.project(), archivedAt: undefined }, false)
  for (const sid of Object.values(f.project().memberSessions)) (f.orchestrator as any).setArchivedValue(sid, false, TEAM_EXECUTION, true)
  const restartedOrch = new Orchestrator(() => agent, new SessionStore(join(f.root, 'sessions.json')), join(f.root, 'artifacts'), join(f.root, 'logs'))
  restartedOrch.loadPersisted()
  const restartedLifecycle = new TaskLifecycleStore(lifecycleDir)
  await restartedLifecycle.hydrate(restartedOrch.managedSessions())
  const restartedStore = new TeamStore(f.root)
  const restartedTeams = new TeamService(restartedOrch, f.spaces, () => [agent], restartedStore)
  try {
    await restartedTeams.recover()
    assert.ok(restartedStore.project(projectId).archivedAt, 'recover reconciles archived TaskLifecycle phase onto TeamProject')
    for (const sid of Object.values(restartedStore.project(projectId).memberSessions)) {
      assert.equal(restartedOrch.getSessionById(sid)?.archived, true, 'all member sessions reflect reconciled archive state')
    }
  } finally {
    restartedTeams.close()
  }
})

await check('legacy project JSON still loads and historical snapshot artifacts stay readable', async f => {
  const dir = join(f.root, 'team-projects')
  const legacy = structuredClone(f.project())
  legacy.id = 'tp_legacy'
  legacy.name = 'Legacy project'
  legacy.finalResult = { deliveredAt: 5, summary: '旧结论', artifactRefs: ['artifact_legacy'], acceptedFindings: ['旧发现'], unresolvedDisagreements: [], validationGaps: ['旧缺口'] }
  legacy.communications = [{ id: 'communication_old', requestId: 'old', requestFingerprint: 'x', runId: 1, memberId: 'alpha', sessionId: f.sid('alpha'), assignmentId: 'assignment_old', attempt: 1, message: '旧消息', state: 'sent', createdAt: 4 }]
  legacy.interactions = [{ id: 'interaction_old', revision: 2, kind: 'leader_question', runId: 1, memberId: 'leader', sessionId: f.sid('leader'), state: 'answered', questions: [{ id: 'q', prompt: '旧问题', answer: '旧答案' }], createdAt: 3 }]
  legacy.artifacts = [{ id: 'artifact_legacy', title: '旧材料', path: join(f.root, 'team-materials', 'tp_legacy', 'artifact_legacy', 'old.md'), snapshot: true, sha256: 'x', createdAt: 2 }]
  writeFileSync(join(dir, 'tp_legacy.json'), JSON.stringify(legacy))
  const reloaded = new TeamStore(f.root).project('tp_legacy')
  assert.equal(reloaded.finalResult?.summary, '旧结论')
  assert.deepEqual(reloaded.finalResult?.acceptedFindings, ['旧发现'])
  assert.equal(reloaded.interactions[0].kind, 'leader_question')
  assert.equal(reloaded.communications?.[0].state, 'sent')
  const legacyService = new TeamService(f.orchestrator, f.spaces, () => [agent], new TeamStore(f.root))
  try {
    const artifact = legacyService.artifact('tp_legacy', 'artifact_legacy')
    assert.equal(artifact.snapshot, true, 'historical snapshot artifacts are returned without workspace path checks')
  } finally { legacyService.close() }
})

await check('idle waiting_user survives restart and user follow-up never appends spurious recovery turn', async f => {
  await f.finish('leader', '请确认以下 4 个细节')
  assert.equal(f.project().status, 'waiting_user')
  const startsBeforeRestart = f.starts.length
  await f.service.recover(); await flush()
  assert.equal(f.project().status, 'waiting_user', 'restart must not mark an idle waiting_user project interrupted')
  assert.equal(f.starts.length, startsBeforeRestart)

  // Even when a project was interrupted/stopped with no pending member work,
  // a user message resumes silently without injecting a trailing recovery wakeup
  // that would displace the Leader real final answer.
  f.service.stop(f.project().id); (f.service as any).tick(); await flush()
  assert.equal(f.project().status, 'interrupted')
  const startsBeforeSend = f.starts.length
  await f.service.send(f.project().id, '按方案 A 推进'); await flush()
  assert.equal(f.starts.length, startsBeforeSend + 1, 'user message starts exactly one Leader turn')
  assert.equal(f.project().inbox.some(e => e.kind === 'recovery'), false, 'user message resume must not enqueue a recovery event')
  await f.finish('leader', '收到，按方案 A 开始推进')
  await flush()
  assert.equal(f.starts.length, startsBeforeSend + 1, 'no spurious post-reply recovery turn runs after Leader finishes')
  assert.equal(f.project().status, 'waiting_user')

  // Manual resume with no interrupted assignments or pending events restores waiting_user silently.
  f.service.stop(f.project().id); (f.service as any).tick(); await flush()
  const startsBeforeManualResume = f.starts.length
  f.service.resume(f.project().id); await flush()
  assert.equal(f.project().status, 'waiting_user')
  assert.equal(f.starts.length, startsBeforeManualResume, 'manual resume with nothing interrupted does not wake Leader')
})

await check('a failed project recovers on the next user message while a member is still running', async f => {
  await f.dispatch('alpha')
  const alphaAssignment = f.project().assignments[0]
  assert.equal(f.orchestrator.getSessionById(f.sid('alpha'))!.status, 'running')
  await f.finish('leader', '', 'failed')
  assert.equal(f.project().status, 'failed')
  assert.ok(f.project().error)
  const alphaStarts = f.starts.filter(id => id === f.sid('alpha')).length

  const startsBeforeSend = f.starts.length
  await f.service.send(f.project().id, '继续推进'); await flush()
  assert.equal(f.project().status, 'running', 'the user message rescues the failed project')
  assert.equal(f.project().error, undefined)
  assert.deepEqual(f.starts.slice(startsBeforeSend), [f.sid('leader')], 'only the Leader turn starts')
  assert.ok(f.service.boardStore.indexSince(f.project(), 0, 200).some(entry => entry.kind === 'project_resumed'))
  assert.equal(f.orchestrator.getSessionById(f.sid('alpha'))!.status, 'running', 'the running member is not interrupted')
  assert.equal(f.project().assignments.find(a => a.id === alphaAssignment.id)!.status, 'running')
  assert.equal(f.starts.filter(id => id === f.sid('alpha')).length, alphaStarts)
  assert.deepEqual(f.steers, [], 'recovery never steers the running member')
  const beta = await f.dispatch('beta')
  assert.equal(f.project().assignments.find(a => a.id === beta.assignmentId)!.status, 'running', 'the Leader can dispatch again')
})

/** End the Leader turn with an abnormal provider stop reason (quota exhaustion) and its session in error. */
function failLeaderTurn(f: Awaited<ReturnType<typeof fixture>>, stopReason = 'quota_exhausted'): void {
  f.record(f.sid('leader'), { type: 'turn_completed', state: 'failed', payload: { turnId: 'turn-quota', stopReason } })
  f.status(f.sid('leader'), 'error')
}

await check('a quota-exhausted Leader recovers on the next user message while a member is still running', async f => {
  await f.dispatch('alpha')
  const alphaSid = f.sid('alpha'), leaderSid = f.sid('leader')
  const alphaAssignment = f.project().assignments.find(a => a.memberId === 'alpha')!
  assert.equal(f.orchestrator.getSessionById(alphaSid)!.status, 'running')
  failLeaderTurn(f)
  assert.equal(f.project().status, 'failed')
  assert.equal(f.project().error, '额度已耗尽，本轮执行被终止。', 'the abnormal stop reason is the visible failure, not a generic message')
  const alphaStarts = f.starts.filter(id => id === alphaSid).length
  const startsBeforeSend = f.starts.length

  await f.service.send(f.project().id, '继续'); await flush()
  assert.equal(f.project().status, 'running', '继续 rescues the quota-failed project')
  assert.equal(f.project().error, undefined)
  assert.deepEqual(f.starts.slice(startsBeforeSend), [leaderSid], 'only the Leader starts a new turn')
  assert.equal(f.orchestrator.getSessionById(alphaSid)!.status, 'running', 'the running member keeps its turn')
  assert.equal(f.project().assignments.find(a => a.id === alphaAssignment.id)!.status, 'running')
  assert.equal(f.starts.filter(id => id === alphaSid).length, alphaStarts, 'the running member is never restarted')
})

await check('a quota-exhausted Leader resumes manually while a member is still running', async f => {
  await f.dispatch('alpha')
  const alphaSid = f.sid('alpha'), leaderSid = f.sid('leader')
  const alphaAssignment = f.project().assignments.find(a => a.memberId === 'alpha')!
  assert.equal((f.service as any).boardActiveTurnSessions.has(alphaSid), true, 'the member turn is tracked while dispatch runs')
  // Both watermarks sit below the Leader's real terminal seq so the quota completion still lands.
  f.store.change(f.project().id, p => { p.lastTerminalSeq = { [alphaSid]: 1, [leaderSid]: 1 } })
  failLeaderTurn(f)
  assert.equal(f.project().status, 'failed')
  assert.equal(f.project().error, '额度已耗尽，本轮执行被终止。')
  const alphaStarts = f.starts.filter(id => id === alphaSid).length
  const leaderStarts = f.starts.filter(id => id === leaderSid).length

  f.service.resume(f.project().id) // a running non-Leader member must not block the recovery
  await flush()
  assert.equal(f.project().status, 'running')
  assert.equal(f.project().error, undefined)
  assert.equal((f.service as any).boardActiveTurnSessions.has(alphaSid), true, 'the running member keeps its board turn guard')
  assert.deepEqual(f.project().lastTerminalSeq, { [alphaSid]: 1 }, 'only idle sessions lose their terminal watermark')
  assert.equal(f.starts.filter(id => id === leaderSid).length, leaderStarts + 1, 'the recovery event wakes the Leader')
  assert.equal(f.project().inbox.find(e => e.kind === 'recovery')!.state, 'consumed', 'the Leader consumed the recovery event')
  const leaderEvents = await f.orchestrator.getEvents(leaderSid)
  assert.match(String(leaderEvents.filter(e => e.type === 'user_message').at(-1)?.payload.text), /项目已从失败状态恢复/)
  assert.equal(f.project().assignments.find(a => a.id === alphaAssignment.id)!.status, 'running')
  assert.equal(f.starts.filter(id => id === alphaSid).length, alphaStarts)

  // The recovered team keeps working: the untouched member turn delivers normally.
  await f.finish('leader', '已恢复')
  const delivered = await f.tool('alpha', 'deliver', { summary: 'Alpha 交付' })
  assert.equal(delivered.delivered, true)
  assert.equal(delivered.pendingUntilTurnEnd, true)
  await f.finish('alpha', 'Alpha 交付完成')
  assert.equal(f.project().assignments.find(a => a.id === alphaAssignment.id)!.status, 'succeeded')
  assert.ok(f.project().inbox.some(e => e.kind === 'result' && /Alpha 交付/.test(e.summary)))
  assert.equal(f.starts.filter(id => id === leaderSid).length, leaderStarts + 2, 'the member delivery wakes the Leader again')
})

await check('resume keeps guarding a busy Leader and in-flight delivery', async f => {
  await f.finish('leader', '', 'failed')
  assert.equal(f.project().status, 'failed')
  const pid = f.project().id
  f.status(f.sid('leader'), 'running')
  assert.throws(() => f.service.resume(pid), /team_still_running/, 'a busy Leader still blocks resume')
  f.status(f.sid('leader'), 'idle')
  ;(f.service as any).delivering.add(pid)
  try { assert.throws(() => f.service.resume(pid), /team_still_running/, 'an in-flight delivery still blocks resume') } finally { (f.service as any).delivering.delete(pid) }
  ;(f.service as any).scheduling.add(pid)
  try { assert.throws(() => f.service.resume(pid), /team_still_running/, 'an in-flight drain still blocks resume') } finally { (f.service as any).scheduling.delete(pid) }
  f.service.resume(pid); await flush()
  assert.equal(f.project().status, 'running')
})

await check('resume keeps refusing an interrupted project while a member still runs', async f => {
  await f.dispatch('alpha')
  const pid = f.project().id
  f.service.stop(pid); (f.service as any).tick(); await flush()
  assert.equal(f.project().status, 'interrupted')
  f.status(f.sid('alpha'), 'running')
  assert.throws(() => f.service.resume(pid), /team_still_running/, 'a busy member blocks an interrupted project resume')
  f.status(f.sid('alpha'), 'idle')
  f.service.resume(pid); await flush()
  assert.notEqual(f.project().status, 'interrupted')
  assert.equal(f.project().assignments[0].status, 'cancelled', 'the stopped assignment stays terminal')
})

await check('a member turn that ends from quota exhaustion records the failure reason', async f => {
  const dispatched = await f.dispatch('alpha')
  const item = f.project().assignments.find(a => a.id === dispatched.assignmentId)!
  assert.equal(item.status, 'running')
  f.record(f.sid('alpha'), { type: 'agent_message', state: 'success', payload: { text: '部分结果', phase: 'final' } })
  f.record(f.sid('alpha'), { type: 'turn_completed', state: 'failed', payload: { turnId: item.turnId, stopReason: 'quota_exhausted' } })
  f.status(f.sid('alpha'), 'idle')
  await flush()
  const failed = f.project().assignments.find(a => a.id === dispatched.assignmentId)!
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, '额度已耗尽，本轮执行被终止。', 'a partial result never hides the quota reason')
  const entry = f.service.boardStore.indexSince(f.project(), 0, 200).find(e => e.kind === 'member_failed' && e.assignmentId === dispatched.assignmentId)!
  assert.equal(entry.status, 'failed')
  assert.equal(f.service.boardStore.detail(f.project(), entry.id).error, '额度已耗尽，本轮执行被终止。')
})

await check('a non-Leader Agent being unavailable never blocks the user from recovering the Leader', async f => {
  await f.finish('leader', '', 'failed')
  assert.equal(f.project().status, 'failed')
  antigravity.authenticationRequired = true
  try {
    assert.throws(() => f.service.resume(f.project().id), /尚未完成登录|不可用/)
    await f.service.send(f.project().id, '继续推进'); await flush()
    assert.equal(f.project().status, 'running')
    assert.equal(f.project().error, undefined)
    assert.ok(f.service.boardStore.indexSince(f.project(), 0, 200).some(entry => entry.kind === 'project_resumed'))
    const beta = await f.dispatch('beta')
    assert.equal(f.project().assignments.find(a => a.id === beta.assignmentId)!.status, 'running', 'the Leader can still dispatch to the available member')
  } finally { delete antigravity.authenticationRequired }
}, { beta: antigravity })

await check('recovering a failed project drops stale automatic events but keeps real results', async f => {
  await f.finish('leader', '', 'failed')
  pendingInbox(f, 'recovery', 'stale automatic recovery')
  pendingInbox(f, 'wakeup', 'stale idle wakeup')
  pendingInbox(f, 'result', 'real undelivered member result')
  const stale = f.project().inbox.filter(e => e.kind !== 'result')
  await f.service.send(f.project().id, '继续推进')
  // Inspect before the scheduled drain: the fresh user turn already owns recovery.
  const inbox = f.project().inbox
  assert.equal(inbox.filter(e => e.kind === 'recovery').at(-1)!.state, 'consumed')
  assert.equal(inbox.filter(e => e.kind === 'wakeup').at(-1)!.state, 'consumed')
  assert.equal(inbox.filter(e => e.kind === 'result').at(-1)!.state, 'pending')
  assert.ok(f.project().handledInboxSeq >= Math.max(...stale.map(e => e.seq)))
  assert.equal(f.project().status, 'running')
  await flush()
  assert.equal(f.project().inbox.filter(e => e.kind === 'result').at(-1)!.state, 'consumed', 'the real result reaches the recovered Leader')
  assert.match(f.steers[0], /real undelivered member result/)
})

await check('a failed project with a stale storage failure recovers once the disk is back', async f => {
  await f.finish('leader', '', 'failed')
  const pid = f.project().id
  const dir = join(f.root, 'team-projects'), backup = dir + '-backup'
  renameSync(dir, backup); writeFileSync(dir, 'disk failure fixture')
  assert.throws(() => f.service.rename(pid, 'Renamed under failure'), /EEXIST|ENOTDIR/)
  assert.equal((f.service as any).storageFailures.has(pid), true)
  rmSync(dir); renameSync(backup, dir)
  await f.service.send(pid, '继续推进'); await flush()
  assert.equal(f.project().status, 'running')
  assert.equal(f.project().error, undefined)
  assert.equal((f.service as any).storageFailures.has(pid), false, 'a successful save clears the stale storage failure')
  assert.ok(f.service.boardStore.indexSince(f.project(), 0, 200).some(entry => entry.kind === 'project_resumed'))
})

await check('a creation failure after member Sessions keeps the runtime bound for recovery', async f => {
  const send = f.orchestrator.sendMessage
  let injected = false
  f.orchestrator.sendMessage = async (...args: any[]) => {
    if (!injected) { injected = true; throw new Error('first Leader turn failed') }
    return (send as any).apply(f.orchestrator, args)
  }
  try {
    await assert.rejects(f.service.create({ teamId: f.team.id, spaceId: f.space.id, prompt: 'Broken creation' }), /first Leader turn failed/)
  } finally { f.orchestrator.sendMessage = send }
  const created = f.store.catalog().projects.find(p => p.goal === 'Broken creation')!
  assert.equal(created.status, 'failed')
  const leaderSid = created.memberSessions[created.team.leaderMemberId]
  assert.ok(teamRuntime(leaderSid)?.leader, 'the runtime is bound before the first send can fail')
  const starts = f.starts.length
  await f.service.send(created.id, '重试'); await flush()
  const recovered = f.store.project(created.id)
  assert.equal(recovered.status, 'running')
  assert.equal(recovered.error, undefined)
  assert.deepEqual(f.starts.slice(starts), [leaderSid])
  assert.ok(f.service.boardStore.indexSince(recovered, 0, 200).some(entry => entry.kind === 'project_resumed'))
})

await check('asynchronous turn preparation blocks team delivery until the real turn mounts', async f => {
  const leaderId = f.sid('leader')
  const pid = f.project().id
  f.status(leaderId, 'idle')
  pendingInbox(f, 'result', 'Member finished')
  assert.equal(f.orchestrator.teamDeliveryBlocked(leaderId), false)
  const expectBlocked = async (label: string) => {
    const before = { starts: f.starts.length, steers: f.steers.length }
    await (f.service as any).deliver(pid)
    assert.deepEqual({ starts: f.starts.length, steers: f.steers.length }, before, label)
  }
  const prepared = prepareRequirementTurn(f.orchestrator.getSessionById(leaderId)!, 'Analyse')
  try {
    assert.equal(f.orchestrator.teamDeliveryBlocked(leaderId), true)
    await expectBlocked('requirement preparation blocks delivery')
  } finally { prepared.complete() }
  assert.equal(f.orchestrator.teamDeliveryBlocked(leaderId), false)
  ;(f.orchestrator as any).worktreeStarts.set(leaderId, Symbol('worktree'))
  try {
    assert.equal(f.orchestrator.teamDeliveryBlocked(leaderId), true)
    await expectBlocked('worktree preparation blocks delivery')
  } finally { (f.orchestrator as any).worktreeStarts.delete(leaderId) }
  ;(f.orchestrator as any).protocolPendingStarts.set(leaderId, Symbol('protocol'))
  try {
    assert.equal(f.orchestrator.teamDeliveryBlocked(leaderId), true)
    await expectBlocked('protocol start blocks delivery')
  } finally { (f.orchestrator as any).protocolPendingStarts.delete(leaderId) }
  ;(f.orchestrator as any).zcodeStarts.set(leaderId, Symbol('zcode'))
  try {
    assert.equal(f.orchestrator.teamDeliveryBlocked(leaderId), true)
    await expectBlocked('zcode start blocks delivery')
  } finally { (f.orchestrator as any).zcodeStarts.delete(leaderId) }
  assert.equal(f.orchestrator.teamDeliveryBlocked(leaderId), false)
  f.status(leaderId, 'running'); await flush()
  assert.equal(f.steers.length, 1, 'the pending result is delivered once the window closes')
  assert.equal(f.project().inbox.find(e => e.kind === 'result')!.state, 'consumed')
})

await check('a send whose history wait spans a team failure still recovers before starting', async f => {
  const leaderId = f.sid('leader')
  await f.finish('leader', '', 'failed')
  assert.equal(f.project().status, 'failed')
  const originalPrepare = (f.orchestrator as any).prepareUserMessageRun
  const originalRecord = (f.orchestrator as any).recordUserMessageAndRun
  const originalGetEvents = f.orchestrator.getEvents
  const runs: string[] = []
  ;(f.orchestrator as any).prepareUserMessageRun = () => ({ route: 'stream', input: { attachments: [] } })
  ;(f.orchestrator as any).recordUserMessageAndRun = (_session: any, prompt: string) => {
    runs.push(prompt)
    f.status(leaderId, 'running')
    f.record(leaderId, { type: 'user_message', payload: { text: prompt } })
    f.record(leaderId, { type: 'turn_started', payload: {} })
    return true
  }
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let reached!: () => void
  const waiting = new Promise<void>(resolve => { reached = resolve })
  let gated = false
  f.orchestrator.getEvents = async (sid: string) => {
    if (!gated) { gated = true; reached(); await gate }
    return originalGetEvents.call(f.orchestrator, sid)
  }
  try {
    const send = Orchestrator.prototype.sendMessage.call(f.orchestrator, leaderId, 'First follow-up')
    await waiting
    assert.equal(f.project().status, 'running', 'the accepted send already recovered the project')
    // A concurrent failure lands while the send still waits on history.
    f.record(leaderId, { type: 'turn_completed', state: 'failed', payload: {} })
    assert.equal(f.project().status, 'failed')
    release()
    await send
    assert.equal(f.project().status, 'running', 'the deferred hook recovers the project before the turn starts')
    assert.equal(f.project().error, undefined)
    assert.deepEqual(runs, ['First follow-up'])
    assert.ok(f.service.boardStore.indexSince(f.project(), 0, 200).some(entry => entry.kind === 'project_resumed'))
    const assignment = await f.dispatch('beta')
    assert.equal(f.project().assignments.find(a => a.id === assignment.assignmentId)!.status, 'running', 'the Leader can dispatch after the deferred recovery')
  } finally {
    release?.()
    f.orchestrator.getEvents = originalGetEvents
    ;(f.orchestrator as any).prepareUserMessageRun = originalPrepare
    ;(f.orchestrator as any).recordUserMessageAndRun = originalRecord
  }
})

await check('forceSend and promoteQueueItem recover a failed project while the Leader turn is running', async f => {
  const leaderId = f.sid('leader')
  const pid = f.project().id
  assert.equal(f.orchestrator.getSessionById(leaderId)!.status, 'running')
  f.store.change(pid, p => { p.status = 'failed'; p.error = 'transient failure' })
  await f.orchestrator.forceSend(leaderId, 'Extra instruction')
  assert.equal(f.project().status, 'running')
  assert.equal(f.project().error, undefined)

  await Orchestrator.prototype.sendMessage.call(f.orchestrator, leaderId, 'Queued after failure')
  assert.equal(f.orchestrator.getQueue(leaderId).length, 1)
  f.store.change(pid, p => { p.status = 'failed'; p.error = 'failed again' })
  const streamer = { steers: [] as string[], isRunning() { return true }, async steer(prompt: string) { this.steers.push(prompt) } }
  ;(f.orchestrator as any).streamers.set(leaderId, streamer)
  try {
    f.orchestrator.promoteQueueItem(leaderId, f.orchestrator.getQueue(leaderId)[0].id)
    await flush()
    assert.equal(f.project().status, 'running')
    assert.equal(f.project().error, undefined)
    assert.deepEqual(streamer.steers, ['Queued after failure'])
  } finally { (f.orchestrator as any).streamers.delete(leaderId) }
})

await check('team delivery only fails the project for committed or unknown errors', async f => {
  const pid = f.project().id
  const leaderId = f.sid('leader')
  const steerTeamMessage = f.orchestrator.steerTeamMessage
  try {
    for (const message of [
      'requires_active_turn', 'team_turn_not_running', 'cannot-steer', 'no_active_turn',
      '原回合已结束，插话未发送', 'Claude 回合已停止', '当前没有可插话的活动回合'
    ]) {
      f.status(leaderId, 'running')
      pendingInbox(f, 'result', 'Pending ' + message)
      f.orchestrator.steerTeamMessage = async () => { throw new Error(message) }
      await (f.service as any).drainProject(pid); await flush()
      assert.equal(f.project().status, 'running', message + ' must stay retryable')
      assert.ok(f.project().inbox.some(e => e.state === 'pending'), 'the undelivered event stays pending')
    }
    // A pre-submit refusal without a known message still carries deliveryState=failed.
    f.status(leaderId, 'running')
    pendingInbox(f, 'result', 'Refused before submit')
    f.orchestrator.steerTeamMessage = async () => { throw Object.assign(new Error('steer refused'), { deliveryState: 'failed' }) }
    await (f.service as any).drainProject(pid); await flush()
    assert.equal(f.project().status, 'running')

    // An unknown delivery after a commit must surface and fail the project.
    f.status(leaderId, 'running')
    pendingInbox(f, 'result', 'Committed but unknown')
    f.orchestrator.steerTeamMessage = async () => { throw new Error('Antigravity 插话已发送，但原回合已结束，送达归属未确认，请核对后重试') }
    await (f.service as any).drainProject(pid); await flush()
    assert.equal(f.project().status, 'failed')
    assert.match(f.project().error!, /送达归属未确认/)
  } finally { f.orchestrator.steerTeamMessage = steerTeamMessage }
})

await check('a delivery that committed before a storage failure still fails the project', async f => {
  const pid = f.project().id
  const saveProject = f.store.saveProject.bind(f.store)
  let injected = false
  f.store.saveProject = ((p: any, semantic?: boolean) => {
    if (!injected && p.inbox.some((e: any) => e.summary === 'committed result' && e.state === 'consumed')) { injected = true; throw new Error('delivery commit save failure') }
    return saveProject(p, semantic as boolean)
  }) as TeamStore['saveProject']
  try {
    pendingInbox(f, 'result', 'committed result')
    assert.equal(f.orchestrator.getSessionById(f.sid('leader'))!.status, 'running')
    await (f.service as any).drainProject(pid); await flush()
    assert.equal(f.project().status, 'failed', 'a committed steer whose bookkeeping failed is not replayable')
    assert.match(f.project().error!, /delivery commit save failure/)
    assert.ok(f.notices.some(text => text.includes('delivery commit save failure')))
  } finally { f.store.saveProject = saveProject as TeamStore['saveProject'] }
})

await check('a late delivery from an older epoch never fails the recovered run', async f => {
  const pid = f.project().id
  const leaderId = f.sid('leader')
  pendingInbox(f, 'result', 'Old member result')
  const oldEvent = f.project().inbox.find(e => e.summary === 'Old member result')!
  const steerTeamMessage = f.orchestrator.steerTeamMessage
  let steerCalls = 0
  let rejectSteer!: (error: Error) => void
  let reached!: () => void
  const started = new Promise<void>(resolve => { reached = resolve })
  try {
    f.orchestrator.steerTeamMessage = () => {
      steerCalls += 1
      reached()
      return new Promise<void>((_, reject) => { rejectSteer = reject })
    }
    await (f.service as any).drainProject(pid)
    await started
    assert.equal(steerCalls, 1)
    assert.equal(f.project().status, 'running')

    // The original Leader turn fails while its delivery is still in flight.
    await f.finish('leader', '', 'failed')
    assert.equal(f.project().status, 'failed')

    // The user message recovers the project into a new delivery epoch.
    await f.service.send(pid, '继续'); await flush()
    assert.equal(f.project().status, 'running')
    assert.equal(f.project().error, undefined)
    assert.equal(f.orchestrator.getSessionById(leaderId)!.status, 'running')

    // The old delivery finally reports an unknown outcome.
    rejectSteer(new Error('Antigravity 插话已发送，但原回合已结束，送达归属未确认，请核对历史后继续'))
    await flush()
    assert.equal(f.project().status, 'running', 'a stale delivery must not fail the recovered run')
    assert.equal(f.project().error, undefined)
    assert.equal(f.project().inbox.find(e => e.eventId === oldEvent.eventId)!.state, 'unknown')
    assert.ok(f.notices.some(text => text.includes('送达归属未确认')), 'the unknown outcome is still reported')
  } finally { f.orchestrator.steerTeamMessage = steerTeamMessage }

  // The recovered run keeps working, and only new events are delivered.
  const assignment = await f.dispatch('beta')
  assert.equal(f.project().assignments.find(a => a.id === assignment.assignmentId)!.status, 'running', 'the recovered Leader can dispatch')
  pendingInbox(f, 'result', 'Fresh member result')
  await (f.service as any).drainProject(pid); await flush()
  assert.equal(f.steers.length, 1)
  assert.match(f.steers[0], /Fresh member result/)
  assert.doesNotMatch(f.steers[0], /Old member result/)
  ;(f.service as any).tick(); await flush()
  assert.equal(f.steers.length, 1, 'the unknown event is never delivered again')
})

await check('acknowledged and unknown deliveries are reconciled after recovery and never re-sent', async f => {
  const pid = f.project().id
  const leaderId = f.sid('leader')
  assert.equal(f.orchestrator.getSessionById(leaderId)!.status, 'running')
  const baseSteer = f.orchestrator.steerTeamMessage
  const saveProject = f.store.saveProject.bind(f.store)
  let steerCalls = 0
  f.orchestrator.steerTeamMessage = (...args: any[]) => { steerCalls += 1; return (baseSteer as any).apply(f.orchestrator, args) }
  try {
    // (A) The steer is acknowledged, but persisting the acknowledgement fails once.
    let commitSaveFailed = false
    f.store.saveProject = ((p: any, semantic?: boolean) => {
      if (!commitSaveFailed && p.inbox.some((e: any) => e.summary === 'commit-lost' && e.state === 'consumed')) {
        commitSaveFailed = true; throw new Error('delivery commit save failure')
      }
      return saveProject(p, semantic as boolean)
    }) as TeamStore['saveProject']
    pendingInbox(f, 'result', 'commit-lost')
    await (f.service as any).drainProject(pid); await flush()
    assert.equal(commitSaveFailed, true)
    assert.equal(steerCalls, 1)
    assert.equal(f.project().status, 'failed')
    assert.equal(f.project().inbox.find(e => e.summary === 'commit-lost')!.state, 'consumed', 'the acknowledged delivery is reconciled with the failure')
    f.store.saveProject = saveProject as TeamStore['saveProject']

    // Recovery must not replay an already acknowledged event.
    await f.service.send(pid, '继续'); await flush()
    assert.equal(f.project().status, 'running')
    assert.equal(f.project().error, undefined)
    assert.equal(f.project().inbox.find(e => e.summary === 'commit-lost')!.state, 'consumed')
    assert.equal(steerCalls, 1, 'an acknowledged event is never delivered twice')
    ;(f.service as any).tick(); await flush()
    assert.equal(steerCalls, 1)

    // (B) An unknown delivery fails the project once and stays unknown after recovery.
    f.orchestrator.steerTeamMessage = async () => {
      steerCalls += 1
      throw new Error('Antigravity 插话已发送，但原回合已结束，送达归属未确认，请核对后重试')
    }
    pendingInbox(f, 'result', 'unknown-result')
    await (f.service as any).drainProject(pid); await flush()
    assert.equal(f.project().status, 'failed')
    assert.equal(f.project().inbox.find(e => e.summary === 'unknown-result')!.state, 'unknown')
    assert.equal(steerCalls, 2)
    f.orchestrator.steerTeamMessage = (...args: any[]) => { steerCalls += 1; return (baseSteer as any).apply(f.orchestrator, args) }
    await f.service.send(pid, '继续'); await flush()
    assert.equal(f.project().status, 'running')
    assert.equal(f.project().inbox.find(e => e.summary === 'unknown-result')!.state, 'unknown', 'recovery never turns an unknown delivery back into pending')
    assert.equal(steerCalls, 2)
    ;(f.service as any).tick(); await flush()
    assert.equal(steerCalls, 2, 'unknown deliveries are never auto-resent')

    // (C) The disk stays broken through failProject: the ledger still dedupes after repair.
    // The `delivering` marker must reach disk first; every later save fails.
    pendingInbox(f, 'result', 'persist-lost')
    let diskBroken = false
    f.store.saveProject = ((p: any, semantic?: boolean) => {
      if (diskBroken) throw new Error('disk unavailable')
      const next = saveProject(p, semantic as boolean)
      if (next.inbox.some((e: any) => e.state === 'delivering')) diskBroken = true
      return next
    }) as TeamStore['saveProject']
    // The scheduler's own finally persist fails too while the disk is broken.
    await (f.service as any).drainProject(pid).catch(() => undefined); await flush()
    assert.equal(steerCalls, 3)
    assert.equal((f.service as any).storageFailures.has(pid), true)
    assert.equal(f.store.project(pid).inbox.find(e => e.summary === 'persist-lost')!.state, 'delivering', 'the failed save leaves the pre-submit marker on disk')
    diskBroken = false
    f.store.saveProject = saveProject as TeamStore['saveProject']
    await f.service.send(pid, '继续'); await flush()
    assert.equal(f.project().status, 'running')
    assert.equal((f.service as any).storageFailures.has(pid), false)
    assert.equal(f.project().inbox.find(e => e.summary === 'persist-lost')!.state, 'consumed', 'the in-memory acknowledgement is reconciled once the disk heals')
    assert.equal(steerCalls, 3, 'a committed delivery is never replayed after a storage failure')
    ;(f.service as any).tick(); await flush()
    assert.equal(steerCalls, 3)
  } finally {
    f.orchestrator.steerTeamMessage = baseSteer
    f.store.saveProject = saveProject as TeamStore['saveProject']
  }
})

/**
 * Start one delivery, persist its `delivering` marker, then lose the disk before
 * the bookkeeping saves. Returns the number of provider submits.
 */
async function startDeliveryThenBreakDisk(f: Awaited<ReturnType<typeof fixture>>, recordTeamEvent: boolean): Promise<number> {
  const pid = f.project().id
  const saveProject = f.store.saveProject.bind(f.store)
  const baseSteer = f.orchestrator.steerTeamMessage
  let steerCalls = 0
  let diskBroken = false
  f.orchestrator.steerTeamMessage = async (sid: string, prompt: string) => {
    steerCalls += 1
    if (recordTeamEvent) f.record(sid, { type: 'system_notice', payload: { kind: 'team_event', text: prompt, source: 'team_event' } })
  }
  f.store.saveProject = ((p: any, semantic?: boolean) => {
    if (diskBroken) throw new Error('disk unavailable')
    const next = saveProject(p, semantic as boolean)
    if (next.inbox.some((e: any) => e.state === 'delivering')) diskBroken = true
    return next
  }) as TeamStore['saveProject']
  try {
    await (f.service as any).drainProject(pid).catch(() => undefined)
    await flush()
  } finally {
    f.store.saveProject = saveProject as TeamStore['saveProject']
    f.orchestrator.steerTeamMessage = baseSteer
  }
  return steerCalls
}

/** Build a second Orchestrator + TeamService over the same on-disk fixture root (no recover yet). */
async function openRestartedTeam(f: Awaited<ReturnType<typeof fixture>>, leaderAgent: AgentDef = deepseekSteer) {
  await f.orchestrator.flushSessionLogs()
  const agents = [agent, leaderAgent].filter((item, index, all) => all.findIndex(candidate => candidate.id === item.id) === index)
  const orchestrator = new Orchestrator(
    id => agents.find(candidate => candidate.id === id),
    new SessionStore(join(f.root, 'sessions.json')),
    join(f.root, 'artifacts'),
    join(f.root, 'logs')
  )
  await orchestrator.loadPersisted()
  const deliveries: string[] = []
  // Replace only the turn transport: a reconciled delivery must never be re-sent.
  orchestrator.sendMessage = async (sid: string) => {
    teamRuntime(sid)?.beforeUserTurn?.()
    const session = orchestrator.getSessionById(sid)
    if (session) (orchestrator as any).setStatus(session, 'running')
  }
  orchestrator.sendTeamMessage = async (_sid: string, prompt: string) => { deliveries.push(prompt) }
  orchestrator.steerTeamMessage = async (_sid: string, prompt: string) => { deliveries.push(prompt) }
  const store = new TeamStore(f.root)
  const teams = new TeamService(orchestrator, f.spaces, () => agents, store)
  const close = async () => {
    teams.close()
    await (orchestrator as any).deepseekEvents.close().catch(() => undefined)
  }
  return { orchestrator, store, teams, deliveries, close }
}

async function restartTeam(f: Awaited<ReturnType<typeof fixture>>, leaderAgent: AgentDef = deepseekSteer, beforeRecover?: (orchestrator: Orchestrator) => void) {
  const restarted = await openRestartedTeam(f, leaderAgent)
  beforeRecover?.(restarted.orchestrator)
  const startedAt = Date.now()
  await restarted.teams.recover()
  return { ...restarted, recoverMs: Date.now() - startedAt }
}

/**
 * Start one idle-Leader delivery, persist its `delivering` marker, then lose the
 * disk before the bookkeeping saves. `receipt` runs the real sendTeamMessage
 * path (which persists an acknowledged-delivery receipt); `user-message` only
 * logs the raw user message that is written before the turn actually runs.
 */
async function startIdleDeliveryThenBreakDisk(f: Awaited<ReturnType<typeof fixture>>, mode: 'receipt' | 'user-message'): Promise<{ eventId: string; leaderId: string }> {
  const pid = f.project().id
  const leaderId = f.sid('leader')
  await f.finish('leader', 'Waiting')
  const summary = mode === 'receipt' ? 'accepted result' : 'logged result'
  pendingInbox(f, 'result', summary)
  const eventId = f.project().inbox.find(e => e.summary === summary)!.eventId
  const saveProject = f.store.saveProject.bind(f.store)
  const original = {
    sendMessage: f.orchestrator.sendMessage,
    sendTeamMessage: f.orchestrator.sendTeamMessage,
    prepare: (f.orchestrator as any).prepareUserMessageRun,
    record: (f.orchestrator as any).recordUserMessageAndRun
  }
  let diskBroken = false
  if (mode === 'receipt') {
    ;(f.orchestrator as any).prepareUserMessageRun = () => ({ route: 'stream', input: { attachments: [] } })
    ;(f.orchestrator as any).recordUserMessageAndRun = (_session: any, prompt: string) => {
      f.status(leaderId, 'running')
      f.record(leaderId, { type: 'user_message', payload: { text: prompt } })
      f.record(leaderId, { type: 'turn_started', payload: {} })
      return true
    }
    f.orchestrator.sendMessage = (sid, prompt, attachments, context, plan, bubble, queue, team) =>
      Orchestrator.prototype.sendMessage.call(f.orchestrator, sid, prompt, attachments, context, plan, bubble, queue, team)
    f.orchestrator.sendTeamMessage = (sid, prompt, attachments, display) =>
      Orchestrator.prototype.sendTeamMessage.call(f.orchestrator, sid, prompt, attachments, display)
  } else {
    // Only the pre-run `user_message` reaches the log: it must never prove delivery.
    f.orchestrator.sendTeamMessage = async (sid: string, prompt: string) => {
      f.record(sid, { type: 'user_message', payload: { text: prompt } })
    }
  }
  f.store.saveProject = ((p: any, semantic?: boolean) => {
    if (diskBroken) throw new Error('disk unavailable')
    const next = saveProject(p, semantic as boolean)
    if (next.inbox.some((e: any) => e.state === 'delivering')) diskBroken = true
    return next
  }) as TeamStore['saveProject']
  try {
    await (f.service as any).drainProject(pid).catch(() => undefined)
    await flush()
  } finally {
    f.store.saveProject = saveProject as TeamStore['saveProject']
    f.orchestrator.sendMessage = original.sendMessage
    f.orchestrator.sendTeamMessage = original.sendTeamMessage
    ;(f.orchestrator as any).prepareUserMessageRun = original.prepare
    ;(f.orchestrator as any).recordUserMessageAndRun = original.record
  }
  return { eventId, leaderId }
}

await check('a delivery interrupted by restart and found in the Leader log stays consumed', async f => {
  const pid = f.project().id
  pendingInbox(f, 'result', 'restart delivered')
  const steerCalls = await startDeliveryThenBreakDisk(f, true)
  assert.equal(steerCalls, 1)
  assert.equal(f.project().inbox.find(e => e.summary === 'restart delivered')!.state, 'delivering', 'the pre-submit marker survives the crash')
  const restarted = await restartTeam(f)
  try {
    const recovered = restarted.store.project(pid)
    assert.equal(recovered.inbox.find(e => e.summary === 'restart delivered')!.state, 'consumed', 'the Leader transcript proves the delivery landed')
    const before = restarted.deliveries.length
    await restarted.teams.send(pid, '继续'); await flush()
    assert.equal(restarted.store.project(pid).status, 'running')
    assert.equal(restarted.deliveries.length, before, 'a delivery reconciled as consumed is never sent twice')
    assert.equal(restarted.store.project(pid).inbox.find(e => e.summary === 'restart delivered')!.state, 'consumed')
  } finally {
    await restarted.close()
    await (f.orchestrator as any).deepseekEvents.close().catch(() => undefined)
  }
}, { leader: deepseekSteer })

await check('a delivery interrupted by restart without a Leader log entry becomes unknown', async f => {
  const pid = f.project().id
  pendingInbox(f, 'result', 'restart lost')
  const steerCalls = await startDeliveryThenBreakDisk(f, false)
  assert.equal(steerCalls, 1)
  assert.equal(f.project().inbox.find(e => e.summary === 'restart lost')!.state, 'delivering', 'the pre-submit marker survives the crash')
  const restarted = await restartTeam(f)
  try {
    const recovered = restarted.store.project(pid)
    assert.equal(recovered.inbox.find(e => e.summary === 'restart lost')!.state, 'unknown', 'an unproven delivery stays unknown instead of pending')
    const before = restarted.deliveries.length
    await restarted.teams.send(pid, '继续'); await flush()
    assert.equal(restarted.store.project(pid).status, 'running')
    assert.equal(restarted.deliveries.length, before, 'an unknown delivery is never auto-resent')
    assert.equal(restarted.store.project(pid).inbox.find(e => e.summary === 'restart lost')!.state, 'unknown')
  } finally {
    await restarted.close()
    await (f.orchestrator as any).deepseekEvents.close().catch(() => undefined)
  }
}, { leader: deepseekSteer })

await check('an AppServer pre-submit steer failure is retryable and never marked unknown', async f => {
  const pid = f.project().id
  const leaderId = f.sid('leader')
  const live = f.orchestrator.getSessionById(leaderId)!
  pendingInbox(f, 'result', 'appserver retry')
  const steerTeamMessage = f.orchestrator.steerTeamMessage
  configureAssistantContextRuntime(id => f.orchestrator.getSessionById(id), () => {})
  // A runner whose config no longer matches the live session makes
  // prepareAssistantMessage throw before any turn/steer RPC is sent.
  const runner = new AppServerRunner(leaderId, { n: 0 }, agent, { ...live.config, workdir: '/tmp/uniagent-pre-submit-mismatch' })
  const raw = runner as any
  raw.threadId = 'thread'
  raw.curTurnId = 'turn'
  let rpcCalls = 0
  raw.transport = { request: async () => { rpcCalls += 1; return {} } }
  const notices: string[] = []
  runner.on('event', (ev: any) => { if (ev.type === 'system_notice') notices.push(String(ev.payload?.text || '')) })
  ;(f.orchestrator as any).streamers.set(leaderId, runner)
  f.orchestrator.steerTeamMessage = (sid, prompt, attachments, target) => Orchestrator.prototype.steerTeamMessage.call(f.orchestrator, sid, prompt, attachments, target)
  try {
    await (f.service as any).drainProject(pid).catch(() => undefined); await flush()
    assert.equal(rpcCalls, 0, 'the failing preparation never reached the provider')
    assert.equal(f.project().status, 'failed')
    assert.match(f.project().error || '', /initialization_binding_changed/)
    assert.equal(f.project().inbox.find(e => e.summary === 'appserver retry')!.state, 'pending', 'a provably unsent steer rolls back to pending')
    assert.ok(notices.some(text => text.includes('被拒绝')), 'the notice reports a rejection: ' + notices.join(' | '))
    assert.ok(!notices.some(text => text.includes('结果未知')))

    // Restore the precondition and retry through the normal user-message path.
    raw.config = { ...live.config }
    await f.service.send(pid, '继续'); await flush()
    assert.equal(f.project().status, 'running')
    assert.equal(rpcCalls, 1, 'the retried delivery reaches the provider exactly once')
    assert.equal(f.project().inbox.find(e => e.summary === 'appserver retry')!.state, 'consumed')
  } finally {
    f.orchestrator.steerTeamMessage = steerTeamMessage
    ;(f.orchestrator as any).streamers.delete(leaderId)
    configureAssistantContextRuntime(() => undefined, () => {})
  }
})

await check('complete refuses while a member result is still being delivered', async f => {
  const pid = f.project().id
  pendingInbox(f, 'result', 'in-flight result')
  const event = () => f.project().inbox.find(e => e.summary === 'in-flight result')!
  const baseSteer = f.orchestrator.steerTeamMessage
  let rejectSteer!: (error: Error) => void
  let reached!: () => void
  const started = new Promise<void>(resolve => { reached = resolve })
  f.orchestrator.steerTeamMessage = () => {
    reached()
    return new Promise<void>((_, reject) => { rejectSteer = reject })
  }
  try {
    await (f.service as any).drainProject(pid)
    await started
    assert.equal(event().state, 'delivering', 'the in-flight delivery is persisted before the RPC')
    await assert.rejects(f.tool('leader', 'complete', { summary: 'premature' }), /pending_results_undelivered/)
    assert.equal(f.project().status, 'running', 'the project stays running instead of swallowing the in-flight result')
    rejectSteer(Object.assign(new Error('pre-submit refusal'), { deliveryState: 'not-submitted' }))
    await flush()
    assert.equal(f.project().status, 'failed')
    assert.equal(event().state, 'pending', 'the unsent result is rolled back instead of consumed')
  } finally { f.orchestrator.steerTeamMessage = baseSteer }
  await f.service.send(pid, '继续'); await flush()
  assert.equal(f.project().status, 'running')
  assert.equal(event().state, 'consumed', 'the recovered delivery is consumed before completing')
  await flush()
  const done = await f.tool('leader', 'complete', { summary: 'Delivered' })
  assert.equal(done.status, 'completed')
})

await check('a stopped team delivery during history wait never marks the event consumed', async f => {
  const pid = f.project().id
  const leaderId = f.sid('leader')
  await f.finish('leader', 'Waiting')
  pendingInbox(f, 'result', 'stopped result')
  const event = () => f.project().inbox.find(e => e.summary === 'stopped result')!
  const original = {
    sendMessage: f.orchestrator.sendMessage,
    sendTeamMessage: f.orchestrator.sendTeamMessage,
    prepare: (f.orchestrator as any).prepareUserMessageRun,
    record: (f.orchestrator as any).recordUserMessageAndRun
  }
  const leaderMessages: string[] = []
  ;(f.orchestrator as any).prepareUserMessageRun = () => ({ route: 'stream', input: { attachments: [] } })
  ;(f.orchestrator as any).recordUserMessageAndRun = (_session: any, prompt: string) => {
    leaderMessages.push(prompt)
    f.status(leaderId, 'running')
    f.record(leaderId, { type: 'user_message', payload: { text: prompt } })
    f.record(leaderId, { type: 'turn_started', payload: {} })
    return true
  }
  f.orchestrator.sendMessage = (sid, prompt, attachments, context, plan, bubble, queue, team) =>
    Orchestrator.prototype.sendMessage.call(f.orchestrator, sid, prompt, attachments, context, plan, bubble, queue, team)
  f.orchestrator.sendTeamMessage = (sid, prompt, attachments, display) =>
    Orchestrator.prototype.sendTeamMessage.call(f.orchestrator, sid, prompt, attachments, display)
  const realGetEvents = f.orchestrator.getEvents.bind(f.orchestrator)
  const fixtureInterrupt = f.orchestrator.interrupt
  // The fixture interrupt only models the status flip; the real one also clears
  // the pending-start token, which is the exact window this race needs.
  f.orchestrator.interrupt = ((sid: string) => {
    ;(f.orchestrator as any).recoveryStartTokens.delete(sid)
    fixtureInterrupt(sid)
  }) as typeof f.orchestrator.interrupt
  let calls = 0
  let release!: () => void
  let reached!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const waiting = new Promise<void>(resolve => { reached = resolve })
  f.orchestrator.getEvents = async (sid: string) => {
    if (sid === leaderId && (f.service as any).delivering.has(pid)) {
      calls += 1
      // Only the sendMessage operation (after `delivering` is persisted) is gated.
      if (calls === 2) { reached(); await gate }
    }
    return realGetEvents(sid)
  }
  try {
    await (f.service as any).drainProject(pid)
    await waiting
    assert.equal(event().state, 'delivering')
    f.service.stop(pid)
    release()
    await flush()
    ;(f.service as any).tick(); await flush()
  } finally {
    f.orchestrator.getEvents = realGetEvents
    f.orchestrator.interrupt = fixtureInterrupt
    f.orchestrator.sendMessage = original.sendMessage
    f.orchestrator.sendTeamMessage = original.sendTeamMessage
    ;(f.orchestrator as any).prepareUserMessageRun = original.prepare
    ;(f.orchestrator as any).recordUserMessageAndRun = original.record
  }
  assert.equal(event().state, 'pending', 'an interrupted send is rolled back, never consumed')
  assert.equal(f.project().status, 'interrupted')
  assert.deepEqual(leaderMessages, [], 'no user message reached the Leader history')
  await f.service.send(pid, '继续'); await flush()
  assert.equal(f.project().status, 'running')
  assert.equal(event().state, 'consumed', 'the result is delivered exactly once after recovery')
})

await check('restart reconciliation never trusts a bare user message', async f => {
  const pid = f.project().id
  const { eventId } = await startIdleDeliveryThenBreakDisk(f, 'user-message')
  assert.equal(f.project().inbox.find(e => e.eventId === eventId)!.state, 'delivering')
  const restarted = await restartTeam(f, agent)
  try {
    const recovered = restarted.store.project(pid)
    assert.equal(recovered.inbox.find(e => e.eventId === eventId)!.state, 'unknown', 'a pre-run user message is not delivery proof')
    const before = restarted.deliveries.length
    await restarted.teams.send(pid, '继续'); await flush()
    assert.equal(restarted.deliveries.length, before, 'an unknown delivery is never auto-resent')
    assert.equal(restarted.store.project(pid).inbox.find(e => e.eventId === eventId)!.state, 'unknown')
  } finally { await restarted.close() }
})

await check('restart reconciliation accepts a persisted delivery receipt', async f => {
  const pid = f.project().id
  const { eventId, leaderId } = await startIdleDeliveryThenBreakDisk(f, 'receipt')
  assert.equal(f.project().inbox.find(e => e.eventId === eventId)!.state, 'delivering')
  assert.ok((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(leaderId)).has(eventId), 'the acknowledged delivery persisted a receipt')
  const restarted = await restartTeam(f, agent)
  try {
    const recovered = restarted.store.project(pid)
    assert.equal(recovered.inbox.find(e => e.eventId === eventId)!.state, 'consumed', 'the receipt proves the delivery landed')
    const before = restarted.deliveries.length
    await restarted.teams.send(pid, '继续'); await flush()
    assert.equal(restarted.deliveries.length, before, 'a consumed delivery is never re-sent')
  } finally { await restarted.close() }
})

await check('restart recovery never blocks on native history for a delivering project', async f => {
  const pid = f.project().id
  const { eventId } = await startIdleDeliveryThenBreakDisk(f, 'receipt')
  const healthy = await f.service.create({ teamId: f.team.id, spaceId: f.space.id, prompt: 'Healthy project' }); await flush()
  assert.ok(['ready', 'running'].includes(healthy.status))
  const restarted = await openRestartedTeam(f, agent)
  let getEventsCalls = 0
  restarted.orchestrator.getEvents = async () => { getEventsCalls += 1; return new Promise<UAEvent[]>(() => {}) }
  try {
    const startedAt = Date.now()
    let timer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      restarted.teams.recover().then(() => 'done' as const),
      new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), 3000); timer.unref?.() })
    ]).finally(() => { if (timer) clearTimeout(timer) })
    const recoverMs = Date.now() - startedAt
    assert.equal(outcome, 'done', 'recover must never wait on native history: ' + recoverMs + 'ms')
    assert.equal(getEventsCalls, 0, 'recover never hydrates native history')
    assert.ok(recoverMs < 2000, 'recover stays far below the timeout: ' + recoverMs + 'ms')
    assert.equal(restarted.store.project(pid).inbox.find(e => e.eventId === eventId)!.state, 'consumed', 'the local receipt reconciled the delivering batch')
    const recoveredHealthy = restarted.store.project(healthy.id)
    assert.equal(recoveredHealthy.error, undefined)
    assert.notEqual(recoveredHealthy.status, 'failed')
    assert.ok(restarted.teams.binding(recoveredHealthy.memberSessions[recoveredHealthy.team.leaderMemberId]).leader, 'the healthy project still recovered normally')
  } finally { await restarted.close() }
})

async function startHungRequirementDelivery(f: Awaited<ReturnType<typeof fixture>>, leaderId: string, summary: string) {
  await f.finish('leader', 'Waiting')
  pendingInbox(f, 'result', summary)
  const session = f.orchestrator.getSessionById(leaderId)!
  const runner = (f.orchestrator as any).ensureMainStreamer(session, agent)
  let providerStarts = 0
  ;(runner as any).startTurn = async () => { providerStarts += 1 }
  let release!: () => void
  let rejectPreparation!: (error: Error) => void
  let reached!: () => void
  const hang = new Promise<void>((resolve, reject) => { release = resolve; rejectPreparation = reject })
  const started = new Promise<void>(resolve => { reached = resolve })
  configureProjectMemoryRuntime(async () => { reached(); await hang })
  const sendMessage = f.orchestrator.sendMessage
  const sendTeamMessage = f.orchestrator.sendTeamMessage
  f.orchestrator.sendMessage = (sid, prompt, attachments, context, plan, bubble, queue, team) =>
    Orchestrator.prototype.sendMessage.call(f.orchestrator, sid, prompt, attachments, context, plan, bubble, queue, team)
  f.orchestrator.sendTeamMessage = (sid, prompt, attachments, display) =>
    Orchestrator.prototype.sendTeamMessage.call(f.orchestrator, sid, prompt, attachments, display)
  await (f.service as any).drainProject(f.project().id)
  await started
  const restore = () => {
    f.orchestrator.sendMessage = sendMessage
    f.orchestrator.sendTeamMessage = sendTeamMessage
    configureProjectMemoryRuntime(undefined)
    ;(f.orchestrator as any).streamers.delete(leaderId)
  }
  return { providerStarts: () => providerStarts, release, rejectPreparation, restore }
}

await check('an async requirement preparation never consumes an idle Leader delivery early', async f => {
  const pid = f.project().id
  const leaderId = f.sid('leader')
  const delivery = await startHungRequirementDelivery(f, leaderId, 'requirement result')
  const event = () => f.project().inbox.find(e => e.summary === 'requirement result')!
  try {
    assert.equal(delivery.providerStarts(), 0, 'the provider never starts while preparation is pending')
    assert.equal(event().state, 'delivering')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(leaderId)).size, 0, 'no receipt before the provider accepts')

    delivery.rejectPreparation(new Error('project memory unavailable'))
    await flush()
    assert.equal(delivery.providerStarts(), 0)
    assert.equal(f.project().status, 'failed')
    assert.equal(event().state, 'pending', 'a failed preparation rolls back instead of consuming')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(leaderId)).size, 0)

    // Fix the preparation and retry the delivery through the user-message recovery path.
    configureProjectMemoryRuntime(async () => undefined)
    ;(f.service as any).prepareLeaderTurn(pid)
    await (f.service as any).drainProject(pid); await flush()
    assert.equal(f.project().status, 'running')
    assert.equal(delivery.providerStarts(), 1, 'the retried delivery starts the provider exactly once')
    assert.equal(event().state, 'consumed')
    assert.ok((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(leaderId)).has(event().eventId), 'the accepted delivery persists a receipt')
  } finally { delivery.restore() }
})

await check('a hung async preparation is never recorded as consumed across restart', async f => {
  const pid = f.project().id
  const leaderId = f.sid('leader')
  const delivery = await startHungRequirementDelivery(f, leaderId, 'hung result')
  try {
    assert.equal(delivery.providerStarts(), 0)
    assert.equal(f.project().inbox.find(e => e.summary === 'hung result')!.state, 'delivering')
    const restarted = await restartTeam(f, agent)
    try {
      assert.equal(delivery.providerStarts(), 0, 'a crash during preparation never started the provider')
      assert.equal(restarted.store.project(pid).inbox.find(e => e.summary === 'hung result')!.state, 'unknown', 'a hung preparation is never recorded as consumed')
    } finally { await restarted.close() }
  } finally {
    delivery.release()
    delivery.restore()
  }
})

await check('an AppServer turn/start submission boundary distinguishes not-submitted from unknown', async f => {
  const pid = f.project().id
  const leaderId = f.sid('leader')
  await f.finish('leader', 'Waiting')
  pendingInbox(f, 'result', 'pre-rpc result')
  const session = f.orchestrator.getSessionById(leaderId)!
  const runner = (f.orchestrator as any).ensureMainStreamer(session, agent)
  const raw = runner as any
  const originalGetEvents = f.orchestrator.getEvents
  const originalInspectOccupancy = (f.orchestrator as any).inspectSessionOccupancy
  const original = { sendMessage: f.orchestrator.sendMessage, sendTeamMessage: f.orchestrator.sendTeamMessage }
  // Avoid scanning the developer machine's real ~/.codex/sessions tree once
  // part (1) records `nativeSessionId = 'thread'`.
  ;(f.orchestrator as any).inspectSessionOccupancy = async () => ({ state: 'unsupported', checkedAt: Date.now() })
  f.orchestrator.sendMessage = (sid, prompt, attachments, context, plan, bubble, queue, team) =>
    Orchestrator.prototype.sendMessage.call(f.orchestrator, sid, prompt, attachments, context, plan, bubble, queue, team)
  f.orchestrator.sendTeamMessage = (sid, prompt, attachments, display) =>
    Orchestrator.prototype.sendTeamMessage.call(f.orchestrator, sid, prompt, attachments, display)
  const settleDelivery = async () => {
    await (f.service as any).drainProject(pid).catch(() => undefined)
    for (let i = 0; i < 20 && ((f.service as any).delivering.has(pid) || (f.orchestrator as any).pendingSends.get(leaderId)); i++) {
      await flush()
    }
    await flush()
  }
  let rpcCalls = 0
  const originalCreateTransport = raw.createTransport
  // ① preparation fails before the turn/start RPC is ever sent.
  raw.createTransport = () => { throw new Error('app-server 启动失败（测试注入）') }
  try {
    await settleDelivery()
    assert.equal(rpcCalls, 0, 'no turn/start RPC before the failure')
    assert.equal(f.project().status, 'failed')
    assert.equal(f.project().inbox.find(e => e.summary === 'pre-rpc result')!.state, 'pending', 'a pre-RPC failure rolls back to pending')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(leaderId)).size, 0)

    // Fix the transport and retry: the provider is started exactly once.
    raw.createTransport = originalCreateTransport
    raw.threadId = 'thread'
    raw.transport = { request: async (method: string) => { if (method === 'turn/start') { rpcCalls += 1; return { turn: { id: 'native-turn' } } } return {} } }
    ;(f.service as any).prepareLeaderTurn(pid)
    await settleDelivery()
    assert.equal(rpcCalls, 1)
    assert.equal(f.project().inbox.find(e => e.summary === 'pre-rpc result')!.state, 'consumed')
    assert.ok((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(leaderId)).has(f.project().inbox.find(e => e.summary === 'pre-rpc result')!.eventId))
    f.status(leaderId, 'idle')
    // The mocked turn/start never delivers a turn/completed notification.
    raw.curTurnId = undefined
    raw.activeTurnToken = undefined

    // ② the turn/start RPC was sent but its outcome is unknown.
    pendingInbox(f, 'result', 'post-rpc result')
    // Keep the injected transport authoritative across the next updateConfig.
    raw.runtimeArgsSnapshot = undefined
    raw.runtimeInstructionsSnapshot = undefined
    raw.transport = { request: async (method: string) => { if (method === 'turn/start') { rpcCalls += 1; throw new Error('turn start boom') } return {} } }
    await settleDelivery()
    assert.equal(rpcCalls, 2)
    assert.equal(f.project().status, 'failed')
    assert.equal(f.project().inbox.find(e => e.summary === 'post-rpc result')!.state, 'unknown', 'a post-RPC failure is unknown, never pending')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(leaderId)).has(f.project().inbox.find(e => e.summary === 'post-rpc result')!.eventId), false)

    // Recovery must not replay an unknown delivery.
    ;(f.service as any).prepareLeaderTurn(pid)
    await settleDelivery()
    assert.equal(f.project().inbox.find(e => e.summary === 'post-rpc result')!.state, 'unknown')
    assert.equal(rpcCalls, 2, 'an unknown submission is never re-sent')
  } finally {
    raw.createTransport = originalCreateTransport
    f.orchestrator.getEvents = originalGetEvents
    ;(f.orchestrator as any).inspectSessionOccupancy = originalInspectOccupancy
    f.orchestrator.sendMessage = original.sendMessage
    f.orchestrator.sendTeamMessage = original.sendTeamMessage
    ;(f.orchestrator as any).streamers.delete(leaderId)
  }
})

/** Prepare an idle-Leader delivery driven by the real send paths and a mounted runner. */
async function mountIdleLeaderDelivery(f: Awaited<ReturnType<typeof fixture>>, summary: string) {
  const pid = f.project().id
  const leaderId = f.sid('leader')
  await f.finish('leader', 'Waiting')
  pendingInbox(f, 'result', summary)
  const session = f.orchestrator.getSessionById(leaderId)!
  const runner = (f.orchestrator as any).ensureMainStreamer(session, agent)
  const raw = runner as any
  const original = {
    sendMessage: f.orchestrator.sendMessage,
    sendTeamMessage: f.orchestrator.sendTeamMessage,
    interrupt: f.orchestrator.interrupt,
    ensureReady: raw.ensureReady
  }
  f.orchestrator.sendMessage = (sid, prompt, attachments, context, plan, bubble, queue, team) =>
    Orchestrator.prototype.sendMessage.call(f.orchestrator, sid, prompt, attachments, context, plan, bubble, queue, team)
  f.orchestrator.sendTeamMessage = (sid, prompt, attachments, display) =>
    Orchestrator.prototype.sendTeamMessage.call(f.orchestrator, sid, prompt, attachments, display)
  // The fixture interrupt only flips status; route it through the mounted runner
  // so the real pre-submit interrupt semantics are exercised.
  f.orchestrator.interrupt = ((sid: string) => {
    ;(f.orchestrator as any).streamers.get(sid)?.interrupt?.()
    return original.interrupt(sid)
  }) as typeof f.orchestrator.interrupt
  const restore = () => {
    f.orchestrator.sendMessage = original.sendMessage
    f.orchestrator.sendTeamMessage = original.sendTeamMessage
    f.orchestrator.interrupt = original.interrupt
    raw.ensureReady = original.ensureReady
    ;(f.orchestrator as any).streamers.delete(leaderId)
  }
  return { pid, leaderId, runner, raw, restore }
}

await check('a stopped AppServer start never submits or consumes the delivery', async f => {
  const delivery = await mountIdleLeaderDelivery(f, 'stopped start')
  const event = () => f.project().inbox.find(e => e.summary === 'stopped start')!
  let rpcCalls = 0
  let releaseReady!: () => void
  delivery.raw.ensureReady = () => new Promise<void>(resolve => { releaseReady = resolve })
  try {
    await (f.service as any).drainProject(delivery.pid)
    await flush()
    assert.equal(event().state, 'delivering', 'the delivery is persisted before the RPC')
    f.service.stop(delivery.pid)
    releaseReady()
    await flush()
    ;(f.service as any).tick(); await flush()
    assert.equal(rpcCalls, 0, 'a stopped start never sends turn/start')
    assert.equal(event().state, 'pending', 'a stopped start rolls back instead of consuming')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).size, 0, 'no receipt for a stopped start')

    // Repair the transport and retry the delivery.
    delivery.raw.ensureReady = async () => undefined
    delivery.raw.threadId = 'thread'
    delivery.raw.curTurnId = undefined
    delivery.raw.activeTurnToken = undefined
    delivery.raw.transport = { request: async (method: string) => { if (method === 'turn/start') { rpcCalls += 1; return { turn: { id: 'native-turn' } } } return {} } }
    ;(f.service as any).prepareLeaderTurn(delivery.pid)
    await (f.service as any).drainProject(delivery.pid); await flush()
    assert.equal(rpcCalls, 1, 'the retried delivery submits exactly once')
    assert.equal(event().state, 'consumed')
  } finally { delivery.restore() }
})

await check('a disconnect during AppServer preparation reports not-submitted instead of unknown', async f => {
  const delivery = await mountIdleLeaderDelivery(f, 'disconnect start')
  const event = () => f.project().inbox.find(e => e.summary === 'disconnect start')!
  let rpcCalls = 0
  let releaseReady!: () => void
  delivery.raw.ensureReady = () => new Promise<void>(resolve => { releaseReady = resolve })
  try {
    await (f.service as any).drainProject(delivery.pid)
    await flush()
    assert.equal(event().state, 'delivering')
    delivery.raw.ensureReady = async () => undefined
    const transport = { request: async () => { rpcCalls += 1; return {} } }
    delivery.raw.connectionGeneration = 7
    delivery.raw.transport = transport
    delivery.raw.onDisconnect(7, transport, 'app-server connection lost')
    await flush()
    assert.equal(rpcCalls, 0, 'disconnect before turn/start never sends the RPC')
    assert.equal(event().state, 'pending', 'a pre-RPC disconnect rolls back instead of becoming unknown')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).size, 0)
  } finally {
    releaseReady()
    await flush()
    delivery.restore()
  }
})

await check('pre-submit runner interrupts and cancellations are reported as not-submitted', async f => {
  // TurnRunner: interrupting while the assistant context is still preparing.
  const turn = new TurnRunner('runner-pre-submit', { n: 0 })
  ;(turn as any).preparingAssistant = true
  const turnEvents: any[] = []
  turn.on('turnNotSubmitted', () => turnEvents.push('turnNotSubmitted'))
  turn.on('done', (payload: any) => turnEvents.push(payload))
  turn.interrupt()
  assert.deepEqual(turnEvents.map(item => item === 'turnNotSubmitted' ? item : 'done'), ['turnNotSubmitted', 'done'])

  // Claude SDK: the send RPC was never issued.
  const claude = new TurnRunner('runner-claude', { n: 0 })
  const claudeEvents: any[] = []
  claude.on('turnNotSubmitted', () => claudeEvents.push('turnNotSubmitted'))
  claude.on('event', (ev: any) => claudeEvents.push(ev))
  ;(claude as any).sdkActive = true
  ;(claude as any).sdkSerial = 0
  ;(claude as any).interrupted = true
  ;(claude as any).sdkSent = false
  await (claude as any).finishClaudeSdk(0)
  assert.ok(claudeEvents.includes('turnNotSubmitted'))
  assert.equal(claudeEvents.find((item: any) => item?.type === 'turn_completed')?.payload?.nativeSubmission, 'not-submitted')

  // Kimi: cancelled before any prompt submission.
  const kimi = new KimiWebRunner('runner-kimi', { n: 0 }, { id: 'kimi', adapter: 'kimi', bin: 'kimi', capabilities: {} } as any, { agentId: 'kimi', workdir: '/tmp' } as any)
  const kimiEvents: any[] = []
  kimi.on('turnNotSubmitted', () => kimiEvents.push('turnNotSubmitted'))
  kimi.on('event', (ev: any) => kimiEvents.push(ev))
  ;(kimi as any).ensureReady = async () => { ;(kimi as any).cancelling = true }
  ;(kimi as any).runtime = { status: async () => ({ busy: false }) }
  await (kimi as any).startTurn('hello')
  assert.ok(kimiEvents.includes('turnNotSubmitted'))
  assert.equal(kimiEvents.find((item: any) => item?.type === 'turn_completed')?.payload?.nativeSubmission, 'not-submitted')

  // Grok: cancelling a hot turn that never submitted the prompt.
  const grok = new GrokACPRunner('runner-grok', { n: 0 }, { id: 'grok', adapter: 'grok', bin: 'grok', capabilities: {} } as any, { agentId: 'grok', workdir: '/tmp' } as any)
  const grokEvents: any[] = []
  grok.on('turnNotSubmitted', () => grokEvents.push('turnNotSubmitted'))
  grok.on('event', (ev: any) => grokEvents.push(ev))
  ;(grok as any).running = true
  ;(grok as any).activeTurn = 1
  ;(grok as any).turnSubmitted = false
  ;(grok as any).connection = null
  ;(grok as any).nativeSessionId = 'grok-native'
  grok.interrupt()
  assert.ok(grokEvents.includes('turnNotSubmitted'))
  assert.equal(grokEvents.find((item: any) => item?.type === 'turn_completed')?.payload?.nativeSubmission, 'not-submitted')
})

await check('pre-submit protocol failures stay retryable and ZCode rejections never consume', async f => {
  const agentDef = { id: 'deepseek', adapter: 'deepseek', bin: 'dsh', capabilities: { protocol: 'web', steer: true } } as any
  const deepseek = new DeepSeekHostRunner('runner-deepseek', { n: 0 }, agentDef, { agentId: 'deepseek', workdir: '/tmp' } as any)
  ;(deepseek as any).running = true
  ;(deepseek as any).autonomous = false
  await assert.rejects(deepseek.startTurn('x'), (error: any) => error?.deliveryState === 'not-submitted')

  const qoder = new QoderRunner('runner-qoder', { n: 0 })
  ;(qoder as any).active = true
  assert.throws(() => qoder.start({ id: 'qoder', adapter: 'qoder', bin: 'qoder', capabilities: {} } as any, { agentId: 'qoder', workdir: '/tmp' } as any, 'x'), (error: any) => error?.deliveryState === 'not-submitted')

  // runZCode: a rejected submit ack must fail the gate as not-submitted.
  const session: any = { id: 'zcode-check', config: { agentId: 'zcode', workdir: '/tmp' }, nativeSessionId: 'zcode-native', zcodeState: { deliveries: [{ queueItemId: 'item-1', phase: 'prepared', submission: { text: 'prompt' } }], suspendedAfterStop: false } }
  const queueItem = { id: 'item-1' }
  const fake: any = {
    teamTurnDeliveryGates: new Map(),
    zcodeStarts: new Map(),
    activeQueueItems: new Map([[session.id, queueItem.id]]),
    queues: new Map([[session.id, [queueItem]]]),
    protocolConfigTails: new Map(),
    sessions: new Map([[session.id, session]]),
    record() {},
    finishFailedTurn() {},
    ensureZCodeRunner: async () => ({
      flushConfig: async () => undefined,
      discoverCapabilities: async () => ({}),
      prepare: () => ({ queueItemId: 'item-1', submission: { text: 'prompt' }, phase: 'prepared' }),
      submit: async () => ({ status: 'rejected' })
    })
  }
  const gate = Orchestrator.prototype.createTeamTurnDeliveryGate.call(fake)
  gate.arm(session.id)
  Orchestrator.prototype.runZCode.call(fake, session, 'prompt', undefined, undefined, gate)
  const zError: any = await gate.promise.catch((error: any) => error)
  assert.equal(zError?.deliveryState, 'not-submitted', 'zcode submit failure is not-submitted: ' + String(zError?.message))
  assert.match(String(zError?.message), /zcode_submit_rejected/)
})

await check('recoveryIntermediate never fails the team project and TEAM_EXECUTION skips errorRecovery', async f => {
  const leaderId = f.sid('leader')
  const pid = f.project().id
  await f.finish('leader', 'Waiting')
  const idleStatus = f.project().status
  ;(f.service as any).onEvent({ sessionId: leaderId, seq: 99001, ts: Date.now(), type: 'error', state: 'failed', payload: { recoveryIntermediate: true, message: 'intermediate' } })
  ;(f.service as any).onEvent({ sessionId: leaderId, seq: 99002, ts: Date.now(), type: 'turn_completed', state: 'failed', payload: { recoveryIntermediate: true } })
  assert.equal(f.project().status, idleStatus, 'recovery intermediate states never fail the project')

  // A TEAM_EXECUTION delivery must not register a recovery turn.
  pendingInbox(f, 'result', 'recovery-gate result')
  const session = f.orchestrator.getSessionById(leaderId)!
  const runner = (f.orchestrator as any).ensureMainStreamer(session, agent)
  ;(runner as any).startTurn = async () => undefined
  const original = { sendMessage: f.orchestrator.sendMessage, sendTeamMessage: f.orchestrator.sendTeamMessage }
  f.orchestrator.sendMessage = (sid, prompt, attachments, context, plan, bubble, queue, team) =>
    Orchestrator.prototype.sendMessage.call(f.orchestrator, sid, prompt, attachments, context, plan, bubble, queue, team)
  f.orchestrator.sendTeamMessage = (sid, prompt, attachments, display) =>
    Orchestrator.prototype.sendTeamMessage.call(f.orchestrator, sid, prompt, attachments, display)
  try {
    await (f.service as any).drainProject(pid); await flush()
    assert.equal(f.project().inbox.find(e => e.summary === 'recovery-gate result')!.state, 'consumed')
    assert.equal((f.orchestrator as any).recoveryTurns.has(leaderId), false, 'team deliveries never hand off to errorRecovery')
  } finally {
    f.orchestrator.sendMessage = original.sendMessage
    f.orchestrator.sendTeamMessage = original.sendTeamMessage
    ;(f.orchestrator as any).streamers.delete(leaderId)
  }
})

/** Deliver to the idle Leader through the real send paths (no transport mocks). */
async function realLeaderDelivery(f: Awaited<ReturnType<typeof fixture>>, summary: string) {
  const pid = f.project().id
  const leaderId = f.sid('leader')
  await f.finish('leader', 'Waiting')
  pendingInbox(f, 'result', summary)
  const original = { sendMessage: f.orchestrator.sendMessage, sendTeamMessage: f.orchestrator.sendTeamMessage }
  f.orchestrator.sendMessage = (...args: any[]) =>
    (Orchestrator.prototype.sendMessage as any).apply(f.orchestrator, args)
  f.orchestrator.sendTeamMessage = (...args: any[]) =>
    (Orchestrator.prototype.sendTeamMessage as any).apply(f.orchestrator, args)
  const event = () => f.project().inbox.find(e => e.summary === summary)!
  return {
    pid, leaderId, event,
    restore: () => { f.orchestrator.sendMessage = original.sendMessage; f.orchestrator.sendTeamMessage = original.sendTeamMessage }
  }
}

/** Mount a real GrokACPRunner bound to the team gate with a real (unstarted) ACPConnection. */
function mountRealAcpRunner(f: Awaited<ReturnType<typeof fixture>>, leaderId: string) {
  const session = f.orchestrator.getSessionById(leaderId)!
  const runner = new GrokACPRunner(leaderId, { n: 0 }, antigravity, session.config, undefined, () => ({}))
  const connection = new ACPConnection({ bin: 'agy', args: [], cwd: f.workspace, env: {}, providerLabel: 'Antigravity' })
  let writeCount = 0
  const originalWrite = connection.write.bind(connection)
  connection.write = (message: any) => { writeCount += 1; return originalWrite(message) }
  const holder = { current: connection }
  ;(runner as any).connect = async () => { ;(runner as any).connection = holder.current; ;(runner as any).nativeSessionId = 'native-acp' }
  ;(runner as any).response = { modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'plan' }] } }
  ;(runner as any).initializeResult = { protocolVersion: 1, agentCapabilities: {}, authMethods: [], _meta: {} }
  ;(f.orchestrator as any).protocolRunners.set(leaderId, runner)
  ;(f.orchestrator as any).bindProtocolRunner(session, runner)
  return {
    runner, connection, holder, writes: () => writeCount,
    restore: () => { ;(f.orchestrator as any).protocolRunners.delete(leaderId); ;(runner as any).disposed = true }
  }
}

await check('an ACP prompt rejected before any write keeps the delivery retryable', async f => {
  const delivery = await realLeaderDelivery(f, 'acp no-write result')
  const mounted = mountRealAcpRunner(f, delivery.leaderId)
  try {
    await (f.service as any).drainProject(delivery.pid)
    await waitFor(() => f.project().status === 'failed', 'the delivery must fail the project')
    assert.equal(delivery.event().state, 'pending', 'nothing was written, so nothing may be consumed')
    assert.equal(mounted.writes(), 0, 'a non-running ACP transport never receives prompt bytes')
    assert.equal(f.project().status, 'failed')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).size, 0, 'no receipt for a non-submission')

    // The user continues; the real agent then signals acceptance.
    let resolvePrompt!: (value: any) => void
    const prompts: string[] = []
    mounted.connection.request = async (method: string) => {
      if (method !== 'session/prompt') throw new Error('unexpected ACP method ' + method)
      prompts.push(method)
      return new Promise<any>(resolve => { resolvePrompt = resolve })
    }
    ;(f.service as any).prepareLeaderTurn(delivery.pid)
    ;(f.service as any).drainProject(delivery.pid)
    for (let i = 0; i < 200 && prompts.length === 0; i++) await flush()
    assert.equal(prompts.length, 1, 'the retried delivery reaches the provider exactly once: ' + JSON.stringify({ state: delivery.event().state, status: f.project().status, notes: f.notices.slice(-3) }))
    mounted.runner.onNotification({ method: 'session/update', params: { sessionId: 'native-acp', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } } } as any)
    await flush()
    assert.equal(delivery.event().state, 'delivering', 'an unowned agent_message_chunk only displays')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).size, 0, 'an unowned chunk writes no receipt')
    resolvePrompt({ stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })
    await waitFor(() => delivery.event().state === 'consumed', 'session/prompt completion consumes the delivery')
    assert.ok((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).has(delivery.event().eventId))
    await flush()
  } finally { mounted.restore(); delivery.restore() }
}, { leader: antigravity })

await check('a written ACP prompt distinguishes a JSON-RPC refusal from a transport loss', async f => {
  const delivery = await realLeaderDelivery(f, 'acp written result')
  const mounted = mountRealAcpRunner(f, delivery.leaderId)
  const withChild = (connection: ACPConnection) => {
    const writes: any[] = []
    ;(connection as any).child = {
      stdin: { write: (chunk: string) => { writes.push(JSON.parse(chunk.trim())); return true } },
      killed: false, pid: 1, kill: () => {}, stdout: { setEncoding: () => {} }, stderr: {}
    }
    return writes
  }
  try {
    // ① written, then the provider rejects the prompt with -32602.
    const writes = withChild(mounted.connection)
    void (f.service as any).drainProject(delivery.pid)
    await waitFor(() => writes.length > 0 || f.project().status === 'failed', 'the prompt write must be attempted')
    assert.equal(writes.length, 1, 'session/prompt is written to the transport: ' + JSON.stringify({ state: delivery.event().state, status: f.project().status, notices: f.notices.slice(-3) }))
    ;(mounted.connection as any).onLine(JSON.stringify({ jsonrpc: '2.0', id: writes[0].id, error: { code: -32602, message: 'invalid params' } }))
    await waitFor(() => f.project().status === 'failed', 'the RPC refusal must fail the project')
    assert.equal(delivery.event().state, 'pending', 'an explicit RPC refusal is retryable')
    assert.equal(f.project().status, 'failed')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).size, 0)

    // ② written, then the transport dies before any agent signal.
    const connection2 = new ACPConnection({ bin: 'agy', args: [], cwd: f.workspace, env: {}, providerLabel: 'Antigravity' })
    const writes2 = withChild(connection2)
    mounted.holder.current = connection2
    ;(f.service as any).prepareLeaderTurn(delivery.pid)
    void (f.service as any).drainProject(delivery.pid)
    await waitFor(() => writes2.length > 0 || f.project().status === 'failed', 'the retried prompt write must be attempted')
    assert.equal(writes2.length, 1)
    ;(connection2 as any).fail(new Error('ACP 进程异常退出'), false)
    await waitFor(() => delivery.event().state === 'unknown' || f.project().status === 'failed', 'the transport loss must settle')
    assert.equal(delivery.event().state, 'unknown', 'a written prompt lost in transport is unknown, never pending')
    assert.equal(f.project().status, 'failed')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).has(delivery.event().eventId), false)

    // Recovery after an unknown submission must not re-send it.
    ;(f.service as any).prepareLeaderTurn(delivery.pid)
    await (f.service as any).drainProject(delivery.pid); await flush()
    assert.equal(delivery.event().state, 'unknown')
    assert.equal(writes2.length, 1, 'an unknown submission is never replayed')
  } finally { mounted.restore(); delivery.restore() }
}, { leader: antigravity })

await check('an ACP delivery only consumes on evidence owned by the current prompt', async f => {
  const delivery = await realLeaderDelivery(f, 'acp ownership result')
  const mounted = mountRealAcpRunner(f, delivery.leaderId)
  const prompts: Array<{ params: any } & ReturnType<typeof deferred<any>>> = []
  mounted.connection.request = (method: string, params: any) => {
    if (method !== 'session/prompt') throw new Error('unexpected ACP method ' + method)
    const pending = deferred<any>()
    prompts.push({ params, ...pending })
    return pending.promise
  }
  const consumed = async () => (await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId))
  try {
    // Turn 1 completes with prompt-1, which must not authorize Turn 2 chatter.
    void (f.service as any).drainProject(delivery.pid)
    await waitFor(() => prompts.length === 1, 'turn1 prompt is written')
    prompts[0].resolve({ stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, _meta: { promptId: 'prompt-1' } })
    await waitFor(() => delivery.event().state === 'consumed', 'turn1 is consumed')

    f.status(delivery.leaderId, 'idle')
    ;(mounted.runner as any).running = false
    pendingInbox(f, 'result', 'acp turn2 result')
    const event2 = () => f.project().inbox.find(e => e.summary === 'acp turn2 result')!
    void (f.service as any).drainProject(delivery.pid)
    await waitFor(() => prompts.length === 2, 'turn2 prompt is written')
    mounted.runner.onNotification({ method: 'session/update', params: { sessionId: 'native-acp', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stale' } }, _meta: { promptId: 'prompt-1' } } } as any)
    mounted.runner.onNotification({ method: 'session/update', params: { sessionId: 'native-acp', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'unowned' } } } } as any)
    await flush()
    assert.equal(event2().state, 'delivering', 'stale or unowned chunks never consume')
    assert.equal((await consumed()).has(event2().eventId), false, 'no receipt from unowned chunks')

    prompts[1].reject(new ACPRemoteError('ACP session/prompt 被远端拒绝（code=-32602）：invalid params', -32602, 'invalid params'))
    await waitFor(() => f.project().status === 'failed', 'the refusal fails the project')
    assert.equal(event2().state, 'pending', 'a pre-execution refusal is retryable')
    assert.equal((await consumed()).has(event2().eventId), false)

    // Retry: only a prompt echo carrying THIS attempt's private deliveryToken proves receipt.
    const tokenOf = (p: any) => /"deliveryToken":"([^"]+)"/.exec(
      (p.prompt as any[]).map(block => block?.text || '').join('\n')
    )![1]
    const token2 = tokenOf(prompts[1].params)
    ;(f.service as any).prepareLeaderTurn(delivery.pid)
    void (f.service as any).drainProject(delivery.pid)
    await waitFor(() => prompts.length === 3, 'turn3 prompt is written')
    const token3 = tokenOf(prompts[2].params)
    assert.notEqual(token3, token2, 'each delivery attempt mints a distinct deliveryToken')
    mounted.runner.onNotification({ method: 'session/update', params: { sessionId: 'native-acp', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'team batch ' + event2().eventId + ' ' + token2 } } } } as any)
    await flush()
    assert.equal(event2().state, 'delivering', 'an echo with only eventId and an older deliveryToken never consumes')
    assert.equal((await consumed()).has(event2().eventId), false)
    mounted.runner.onNotification({ method: 'session/update', params: { sessionId: 'native-acp', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'team batch ' + token3 } } } } as any)
    await waitFor(() => event2().state === 'consumed', 'the owned echo consumes the delivery')
    assert.ok((await consumed()).has(event2().eventId))
    prompts[2].resolve({ stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })
    await flush()
  } finally { mounted.restore(); delivery.restore() }
}, { leader: antigravity })

await check('a late ACP echo from a rejected attempt never consumes a rejected retry', async f => {
  const pid = f.project().id
  const leaderId = f.sid('leader')
  await f.finish('leader', 'Waiting')
  const original = {
    sendMessage: f.orchestrator.sendMessage,
    sendTeamMessage: f.orchestrator.sendTeamMessage,
    steerTeamMessage: f.orchestrator.steerTeamMessage,
  }
  f.orchestrator.sendMessage = (...args: any[]) =>
    (Orchestrator.prototype.sendMessage as any).apply(f.orchestrator, args)
  f.orchestrator.sendTeamMessage = (...args: any[]) =>
    (Orchestrator.prototype.sendTeamMessage as any).apply(f.orchestrator, args)
  f.orchestrator.steerTeamMessage = (...args: any[]) =>
    (Orchestrator.prototype.steerTeamMessage as any).apply(f.orchestrator, args)
  const mounted = mountRealAcpRunner(f, leaderId)
  const teamWrites: Array<{ conn: ACPConnection; message: any }> = []
  let activeTurnWrite: { conn: ACPConnection; message: any } | undefined
  const wireConnection = (conn: ACPConnection): ACPConnection => {
    ;(conn as any).child = {
      stdin: {
        write: (chunk: string) => {
          const message = JSON.parse(chunk.trim())
          const text = (message.params?.prompt as any[] | undefined)?.map(block => block?.text || '').join('\n') || ''
          if (text.includes('team_event：')) teamWrites.push({ conn, message })
          else if (text.includes('开始主回合')) activeTurnWrite = { conn, message }
          else queueMicrotask(() => (conn as any).onLine(JSON.stringify({
            jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
          })))
          return true
        }
      },
      killed: false, pid: 1, kill: () => {}, stdout: { setEncoding: () => {} }, stderr: {}
    }
    ;(conn as any).hardKill = () => {}
    conn.on('notification', (message: any) => {
      if ((mounted.runner as any).connection === conn) (mounted.runner as any).onNotification(message)
    })
    return conn
  }
  let currentConnection = wireConnection(mounted.connection)
  ;(mounted.runner as any).connect = async (_env: any, fingerprint: string) => {
    if ((currentConnection as any).closing || !(currentConnection as any).child) {
      currentConnection = wireConnection(new ACPConnection({ bin: 'agy', args: [], cwd: f.workspace, env: {}, providerLabel: 'Antigravity' }))
    }
    ;(mounted.runner as any).connection = currentConnection
    ;(mounted.runner as any).nativeSessionId = 'native-acp'
    ;(mounted.runner as any).runtimeFingerprint = fingerprint
  }
  const event = () => f.project().inbox.find(e => e.summary === 'acp cross-attempt echo result')!
  const receipt = async () => f.orchestrator.loadAcceptedTeamDeliveryEventIds(leaderId)
  const tokenOf = (p: any) => /"deliveryToken":"([^"]+)"/.exec(
    (p.prompt as any[]).map(block => block?.text || '').join('\n')
  )![1]
  try {
    // Complete Turn 0 so session initialization instructions are confirmed, then open Turn 1.
    await f.orchestrator.sendMessage(leaderId, '初始化回合')
    await waitFor(() => f.orchestrator.getSessionById(leaderId)!.status === 'idle', 'init turn completes')

    await f.orchestrator.sendMessage(leaderId, '开始主回合')
    await waitFor(() => !!activeTurnWrite, 'initial active turn prompt is written')

    // Attempt 1: steer in active Turn 1 fails with a JSON-RPC refusal (-32602).
    pendingInbox(f, 'result', 'acp cross-attempt echo result')
    void (f.service as any).drainProject(pid)
    await waitFor(() => teamWrites.length === 1, 'attempt 1 steer prompt is written')
    const token1 = tokenOf(teamWrites[0].message.params)
    ;(teamWrites[0].conn as any).onLine(JSON.stringify({
      jsonrpc: '2.0', id: teamWrites[0].message.id, error: { code: -32602, message: 'invalid params' }
    }))
    await waitFor(() => f.project().status === 'failed', 'attempt 1 refusal fails the project')
    assert.equal(event().state, 'pending')
    assert.equal((await receipt()).size, 0)

    // Turn 1 finishes on the same ACP connection, then user sends a message to recover.
    ;(activeTurnWrite!.conn as any).onLine(JSON.stringify({
      jsonrpc: '2.0', id: activeTurnWrite!.message.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
    }))
    await waitFor(() => f.orchestrator.getSessionById(leaderId)!.status === 'idle', 'initial turn finishes')

    await f.orchestrator.sendMessage(leaderId, '恢复运行')
    // Attempt 2: idle retry carries a new deliveryToken on the same connection. A late
    // un-ID'd echo from attempt 1 (same eventId + token1) arrives before attempt 2's -32602.
    await waitFor(() => teamWrites.length === 2, 'attempt 2 retry prompt is written')
    assert.equal(teamWrites[1].conn, teamWrites[0].conn, 'attempt 1 and attempt 2 share the same ACPConnection')
    const token2 = tokenOf(teamWrites[1].message.params)
    assert.notEqual(token2, token1)
    ;(teamWrites[1].conn as any).onLine(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'native-acp',
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: JSON.stringify({ eventId: event().eventId, deliveryToken: token1 }) }
        }
      }
    }))
    await flush()
    assert.equal((mounted.runner as any).activePromptEchoText.includes(token1), true, 'late echo reaches onNotification')
    assert.equal(event().state, 'delivering')
    assert.equal((await receipt()).size, 0)
    ;(teamWrites[1].conn as any).onLine(JSON.stringify({
      jsonrpc: '2.0', id: teamWrites[1].message.id, error: { code: -32602, message: 'invalid params' }
    }))
    await waitFor(() => f.project().status === 'failed' && f.orchestrator.getSessionById(leaderId)!.status === 'error', 'attempt 2 refusal fails the project and settles the turn')
    assert.equal(event().state, 'pending', 'rejected retry must stay pending after stale echo')
    assert.equal((await receipt()).size, 0, 'rejected retry must write no receipt after stale echo')

    // User recovers again; attempt 3 mints a 3rd token and consumes only on token3.
    await f.orchestrator.sendMessage(leaderId, '再次恢复')
    await waitFor(() => teamWrites.length === 3, 'attempt 3 retry prompt is written')
    const token3 = tokenOf(teamWrites[2].message.params)
    assert.notEqual(token3, token1)
    assert.notEqual(token3, token2)
    ;(teamWrites[2].conn as any).onLine(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'native-acp',
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: JSON.stringify({ eventId: event().eventId, deliveryToken: token3 }) }
        }
      }
    }))
    await waitFor(() => event().state === 'consumed', 'attempt 3 echo with current token consumes')
    assert.ok((await receipt()).has(event().eventId))
    ;(teamWrites[2].conn as any).onLine(JSON.stringify({
      jsonrpc: '2.0', id: teamWrites[2].message.id, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
    }))
    await waitFor(() => f.orchestrator.getSessionById(leaderId)!.status === 'idle', 'attempt 3 finishes cleanly')
    await flush()
  } finally {
    currentConnection.close()
    f.orchestrator.sendMessage = original.sendMessage
    f.orchestrator.sendTeamMessage = original.sendTeamMessage
    f.orchestrator.steerTeamMessage = original.steerTeamMessage
    mounted.restore()
  }
}, { leader: antigravity })

await check('ACP tombstone saturation marks only the new request not-submitted', async f => {
  const delivery = await realLeaderDelivery(f, 'acp tombstone result')
  const mounted = mountRealAcpRunner(f, delivery.leaderId)
  const writes: any[] = []
  ;(mounted.connection as any).child = {
    stdin: { write: (chunk: string) => { writes.push(JSON.parse(chunk.trim())); return true } },
    killed: false, pid: 1, kill: () => {}, stdout: { setEncoding: () => {} }, stderr: {}
  }
  ;(mounted.connection as any).hardKill = () => {}
  try {
    void (f.service as any).drainProject(delivery.pid)
    await waitFor(() => writes.length === 1, 'the prompt is written')
    const conn = mounted.connection as any
    const need = 256 - conn.pending.size
    for (let i = 0; i < need; i++) conn.tombstones.add(100000 + i)
    const probeError: any = await conn.request('probe', {}).catch((error: any) => error)
    assert.equal(probeError?.deliveryState, 'not-submitted', 'only the never-written request is not-submitted')
    await waitFor(() => f.project().status === 'failed', 'the saturated transport fails the project')
    assert.equal(delivery.event().state, 'unknown', 'the already-written prompt stays unknown')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).size, 0)
    ;(f.service as any).prepareLeaderTurn(delivery.pid)
    await (f.service as any).drainProject(delivery.pid); await flush()
    assert.equal(delivery.event().state, 'unknown', 'an unknown prompt is never replayed')
    assert.equal(writes.length, 1)
  } finally { mounted.restore(); delivery.restore() }
}, { leader: antigravity })

await check('a rejected ACP steer is retryable while a disconnect stays unknown', async f => {
  const delivery = await realLeaderDelivery(f, 'acp steer result')
  const mounted = mountRealAcpRunner(f, delivery.leaderId)
  const prompts: Array<ReturnType<typeof deferred<any>>> = []
  mounted.connection.request = (method: string) => {
    if (method !== 'session/prompt') throw new Error('unexpected ACP method ' + method)
    const pending = deferred<any>()
    prompts.push(pending)
    return pending.promise
  }
  const original = { steerTeamMessage: f.orchestrator.steerTeamMessage, sendMessage: f.orchestrator.sendMessage, sendTeamMessage: f.orchestrator.sendTeamMessage }
  f.orchestrator.steerTeamMessage = (...args: any[]) => (Orchestrator.prototype.steerTeamMessage as any).apply(f.orchestrator, args)
  f.orchestrator.sendMessage = (...args: any[]) => (Orchestrator.prototype.sendMessage as any).apply(f.orchestrator, args)
  f.orchestrator.sendTeamMessage = (...args: any[]) => (Orchestrator.prototype.sendTeamMessage as any).apply(f.orchestrator, args)
  const running = (turn: number) => {
    f.status(delivery.leaderId, 'running')
    ;(mounted.runner as any).running = true
    ;(mounted.runner as any).cancelling = false
    ;(mounted.runner as any).activeTurn = turn
    ;(mounted.runner as any).promptTurnId = turn
    ;(mounted.runner as any).connection = mounted.connection
    ;(mounted.runner as any).nativeSessionId = 'native-acp'
  }
  try {
    running(1)
    void (f.service as any).drainProject(delivery.pid)
    await waitFor(() => prompts.length === 1, 'the steer prompt is written')
    // A complete() while a steering delivery is in flight must stay refused.
    await assert.rejects(f.tool('leader', 'complete', { summary: 'too early' }), /pending_results_undelivered|leader_input_pending|team_turn_not_running/)
    prompts[0].reject(new ACPRemoteError('ACP session/prompt 被远端拒绝（code=-32602）：invalid params', -32602, 'invalid params'))
    await waitFor(() => f.project().status === 'failed', 'the rejected steer fails the project')
    assert.equal(delivery.event().state, 'pending', 'an explicit steer refusal is retryable')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).size, 0)

    ;(f.service as any).prepareLeaderTurn(delivery.pid)
    running(2)
    void (f.service as any).drainProject(delivery.pid)
    await waitFor(() => prompts.length === 2, 'the retried steer is written')
    prompts[1].resolve({ stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })
    await waitFor(() => delivery.event().state === 'consumed', 'the retried steer consumes the delivery')
    assert.ok((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).has(delivery.event().eventId))

    // A disconnect after the steer was written stays unknown and is not replayed.
    running(3)
    pendingInbox(f, 'result', 'acp steer unknown')
    const unknownEvent = () => f.project().inbox.find(e => e.summary === 'acp steer unknown')!
    void (f.service as any).drainProject(delivery.pid)
    await waitFor(() => prompts.length === 3, 'the disconnect steer is written')
    prompts[2].reject(new Error('ACP 进程异常退出'))
    await waitFor(() => f.project().status === 'failed', 'the disconnected steer fails the project')
    assert.equal(unknownEvent().state, 'unknown', 'a written steer lost in transport is unknown')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).has(unknownEvent().eventId), false)
    ;(f.service as any).prepareLeaderTurn(delivery.pid)
    running(4)
    await (f.service as any).drainProject(delivery.pid); await flush()
    assert.equal(unknownEvent().state, 'unknown')
    assert.equal(prompts.length, 3, 'an unknown steer is never replayed')
  } finally {
    f.orchestrator.steerTeamMessage = original.steerTeamMessage
    f.orchestrator.sendMessage = original.sendMessage
    f.orchestrator.sendTeamMessage = original.sendTeamMessage
    mounted.restore(); delivery.restore()
  }
}, { leader: antigravity })

await check('an idle ACP delivery is only confirmed by its private deliveryToken', async f => {
  const delivery = await realLeaderDelivery(f, 'acp idle token result')
  const mounted = mountRealAcpRunner(f, delivery.leaderId)
  const prompts: Array<{ params: any } & ReturnType<typeof deferred<any>>> = []
  mounted.connection.request = (method: string, params: any) => {
    if (method !== 'session/prompt') throw new Error('unexpected ACP method ' + method)
    const pending = deferred<any>()
    prompts.push({ params, ...pending })
    return pending.promise
  }
  const receipt = async () => f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)
  const tokenOf = (prompt: string): string => {
    const match = /"deliveryToken":"([^"]+)"/.exec(prompt)
    assert.ok(match, 'the team_event prompt carries a deliveryToken')
    return match![1]
  }
  try {
    const oldEntry = f.service.boardStore.view(f.project()).entries.at(-1)!.id
    void (f.service as any).drainProject(delivery.pid)
    await waitFor(() => prompts.length === 1, 'the idle prompt is written')
    await waitFor(() => (f.service as any).inFlightDeliveries.has(f.project().id), 'the delivery is registered')
    const staleToken = (f.service as any).inFlightDeliveries.get(f.project().id).token

    // Old board entry without a token, and complete without/wrong token: no confirmation.
    f.status(delivery.leaderId, 'running')
    await f.tool('leader', 'board', { entryId: oldEntry })
    assert.equal(delivery.event().state, 'delivering', 'a plain board read never confirms')
    await assert.rejects(f.tool('leader', 'complete', { summary: 'too early' }), /pending_results_undelivered/)
    assert.equal(f.project().status, 'running')
    await assert.rejects(f.tool('leader', 'complete', { summary: 'wrong', deliveryToken: 'dlv-wrong' }), /pending_results_undelivered/)
    assert.equal((await receipt()).size, 0, 'no receipt before an owner proof')

    // A pre-execution refusal rolls the batch back to pending.
    prompts[0].reject(new ACPRemoteError('ACP session/prompt 被远端拒绝（code=-32602）：invalid params', -32602, 'invalid params'))
    await waitFor(() => f.project().status === 'failed', 'the refusal fails the project')
    assert.equal(delivery.event().state, 'pending')
    assert.equal((await receipt()).size, 0)

    // Retry: the token parsed from the new batch confirms via board.
    ;(f.service as any).prepareLeaderTurn(delivery.pid)
    void (f.service as any).drainProject(delivery.pid)
    await waitFor(() => prompts.length === 2, 'the retried prompt is written')
    const token = tokenOf(String((prompts[1].params.prompt as any[]).map(block => block?.text || '').join('\n')))
    f.status(delivery.leaderId, 'running')
    await assert.rejects(f.tool('leader', 'complete', { summary: 'stale', deliveryToken: staleToken }), /pending_results_undelivered/)
    assert.equal((await receipt()).size, 0)
    await f.tool('leader', 'board', { entryId: oldEntry, deliveryToken: token })
    await waitFor(() => delivery.event().state === 'consumed', 'the matching token confirms the batch')
    assert.ok((await receipt()).has(delivery.event().eventId))
    prompts[1].resolve({ stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })
    await flush()

    // Another batch: complete with its own token succeeds without deadlock.
    f.status(delivery.leaderId, 'idle')
    ;(mounted.runner as any).running = false
    pendingInbox(f, 'result', 'acp idle complete result')
    const completeEvent = () => f.project().inbox.find(e => e.summary === 'acp idle complete result')!
    void (f.service as any).drainProject(delivery.pid)
    await waitFor(() => prompts.length === 3, 'the second idle prompt is written')
    const token2 = tokenOf(String((prompts[2].params.prompt as any[]).map(block => block?.text || '').join('\n')))
    assert.notEqual(token2, token)
    f.status(delivery.leaderId, 'running')
    const completed = await f.tool('leader', 'complete', { summary: '完成', deliveryToken: token2 }) as any
    assert.equal(completed.status, 'completed')
    await waitFor(() => completeEvent().state === 'consumed', 'complete confirms the batch')
    prompts[2].resolve({ stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })
    await flush()
  } finally { mounted.restore(); delivery.restore() }
}, { leader: antigravity })

await check('Codex turn/start refusal stays retryable while a timeout stays unknown', async f => {
  const delivery = await mountIdleLeaderDelivery(f, 'appserver classify result')
  const raw = delivery.raw as any
  const originalInspectOccupancy = (f.orchestrator as any).inspectSessionOccupancy
  ;(f.orchestrator as any).inspectSessionOccupancy = async () => ({ state: 'unsupported', checkedAt: Date.now() })
  const event = () => f.project().inbox.find(e => e.summary === 'appserver classify result')!
  const makeClient = (timeoutMs: number, mode: 'error' | 'success' | 'silent') => {
    const client = new AppServerRpcClient({ bin: 'codex', args: [], cwd: f.workspace, env: {}, timeoutMs })
    const writes: any[] = []
    ;(client as any).child = {
      stdin: { write: (chunk: string) => {
        const message = JSON.parse(chunk.trim())
        writes.push(message)
        if (mode === 'error') queueMicrotask(() => (client as any).onChunk(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'invalid params' } }) + '\n'))
        if (mode === 'success') queueMicrotask(() => (client as any).onChunk(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { turn: { id: 'native-turn' } } }) + '\n'))
        return true
      } },
      killed: false, pid: 1, kill: () => {}, stdout: { setEncoding: () => {}, on: () => {} }, stderr: {}
    }
    return { client, writes }
  }
  const inject = (client: AppServerRpcClient) => {
    raw.transport = client; raw.threadId = 'thread'; raw.readyPromise = null
    raw.runtimeArgsSnapshot = undefined; raw.runtimeInstructionsSnapshot = undefined
  }
  try {
    // ① a server-side JSON-RPC refusal that created no turn.
    const first = makeClient(500, 'error')
    inject(first.client)
    await (f.service as any).drainProject(delivery.pid)
    await waitFor(() => event().state === 'pending' && f.project().status === 'failed', 'turn/start refusal must fail project and keep event pending')
    assert.equal(first.writes.filter(message => message.method === 'turn/start').length, 1)
    assert.equal(event().state, 'pending', 'an explicit turn/start refusal is retryable')
    assert.equal(f.project().status, 'failed')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).size, 0)

    // ② retry succeeds and the delivery is consumed.
    const second = makeClient(500, 'success')
    inject(second.client)
    raw.curTurnId = undefined; raw.activeTurnToken = undefined
    ;(f.service as any).prepareLeaderTurn(delivery.pid)
    await (f.service as any).drainProject(delivery.pid)
    await waitFor(() => event().state === 'consumed', 'retried delivery must become consumed')
    assert.equal(event().state, 'consumed')
    assert.ok((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).has(event().eventId))

    // ③ a turn/start timeout stays unknown and is never replayed.
    f.status(delivery.leaderId, 'idle')
    raw.curTurnId = undefined; raw.activeTurnToken = undefined
    pendingInbox(f, 'result', 'appserver timeout result')
    const timeoutEvent = () => f.project().inbox.find(e => e.summary === 'appserver timeout result')!
    const third = makeClient(40, 'silent')
    inject(third.client)
    await (f.service as any).drainProject(delivery.pid)
    await waitFor(() => timeoutEvent().state === 'unknown' && f.project().status === 'failed', 'turn/start timeout must settle unknown and fail project')
    assert.equal(timeoutEvent().state, 'unknown', 'a timeout is unknown, never retryable')
    assert.equal(f.project().status, 'failed')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).has(timeoutEvent().eventId), false)
    ;(f.service as any).prepareLeaderTurn(delivery.pid)
    await (f.service as any).drainProject(delivery.pid); await flush()
    assert.equal(timeoutEvent().state, 'unknown')
    assert.equal(third.writes.filter(message => message.method === 'turn/start').length, 1, 'an unknown submission is never replayed')
  } finally {
    ;(f.orchestrator as any).inspectSessionOccupancy = originalInspectOccupancy
    delivery.restore()
  }
})

await check('an Antigravity end_turn never confirms a later team steer early', async f => {
  const leaderId = f.sid('leader')
  await f.finish('leader', 'Waiting')
  const mounted = mountRealAcpRunner(f, leaderId)
  const prompts: Array<{ params: any } & ReturnType<typeof deferred<any>>> = []
  mounted.connection.request = (method: string, params: any) => {
    if (method !== 'session/prompt') return Promise.resolve({})
    const pending = deferred<any>()
    prompts.push({ params, ...pending })
    return pending.promise
  }
  const original = { steerTeamMessage: f.orchestrator.steerTeamMessage, sendMessage: f.orchestrator.sendMessage, sendTeamMessage: f.orchestrator.sendTeamMessage }
  f.orchestrator.steerTeamMessage = (...args: any[]) => (Orchestrator.prototype.steerTeamMessage as any).apply(f.orchestrator, args)
  f.orchestrator.sendMessage = (...args: any[]) => (Orchestrator.prototype.sendMessage as any).apply(f.orchestrator, args)
  f.orchestrator.sendTeamMessage = (...args: any[]) => (Orchestrator.prototype.sendTeamMessage as any).apply(f.orchestrator, args)
  const turnState = (turn: number) => {
    f.status(leaderId, 'running')
    ;(mounted.runner as any).running = true
    ;(mounted.runner as any).cancelling = false
    ;(mounted.runner as any).activeTurn = turn
    ;(mounted.runner as any).promptTurnId = turn
    ;(mounted.runner as any).connection = mounted.connection
    ;(mounted.runner as any).nativeSessionId = 'native-acp'
    ;(mounted.runner as any).promptAccepted = false
    ;(mounted.runner as any).antigravitySteer = undefined
  }
  const receipt = async () => f.orchestrator.loadAcceptedTeamDeliveryEventIds(leaderId)
  try {
    // Main Antigravity turn consumes prompt #1 while a team steer becomes prompt #2.
    turnState(1)
    const main = deferred<any>()
    void (mounted.runner as any).consumeAntigravityPrompts(1, main.promise)
    pendingInbox(f, 'result', 'acp steer confirm result')
    void (f.service as any).drainProject(f.project().id)
    await waitFor(() => prompts.length === 1, 'the steer prompt is written')
    // The MAIN prompt completes first: the steer must stay unconfirmed.
    main.resolve({ stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })
    await flush()
    assert.equal(deliveryEvent(f, 'acp steer confirm result').state, 'delivering', 'main end_turn never confirms the steer')
    assert.equal((await receipt()).size, 0)
    prompts[0].reject(new ACPRemoteError('ACP session/prompt 被远端拒绝（code=-32602）：invalid params', -32602, 'invalid params'))
    await waitFor(() => f.project().status === 'failed', 'the steer refusal fails the project')
    assert.equal(deliveryEvent(f, 'acp steer confirm result').state, 'pending')

    // Retry: the steer's own end_turn consumes it.
    ;(f.service as any).prepareLeaderTurn(f.project().id)
    turnState(2)
    void (f.service as any).drainProject(f.project().id)
    await waitFor(() => prompts.length === 2, 'the retried steer is written')
    prompts[1].resolve({ stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } })
    await waitFor(() => deliveryEvent(f, 'acp steer confirm result').state === 'consumed', 'the steer end_turn consumes it')
    assert.ok((await receipt()).has(deliveryEvent(f, 'acp steer confirm result').eventId))

    // Disconnect after the steer was written stays unknown and is not replayed.
    turnState(3)
    pendingInbox(f, 'result', 'acp steer disconnect result')
    void (f.service as any).drainProject(f.project().id)
    await waitFor(() => prompts.length === 3, 'the disconnect steer is written')
    prompts[2].reject(new Error('ACP 进程异常退出'))
    await waitFor(() => f.project().status === 'failed', 'the disconnect fails the project')
    assert.equal(deliveryEvent(f, 'acp steer disconnect result').state, 'unknown')
    ;(f.service as any).prepareLeaderTurn(f.project().id)
    turnState(4)
    await (f.service as any).drainProject(f.project().id); await flush()
    assert.equal(deliveryEvent(f, 'acp steer disconnect result').state, 'unknown')
    assert.equal(prompts.length, 3, 'an unknown steer is never replayed')
  } finally {
    f.orchestrator.steerTeamMessage = original.steerTeamMessage
    f.orchestrator.sendMessage = original.sendMessage
    f.orchestrator.sendTeamMessage = original.sendTeamMessage
    mounted.restore()
  }
}, { leader: antigravity })

await check('AppServer steerFailed during team send rolls back without queueing the team event', async f => {
  const delivery = await mountIdleLeaderDelivery(f, 'appserver steerFailed result')
  const original = { steerTeamMessage: f.orchestrator.steerTeamMessage }
  f.orchestrator.steerTeamMessage = (...args: any[]) =>
    (Orchestrator.prototype.steerTeamMessage as any).apply(f.orchestrator, args)
  try {
    // Force startTurn to emit steerFailed via a lingering curTurnId on an idle session.
    delivery.raw.curTurnId = 'stale-native-turn'
    await (f.service as any).drainProject(delivery.pid)
    for (let i = 0; i < 40 && ((f.service as any).delivering.has(delivery.pid) || (f.orchestrator as any).pendingSends.get(delivery.leaderId)); i++) await flush()
    await flush()
    assert.equal(f.orchestrator.getQueue(delivery.leaderId).length, 0, 'steerFailed on a team send must never queue raw [team_event]')
    assert.equal(deliveryEvent(f, 'appserver steerFailed result').state, 'pending', 'transient steerFailed must roll back to pending for retry')
    assert.equal(f.project().status, 'running')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).size, 0)

    // Clear the stale native turn id and let retry succeed once.
    delivery.raw.curTurnId = undefined
    f.status(delivery.leaderId, 'idle')
    let starts = 0
    delivery.raw.startTurn = async () => { starts += 1 }
    await (f.service as any).drainProject(delivery.pid)
    await waitFor(() => deliveryEvent(f, 'appserver steerFailed result').state === 'consumed', 'retried team delivery consumes after steerFailed rollback')
    assert.equal(starts, 1)
    assert.equal(f.orchestrator.getQueue(delivery.leaderId).length, 0)
  } finally {
    f.orchestrator.steerTeamMessage = original.steerTeamMessage
    delivery.restore()
  }
})

await check('Claude steerInput rejects when sdkActive ends during async preparation', async f => {
  const claudeAgent: AgentDef = {
    id: 'claude', name: 'Claude Code', bin: 'claude', adapter: 'claude', installed: true, models: [],
    capabilities: { steer: true, permissionModes: [{ id: 'full-access', label: 'Full access' }] }
  }
  const f2 = await fixture({ leader: claudeAgent })
  try {
    const leaderId = f2.sid('leader')
    const session = f2.orchestrator.getSessionById(leaderId)!
    const runner = new TurnRunner(leaderId, { n: 0 })
    let sendCalls = 0
    let lookups = 0
    ;(runner as any).sdkActive = true
    ;(runner as any).assistantConfig = session.config
    ;(runner as any).sdk = {
      request: async () => { sendCalls += 1; return {} }
    }
    configureAssistantContextRuntime(id => {
      if (id !== leaderId) return undefined
      lookups += 1
      if (lookups >= 2) (runner as any).sdkActive = false
      return session
    }, () => {})

    const err: any = await runner.steer('[team_event：x]').catch(error => error)
    assert.ok(err instanceof Error, 'steerInput must reject once sdkActive turns false during async prep')
    assert.equal(err?.deliveryState, 'not-submitted', 'aborted steer before sdk.request must be retryable')
    assert.equal(sendCalls, 0, 'sdk.request must not run after sdkActive became false')
    assert.equal(session.promptContext?.pendingInput, undefined, 'delivery.failed(true) must clear pendingInput')
  } finally {
    configureAssistantContextRuntime(() => undefined, () => {})
    f2.close()
  }
})

await check('disposing a session settles an active team delivery gate and Claude busy start never deadlocks', async f => {
  const claudeAgent: AgentDef = {
    id: 'claude', name: 'Claude Code', bin: 'claude', adapter: 'claude', installed: true, models: [],
    capabilities: { steer: true, permissionModes: [{ id: 'full-access', label: 'Full access' }] }
  }
  const fClaude = await fixture({ leader: claudeAgent })
  try {
    // (a) Disposing a Claude team session while a delivery gate is armed settles cleanly without deadlock.
    const pid = fClaude.project().id
    const leaderId = fClaude.sid('leader')
    await fClaude.finish('leader', 'Waiting')
    pendingInbox(fClaude, 'result', 'claude dispose gate result')
    const session = fClaude.orchestrator.getSessionById(leaderId)!
    const claudeRunner = (fClaude.orchestrator as any).ensureTurnRunner(session, claudeAgent)
    ;(claudeRunner as any).start = () => { ;(claudeRunner as any).sdkActive = true }
    ;(claudeRunner as any).disposeClaudeSdk = async () => {}
    fClaude.orchestrator.sendMessage = (sid, prompt, attachments, context, plan, bubble, queue, team) =>
      Orchestrator.prototype.sendMessage.call(fClaude.orchestrator, sid, prompt, attachments, context, plan, bubble, queue, team)
    fClaude.orchestrator.sendTeamMessage = (sid, prompt, attachments, display) =>
      Orchestrator.prototype.sendTeamMessage.call(fClaude.orchestrator, sid, prompt, attachments, display)

    const drainPromise = (fClaude.service as any).drainProject(pid)
    await waitFor(() => (fClaude.orchestrator as any).teamTurnDeliveryGates.has(leaderId), 'claude delivery gate is armed')
    fClaude.orchestrator.disposeSession(leaderId)
    await drainPromise
    await waitFor(() => fClaude.project().status === 'failed' && !(fClaude.service as any).delivering.has(pid), 'claude dispose settles deliver without hanging')
    assert.equal(fClaude.project().inbox.find(e => e.summary === 'claude dispose gate result')!.state, 'unknown', 'disposeSession must not classify an unverified turn as not-submitted')
    assert.equal((await fClaude.orchestrator.loadAcceptedTeamDeliveryEventIds(leaderId)).size, 0)

    // (b) Claude busy start with sdkActive=true synchronously rejects not-submitted and settles runOneShot gate.
    const busyRunner = new TurnRunner('claude-busy-gate', { n: 0 })
    ;(busyRunner as any).sdkActive = true
    assert.throws(
      () => busyRunner.start(claudeAgent, { agentId: 'claude', workdir: fClaude.workspace }, 'busy prompt'),
      (error: any) => error?.deliveryState === 'not-submitted'
    )
    const fake: any = {
      teamTurnDeliveryGates: new Map(),
      runners: new Map(),
      sdkRunners: new Map([['claude-busy-session', busyRunner]]),
      createTeamTurnDeliveryGate: Orchestrator.prototype.createTeamTurnDeliveryGate,
      ensureTurnRunner: () => busyRunner
    }
    const gate = Orchestrator.prototype.createTeamTurnDeliveryGate.call(fake, true)
    assert.throws(
      () => (Orchestrator.prototype as any).runOneShot.call(fake, { id: 'claude-busy-session', config: { agentId: 'claude', workdir: fClaude.workspace } }, claudeAgent, 'busy prompt', undefined, { agentId: 'claude', workdir: fClaude.workspace }, gate),
      (error: any) => error?.deliveryState === 'not-submitted'
    )
    const gateErr: any = await gate.promise.catch((error: any) => error)
    assert.equal(gateErr?.deliveryState, 'not-submitted', 'runOneShot catches sync start error and fails gate retryably')
  } finally {
    fClaude.close()
  }

  // (c) Disposing a Codex team session after turn/start RPC fails the gate as unknown (never not-submitted).
  const delivery = await mountIdleLeaderDelivery(f, 'codex dispose after rpc result')
  const originalInspect = (f.orchestrator as any).inspectSessionOccupancy
  ;(f.orchestrator as any).inspectSessionOccupancy = async () => ({ state: 'unsupported', checkedAt: Date.now() })
  try {
    delivery.raw.threadId = 'thread-dispose'
    delivery.raw.transport = {
      request: async (method: string) => {
        if (method === 'turn/start') return new Promise(() => {})
        return {}
      },
      dispose: async () => {},
      removeAllListeners: () => {}
    }
    const drainPromise = (f.service as any).drainProject(delivery.pid)
    await waitFor(() => (f.orchestrator as any).teamTurnDeliveryGates.has(delivery.leaderId), 'codex delivery gate is armed')
    f.orchestrator.disposeSession(delivery.leaderId)
    await drainPromise
    await waitFor(() => f.project().status === 'failed' && !(f.service as any).delivering.has(delivery.pid), 'codex dispose settles deliver')
    assert.equal(deliveryEvent(f, 'codex dispose after rpc result').state, 'unknown', 'dispose after turn/start stays unknown rather than not-submitted')
    assert.equal((await f.orchestrator.loadAcceptedTeamDeliveryEventIds(delivery.leaderId)).size, 0)
  } finally {
    ;(f.orchestrator as any).inspectSessionOccupancy = originalInspect
    delivery.restore()
  }
})

await check('ZCode early queue bailout never consumes a team event and pre-command submit errors stay retryable', async f => {
  // (a) ZCodeRunner.submit entry validation & uncommitted persist() failure stay not-submitted.
  let persistThrows = false
  let commandCalls = 0
  const zSession: any = {
    id: 'zcode-unit', config: { agentId: 'zcode', workdir: f.workspace, model: 'z-default' }, nativeSessionId: 'native-z',
    zcodeState: { schemaVersion: 1, dataRootId: 'r', workspaceKey: 'k', runtimeFingerprint: 'fp', deliveries: [] }
  }
  const zRunner = new ZCodeRunner({
    session: zSession,
    runtime: { selection: { modelId: 'z-default', reasoningEffort: 'medium' }, models: [] } as any,
    pool: {} as any,
    clientId: 'client-1',
    nextSeq: () => 1,
    persist: () => { if (persistThrows) throw new Error('zcode_persist_failed') },
    mcpServers: () => []
  })
  ;(zRunner as any).state = { inputRouting: { mode: 'startNow' }, control: { phase: 'idle' }, usage: { cumulative: {} } }
  ;(zRunner as any).nativeSelection = () => undefined
  ;(zRunner as any).command = async () => { commandCalls += 1; return { status: 'accepted' } }
  const preparedRecord = zRunner.prepare('item-z', 'hello zcode')
  assert.equal(preparedRecord.phase, 'prepared')

  const invalidPhaseErr: any = await zRunner.submit({ ...preparedRecord, phase: 'sent' }).catch(error => error)
  assert.equal(invalidPhaseErr?.deliveryState, 'not-submitted', 'invalid record entry check must be not-submitted')
  assert.equal(commandCalls, 0)

  persistThrows = true
  const persistErr: any = await zRunner.submit(preparedRecord).catch(error => error)
  assert.equal(persistErr?.deliveryState, 'not-submitted', 'uncommitted persist failure before command must be not-submitted')
  assert.equal(preparedRecord.phase, 'prepared')
  assert.equal(commandCalls, 0)

  // (b) ZCode dispatchPendingQueue bailout on sendTeamMessage must reject not-submitted, leave no queue item and write no receipt.
  const zcodeAgent: AgentDef = {
    id: 'zcode', name: 'ZCode', bin: 'zcode', adapter: 'zcode', installed: true, models: [],
    capabilities: { protocol: 'zcode', steer: true, permissionModes: [{ id: 'full-access', label: 'Full access' }] }
  }
  const fz = await fixture({ leader: zcodeAgent, alpha: zcodeAgent })
  try {
    const zPid = fz.project().id
    const zLeaderId = fz.sid('leader')
    const zAlphaId = fz.sid('alpha')
    await fz.finish('leader', 'Waiting')
    pendingInbox(fz, 'result', 'zcode bailout result')

    fz.orchestrator.sendMessage = (sid, prompt, attachments, context, plan, bubble, queue, team) =>
      Orchestrator.prototype.sendMessage.call(fz.orchestrator, sid, prompt, attachments, context, plan, bubble, queue, team)
    fz.orchestrator.sendTeamMessage = (sid, prompt, attachments, display) =>
      Orchestrator.prototype.sendTeamMessage.call(fz.orchestrator, sid, prompt, attachments, display)

    const originalCommitQueue = (fz.orchestrator as any).commitQueue.bind(fz.orchestrator)
    let commitCalls = 0
    ;(fz.orchestrator as any).commitQueue = (sess: any, items: any[]) => {
      commitCalls += 1
      // Allow initial enqueue and rollback removal; fail the intermediate 'dispatching' commit uncommitted.
      if (commitCalls === 2) throw new Error('simulated_zcode_queue_commit_failure')
      return originalCommitQueue(sess, items)
    }

    await (fz.service as any).drainProject(zPid)
    await waitFor(() => fz.project().status === 'failed' && !(fz.service as any).delivering.has(zPid), 'zcode bailout settles deliver')
    assert.equal(fz.orchestrator.getQueue(zLeaderId).length, 0, 'aborted zcode team delivery must roll back queue item')
    assert.equal(deliveryEvent(fz, 'zcode bailout result').state, 'pending', 'zcode early bailout must never mark consumed')
    assert.equal((await fz.orchestrator.loadAcceptedTeamDeliveryEventIds(zLeaderId)).size, 0, 'zcode early bailout must write no receipt')
    ;(fz.orchestrator as any).commitQueue = originalCommitQueue

    // (c) Non-Leader ZCode member: TEAM_EXECUTION runs instead of hitting team_member_read_only, while normal user dispatch still enforces it.
    const alphaSession = fz.orchestrator.getSessionById(zAlphaId)!
    let memberZCodeStarts = 0
    ;(fz.orchestrator as any).run = (sess: any) => {
      if (sess.id === zAlphaId) { memberZCodeStarts += 1; return true }
      return false
    }
    const queueItem = { id: 'zcode-member-item', state: 'pending' as const, prompt: 'member work', attempts: 0, enqueuedAt: Date.now() }
    originalCommitQueue(alphaSession, [queueItem])
    const nonTeamStarted = (Orchestrator.prototype as any).dispatchPendingQueue.call(fz.orchestrator, alphaSession, undefined, undefined)
    assert.equal(nonTeamStarted, false, 'non-team dispatch on member session must still reject as team_member_read_only')
    assert.equal(memberZCodeStarts, 0)

    const teamStarted = (Orchestrator.prototype as any).dispatchPendingQueue.call(fz.orchestrator, alphaSession, undefined, TEAM_EXECUTION)
    assert.equal(teamStarted, true, 'TEAM_EXECUTION dispatch on ZCode member must bypass team_member_read_only')
    assert.equal(memberZCodeStarts, 1)
  } finally {
    fz.close()
  }
})

function deliveryEvent(f: Awaited<ReturnType<typeof fixture>>, summary: string) {
  const event = f.project().inbox.find(item => item.summary === summary)
  assert.ok(event, 'delivery event exists: ' + summary)
  return event!
}

console.log('team service: ' + passed + ' scenarios passed')
