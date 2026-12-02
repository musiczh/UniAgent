import type { PersonalAssistant } from '../shared/assistant'
import { resolveAssistantConversationConfig, type AssistantConversationSelection } from '../shared/assistantConversation'
import type { AgentDef, AgentPref, ModelDef, ReasoningEffort, Session } from '../shared/types'

const DEPTH_LABEL: Record<string, string> = {
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
  ultra: 'Ultra',
  on: '开启',
  off: '关闭'
}

export interface AssistantNewCardView {
  pool: AgentDef[]
  agentId: string
  agent?: AgentDef
  model?: ModelDef
  native: boolean
  depths: string[]
  depth?: string
  config?: ReturnType<typeof resolveAssistantConversationConfig>
  error?: string
}

export function assistantEligibleAgents(agents: AgentDef[]): AgentDef[] {
  return agents.filter(agent => agent.capabilities.startupSystemPrompt && agent.lifecycle?.availability === 'available')
}

export function resolveAssistantNewCardView(
  assistant: PersonalAssistant,
  agents: AgentDef[],
  getAgentPref?: (agentId: string) => AgentPref | undefined,
  selection?: AssistantConversationSelection
): AssistantNewCardView {
  const pool = assistantEligibleAgents(agents)
  const agentId = selection?.agentId || assistant.defaultAgentId
  const agent = agents.find(item => item.id === agentId)
  const pref = agentId ? getAgentPref?.(agentId) : undefined
  let config: ReturnType<typeof resolveAssistantConversationConfig> | undefined
  let error: string | undefined
  try {
    config = resolveAssistantConversationConfig(assistant, agent, pref, selection)
  } catch (reason) {
    error = reason instanceof Error ? reason.message : String(reason)
  }
  const activeAgent = agent && pool.some(item => item.id === agent.id) ? agent : undefined
  const model = activeAgent?.capabilities.modelSelect
    ? activeAgent.models.find(item => item.id === (config?.model ?? selection?.model))
    : undefined
  const native = activeAgent?.adapter === 'kimi' || activeAgent?.adapter === 'zcode'
  const depths = activeAgent
    ? (native ? model?.thinkingOptions || [] : activeAgent.capabilities.reasoningEffort ? model?.efforts || [] : [])
    : []
  const depth = config && activeAgent
    ? (native ? config.kimiThinking || config.zcodeModelSelection?.options?.reasoningLevel : config.effort)
    : undefined
  return { pool, agentId, agent: activeAgent, model, native, depths, depth, config, error }
}

export function confirmSelectionFromView(
  view: AssistantNewCardView,
  customized: boolean
): AssistantConversationSelection | undefined {
  if (!customized) return undefined
  if (!view.config || !view.agent) throw new Error(view.error || '当前配置不可用，请重新选择')
  return {
    agentId: view.config.agentId,
    ...(view.config.model ? { model: view.config.model } : {}),
    ...(view.depths.length && view.depth
      ? (view.native ? { thinking: view.depth } : { effort: view.depth as ReasoningEffort })
      : {})
  }
}

export function feishuAssistantNewCard(
  id: string,
  assistant: PersonalAssistant,
  agents: AgentDef[],
  getAgentPref?: (agentId: string) => AgentPref | undefined,
  selection?: AssistantConversationSelection
): object {
  const view = resolveAssistantNewCardView(assistant, agents, getAgentPref, selection)
  const callback = (act: string): object[] => [{ type: 'callback', value: { assistantNewCardId: id, act } }]
  const option = (value: string, label: string): object => ({
    value,
    text: { tag: 'plain_text', content: label.slice(0, 120) }
  })

  const elements: object[] = [
    {
      tag: 'markdown',
      content: selection ? '配置状态：**仅本次生效（不修改助手默认设置）**' : '初始配置：**跟随助手默认**'
    },
    { tag: 'markdown', content: '**Agent**' }
  ]

  if (view.pool.length) {
    elements.push({
      tag: 'select_static',
      name: 'agentId',
      ...(view.agent ? { initial_option: view.agent.id } : {}),
      placeholder: { tag: 'plain_text', content: '选择 Agent' },
      options: view.pool.map(item => option(item.id, item.name)),
      behaviors: callback('selectAgent')
    })
  } else {
    elements.push({ tag: 'markdown', content: '当前没有可承接个人助手的可用 Agent。' })
  }

  elements.push({ tag: 'markdown', content: '**模型**' })
  if (!view.agent) {
    elements.push({ tag: 'markdown', content: '请先选择可用 Agent。' })
  } else if (!view.agent.capabilities.modelSelect) {
    elements.push({ tag: 'markdown', content: '由 Agent 自动选择' })
  } else if (view.agent.models.length > 0) {
    elements.push({
      tag: 'select_static',
      name: 'model',
      ...(view.model ? { initial_option: view.model.id } : {}),
      placeholder: { tag: 'plain_text', content: '选择模型' },
      options: view.agent.models.map(item => option(item.id, item.label || item.id)),
      behaviors: callback('selectModel')
    })
  } else {
    elements.push({ tag: 'markdown', content: '当前 Agent 暂无可用模型。' })
  }

  elements.push({ tag: 'markdown', content: '**思考强度**' })
  if (view.depths.length > 0) {
    elements.push({
      tag: 'select_static',
      name: 'depth',
      ...(view.depth && view.depths.includes(view.depth) ? { initial_option: view.depth } : {}),
      placeholder: { tag: 'plain_text', content: '选择思考强度' },
      options: view.depths.map(item => option(item, DEPTH_LABEL[item] || item)),
      behaviors: callback('selectDepth')
    })
  } else {
    elements.push({ tag: 'markdown', content: '该模型不支持调节思考强度。' })
  }

  if (view.error) {
    elements.push({ tag: 'markdown', content: `⚠️ ${view.error}` })
  }

  elements.push(
    { tag: 'markdown', content: '仅用于本次新对话，助手默认设置不变，长期记忆保留。' },
    {
      tag: 'column_set',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              type: 'primary',
              disabled: !!view.error || !view.config,
              text: { tag: 'plain_text', content: '创建对话' },
              behaviors: callback('confirmNew')
            }
          ]
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              type: 'default',
              text: { tag: 'plain_text', content: '取消' },
              behaviors: callback('cancelNew')
            }
          ]
        }
      ]
    }
  )

  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { template: 'blue', title: { tag: 'plain_text', content: '🚀 新对话配置' } },
    body: { elements }
  }
}

export function feishuAssistantNewSummary(session: Session, agents: AgentDef[]): string {
  const agent = agents.find(item => item.id === session.config.agentId)
  const model = agent?.models.find(item => item.id === session.config.model)
  const modelLabel = model?.label
    || session.config.model
    || (agent && !agent.capabilities.modelSelect ? '由 Agent 自动选择' : '默认模型')
  const depth = agent
    ? (agent.adapter === 'kimi'
      ? session.config.kimiThinking
      : agent.adapter === 'zcode'
        ? session.config.zcodeModelSelection?.options?.reasoningLevel
        : session.config.effort)
    : (session.config.kimiThinking || session.config.zcodeModelSelection?.options?.reasoningLevel || session.config.effort)
  const depthLabel = depth ? (DEPTH_LABEL[depth] || depth) : '默认（不可调节）'
  return [
    `Agent：${agent?.name || session.config.agentId}`,
    `模型：${modelLabel}`,
    `思考强度：${depthLabel}`,
    '',
    '已开启新对话，长期记忆已保留。'
  ].join('\n')
}
