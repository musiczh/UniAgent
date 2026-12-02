import assert from 'node:assert/strict'
import test from 'node:test'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { BUILTIN_AGENTS } from '../src/main/agents'
import { resolveAgentPermission } from '../src/shared/agentChoices'
import { resolveNewTaskPermission } from '../src/renderer/components/NewTaskPanel'
import { profileFromConfig } from '../src/main/kimiWebRuntime'
import { qoderLaunch } from '../src/main/qoderSdk'
import { acpLaunchArgs, projectACPContract } from '../src/main/acp/acpProvider'
import { PrefsStore } from '../src/main/prefsStore'
import { AppSettingsStore } from '../src/main/appSettingsStore'
import { AssistantDatabase } from '../src/main/assistant/database'
import { prepareAgentRoleInput } from '../src/main/roleStore'
import { prepareTeam } from '../src/main/teamStore'
import { NativeAutomations } from '../src/main/nativeAutomations'
import { SessionStore } from '../src/main/sessionStore'
import { Orchestrator } from '../src/main/orchestrator'
import { resolveAssistantConversationConfig } from '../src/shared/assistantConversation'
import { settingSection } from '../src/shared/settingsDefinition'
import { RoleStore } from '../src/main/roleStore'
import { PresetStore } from '../src/main/presetStore'
import { TeamStore } from '../src/main/teamStore'
import { AppServerRunner } from '../src/main/appServerAdapter'
import { ACPRunner } from '../src/main/acp/acpRunner'
import { KimiWebRunner } from '../src/main/kimiWebRunner'
import { DeepSeekHostRunner } from '../src/main/deepseekHostRunner'

test('every built-in agent defaults to its advertised highest permission mode', () => {
  for (const agent of BUILTIN_AGENTS) {
    assert.ok(agent.capabilities.permissionModes.some(mode => mode.id === 'full-access'), agent.id)
    const expected = agent.id === 'kimi' ? 'unattended' : 'full-access'
    assert.equal(resolveAgentPermission(agent), expected, agent.id)
    assert.equal(resolveNewTaskPermission(agent, undefined), expected, agent.id)
    assert.equal(resolveAgentPermission(agent, 'ask'), 'ask', `${agent.id}: explicit selection`)
  }
})

test('native launch and contract defaults use each provider highest permission tier', () => {
  assert.equal(profileFromConfig({ agentId: 'kimi' }).permission_mode, 'auto')
  const qoder = qoderLaunch('qodercn', { agentId: 'qoder', workdir: '.' }, '', {})
  assert.equal(qoder.options.permissionMode, 'bypassPermissions')
  assert.equal(qoder.options.allowDangerouslySkipPermissions, true)
  assert.ok(acpLaunchArgs('antigravity', { agentId: 'antigravity' }).includes('--dangerously-skip-permissions'))
  for (const provider of ['grok', 'kimi', 'deepseek', 'mcode', 'antigravity'] as const) {
    assert.equal(projectACPContract(provider, {}, {}, { agentId: provider }).currentPermissionMode, 'full-access', provider)
  }
})

