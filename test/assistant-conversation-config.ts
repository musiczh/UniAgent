import assert from 'node:assert/strict'
import {
  applyAssistantAppStartRuntimeConfig,
  parseAssistantAppStartInput,
  parseAssistantConversationSelection,
  resolveAssistantAppStartConfig,
  resolveAssistantConversationConfig
} from '../src/shared/assistantConversation'
import type { AssistantAppStartSelection, AssistantConversationSelection } from '../src/shared/assistantConversation'
import type { PersonalAssistant } from '../src/shared/assistant'
import type { AgentDef, AgentPref } from '../src/shared/types'

const assistant: PersonalAssistant = { id: 'personal', enabled: true, defaultAgentId: 'codex', defaultModel: 'a', defaultPermissionMode: 'ask', autoReviewEnabled: false, createdAt: 1, updatedAt: 1 }
const agent: AgentDef = { id: 'codex', name: 'Codex', adapter: 'codex', bin: '', icon: '', builtin: true, installed: true,
  lifecycle: { availability: 'available', auth: 'authenticated', health: 'healthy' }, defaultModel: 'b',
  capabilities: { startupSystemPrompt: true, modelSelect: true, reasoningEffort: true, permissionModes: [{ id: 'ask', label: '询问', hint: '' }] },
  models: [{ id: 'a', label: 'A', efforts: ['low', 'xhigh'], defaultEffort: 'low', modelSource: { kind: 'native' } },
    { id: 'b', label: 'B', efforts: ['low', 'high'], defaultEffort: 'high', supportsFast: true }] }
const pref: AgentPref = { defaultModel: 'b', defaultEffort: 'xhigh', model: 'b', effort: 'low' }
const before = structuredClone({ assistant, agent, pref })
const resolve = (selection?: AssistantConversationSelection) => resolveAssistantConversationConfig(assistant, agent, pref, selection)
const defaults = resolve()
assert.equal(defaults.model, 'a', 'assistant model takes precedence over agent preferences')
assert.equal(defaults.effort, 'xhigh', 'thinking follows the selected agent defaults')
assert.equal(defaults.useAssistant, true)
assert.equal(defaults.permissionMode, 'ask')
assert.equal(defaults.workdir, '', 'workspace and identity remain resolved by the existing assistant service')
const chosen = resolve({ agentId: 'codex', model: 'b', effort: 'low' })
assert.equal(chosen.model, 'b')
assert.equal(chosen.effort, 'low')
assert.equal(chosen.modelSource, undefined, 'model identity cannot retain another model source')
assert.equal(resolve({ agentId: 'codex', model: 'b' }).effort, 'high', 'unsupported defaults fall back to the selected model default')
assert.equal(resolveAssistantConversationConfig({ ...assistant, defaultModel: undefined }, agent, { model: 'b', effort: 'low' }).effort, 'low', 'missing fixed defaults follow last accepted choices')
assert.equal(resolveAssistantConversationConfig({ ...assistant, defaultModel: undefined }, agent, { model: 'b' }).model, 'b')

