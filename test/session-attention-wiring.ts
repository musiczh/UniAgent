import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'
import { SessionAttentionBadge } from '../src/main/appNotifications'
import { SessionAttentionStore } from '../src/main/sessionAttentionStore'
import { NativeAutomations } from '../src/main/nativeAutomations'
import { resolveAutomationTaskConfig } from '../src/main/taskScope'
import { teamRowSessionIds } from '../src/shared/teamAttention'
import { isMcpToolApproval } from '../src/shared/questions'
import { asInteractionRequest } from '../src/shared/interactionRequests'
import { sessionActivityStatus } from '../src/shared/sessionStatus'
import { browserRequirementTaskCounts } from '../src/renderer/scopeBrowser'
import { IPC, type NativeAutomationInput, type Session, type UAEvent } from '../src/shared/types'
import type { TeamProject } from '../src/shared/teamTypes'

// Execute the actual main-process initializers, subscriptions and IPC handlers.
// The optional source path lets the same regression verify an isolated Git index.
const source = await readFile(process.env.UA_ATTENTION_WIRING_SOURCE || 'src/main/index.ts', 'utf8')
const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
const variables = new Set(['sessionAttentionStore', 'sessionAttentionReady', 'sessionAttentionLoaded', 'sessionBadge', 'teamRowIds', 'nativeAutomations', 'ACTIVE_BADGE_STATUSES'])
const functions = new Set(['restoreSessionAttention', 'refreshTeamRowIds', 'refreshTeamBadges', 'badgeOwner', 'badgeOwnerId',
  'isTeamMemberSession', 'teamProjectOf', 'badgeSessionStatus', 'shouldRecordEventResult', 'recordAttentionEvent', 'recordAttentionStatus'])
const events = new Set(['sessionCreated', 'sessionArchived', 'sessionDeleted', 'sideStatus', 'sessionUpdated'])
const selected: string[] = []
const references = (node: ts.Node, name: string): boolean => ts.isIdentifier(node) && node.text === name || !!ts.forEachChild(node, child => references(child, name) || undefined)
for (const statement of ast.statements) {
  if (ts.isVariableStatement(statement) && statement.declarationList.declarations.some(declaration => variables.has(declaration.name.getText(ast)))) selected.push(statement.getText(ast))
  if (ts.isFunctionDeclaration(statement) && statement.name && functions.has(statement.name.text)) selected.push(statement.getText(ast))
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue
  const call = statement.expression, target = call.expression.getText(ast)
  const event = call.arguments[0]
  if (target === 'refreshTeamRowIds' || target === 'teams.on' && references(call, 'refreshTeamRowIds') || target === 'orchestrator.on' && event && ts.isStringLiteral(event) && events.has(event.text) && references(call, 'sessionBadge')) selected.push(statement.getText(ast))
}
const register = ast.statements.find((statement): statement is ts.FunctionDeclaration => ts.isFunctionDeclaration(statement) && statement.name?.text === 'registerIpc')
for (const statement of register?.body?.statements || []) {
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue
  const call = statement.expression, channel = call.arguments[0]
  if (call.expression.getText(ast) === 'ipcMain.handle' && channel && ts.isPropertyAccessExpression(channel) && ['sessionAttentionGet', 'sessionBadgeVisible'].includes(channel.name.text)) selected.push(statement.getText(ast))
}