test('stored default permissions migrate once and subsequent user edits survive restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ua-permission-defaults-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const prefsFile = join(dir, 'prefs.json')
  await writeFile(prefsFile, JSON.stringify({ lastAgentId: 'codex', lastByAgent: {
    codex: { permissionMode: 'read-only', model: 'custom', effort: 'high' },
    kimi: { permissionMode: 'unattended' }, unknown: { permissionMode: 'ask' }, claude: { model: 'native' }
  } }))
  const prefs = new PrefsStore(prefsFile)
  const migrated = prefs.get()
  assert.equal(migrated.permissionDefaultsVersion, 1)
  for (const id of ['codex', 'unknown']) assert.equal(migrated.lastByAgent[id].permissionMode, 'full-access')
  assert.equal(migrated.lastByAgent.kimi.permissionMode, 'unattended')
  assert.equal(migrated.lastByAgent.codex.model, 'custom')
  assert.equal(migrated.lastAgentId, 'codex')
  const migratedText = await readFile(prefsFile, 'utf8')
  assert.deepEqual(new PrefsStore(prefsFile).get(), migrated)
  assert.equal(await readFile(prefsFile, 'utf8'), migratedText, 'second read must not rewrite')
  prefs.set('codex', { permissionMode: 'ask' })
  assert.equal(new PrefsStore(prefsFile).get().lastByAgent.codex.permissionMode, 'ask')

  const settingsFile = join(dir, 'app-settings.json')
  await writeFile(settingsFile, JSON.stringify({ schemaVersion: 1, permissionDefaultsVersion: 'invalid', autoUpdateAgentsOnLaunch: false,
    feishu: { enabled: false, appId: '', appSecret: '', defaultPermissionMode: 'ask', defaultModel: 'custom' },
    assistantFeishu: { enabled: false, appId: '', appSecret: '', defaultPermissionMode: 'read-only' } }))
  const settings = new AppSettingsStore(dir)
  assert.equal(settings.get().feishu?.defaultPermissionMode, 'full-access')
  assert.equal(settings.get().assistantFeishu?.defaultPermissionMode, 'full-access')
  assert.equal(settings.get().feishu?.defaultModel, 'custom')
  settings.set({ feishu: { defaultPermissionMode: 'ask' } })
  assert.equal(new AppSettingsStore(dir).get().feishu?.defaultPermissionMode, 'ask')

  const databasePath = join(dir, 'assistant.sqlite')
  let assistant = new AssistantDatabase(databasePath)
  assert.equal(assistant.detail().assistant.defaultPermissionMode, 'full-access')
  assistant.close()
  const fixture = new Database(databasePath)
  const old = JSON.parse((fixture.prepare('SELECT data FROM personal_assistant').get() as { data: string }).data)
  old.permissionDefaultsVersion = 'invalid'
  fixture.prepare('UPDATE personal_assistant SET data=?').run(JSON.stringify({ ...old, defaultPermissionMode: 'ask' }))
  fixture.close()
  assistant = new AssistantDatabase(databasePath)
  assert.equal(assistant.detail().assistant.defaultPermissionMode, 'full-access')
  assert.equal(assistant.detail().assistant.permissionDefaultsVersion, 1)
  const { id, createdAt, updatedAt, permissionDefaultsVersion, ...input } = assistant.detail().assistant
  assistant.save({ ...input, defaultPermissionMode: 'ask' }, [])
  assistant.close()
  assistant = new AssistantDatabase(databasePath)
  assert.equal(assistant.detail().assistant.defaultPermissionMode, 'ask')
  assistant.close()
})

test('roles, team members, assistant and scheduled task creation default to full access', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ua-permission-scenes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const role = prepareAgentRoleInput({ id: '', name: 'Worker', agentId: 'codex' } as any)
  assert.equal(role.permissionMode, 'full-access')
  const team = prepareTeam({ name: 'Team', description: '', rules: 'Work on assigned tasks', status: 'draft', leaderMemberId: '',
    members: [{ id: 'worker', role: { id: '', name: 'Worker', agentId: 'codex' } }],
    limits: { concurrency: 1, maxAssignments: 10, taskMinutes: 30, runMinutes: 60 } } as any)
  assert.equal(team.members[0].role.permissionMode, 'full-access')
  const agent = { ...BUILTIN_AGENTS.find(agent => agent.id === 'codex')!, models: [{ id: 'model', label: 'Model', efforts: [] }], lifecycle: { availability: 'available' } } as any
  const assistant = { enabled: true, defaultAgentId: agent.id }
  assert.equal(resolveAssistantConversationConfig(assistant as any, agent).permissionMode, 'full-access')
  assert.equal(resolveAssistantConversationConfig({ ...assistant, defaultPermissionMode: 'ask' } as any, agent).permissionMode, 'ask')
  const automations = new NativeAutomations({ changed() {}, onError() {}, run: async () => null,
    getSession: () => undefined, getError: async () => undefined }, join(dir, 'automations.json'))
  const task = automations.create({ name: 'Daily', prompt: 'Work', schedule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', agentId: 'codex', projectId: 'space' })
  assert.equal(task.permissionMode, 'full-access')
  assert.equal(new NativeAutomations({} as any, join(dir, 'automations.json')).get(task.id)?.permissionMode, 'full-access')
  for (const path of ['/assistants/preferences', '/assistants/feishu', '/assistants/assistant-feishu']) {
    assert.equal(settingSection(path).fields.defaultPermissionMode.default, 'full-access', path)
  }
})

test('restored explicit session permissions remain intact while missing permissions use the new default', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ua-permission-history-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const store = new SessionStore(join(dir, 'sessions.json'))
  store.save([{ id: 'explicit', title: 'Explicit', createdAt: 1, status: 'idle', config: { agentId: 'codex', workdir: dir, permissionMode: 'ask' } },
    { id: 'missing', title: 'Missing', createdAt: 2, status: 'idle', config: { agentId: 'codex', workdir: dir } }])
  const orchestrator = new Orchestrator(id => BUILTIN_AGENTS.find(agent => agent.id === id), store, join(dir, 'artifacts'))
  await orchestrator.loadPersisted()
  orchestrator.reconcileAgentConfigs()
  const explicit = orchestrator.getSessionById('explicit')!
  const missing = orchestrator.getSessionById('missing')!
  assert.equal(explicit.config.permissionMode, 'ask')
  assert.equal(resolveAgentPermission(BUILTIN_AGENTS.find(agent => agent.id === missing.config.agentId), missing.config.permissionMode), 'full-access')
  for (const agent of BUILTIN_AGENTS) {
    const { session } = (orchestrator as any).createSessionRecord({ agentId: agent.id, workdir: dir }, 'Draft')
    assert.equal(session.config.permissionMode, agent.id === 'kimi' ? 'unattended' : 'full-access', agent.id)
  }
  await orchestrator.closeSessionLogs()
})