const other: AgentDef = { ...agent, id: 'claude', adapter: 'claude', defaultModel: 'b' }
assert.equal(resolveAssistantConversationConfig(assistant, other, {}, { agentId: 'claude' }).model, 'b', 'changing agent uses its own model defaults')
assert.equal(resolveAssistantConversationConfig(assistant, { ...other, capabilities: { ...other.capabilities, reasoningEffort: false } }, {}, { agentId: 'claude' }).effort, undefined)
assert.equal(resolveAssistantConversationConfig(assistant, { ...other, models: [], capabilities: { ...other.capabilities, modelSelect: false, reasoningEffort: false } }, {}, { agentId: 'claude' }).model, undefined, 'nonselectable models use the agent runtime default')
const native = (adapter: 'kimi' | 'zcode'): AgentDef => ({ ...agent, id: adapter, adapter, defaultModel: 'native', models: [
  { id: 'native', label: 'Native', efforts: [], thinkingOptions: ['fast', 'deep'], defaultThinking: 'fast',
    ...(adapter === 'zcode' ? { zcodeSelection: { providerId: 'provider', modelId: 'native', options: { reasoningLevel: 'fast' } } } : {}) }
] })
for (const adapter of ['kimi', 'zcode'] as const) {
  const config = resolveAssistantConversationConfig(assistant, native(adapter), { defaultThinking: 'fast' }, { agentId: adapter, thinking: 'deep' })
  assert.equal(config.effort, undefined, 'native thinking does not become a generic effort')
  assert.equal(adapter === 'kimi' ? config.kimiThinking : config.zcodeModelSelection?.options?.reasoningLevel, 'deep')
  if (adapter === 'zcode') assert.equal(config.zcodeModelSelection?.providerId, 'provider')
  assert.throws(() => resolveAssistantConversationConfig(assistant, native(adapter), {}, { agentId: adapter, effort: 'high' }), /思考强度/)
  assert.throws(() => resolveAssistantConversationConfig(assistant, native(adapter), {}, { agentId: adapter, thinking: 'missing' }), /Thinking/)
}
assert.throws(() => resolve({ agentId: 'codex', model: 'missing' }), /模型已不可用/)
assert.throws(() => resolve({ agentId: 'codex', model: 'b', effort: 'xhigh' }), /思考强度/)
assert.throws(() => resolve({ agentId: 'codex', thinking: 'deep' }), /Thinking/)
assert.throws(() => resolveAssistantConversationConfig(assistant, undefined), /Agent 当前不可用/)
assert.throws(() => resolveAssistantConversationConfig(assistant, { ...agent, lifecycle: { ...agent.lifecycle!, availability: 'unavailable' } }), /Agent 当前不可用/)
assert.throws(() => resolveAssistantConversationConfig(assistant, { ...agent, capabilities: { ...agent.capabilities, startupSystemPrompt: false } }), /承接个人助手/)
assert.throws(() => resolveAssistantConversationConfig({ ...assistant, enabled: false }, agent), /停用/)
assert.throws(() => resolveAssistantConversationConfig({ ...assistant, defaultPermissionMode: 'full-access' }, agent), /默认权限/)
for (const value of [null, [], {}, { agentId: '' }, { agentId: 'codex', effort: 5 }, { agentId: 'codex', model: 'x'.repeat(501) }, { agentId: 'codex', permissionMode: 'full-access' }]) {
  assert.throws(() => parseAssistantConversationSelection(value), /参数无效/)
}
assert.equal(parseAssistantConversationSelection(undefined), undefined)
const appInput = parseAssistantAppStartInput({ requestId: 'app-start-1', prompt: '你好', agentId: 'codex', model: 'b', effort: 'low', permissionMode: 'ask', fastMode: true, nativeSelection: { candidateIds: ['skill:one'] }, activatePlan: true })
assert.equal(appInput.prompt, '你好')
assert.equal(appInput.fastMode, true)
assert.deepEqual(appInput.nativeSelection, { candidateIds: ['skill:one'] })
const appSelection: AssistantAppStartSelection = { agentId: 'codex', model: 'b', effort: 'low', permissionMode: 'ask', fastMode: true }
const appConfig = resolveAssistantAppStartConfig(assistant, agent, pref, appSelection)
assert.equal(appConfig.model, 'b')
assert.equal(appConfig.effort, 'low')
assert.equal(appConfig.permissionMode, 'ask')
assert.equal(appConfig.fastMode, true)
assert.equal(appConfig.useAssistant, true)
assert.throws(() => resolveAssistantAppStartConfig(assistant, agent, pref, { ...appSelection, permissionMode: 'full-access' }), /权限模式/)
assert.throws(() => resolveAssistantAppStartConfig(assistant, agent, pref, { ...appSelection, fastMode: true, model: 'a' }), /快速模式/)
assert.throws(() => resolveAssistantAppStartConfig(assistant, agent, pref, { ...appSelection, maxMode: true }), /Max/)
assert.throws(() => resolveAssistantAppStartConfig(assistant, agent, pref, { ...appSelection, qoderContextWindow: 1000 }), /上下文窗口/)
assert.throws(() => parseAssistantAppStartInput({ prompt: 'x', agentId: 'codex', extra: true }), /未知字段/)
assert.throws(() => parseAssistantAppStartInput({ prompt: 'x', agentId: 'codex', requestId: 'bad request' }), /请求标识/)
assert.throws(() => parseAssistantAppStartInput({ prompt: 'x', agentId: 'codex', nativeSelection: { candidateIds: [1] } }), /技能或插件/)
for (const badAttachments of [[null], [{}], [{ kind: 'file', path: '', name: 'a' }], [{ kind: 'bad', path: '/a', name: 'a' }], [{ kind: 'file', path: '/a', name: 'a', extra: true }], [{ kind: 'image', path: '/a.png', name: 'a.png', mime: 123 }]]) {
  assert.throws(() => parseAssistantAppStartInput({ prompt: 'x', agentId: 'codex', attachments: badAttachments as any }), /附件参数无效/)
}
const validAttachmentInput = parseAssistantAppStartInput({ prompt: 'x', agentId: 'codex', attachments: [{ kind: 'image', path: '/tmp/a.png', name: 'a.png', mime: 'image/png' }] })
assert.deepEqual(validAttachmentInput.attachments, [{ kind: 'image', path: '/tmp/a.png', name: 'a.png', mime: 'image/png' }])
assert.throws(() => parseAssistantAppStartInput({ prompt: 'x', agentId: 'codex', activatePlan: true, nativeAction: { type: 'goal.set', objective: 'x' } }), /不能同时使用/)
assert.equal(applyAssistantAppStartRuntimeConfig(appConfig, { activatePlan: true }).collaborationMode, 'plan', 'activatePlan configures plan collaboration mode on the initial session config')
assert.equal(applyAssistantAppStartRuntimeConfig(appConfig, { activatePlan: false }).collaborationMode, undefined)
assert.throws(() => applyAssistantAppStartRuntimeConfig(appConfig, { activatePlan: true, nativeAction: { type: 'goal.set', objective: 'x' } }), /不能同时使用/)
const qoder: AgentDef = { ...agent, id: 'qoder', adapter: 'qoder', defaultModel: 'q', models: [{ id: 'q', label: 'Q', efforts: [], qoderContextWindows: [1000, 2000], qoderThinkingDisabled: true }] }
const qoderConfig = resolveAssistantAppStartConfig(assistant, qoder, {}, { agentId: 'qoder', model: 'q', permissionMode: 'ask', qoderContextWindow: 2000, qoderThinkingDisabled: true })
assert.equal(qoderConfig.qoderContextWindow, 2000)
assert.equal(qoderConfig.qoderThinkingDisabled, true)
const nika: AgentDef = { ...agent, id: 'nika', adapter: 'nika', defaultModel: 'n', models: [{ id: 'n', label: 'N', efforts: [] }] }
assert.equal(resolveAssistantAppStartConfig(assistant, nika, {}, { agentId: 'nika', model: 'n', nikaPinnedModel: 'n' }).nikaPinnedModel, 'n')
assert.throws(() => resolveAssistantAppStartConfig(assistant, nika, {}, { agentId: 'nika', model: 'n', nikaPinnedModel: 'other' }), /锁定模型/)
const duplicateSource: AgentDef = { ...agent, models: [
  { id: 'shared', label: 'Native', efforts: ['low'], modelSource: { kind: 'native' } },
  { id: 'shared', label: 'Third party', efforts: ['high'], modelSource: { kind: 'third-party', sourceId: 'provider' } }
] }
const sourceConfig = resolveAssistantAppStartConfig(assistant, duplicateSource, {}, { agentId: 'codex', model: 'shared', modelSource: { kind: 'third-party', sourceId: 'provider' }, effort: 'high' })
assert.equal(sourceConfig.effort, 'high')
assert.deepEqual(sourceConfig.modelSource, { kind: 'third-party', sourceId: 'provider' }, 'model source selects the matching duplicate-id capability set')
assert.throws(() => resolveAssistantAppStartConfig(assistant, duplicateSource, {}, { agentId: 'codex', modelSource: { kind: 'native' } }), /同时指定模型/)
// Model sources are shared beyond Codex: any carrier whose own catalog declares the source
// may start a draft with it, and an unknown source is still rejected.
const sourced: AgentDef = { ...agent, id: 'deepseek', adapter: 'deepseek', models: [
  { id: 'ds', label: 'Native', efforts: [] },
  { id: 'ds', label: 'Ark', efforts: ['high'], modelSource: { kind: 'third-party', sourceId: 'ark' } }
] }
const sourcedConfig = resolveAssistantAppStartConfig(assistant, sourced, {}, { agentId: 'deepseek', model: 'ds', modelSource: { kind: 'third-party', sourceId: 'ark' }, effort: 'high' })
assert.equal(sourcedConfig.model, 'ds')
assert.deepEqual(sourcedConfig.modelSource, { kind: 'third-party', sourceId: 'ark' }, 'a non-Codex carrier keeps the catalog-declared model source')
assert.equal(sourcedConfig.effort, 'high', 'the chosen source keeps its own capability set')
assert.throws(() => resolveAssistantAppStartConfig(assistant, sourced, {}, { agentId: 'deepseek', model: 'ds', modelSource: { kind: 'third-party', sourceId: 'unknown' } }), /模型来源不可用/)
assert.deepEqual({ assistant, agent, pref }, before, 'creation choices never mutate assistant settings, catalog or global preferences')
console.log('PASS assistant conversation config: defaults, one-off choices, model identity, native Thinking, strict App start input and capability validation')