const directory = await mkdtemp(join(tmpdir(), 'uniagent-attention-wiring-'))
const session: Session = { id: 'task', title: 'task', status: 'idle', createdAt: 1, config: { agentId: 'codex', workdir: '/fixture' } }
const sessions = new Map([[session.id, session]])
const handlers = new Map<string, (...args: any[]) => any>(), badges: string[] = [], errors: unknown[] = []
const pushes: Array<{ channel: string; session: Session }> = []
let focused = false
const orchestrator = Object.assign(new EventEmitter(), {
  getSessionById: (id: string) => sessions.get(id), managedSessions: () => [...sessions.values()],
  getEvents: async () => [], getSideEvents: () => [],
  createSession: (config: Session['config'], title: string) => {
    const created: Session = { id: `scheduled-${sessions.size}`, title, config, status: 'draft', createdAt: Date.now() }
    sessions.set(created.id, created)
    orchestrator.emit('sessionCreated', created)
    created.status = 'running'
    orchestrator.emit('statusChange', { sessionId: created.id, status: created.status })
    return created
  }
})
let teamProjects: TeamProject[] = []
// A previously failed team is part of the startup snapshot: the unread ledger must restore it
// as already read instead of treating the native/effective status mismatch as a new failure.
const teamProject = (patch: Partial<TeamProject> = {}): TeamProject => ({
  id: 'tp-team', revision: 1, name: '团队任务', goal: '梳理团队能力', spaceId: 'p', spaceRoots: ['/fixture'],
  teamId: 'team', team: { id: 'team', revision: 1, name: '团队', description: '', rules: '', leaderMemberId: 'lead',
    members: [], limits: { concurrency: 0, maxAssignments: 0, taskMinutes: 0, runMinutes: 0 }, status: 'active', createdAt: 1, updatedAt: 1 },
  memberSessions: { lead: 'team-leader', writer: 'team-member' }, runId: 1, status: 'waiting_members', phase: '执行', summary: '',
  sharedContext: { brief: '', decisions: [], openQuestions: [] }, assignments: [], inbox: [], inboxSeq: 0, handledInboxSeq: 0,
  interactions: [], artifacts: [], messages: [], previousResults: [], createdAt: 1, updatedAt: 1, activeMs: 0, ...patch
})
const teamSession = (id: string, teamProjectId: string, isLeader: boolean, status: Session['status']): Session => ({
  id, title: id, status, createdAt: 2, nativeSessionId: 'native-' + id,
  teamBinding: { teamProjectId, memberId: isLeader ? 'lead' : 'writer', ...(isLeader ? { isLeader: true } : {}) },
  config: { agentId: 'codex', workdir: '/fixture', requirementId: 'r' }
})
const oldLeader = teamSession('old-leader', 'tp-old', true, 'idle'), oldMember = teamSession('old-member', 'tp-old', false, 'idle')
sessions.set(oldLeader.id, oldLeader); sessions.set(oldMember.id, oldMember)
teamProjects = [teamProject({ id: 'tp-old', status: 'failed', error: '上次执行失败', memberSessions: { lead: oldLeader.id, writer: oldMember.id } })]
const teams = Object.assign(new EventEmitter(), { store: { projectList: () => teamProjects } })
const noop = () => {}
const context = vm.createContext({
  SessionAttentionBadge, SessionAttentionStore, teamRowSessionIds, IPC, join, structuredClone,
  sessionActivityStatus, isMcpToolApproval, asInteractionRequest,
  resolveUserDataHome: () => directory, startupSessionHydration: Promise.resolve(),
  process: { platform: 'darwin' }, app: { dock: { setBadge: (text: string) => badges.push(text) } },
  mainWindow: { isDestroyed: () => false, isFocused: () => focused, isVisible: () => true, isMinimized: () => false,
    webContents: { send: (channel: string, session: Session) => pushes.push({ channel, session: structuredClone(session) }) } },
  NativeAutomations: class extends NativeAutomations {
    constructor(runtime: ConstructorParameters<typeof NativeAutomations>[0]) { super(runtime, join(directory, 'automations.json')) }
  },
  awaitAgentReady: async () => {}, validateNativeAutomation: (input: NativeAutomationInput) => input,
  resolveSessionConfig: (config: Session['config']) => config, resolveAutomationTaskConfig,
  requirements: { get: (id: string) => ({ id, name: '定时需求', projectId: 'p', status: 'active' }) },
  projects: { get: (id: string) => id === 'p' }, isRequirementsEnabled: () => true, projectArchived: () => false,
  nativeAutomationError: async () => undefined,
  orchestrator, teams, ipcMain: { handle: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler) },
  assertTrustedCapabilitySyncIpc: noop, recordRuntime: (...args: unknown[]) => errors.push(args),
  comments: { syncPermissions: async () => {} }, feishuBridge: { handleSessionUpdated: noop }, assistantFeishuBridge: { handleSessionUpdated: noop },
  handoffTaskStore: { isActive: () => false, removeSession: noop }, handoffWaits: new Map(), handoffSessions: new Map()
})
let store: SessionAttentionStore | undefined
let automations: NativeAutomations | undefined
const originalNow = Date.now
try {
  vm.runInContext(ts.transpileModule(selected.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText, context)
  assert.ok(handlers.has(IPC.sessionAttentionGet), 'the attention IPC must be registered before the startup IPC is invoked')
  assert.ok(handlers.has(IPC.sessionBadgeVisible))
  const snapshot = () => handlers.get(IPC.sessionAttentionGet)!({}, { unread: {}, pending: {} })
  assert.deepEqual((await snapshot()).unreadBySession, {})
  store = vm.runInContext('sessionAttentionStore', context)
  const badge: SessionAttentionBadge = vm.runInContext('sessionBadge', context)
  orchestrator.emit('sessionCreated', session)
  const update = (patch: Partial<Session>) => { Object.assign(session, patch); orchestrator.emit('sessionUpdated', { session }) }
  update({ status: 'running' }); update({ status: 'completed' })
  assert.deepEqual((await snapshot()).unreadBySession, { task: 'main' }, 'session snapshots drive the same Dock ledger')
  focused = true
  await handlers.get(IPC.sessionBadgeVisible)!({}, session.id)
  assert.deepEqual((await snapshot()).unreadBySession, {})
  focused = false
  await handlers.get(IPC.sessionBadgeVisible)!({}, null)
  orchestrator.emit('sideStatus', { sessionId: session.id, status: 'running' })
  orchestrator.emit('sideStatus', { sessionId: session.id, status: 'idle' })
  assert.deepEqual((await snapshot()).unreadBySession, { task: 'side' }, 'side status subscriptions reach the unread ledger')
  assert.equal(vm.runInContext("badgeOwnerId('task')", context), session.id, 'owner lookup does not recursively remap the ledger')
  const completed: UAEvent = { sessionId: session.id, seq: 10, ts: 10, type: 'turn_completed', state: 'success', payload: {} }
  badge.handleEvent(completed, session, 'side')
  session.archived = true; orchestrator.emit('sessionArchived', session.id); orchestrator.emit('sessionUpdated', { session })
  assert.deepEqual((await snapshot()).unreadBySession, {})
  update({ archived: false })
  badge.handleEvent(completed, session, 'side')
  assert.deepEqual((await snapshot()).unreadBySession, {}, 'the archive event and subsequent snapshot retain old read identities')
  orchestrator.emit('sessionDeleted', session.id)
  assert.deepEqual((await snapshot()).unreadBySession, {}, 'deletion executes without an unrelated session variable')
  assert.equal(badges.at(-1), '')
  assert.deepEqual(errors, [])
  automations = vm.runInContext('nativeAutomations', context)
  let now = originalNow()
  Date.now = () => now
  const input: NativeAutomationInput = { name: '定时检查', prompt: '检查需求进展', schedule: `ONCE:${new Date(now + 1000).toISOString()}`,
    agentId: 'codex', taskScope: { kind: 'requirement', requirementId: 'r' }, permissionMode: 'read-only' }
  automations!.create(input)
  automations!.create({ ...input, name: '定时报告', prompt: '生成需求报告' })
  now += 1000
  automations!.start()
  for (let attempt = 0; attempt < 100 && automations!.list().some(task => !task.lastSessionId); attempt++) await new Promise(resolve => setTimeout(resolve, 10))
  automations!.stop()
  const scheduledIds = automations!.list().map(task => task.lastSessionId)
  assert.ok(scheduledIds.every(Boolean), 'both due plans create their execution sessions')
  const created = pushes.filter(push => push.channel === IPC.sessionCreated && scheduledIds.includes(push.session.id)).map(push => push.session)
  assert.deepEqual(created.map(session => session.id).sort(), [...scheduledIds].sort(), 'both scheduled sessions must reach the renderer without waiting for a session update or refresh')
  assert.ok(created.every(session => session.config.requirementId === 'r' && session.status === 'running'))
  assert.deepEqual(browserRequirementTaskCounts(created, {}, {}, {}).get('r'), { running: 2, acceptance: 0, waiting: 0, unread: 0 }, 'scheduled session notifications supply both tasks to the requirement counter')
  assert.deepEqual(errors, [])

  // An Agent team owns the task lifecycle; a native Leader turn ending inside it is not a result.
  const dockBadge = () => badges.at(-1)
  const unreadRows = async () => (await snapshot()).unreadBySession
  const recordAttentionEvent = vm.runInContext('recordAttentionEvent', context) as (ev: UAEvent, owner: Session | undefined) => void
  const recordAttentionStatus = vm.runInContext('recordAttentionStatus', context) as (session: Session | undefined, status: Session['status']) => void

  // The restored failed team stays read; an unrelated team change must not revive it.
  teams.emit('changed')
  assert.equal(dockBadge(), '', 'restarting does not invent attention for an already read failed team')
  assert.deepEqual(await unreadRows(), {}, 'an unrelated team change must not turn a restored failed team into new unread')

  const teamLeader = teamSession('team-leader', 'tp-team', true, 'draft'), teamMember = teamSession('team-member', 'tp-team', false, 'draft')
  sessions.set(teamLeader.id, teamLeader); sessions.set(teamMember.id, teamMember)
  const project = teamProject({ status: 'initializing' })
  teamProjects = [...teamProjects, project]
  teams.emit('changed')
  const setTeamStatus = (patch: Partial<TeamProject>) => { Object.assign(project, patch); teams.emit('changed') }
  const requirementCounts = async () => browserRequirementTaskCounts([teamLeader],
    { [teamLeader.id]: sessionActivityStatus(teamLeader, project, [...sessions.values()]) }, {}, await unreadRows()).get('r')

  orchestrator.emit('sessionCreated', teamLeader)
  orchestrator.emit('sessionCreated', teamMember)
  assert.equal(dockBadge(), '', 'creating a team is not a finished task')
  setTeamStatus({ status: 'ready' })
  teamLeader.status = 'running'; orchestrator.emit('sessionUpdated', { session: teamLeader })
  teamMember.status = 'running'; orchestrator.emit('sessionUpdated', { session: teamMember })
  setTeamStatus({ status: 'waiting_members' })
  teamLeader.status = 'idle'; orchestrator.emit('sessionUpdated', { session: teamLeader })
  recordAttentionEvent({ sessionId: teamLeader.id, seq: 20, ts: 20, type: 'turn_completed', state: 'success', payload: {} }, teamLeader)
  assert.equal(dockBadge(), '', 'a Leader round that ended while members work is not a finished task')
  assert.deepEqual(await unreadRows(), {}, 'waiting for members leaves no unread row anywhere')
  assert.deepEqual(await requirementCounts(), { running: 1, acceptance: 0, waiting: 0, unread: 0 }, 'the requirement counter shows only the running team')

  teamMember.status = 'completed'; orchestrator.emit('sessionUpdated', { session: teamMember })
  recordAttentionEvent({ sessionId: teamMember.id, seq: 21, ts: 21, type: 'turn_completed', state: 'success', payload: {} }, teamMember)
  recordAttentionEvent({ sessionId: teamMember.id, seq: 22, ts: 22, type: 'error', state: 'failed', payload: { message: '成员执行失败' } }, teamMember)
  const memberQuestion: UAEvent = { sessionId: teamMember.id, seq: 23, ts: 23, type: 'approval_request', state: 'pending',
    payload: { kind: 'question', requestId: 'member-question', params: { questions: [{ id: 'scope', question: '继续吗' }] } } }
  recordAttentionEvent(memberQuestion, teamMember)
  const memberAsyncQuestion: UAEvent = { sessionId: teamMember.id, seq: 26, ts: 26, type: 'agent_message', state: 'running',
    payload: { id: 'member-async-question', delivery: 'async', questions: [{ id: 'detail', question: '确认细节？' }] } }
  recordAttentionEvent(memberAsyncQuestion, teamMember)
  assert.equal(dockBadge(), '', 'member deliveries, failures, native questions and streamed async questions never reach the user')
  assert.deepEqual(await unreadRows(), {})

  const memberApproval: UAEvent = { sessionId: teamMember.id, seq: 24, ts: 24, type: 'approval_request', state: 'pending',
    payload: { kind: 'command', requestId: 'member-approval', params: { command: 'rm -rf build' } } }
  recordAttentionEvent(memberApproval, teamMember)
  assert.equal(dockBadge(), '1', 'a real member permission approval still needs the user')
  assert.deepEqual(await unreadRows(), { 'team-leader': 'main' }, 'a member approval belongs to the visible Leader row')
  recordAttentionEvent({ ...memberApproval, seq: 25, ts: 25, state: 'success', payload: { ...memberApproval.payload, submittedAnswer: { action: 'accept' } } }, teamMember)
  assert.equal(dockBadge(), '', 'answering the member approval clears the same row')

  for (const status of ['completed', 'failed', 'interrupted'] as const) {
    teamMember.status = 'running'; orchestrator.emit('sessionUpdated', { session: teamMember })
    setTeamStatus({ status: 'waiting_members' })
    teamLeader.status = 'idle'; orchestrator.emit('sessionUpdated', { session: teamLeader })
    assert.equal(dockBadge(), '', status + ': waiting for members keeps the team read')
    teamMember.status = 'idle'
    setTeamStatus({ status })
    assert.equal(dockBadge(), '1', status + ': finishing the team marks one unread result')
    if (status !== 'completed') continue
    assert.deepEqual(await unreadRows(), { 'team-leader': 'main' })
    assert.deepEqual(await requirementCounts(), { running: 0, acceptance: 1, waiting: 0, unread: 0 }, 'a finished team asks for acceptance instead of running work')
    focused = true
    await handlers.get(IPC.sessionBadgeVisible)!({}, teamLeader.id)
    assert.equal(dockBadge(), '', 'opening the Leader row reads the finished team')
    focused = false
    await handlers.get(IPC.sessionBadgeVisible)!({}, null)
  }
  teams.emit('changed')
  assert.equal(dockBadge(), '1', 'a repeated team change keeps the single unread row')

  teamLeader.status = 'running'
  recordAttentionStatus(teamLeader, 'running')
  assert.equal(dockBadge(), '', 'a native running status pushes the same read state as a session snapshot')
  teamMember.status = 'completed'; orchestrator.emit('sessionUpdated', { session: teamMember })
  setTeamStatus({ status: 'waiting_user' })
  teamLeader.status = 'idle'
  recordAttentionStatus(teamLeader, 'idle')
  assert.equal(dockBadge(), '1', 'a Leader that ends with nothing left for the team reports a real result')
  assert.deepEqual(await unreadRows(), { 'team-leader': 'main' })
  assert.deepEqual(errors, [])
  console.log('PASS actual main attention wiring and two scheduled session notifications with requirement execution counts')
} finally {
  automations?.stop()
  Date.now = originalNow
  await store?.flush()
  await rm(directory, { recursive: true, force: true })
}
