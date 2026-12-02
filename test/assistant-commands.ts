import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { AssistantCommands } from '../src/main/assistant/commands'
import type { Orchestrator } from '../src/main/orchestrator'
import type { AgentDef, Session, SessionConfig } from '../src/shared/types'
import type { PersonalAssistant } from '../src/shared/assistant'
import {
  resolveAssistantAppStartConfig,
  type AssistantAppStartInput,
  type AssistantAppStartSelection,
  type AssistantConversationSelection
} from '../src/shared/assistantConversation'

const snapshot = { assistantId: 'personal' as const, soul: '', soulRevision: 1, workingRules: '', workingRulesRevision: 1 }
const previousConfig: SessionConfig = {
  agentId: 'codex', model: 'previous-model', permissionMode: 'full-access', workdir: '/previous', projectId: 'previous-project',
  effort: 'high', collaborationMode: 'plan', fastMode: true, maxMode: true, modelSource: { kind: 'native' },
  requirementId: 'previous-requirement', additionalDirectories: ['/previous-extra']
}
const session: Pick<Session, 'id' | 'config' | 'status'> = { id: 's_a', config: {
  ...previousConfig,
  useAssistant: true, initializationJobId: 'previous-job', initializationTargetAgentId: 'claude',
  workspaceSelection: { mode: 'worktree', requestId: 'previous-request', baseRef: 'master' }, assistantSnapshot: snapshot
}, status: 'idle' }
let created = 0, defaultsRead = 0, invalidated = 0
let defaults: SessionConfig = {
  agentId: 'claude', model: 'default-model', permissionMode: 'ask', workdir: '/default', projectId: 'default-project', assistantSnapshot: { ...snapshot, soulRevision: 2 }
}
const currentSnapshot = { ...snapshot, soulRevision: 3 }
const choices: Array<AssistantConversationSelection | undefined> = []
const defaultConfig = async (selection?: AssistantConversationSelection) => { defaultsRead++; choices.push(selection); return defaults }
const drafts: Array<{ previousId?: string; command?: string }> = []
const fake = Object.assign(new EventEmitter(), {
  assistantCommandSessions: new Set<string>(), getSessionById: () => session, getQueue: () => [],
  lockAssistantCommand(id: string) { this.assistantCommandSessions.add(id) }, interrupt() {},
  createAssistantDraft(config: SessionConfig, previousId?: string, command?: string) { created++; drafts.push({ previousId, command }); return { id: 's_b', config, status: 'draft' } }
})
const commands = new AssistantCommands(fake as unknown as Orchestrator, async () => currentSnapshot, async () => { invalidated++ }, defaultConfig)
const [a,b] = await Promise.all([commands.execute('s_a','new','r1'), commands.execute('s_a','new','r1')])
assert.equal(a.id,b.id)
assert.equal(created,1)
assert.equal(a.nativeSessionId,undefined)
assert.deepEqual(a.config, defaults, '/new must use assistant defaults without inheriting any previous runtime options or workspace bindings')
assert.equal(defaultsRead, 1, 'duplicate requests resolve defaults and create the draft only once')
assert.equal(invalidated, 1)
assert.equal(fake.assistantCommandSessions.size, 0)

defaults = { ...defaults, model: 'updated-default-model', workdir: '/updated-default', projectId: 'updated-default-project' }
session.config.assistantChannel = 'weixin'
const weixin = await commands.execute('s_a','new','r2')
assert.deepEqual(weixin.config, { ...defaults, assistantChannel: 'weixin' }, '/new reads current defaults and retains only channel ownership')
assert.equal(defaultsRead, 2)
assert.equal(defaults.assistantChannel, undefined, 'channel ownership must not mutate the shared default config')

const cleared = await commands.execute('s_a','clear','r3')
assert.deepEqual(cleared.config, { ...previousConfig, assistantSnapshot: currentSnapshot, assistantChannel: 'weixin' }, '/clear retains runtime configuration, refreshes the identity snapshot and strips creation-only fields')
assert.equal(defaultsRead, 2, '/clear does not resolve assistant defaults')
assert.deepEqual(drafts, [
  { previousId: 's_a', command: 'new' }, { previousId: 's_a', command: 'new' }, { previousId: 's_a', command: 'clear' }
], 'draft creation retains the previous session link and command semantics')

const blocked = new AssistantCommands(fake as unknown as Orchestrator, async () => { throw new Error('assistant_disabled') }, async () => {}, defaultConfig)
await assert.rejects(blocked.execute('s_a','clear','r2'), /assistant_disabled/)
const beforeFailure = created, beforeInvalidation = invalidated
const unavailable = new AssistantCommands(fake as unknown as Orchestrator, async () => snapshot, async () => { invalidated++ }, async () => { throw new Error('default_agent_unavailable') })
await assert.rejects(unavailable.execute('s_a','new','r4'), /default_agent_unavailable/)
assert.equal(created, beforeFailure, 'invalid defaults cannot create a replacement session')
assert.equal(invalidated, beforeInvalidation, 'failed configuration resolution must not invalidate the current conversation')
assert.equal(fake.assistantCommandSessions.size, 0, 'failed commands release the session lock')
const selection = { agentId: 'codex', model: 'chosen', effort: 'low' as const }
const beforeSelection = defaultsRead
await Promise.all([commands.execute('s_a', 'new', 'selected', selection), commands.execute('s_a', 'new', 'selected', selection)])
assert.deepEqual(choices.at(-1), selection, 'one-off choices reach the default configuration boundary')
assert.equal(defaultsRead, beforeSelection + 1, 'retrying a selected creation remains idempotent')
const beforeInvalid = { defaultsRead, created, invalidated }
await assert.rejects(commands.execute('s_a', 'clear', 'invalid-clear', selection), /不支持覆盖参数/)
await assert.rejects(commands.execute('s_a', 'new', 'invalid-new', { agentId: 'codex', workdir: '/injected' } as any), /参数无效/)
assert.deepEqual({ defaultsRead, created, invalidated }, beforeInvalid, 'invalid selections cannot invalidate or replace the original conversation')