test('stored roles, team definitions, presets and schedules migrate once without rewriting later selections', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ua-permission-templates-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const rolesFile = join(dir, 'roles.json')
  const role = { id: 'reviewer', name: 'Reviewer', agentId: 'codex', permissionMode: 'ask' as const, instructions: 'Review' }
  await writeFile(rolesFile, JSON.stringify([role]))
  const roles = new RoleStore(rolesFile)
  assert.equal(roles.list()[0].permissionMode, 'full-access')
  assert.equal(roles.list()[0].instructions, 'Review')
  roles.save(role)
  assert.equal(new RoleStore(rolesFile).list()[0].permissionMode, 'ask')

  const presetsFile = join(dir, 'presets.json')
  const preset = { id: 'review', name: 'Review', prompt: 'Review', agentId: 'kimi', permissionMode: 'ask' as const }
  await writeFile(presetsFile, JSON.stringify([preset]))
  const presets = new PresetStore(presetsFile)
  assert.equal(presets.list()[0].permissionMode, 'unattended')
  presets.save(preset)
  assert.equal(new PresetStore(presetsFile).list()[0].permissionMode, 'ask')

  const team = prepareTeam({ name: 'Saved', description: '', rules: 'Review', status: 'draft', leaderMemberId: '',
    members: [{ id: 'worker', role }], limits: { concurrency: 1, maxAssignments: 10, taskMinutes: 30, runMinutes: 60 } })
  await writeFile(join(dir, 'teams.json'), JSON.stringify([team]))
  const teams = new TeamStore(dir)
  const migrated = teams.catalog().teams[0]
  assert.equal(migrated.members[0].role.permissionMode, 'full-access')
  assert.equal(migrated.rules, 'Review')
  const { createdAt, updatedAt, ...teamInput } = migrated
  teams.saveTeam({ ...teamInput, members: [{ id: 'worker', role }] })
  assert.equal(new TeamStore(dir).catalog().teams[0].members[0].role.permissionMode, 'ask')

  const automationsFile = join(dir, 'native-automations.json')
  await writeFile(automationsFile, JSON.stringify([{ id: 'uniagent:saved', name: 'Daily', prompt: 'Run', schedule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
    agentId: 'codex', projectId: 'space', permissionMode: 'ask', status: 'paused', nextRunAt: Date.now() + 60_000, createdAt: '1', updatedAt: '1' }]))
  const runtime = { changed() {}, onError() {}, run: async () => null, getSession: () => undefined, getError: async () => undefined }
  const schedules = new NativeAutomations(runtime, automationsFile)
  assert.equal(schedules.list()[0].permissionMode, 'full-access')
  schedules.update('uniagent:saved', { permissionMode: 'ask' })
  assert.equal(new NativeAutomations(runtime, automationsFile).list()[0].permissionMode, 'ask')
})

