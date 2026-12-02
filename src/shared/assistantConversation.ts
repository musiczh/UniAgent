import type { PersonalAssistant } from './assistant'
import { resolveAgentModel, resolveAgentPermission, resolveModelEffort, resolveModelThinking, sameModelSource, withAgentDefaults } from './agentChoices'
import { parseNativeThreadAction, type NativeThreadAction, type NativeTurnSelectionRequest } from './nativeCapabilities'
import type { AgentDef, AgentPref, Attachment, CodexModelSourceRef, PermissionMode, ReasoningEffort, SessionConfig } from './types'

/** Overrides for one new assistant conversation; never saved as preferences. */
export interface AssistantConversationSelection {
  agentId: string
  model?: string
  effort?: ReasoningEffort
  thinking?: string
}

/** Per-draft overrides. The Agent becomes immutable once this request creates a session. */
export interface AssistantAppStartSelection extends AssistantConversationSelection {
  modelSource?: CodexModelSourceRef
  permissionMode?: PermissionMode
  fastMode?: boolean
  maxMode?: boolean
  nikaPinnedModel?: string | null
  qoderContextWindow?: number
  qoderThinkingDisabled?: boolean
}

/** Atomic App-tab creation request: validate everything, then create and send once. */
export interface AssistantAppStartInput extends AssistantAppStartSelection {
  requestId?: string
  prompt: string
  attachments?: Attachment[]
  nativeSelection?: NativeTurnSelectionRequest
  nativeAction?: NativeThreadAction
  activatePlan?: boolean
}

export function parseAssistantConversationSelection(value: unknown): AssistantConversationSelection | undefined {
  if (value === undefined) return undefined
  const text = (item: unknown): item is string => typeof item === 'string' && item.trim().length > 0 && item.length <= 500
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('新对话参数无效')
  const selection = value as AssistantConversationSelection
  if (Object.keys(value).some(key => !['agentId', 'model', 'effort', 'thinking'].includes(key)) || !text(selection.agentId) ||
    [selection.model, selection.effort, selection.thinking].some(item => item !== undefined && !text(item))) throw new Error('新对话参数无效')
  return { agentId: selection.agentId, ...(selection.model !== undefined ? { model: selection.model } : {}),
    ...(selection.effort !== undefined ? { effort: selection.effort } : {}), ...(selection.thinking !== undefined ? { thinking: selection.thinking } : {}) }
}

const appStartSelectionKeys = [
  'agentId', 'model', 'modelSource', 'effort', 'thinking', 'permissionMode', 'fastMode', 'maxMode',
  'nikaPinnedModel', 'qoderContextWindow', 'qoderThinkingDisabled'
] as const
const appStartInputKeys = [...appStartSelectionKeys, 'requestId', 'prompt', 'attachments', 'nativeSelection', 'nativeAction', 'activatePlan']

function appStartText(value: unknown, optional = false): string | undefined {
  if (value === undefined && optional) return undefined
  if (typeof value !== 'string' || !value.trim() || value.length > 500) throw new Error('App 启动参数无效')
  return value
}

function parseCodexModelSource(value: unknown): CodexModelSourceRef | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('App 模型来源参数无效')
  const source = value as Record<string, unknown>
  if (Object.keys(source).some(key => key !== 'kind' && key !== 'sourceId') ||
    !['native', 'third-party', 'local'].includes(String(source.kind)) ||
    (source.sourceId !== undefined && (typeof source.sourceId !== 'string' || !source.sourceId.trim() || source.sourceId.length > 500)) ||
    (source.kind === 'native' && source.sourceId !== undefined)) throw new Error('App 模型来源参数无效')
  return { kind: source.kind as CodexModelSourceRef['kind'], ...(source.sourceId !== undefined ? { sourceId: source.sourceId as string } : {}) }
}

