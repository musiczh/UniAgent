import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AssistantCommands } from '../src/main/assistant/commands'
import { ASSISTANT_APP_TAB_LIMIT, type PersonalAssistant } from '../src/shared/assistant'
import { applyAssistantAppStartRuntimeConfig, resolveAssistantAppStartConfig } from '../src/shared/assistantConversation'
import { Orchestrator } from '../src/main/orchestrator'
import { SessionStore } from '../src/main/sessionStore'
import { acceptsFeishuAssistant } from '../src/shared/weixin'
import type { AgentDef } from '../src/shared/types'
import type { AssistantConversationSelection } from '../src/shared/assistantConversation'

// A dedicated App conversation must never become the Feishu resident fallback.
assert.equal(acceptsFeishuAssistant({ assistantChannel: 'app' } as any), false)
const root = await mkdtemp(join(tmpdir(), 'uniagent-assistant-app-'))
const agent = { id: 'codex', adapter: 'codex', name: 'Codex', bin: '', icon: '', builtin: true, installed: true,
  lifecycle: { availability: 'available' },
  capabilities: { startupSystemPrompt: true, modelSelect: true, reasoningEffort: true, permissionModes: [{ id: 'ask', label: '询问', hint: '' }] }, models: [{ id: 'chosen', label: 'Chosen', efforts: ['low'] }] } as AgentDef
const assistant: PersonalAssistant = {
  id: 'personal', enabled: true, name: '个人助手', defaultAgentId: 'codex', defaultModel: 'chosen', defaultPermissionMode: 'ask', createdAt: 1, updatedAt: 1
}
const orchestrator = new Orchestrator(() => agent, new SessionStore(join(root, 'sessions.json')))
const snapshot = { assistantId: 'personal' as const, soul: '助手', soulRevision: 1, workingRules: '', workingRulesRevision: 1 }
let defaultsRead = 0
const defaults = async (selection?: AssistantConversationSelection) => { defaultsRead++; return { agentId: agent.id, workdir: root, assistantSnapshot: snapshot,
  ...(selection ? { model: selection.model, effort: selection.effort } : {}) } }