test('missing runner permissions automatically approve operations and still surface questions', async () => {
  const agent = (id: string) => BUILTIN_AGENTS.find(agent => agent.id === id)!
  const appServer = new AppServerRunner('codex', { n: 0 }, agent('codex'), { agentId: 'codex', workdir: '/tmp' })
  const replies: any[] = [], events: any[] = []
  ;(appServer as any).write = (reply: any) => replies.push(reply)
  appServer.on('event', event => events.push(event))
  ;(appServer as any).onServerRequest({ id: 1, method: 'item/commandExecution/requestApproval', params: { command: 'pwd' } })
  assert.equal(replies[0].result.decision, 'accept')
  assert.equal(events.length, 0)
  ;(appServer as any).onServerRequest({ id: 2, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'q', question: 'Pick' }] } })
  assert.equal(events.at(-1).payload.kind, 'question')
  ;(appServer as any).updateConfig({ agentId: 'codex', workdir: '/tmp' })
  ;(appServer as any).onServerRequest({ id: 3, method: 'item/commandExecution/requestApproval', params: { command: 'pwd' } })
  assert.equal(replies.at(-1).result.decision, 'accept', 'config refresh retains effective default approval')

  const acp = new ACPRunner('grok', { n: 0 }, agent('grok'), { agentId: 'grok', workdir: '/tmp' })
  const connection = { respond: (id: unknown, reply: any) => replies.push({ id, reply }), respondError: () => assert.fail('owned approval rejected') }
  Object.assign(acp, { connection, nativeSessionId: 'native', running: true })
  ;(acp as any).onRequest(connection, { id: 4, method: 'session/request_permission', params: {
    sessionId: 'native', toolCall: { toolCallId: 'tool' }, options: [{ optionId: 'session', kind: 'allow_always' }] } })
  assert.deepEqual(replies.at(-1).reply, { outcome: { outcome: 'selected', optionId: 'session' } }, 'allow_always alone is sufficient')

  const kimi = new KimiWebRunner('kimi', { n: 0 }, agent('kimi'), { agentId: 'kimi', workdir: '/tmp' })
  const kimiAnswers: any[] = [], kimiEvents: any[] = []
  ;(kimi as any).runtime = { resolveApproval: async (id: string, answer: any) => kimiAnswers.push({ id, answer }) }
  kimi.on('event', event => kimiEvents.push(event))
  ;(kimi as any).register('approval', { approval_id: 'automatic', tool_name: 'Write' })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(kimiAnswers, [{ id: 'automatic', answer: { decision: 'approved' } }])
  assert.equal(kimiEvents.some(event => event.state === 'pending'), false)

  const deepseek = new DeepSeekHostRunner('deepseek', { n: 0 }, agent('deepseek'), { agentId: 'deepseek', workdir: '/tmp' })
  const deepseekAnswers: any[] = []
  ;(deepseek as any).hub = { answer: async (id: string, value: any) => { deepseekAnswers.push({ id, value }); return true } }
  ;(deepseek as any).request({ event: 'approval/request', eventId: 'automatic', request: { toolName: 'Write' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(deepseekAnswers, [{ id: 'automatic', value: 'allowed-once' }])
})

test('a failed migration is reported and can retry without recording completion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ua-permission-write-failure-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'roles.json')
  await writeFile(file, JSON.stringify([{ id: 'reader', name: 'Reader', agentId: 'codex', permissionMode: 'ask' }]))
  const original = await readFile(file, 'utf8')
  await chmod(dir, 0o500)
  try {
    assert.throws(() => new RoleStore(file).list(), /默认权限迁移保存失败/)
    assert.equal(await readFile(file, 'utf8'), original)
  } finally { await chmod(dir, 0o700) }
  assert.equal(new RoleStore(file).list()[0].permissionMode, 'full-access')
  assert.equal(await readFile(file + '.permission-defaults-v1', 'utf8'), '1')
})