const appAssistant: PersonalAssistant = {
  id: 'personal',
  enabled: true,
  name: '个人助手',
  defaultAgentId: 'codex',
  defaultModel: 'b',
  defaultPermissionMode: 'ask',
  createdAt: 1,
  updatedAt: 1
}
const appAgent: AgentDef = {
  id: 'codex',
  adapter: 'codex',
  name: 'Codex',
  bin: '',
  icon: '',
  builtin: true,
  installed: true,
  lifecycle: { availability: 'available' },
  capabilities: {
    startupSystemPrompt: true,
    modelSelect: true,
    reasoningEffort: true,
    permissionModes: [{ id: 'ask', label: '询问', hint: '' }, { id: 'full-access', label: '完全放开', hint: '' }]
  },
  models: [{ id: 'b', label: 'B', efforts: ['low', 'high'], supportsFast: true }]
} as AgentDef
const appSessions: Session[] = []
let appConfigReads = 0, appCreates = 0, failNext = false
const appConfig = async (selection?: AssistantAppStartSelection) => {
  appConfigReads++
  const resolved = resolveAssistantAppStartConfig(appAssistant, appAgent, undefined, selection!)
  return { ...defaults, ...resolved }
}
const createStarted = async (config: SessionConfig, input: AssistantAppStartInput): Promise<Session> => {
  appCreates++
  if (failNext) { failNext = false; throw new Error('start_failed') }
  const row = { id: `app_${appCreates}`, title: input.prompt, status: 'running', createdAt: appCreates, updatedAt: appCreates,
    config: { ...config, assistantChannel: 'app' as const } } as Session
  appSessions.push(row)
  return row
}
const startFake = { listSessions: () => appSessions }
const startCommands = new AssistantCommands(startFake as unknown as Orchestrator, async () => snapshot, async () => {}, defaultConfig, appConfig, createStarted)
const startInput: AssistantAppStartInput = {
  requestId: 'start-1',
  prompt: '首条消息',
  agentId: 'codex',
  model: 'b',
  effort: 'low',
  permissionMode: 'ask',
  fastMode: true,
  attachments: [{ kind: 'file', path: '/tmp/note.md', name: 'note.md' }],
  nativeSelection: { candidateIds: ['skill:one'] },
  activatePlan: true
}
const [started, sameStart] = await Promise.all([startCommands.startAppTab(startInput), startCommands.startAppTab(startInput)])
assert.equal(started.id, sameStart.id, 'startAppTab deduplicates an in-flight requestId')
assert.equal(appCreates, 1, 'atomic App start creates one session only')
assert.equal(appConfigReads, 1)
assert.equal(started.config.assistantChannel, 'app')
assert.equal(started.config.model, 'b')
assert.equal(started.config.effort, 'low')
assert.equal(started.config.permissionMode, 'ask')
assert.equal(started.config.fastMode, true)
assert.equal((await startCommands.startAppTab(startInput)).id, started.id, 'successful requestId remains idempotent')
assert.equal(appCreates, 1)

const nativeActionStarted = await startCommands.startAppTab({
  requestId: 'start-native-action',
  prompt: '目标',
  agentId: 'codex',
  model: 'b',
  effort: 'high',
  permissionMode: 'full-access',
  nativeAction: { type: 'goal.set', objective: '目标' }
})
assert.equal(nativeActionStarted.config.effort, 'high')
assert.equal(nativeActionStarted.config.permissionMode, 'full-access')
assert.equal(appSessions.length, 2)

failNext = true
await assert.rejects(startCommands.startAppTab({ ...startInput, requestId: 'retryable' }), /start_failed/)
const retried = await startCommands.startAppTab({ ...startInput, requestId: 'retryable' })
assert.match(retried.id, /^app_\d+$/, 'failed requestId is removed so a retry can succeed')
assert.equal(appSessions.length, 3, 'failed start leaves no empty session behind')
await assert.rejects(startCommands.startAppTab({ ...startInput, requestId: 'invalid request' }), /请求标识/)
await assert.rejects(startCommands.startAppTab({ ...startInput, extra: true } as any), /未知字段/)

while (appSessions.length < 10) await startCommands.startAppTab({ ...startInput, requestId: `limit-${appSessions.length}` })
await assert.rejects(startCommands.startAppTab({ ...startInput, requestId: 'limit-over' }), /最多同时打开 10 个 App 对话标签/)
assert.equal(appSessions.length, 10, 'App start enforces the shared backend tab cap')
console.log('assistant commands: defaults, channel ownership, clear, idempotency, atomic App start and failure handling passed')