const commands = new AssistantCommands(orchestrator, async () => snapshot, async () => {}, defaults)
try {
  const remote = orchestrator.createAssistantDraft({ ...(await defaults()), assistantChannel: 'weixin' })
  const legacy = orchestrator.createAssistantDraft(await defaults())
  const before = orchestrator.listSessions().length
  const [first, same] = await Promise.all([commands.openAppConversation(), commands.openAppConversation()])
  assert.equal(first.id, same.id, 'concurrent App opening creates one resident conversation')
  assert.equal(first.config.assistantChannel, 'app')
  assert.equal(first.nativeSessionId, undefined)
  assert.equal(orchestrator.listSessions().length, before + 1)
  assert.notEqual(first.id, remote.id)
  assert.notEqual(first.id, legacy.id, 'legacy channel-less sessions cannot be adopted as App-only')
  const reads = defaultsRead
  assert.equal((await commands.openAppConversation()).id, first.id)
  assert.equal(defaultsRead, reads, 'opening an existing App conversation keeps its configuration')
  const next = await commands.execute(first.id, 'new', 'app-new')
  assert.notEqual(next.id, first.id)
  assert.equal(next.config.assistantChannel, 'app', '/new retains App-only ownership')
  assert.equal(next.previousSessionId, first.id)
  const selected = await commands.execute(next.id, 'new', 'app-selected', { agentId: 'codex', model: 'chosen', effort: 'low' })
  assert.equal(selected.previousSessionId, next.id)
  assert.equal(selected.config.assistantChannel, 'app')
  assert.equal(selected.config.model, 'chosen')
  assert.equal(selected.config.effort, 'low')
  const afterReopen = new AssistantCommands(orchestrator, async () => snapshot, async () => {}, defaults)
  assert.equal((await afterReopen.openAppConversation()).id, selected.id, 'current conversation survives controller recreation')
  const saved = new SessionStore(join(root, 'sessions.json')).load()
  assert.equal(saved.find(row => row.id === next.id)?.config.assistantChannel, 'app', 'App ownership is durable')
  assert.equal(saved.find(row => row.id === selected.id)?.config.model, 'chosen', 'one-off parameters survive persisted history')
  assert.equal(saved.find(row => row.id === remote.id)?.config.assistantChannel, 'weixin')
  assert.equal(saved.find(row => row.id === legacy.id)?.assistantEndReason, undefined)
  await orchestrator.setArchived(first.id, true)
  const archivedHistory = new SessionStore(join(root, 'sessions.json')).load().find(row => row.id === first.id)
  assert.equal(archivedHistory?.archived, true, 'archiving old assistant history is durable')
  assert.equal(archivedHistory?.assistantEndReason, 'new', 'archive preserves the original /new boundary')
  assert.equal(archivedHistory?.config.assistantChannel, 'app', 'archive preserves channel ownership')
  await orchestrator.setArchived(first.id, false)
  assert.equal(new SessionStore(join(root, 'sessions.json')).load().find(row => row.id === first.id)?.archived, false, 'unarchive is durable')
  assert.equal((await afterReopen.openAppConversation()).id, selected.id, 'restoring old history does not replace the resident conversation')
  await orchestrator.setArchived(selected.id, true)
  const replacement = await commands.openAppConversation()
  assert.notEqual(replacement.id, selected.id, 'archived conversations do not become the active App Tab')

  // Multi-tab App session creation, limit, close protection, and last-tab auto replacement.
  const tab2 = await commands.createAppTab({ agentId: 'codex', model: 'chosen', effort: 'low' }, 'req-tab-2')
  assert.notEqual(tab2.id, replacement.id)
  assert.equal(tab2.config.assistantChannel, 'app')
  assert.equal(tab2.config.model, 'chosen')
  assert.equal(tab2.config.effort, 'low')
  assert.equal(tab2.previousSessionId, undefined, 'creating a new tab does not replace an existing tab')
  assert.equal(orchestrator.getSessionById(replacement.id)?.assistantEndReason, undefined, 'existing App tab stays open')
  assert.equal((await commands.createAppTab({ agentId: 'codex', model: 'chosen', effort: 'low' }, 'req-tab-2')).id, tab2.id, 'requestId deduplicates App tab creation')

  while (orchestrator.listSessions().filter(s => s.config.assistantChannel === 'app' && !s.assistantEndReason && !s.archived).length < ASSISTANT_APP_TAB_LIMIT - 1) {
    await commands.createAppTab()
  }
  const [tenth, overLimit] = await Promise.allSettled([
    commands.createAppTab(undefined, 'req-tab-10'),
    commands.createAppTab(undefined, 'req-tab-11')
  ])
  assert.equal(tenth.status, 'fulfilled')
  assert.equal(overLimit.status, 'rejected')
  assert.match(String(overLimit.reason), /最多同时打开 10 个 App 对话标签/)

  await assert.rejects(commands.closeAppTab(remote.id), /仅支持关闭 UniAgent App 对话标签/)
  const targetSession = orchestrator.getSessionById(tab2.id)!
  targetSession.status = 'running'
  await assert.rejects(commands.closeAppTab(tab2.id), /运行中的对话不可关闭/)
  targetSession.status = 'idle'
  targetSession.recovery = { phase: 'backoff', reason: 'retry' } as any
  await assert.rejects(commands.closeAppTab(tab2.id), /运行中的对话不可关闭/)
  targetSession.recovery = undefined

  const closedMid = await commands.closeAppTab(tab2.id)
  assert.equal(closedMid.closed.id, tab2.id)
  assert.equal(closedMid.closed.assistantEndReason, 'new')
  assert.equal(closedMid.replacement, undefined, 'closing one of multiple open tabs does not spawn a replacement')
  assert.equal(new SessionStore(join(root, 'sessions.json')).load().find(row => row.id === tab2.id)?.assistantEndReason, 'new', 'closed tab moves to history durably')

  const remaining = orchestrator.listSessions().filter(s => s.config.assistantChannel === 'app' && !s.assistantEndReason && !s.archived)
  for (let i = 0; i < remaining.length - 1; i++) {
    const res = await commands.closeAppTab(remaining[i].id)
    assert.equal(res.replacement, undefined)
  }
  const lastId = remaining.at(-1)!.id
  const closedLast = await commands.closeAppTab(lastId)
  assert.equal(closedLast.closed.id, lastId)
  assert.equal(closedLast.closed.assistantEndReason, 'new')
  assert.ok(closedLast.replacement && closedLast.replacement.id !== lastId, 'closing the last App tab auto-creates a fresh conversation')
  assert.equal(closedLast.replacement?.config.assistantChannel, 'app')
  assert.equal(closedLast.replacement?.assistantEndReason, undefined)
  const replacementId = closedLast.replacement!.id
  await assert.rejects(orchestrator.updateSessionConfig(replacementId, { agentId: 'claude' }), /不能更改已有会话的 Agent/)
  assert.equal(orchestrator.getSessionById(replacementId)?.config.agentId, 'codex', 'formal App sessions keep the Agent selected for creation')
  await assert.rejects(commands.closeAppTab(replacementId, { unknown: true } as any), /invalid_assistant_command/)
  const closedWithoutReplacement = await commands.closeAppTab(replacementId, { createReplacement: false })
  assert.equal(closedWithoutReplacement.closed.id, replacementId)
  assert.equal(closedWithoutReplacement.replacement, undefined, 'createReplacement=false leaves the renderer to show a local draft')
  assert.equal(orchestrator.listSessions().filter(s => s.config.assistantChannel === 'app' && !s.assistantEndReason && !s.archived).length, 0)

  // Real Orchestrator startAppTab path: Plan mode sets collaborationMode='plan' and failed creation leaves no persisted session behind.
  const storePath = join(root, 'sessions.json')
  const startCommands = new AssistantCommands(
    orchestrator,
    async () => snapshot,
    async () => {},
    defaults,
    async selection => ({ ...resolveAssistantAppStartConfig(assistant, agent, undefined, selection!), workdir: root, assistantSnapshot: snapshot }),
    async (config, input) => {
      const effectiveConfig = applyAssistantAppStartRuntimeConfig(config, input)
      return orchestrator.createSession(effectiveConfig, input.prompt, input.attachments, undefined, undefined, input.activatePlan ? 'plan' : undefined)
    }
  )
  const sessionsBeforeRollback = orchestrator.listSessions().length
  const persistedBeforeRollback = new SessionStore(storePath).load().length
  await assert.rejects(
    startCommands.startAppTab({ agentId: 'codex', model: 'chosen', effort: 'low', permissionMode: 'ask', prompt: '规划一下', activatePlan: true, requestId: 'plan-unsupported' }),
    /Plan/i,
    'real orchestrator enforces plan transport validation when collaborationMode=plan is applied'
  )
  assert.equal(orchestrator.listSessions().length, sessionsBeforeRollback, 'failed createSession leaves no orphan session in memory')
  assert.equal(new SessionStore(storePath).load().length, persistedBeforeRollback, 'failed createSession leaves no orphan session on disk')
  console.log('PASS dedicated App assistant: channel isolation, multi-tab limit/close/optional replacement, Agent lock, Plan/rollback, /new, durable history archive/unarchive and resident ownership')
} finally {
  orchestrator.disposeAll(); await orchestrator.closeSessionLogs(); await rm(root, { recursive: true, force: true })
}