export function parseAssistantAppStartSelection(value: unknown): AssistantAppStartSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('App 启动参数无效')
  const selection = value as Record<string, unknown>
  if (Object.keys(selection).some(key => !(appStartSelectionKeys as readonly string[]).includes(key))) throw new Error('App 启动参数包含未知字段')
  const agentId = appStartText(selection.agentId)!
  const model = appStartText(selection.model, true)
  const effort = appStartText(selection.effort, true) as ReasoningEffort | undefined
  const thinking = appStartText(selection.thinking, true)
  const permissionMode = appStartText(selection.permissionMode, true) as PermissionMode | undefined
  if (selection.fastMode !== undefined && typeof selection.fastMode !== 'boolean') throw new Error('App 快速模式参数无效')
  if (selection.maxMode !== undefined && typeof selection.maxMode !== 'boolean') throw new Error('App Max 模式参数无效')
  if (selection.nikaPinnedModel !== undefined && selection.nikaPinnedModel !== null && typeof selection.nikaPinnedModel !== 'string') throw new Error('App 模型锁定参数无效')
  if (selection.nikaPinnedModel !== undefined && selection.nikaPinnedModel !== null && (!selection.nikaPinnedModel.trim() || selection.nikaPinnedModel.length > 500)) throw new Error('App 模型锁定参数无效')
  if (selection.qoderContextWindow !== undefined && (!Number.isSafeInteger(selection.qoderContextWindow) || (selection.qoderContextWindow as number) <= 0)) throw new Error('App 上下文窗口参数无效')
  if (selection.qoderThinkingDisabled !== undefined && typeof selection.qoderThinkingDisabled !== 'boolean') throw new Error('App 思考开关参数无效')
  return {
    agentId,
    ...(model !== undefined ? { model } : {}),
    ...(selection.modelSource !== undefined ? { modelSource: parseCodexModelSource(selection.modelSource) } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(selection.fastMode !== undefined ? { fastMode: selection.fastMode } : {}),
    ...(selection.maxMode !== undefined ? { maxMode: selection.maxMode } : {}),
    ...(selection.nikaPinnedModel !== undefined ? { nikaPinnedModel: selection.nikaPinnedModel as string | null } : {}),
    ...(selection.qoderContextWindow !== undefined ? { qoderContextWindow: selection.qoderContextWindow as number } : {}),
    ...(selection.qoderThinkingDisabled !== undefined ? { qoderThinkingDisabled: selection.qoderThinkingDisabled } : {})
  }
}

function parseAppStartAttachments(value: unknown): Attachment[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 1000) throw new Error('App 附件参数无效')
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('App 附件参数无效')
    const row = item as Record<string, unknown>
    if (Object.keys(row).some(key => !['kind', 'path', 'name', 'mime'].includes(key))) throw new Error('App 附件参数无效')
    if (row.kind !== 'image' && row.kind !== 'file') throw new Error('App 附件参数无效')
    if (typeof row.path !== 'string' || !row.path.trim() || row.path.length > 4096) throw new Error('App 附件参数无效')
    if (typeof row.name !== 'string' || !row.name.trim() || row.name.length > 500) throw new Error('App 附件参数无效')
    if (row.mime !== undefined && (typeof row.mime !== 'string' || !row.mime.trim() || row.mime.length > 200)) throw new Error('App 附件参数无效')
    return { kind: row.kind, path: row.path, name: row.name, ...(row.mime !== undefined ? { mime: row.mime } : {}) }
  })
}

export function applyAssistantAppStartRuntimeConfig(
  config: SessionConfig,
  input: Pick<AssistantAppStartInput, 'activatePlan' | 'nativeAction'>
): SessionConfig {
  if (input.nativeAction && input.activatePlan === true) throw new Error('原生动作与 Plan 不能同时使用')
  return input.activatePlan === true ? { ...config, collaborationMode: 'plan' as const } : config
}

export function pickAssistantAppStartSelection(input: AssistantAppStartSelection): AssistantAppStartSelection {
  return parseAssistantAppStartSelection(Object.fromEntries(
    appStartSelectionKeys.flatMap(key => input[key] === undefined ? [] : [[key, input[key]]])
  ))
}

