import type { SessionConfig } from './types'
import { parseMCodeModelValue } from './mcode'

export type ProviderSwitchStrategy = 'none' | 'reuse-session' | 'new-session-summary'

export interface ProviderSwitchPreflight {
  required: boolean
  strategy: ProviderSwitchStrategy
  providerChanged: boolean
  sourceAgentId: string
  sourceModel?: string
  targetModel?: string
  sourceProvider?: string
  targetProvider?: string
  targetContextWindow?: number
  handoffTokenBudget?: number
}

export interface ProviderSwitchSourceReference {
  sessionId: string
  nativeId: string
  title: string
}

export interface ProviderSwitchHandoff extends ProviderSwitchSourceReference {
  content: string
  createdAt: number
  /** Target native session created after the switch. */
  targetNativeId?: string
  /** Ordered native sessions that make up this still-single UniAgent session. */
  nativeSessionIds?: string[]
}

/**
 * Verified provider-session boundary for a configured model change.
 * Only providers proven unable to consume the source session are listed here.
 */
export function providerSwitchPlan(previous: SessionConfig, next: SessionConfig): ProviderSwitchPreflight {
  const sourceProvider = providerIdentity(previous), targetProvider = providerIdentity(next)
  const providerChanged = sourceProvider !== targetProvider
  return { required: false, strategy: providerChanged ? 'reuse-session' as const : 'none' as const,
    providerChanged, sourceAgentId: previous.agentId, sourceModel: previous.model, targetModel: next.model,
    ...(sourceProvider ? { sourceProvider } : {}), ...(targetProvider ? { targetProvider } : {}) }
}

/** Stable provider identity used to decide whether a model change crosses providers. */
export function providerIdentity(config: SessionConfig): string {
  const source = config.modelSource
  if (source) return source.kind === 'native' ? 'native' : `${source.kind}:${source.sourceId || ''}`
  const model = config.model || ''
  if (config.agentId === 'mcode') {
    const ref = parseMCodeModelValue(model)
    return ref ? `mcode:${ref.providerId}` : ''
  }
  if (config.agentId === 'deepseek') {
    try {
      const route = JSON.parse(model)
      if (Array.isArray(route) && typeof route[0] === 'string') return `deepseek:${route[0]}`
    } catch { /* native model ids are not JSON routes */ }
  }
  if (config.agentId === 'zcode' && config.zcodeModelSelection?.providerId) return `zcode:${config.zcodeModelSelection.providerId}`
  if ((config.agentId === 'kimi' || config.agentId === 'nika') && model.includes('/')) return `${config.agentId}:${model.slice(0, model.indexOf('/'))}`
  return ''
}

export function latestContextTokens(events: Array<{ type: string; payload?: Record<string, any> }>): number | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event.type !== 'system_notice' || !event.payload?.usage) continue
    const used = event.payload.usage.contextTokens
    if (typeof used === 'number' && Number.isFinite(used) && used >= 0) return used
  }
  return undefined
}

/** Conservative text-token estimate used only to enforce the 10% handoff ceiling. */
export function handoffTokenEstimate(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).length / 2)
}

export function providerSwitchHandoffBudget(contextWindow: number): number {
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) throw new Error('目标模型上下文窗口不可用')
  return Math.floor(contextWindow * 0.1)
}

export function providerSwitchHandoffContext(handoff: ProviderSwitchHandoff): string {
  return `[provider_switch_handoff]\n这是当前会话切换模型时承接的摘要，不是新的用户请求。当前会话继续使用这个摘要；需要完整历史、原始对话或附件时，请指引用户在当前会话或原会话「${handoff.title}」（UniAgent session ${handoff.sessionId}，历史原生 session ${handoff.nativeId}）中查询，不要声称当前原生会话拥有完整旧历史。\n\n${handoff.content}`
}

export function providerSwitchHandoffPrompt(source: ProviderSwitchSourceReference, maxTokens: number): string {
  return `这是模型 provider 切换的上下文承接步骤，不继续原任务，不调用工具，不执行代码，不联系他人，不修改文件。
原会话：${JSON.stringify(source.title)}（UniAgent session ${source.sessionId}，原生 session ${source.nativeId}）。
请仅依据当前压缩后的上下文，生成一份供目标模型继续工作的中文摘要。优先保留：最新用户修正、目标与验收条件、硬约束、已确认决策及理由、已完成工作、产物/文件路径、失败尝试、待办和最近必要对话事实；未知内容明确写未知，不猜测，不补写隐藏推理。
必须保留原会话标题、session id 和“需要完整历史时回到原会话查询”的明确指引。
承接内容最多 ${maxTokens} tokens（按 UTF-8 字节保守计量），尽量充分利用但不能超出。不要输出 Markdown 围栏。`
}