export function parseAssistantAppStartInput(value: unknown): AssistantAppStartInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('App 启动参数无效')
  const input = value as Record<string, unknown>
  if (Object.keys(input).some(key => !appStartInputKeys.includes(key as typeof appStartInputKeys[number]))) throw new Error('App 启动参数包含未知字段')
  if (input.requestId !== undefined && (typeof input.requestId !== 'string' || !/^[\w-]{1,100}$/.test(input.requestId))) throw new Error('App 启动请求标识无效')
  if (typeof input.prompt !== 'string') throw new Error('App 启动消息无效')
  const attachments = parseAppStartAttachments(input.attachments)
  if (input.activatePlan !== undefined && typeof input.activatePlan !== 'boolean') throw new Error('App Plan 参数无效')
  let nativeSelection: NativeTurnSelectionRequest | undefined
  if (input.nativeSelection !== undefined) {
    const selection = input.nativeSelection
    if (!selection || typeof selection !== 'object' || Array.isArray(selection) || Object.keys(selection).some(key => key !== 'candidateIds') ||
      !Array.isArray((selection as Record<string, unknown>).candidateIds) ||
      ((selection as Record<string, unknown>).candidateIds as unknown[]).some(id => typeof id !== 'string' || !id.trim())) throw new Error('App 技能或插件参数无效')
    nativeSelection = { candidateIds: [...(selection as NativeTurnSelectionRequest).candidateIds] }
  }
  let nativeAction: NativeThreadAction | undefined
  if (input.nativeAction !== undefined) {
    try { nativeAction = parseNativeThreadAction(input.nativeAction) }
    catch { throw new Error('App 原生动作参数无效') }
  }
  if (nativeAction && input.activatePlan === true) throw new Error('原生动作与 Plan 不能同时使用')
  const selection = pickAssistantAppStartSelection(input as unknown as AssistantAppStartSelection)
  return {
    ...selection,
    ...(input.requestId !== undefined ? { requestId: input.requestId as string } : {}),
    prompt: input.prompt,
    ...(attachments !== undefined ? { attachments } : {}),
    ...(nativeSelection !== undefined ? { nativeSelection } : {}),
    ...(nativeAction !== undefined ? { nativeAction } : {}),
    ...(input.activatePlan !== undefined ? { activatePlan: input.activatePlan } : {})
  }
}

/** Shared by the creation boundary and its preview, using the live model catalog. */
export function resolveAssistantConversationConfig(assistant: PersonalAssistant, agent: AgentDef | undefined, pref?: AgentPref, input?: AssistantConversationSelection): SessionConfig {
  const selection = parseAssistantConversationSelection(input)
  if (!assistant.enabled) throw new Error('个人助手已停用，请在设置中启用')
  if (!agent || agent.id !== (selection?.agentId || assistant.defaultAgentId) || agent.lifecycle?.availability !== 'available') throw new Error('所选 Agent 当前不可用，请重新选择')
  if (!agent.capabilities.startupSystemPrompt) throw new Error('该 Agent 无法承接个人助手')
  const modelId = selection?.model ?? (agent.id === assistant.defaultAgentId ? assistant.defaultModel : undefined)
  if (modelId !== undefined && (!agent.capabilities.modelSelect || !agent.models.some(model => model.id === modelId))) throw new Error('所选模型已不可用，请重新选择')
  const config = withAgentDefaults(agent, { agentId: agent.id, model: modelId, workdir: '' }, pref)
  const model = resolveAgentModel(agent, config.model)
  if (agent.capabilities.modelSelect && !model) throw new Error('所选 Agent 暂无可用模型')
  const nativeThinking = agent.adapter === 'kimi' || agent.adapter === 'zcode'
  if (selection?.effort !== undefined) {
    if (nativeThinking || !agent.capabilities.reasoningEffort || !model?.efforts.includes(selection.effort)) throw new Error('所选模型不支持该思考强度')
    config.effort = selection.effort
  }
  if (selection?.thinking !== undefined) {
    if (!nativeThinking || !model?.thinkingOptions?.includes(selection.thinking)) throw new Error('所选模型不支持该 Thinking 选项')
    if (agent.adapter === 'kimi') config.kimiThinking = selection.thinking
  }
  if (agent.adapter === 'zcode' && model?.zcodeSelection) {
    config.zcodeModelSelection = { ...model.zcodeSelection, options: { ...model.zcodeSelection.options,
      ...(config.zcodeModelSelection?.options || {}), ...(selection?.thinking ? { reasoningLevel: selection.thinking } : {}) } }
  }
  if (!selection && assistant.defaultPermissionMode && !agent.capabilities.permissionModes.some(mode => mode.id === assistant.defaultPermissionMode)) throw new Error('个人助手默认权限已不可用，请到设置重新选择')
  return { ...config, useAssistant: true, modelSource: model?.modelSource,
    permissionMode: resolveAgentPermission(agent, assistant.defaultPermissionMode) }
}

/** Resolve a draft's explicit overrides without changing the assistant defaults or prefs. */
export function resolveAssistantAppStartConfig(
  assistant: PersonalAssistant,
  agent: AgentDef | undefined,
  pref: AgentPref | undefined,
  input: AssistantAppStartSelection
): SessionConfig {
  const selection = parseAssistantAppStartSelection(input)
  if (selection.modelSource && selection.model === undefined) throw new Error('选择模型来源时必须同时指定模型')
  // Model sources are a shared capability (Codex/Claude/Qoder/DeepSeek/Kimi/ZCode), so the
  // Agent's own catalog decides which sources a draft may start with instead of an allowlist.
  if (selection.modelSource && !agent?.models.some(item => sameModelSource(item.modelSource, selection.modelSource))) throw new Error('所选模型来源不可用')
  const model = selection.model === undefined
    ? resolveAgentModel(agent, agent?.id === assistant.defaultAgentId ? assistant.defaultModel : undefined, pref?.defaultModel)
    : agent?.models.find(item => item.id === selection.model && (!selection.modelSource || sameModelSource(item.modelSource, selection.modelSource)))
  if (selection.model !== undefined && !model) throw new Error('所选模型已不可用，请重新选择')
  const config = resolveAssistantConversationConfig(assistant, agent, pref, {
    agentId: selection.agentId,
    ...(model?.id !== undefined ? { model: model.id } : {})
  })
  const nativeThinking = agent?.adapter === 'kimi' || agent?.adapter === 'zcode'
  if (selection.effort !== undefined && (nativeThinking || !agent?.capabilities.reasoningEffort || !model?.efforts.includes(selection.effort))) throw new Error('所选模型不支持该思考强度')
  if (selection.thinking !== undefined && (!nativeThinking || !model?.thinkingOptions?.includes(selection.thinking))) throw new Error('所选模型不支持该 Thinking 选项')
  const effort = !nativeThinking && agent?.capabilities.reasoningEffort
    ? resolveModelEffort(model, selection.effort, pref?.defaultEffort)
    : undefined
  const thinking = nativeThinking ? resolveModelThinking(model, selection.thinking, pref?.defaultThinking, pref?.defaultEffort) : undefined
  if (selection.permissionMode !== undefined && !agent?.capabilities.permissionModes.some(mode => mode.id === selection.permissionMode)) throw new Error('所选 Agent 不支持该权限模式')
  if (selection.fastMode === true && (agent?.adapter !== 'codex' || !model?.supportsFast)) throw new Error('所选模型不支持快速模式')
  if (selection.maxMode === true && (!['traex', 'mcode'].includes(agent?.adapter || '') || !model?.supportsMax)) throw new Error('所选模型不支持 Max 上下文')
  if (selection.nikaPinnedModel !== undefined && selection.nikaPinnedModel !== null &&
    (agent?.adapter !== 'nika' || selection.nikaPinnedModel !== model?.id)) throw new Error('Nika 锁定模型与当前模型不一致')
  if (selection.qoderContextWindow !== undefined && (agent?.adapter !== 'qoder' || !model?.qoderContextWindows?.includes(selection.qoderContextWindow))) throw new Error('Qoder 模型未声明该上下文窗口')
  if (selection.qoderThinkingDisabled === true && (agent?.adapter !== 'qoder' || !model?.qoderThinkingDisabled)) throw new Error('Qoder 模型未声明关闭思考能力')
  return {
    ...config,
    model: model?.id,
    modelSource: model?.modelSource,
    effort,
    kimiThinking: agent?.adapter === 'kimi' ? thinking : undefined,
    ...(agent?.adapter === 'zcode' && model?.zcodeSelection
      ? { zcodeModelSelection: { ...model.zcodeSelection, options: { ...model.zcodeSelection.options, ...(thinking ? { reasoningLevel: thinking } : {}) } } }
      : {}),
    ...(selection.permissionMode !== undefined ? { permissionMode: selection.permissionMode } : {}),
    ...(selection.fastMode !== undefined ? { fastMode: selection.fastMode } : {}),
    ...(selection.maxMode !== undefined ? { maxMode: selection.maxMode } : {}),
    ...(agent?.adapter === 'nika' ? { nikaPinnedModel: selection.nikaPinnedModel ?? null } : {}),
    ...(agent?.adapter === 'qoder' ? {
      qoderContextWindow: selection.qoderContextWindow ?? config.qoderContextWindow,
      qoderThinkingDisabled: selection.qoderThinkingDisabled ?? config.qoderThinkingDisabled
    } : {})
  }
}
