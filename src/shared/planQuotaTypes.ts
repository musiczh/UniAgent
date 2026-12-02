export const PLAN_QUOTA_IPC = { get: 'planQuota:get', refresh: 'planQuota:refresh', updated: 'planQuota:updated' } as const
export const PLAN_QUOTA_SETTINGS_PATH = '/general/plan-quota'
export const PLAN_QUOTA_VENDORS = {
  openai: { label: 'OpenAI', agent: 'Codex', agentId: 'codex' },
  google: { label: 'Google', agent: 'Antigravity', agentId: 'antigravity' },
  anthropic: { label: 'Anthropic', agent: 'Claude Code', agentId: 'claude' },
  xai: { label: 'xAI', agent: 'Grok', agentId: 'grok' },
  moonshot: { label: 'Moonshot', agent: 'Kimi Code', agentId: 'kimi' },
  zhipu: { label: '智谱', agent: 'GLM Coding Plan', agentId: 'zcode' }
} as const
export type PlanQuotaVendor = keyof typeof PLAN_QUOTA_VENDORS
export type PlanQuotaCurrency = 'USD' | 'CNY'
export type PlanQuotaWindowKind = '5h' | 'weekly'
export const PLAN_QUOTA_WINDOW_MS: Record<PlanQuotaWindowKind, number> = { '5h': 5 * 3600_000, weekly: 7 * 24 * 3600_000 }

export interface PlanQuotaPrice {
  monthlyPrice: number
  currency: PlanQuotaCurrency
  tier?: string
}
export interface PlanQuotaConfig {
  usdToCnyRate: number
  planOverrides: Record<string, PlanQuotaPrice | null>
}
export interface PlanQuotaConfigPatch {
  usdToCnyRate?: number
  planOverrides?: Record<string, Partial<PlanQuotaPrice> | null>
}
export const DEFAULT_PLAN_QUOTA_CONFIG: PlanQuotaConfig = { usdToCnyRate: 7.2, planOverrides: {} }

declare module './types' {
  interface AppSettings { planQuota?: PlanQuotaConfig }
  interface AppSettingsPatch { planQuota?: PlanQuotaConfigPatch }
}

function usd(monthlyPrice: number, tier: string): PlanQuotaPrice { return { monthlyPrice, currency: 'USD', tier } }
function cny(monthlyPrice: number, tier: string): PlanQuotaPrice { return { monthlyPrice, currency: 'CNY', tier } }

// Subscription reference prices from the confirmed proposal. A generic/unknown plan
// never inherits one of these until the upstream identifies a tier or the user picks it.
export const PLAN_QUOTA_CATALOG: Record<PlanQuotaVendor, Record<string, PlanQuotaPrice>> = {
  openai: { plus: usd(20, 'ChatGPT Plus'), prolite: usd(100, 'ChatGPT Pro Lite'), pro: usd(200, 'ChatGPT Pro'), team: usd(30, 'ChatGPT Team'), go: usd(8, 'ChatGPT Go') },
  anthropic: { claude_pro: usd(20, 'Claude Pro'), claude_max_5x: usd(100, 'Claude Max 5x'), claude_max_20x: usd(200, 'Claude Max 20x') },
  xai: { supergrok: usd(30, 'SuperGrok'), premium: usd(30, 'Premium'), plus: usd(8, 'Plus'), super: usd(100, 'Super'), ultra: usd(200, 'Ultra'), supergrokheavy: usd(300, 'SuperGrok Heavy') },
  zhipu: {
    lite_cn: cny(49, 'Lite（中国大陆）'), pro_cn: cny(149, 'Pro（中国大陆）'), max_cn: cny(469, 'Max（中国大陆）'),
    lite_global: usd(18, 'Lite（Global）'), pro_global: usd(80, 'Pro（Global）'), max_global: usd(168, 'Max（Global）')
  },
  google: {
    ai_pro: usd(19.99, 'Google AI Pro'),
    ai_ultra_lite: usd(99.99, 'Google AI Ultra 5x'),
    ai_ultra: usd(199.99, 'Google AI Ultra 20x')
  },
  moonshot: { plus: cny(99, 'Plus') }
}
export const PLAN_QUOTA_OVERRIDE_KEY = '^(openai|google|anthropic|xai|moonshot|zhipu):[a-z0-9_-]{1,64}$'

export interface PlanQuotaObservation {
  vendor: PlanQuotaVendor
  planKey: string
  poolId: string
  kind: PlanQuotaWindowKind
  capturedAt: number
  resetsAt: number
  usedPercent: number
  precise: boolean
  /** Distinguishes independently billed providers, currently GLM Coding Plan. */
  scope?: string
}
export interface PlanQuotaUsage {
  agent: string
  at: number
  rawModel?: string
  eventId?: string
  modelProvider?: string
  providerOrigin?: string
  thirdParty?: boolean
  serviceTier?: string
  planKey?: string
  scope?: string
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
}
export interface PlanQuotaApiPrice { input: number; cachedInput: number | null; output: number }
export interface PlanQuotaEstimate {
  method: 'direct' | 'pool'
  fullWindowTokens: number
  fullWindowCostUsd: number
  cacheHitRate: number | null
  averagePriceUsd: number
  deltaPercent: number
  samples: number
  inputTokens: number
  cachedInputTokens: number
}
export interface PlanQuotaMultiples {
  monthlyMultiple: number | null
  weeklyMultiple: number | null
  fiveHourMultiple: number | null
}
export interface PlanQuotaModel extends PlanQuotaMultiples {
  model: string
  poolId: string
  apiPrice: PlanQuotaApiPrice
  fiveHour: PlanQuotaEstimate | null
  weekly: PlanQuotaEstimate | null
  /** Cycle provenance, set when a row is carried over because this cycle is still
   * accumulating samples (or because the model was not used yet in the latest cycle). */
  sourceCycleId?: string
  sourceCycleStartedAt?: number
  sourceCycleEndedAt?: number
  fromPreviousCycle?: boolean
}
export type PlanQuotaResetReason = 'initial' | 'natural' | 'official'
export type PlanQuotaCycleStatus = 'active' | 'closed'
export interface PlanQuotaCycle {
  cycleId: string
  poolId: string
  startedAt: number
  endedAt: number
  resetsAt: number
  resetReason: PlanQuotaResetReason
  status: PlanQuotaCycleStatus
  peakUsedPercent: number
  latestUsedPercent: number
  poolWeekly: PlanQuotaEstimate | null
  models: PlanQuotaModel[]
}
export interface PlanQuotaHistoryGroup {
  vendor: PlanQuotaVendor
  planKey: string
  scope?: string
  cycles: PlanQuotaCycle[]
}
export interface PlanQuotaGroup {
  vendor: PlanQuotaVendor
  planKey: string
  scope?: string
  observations: PlanQuotaObservation[]
  models: PlanQuotaModel[]
  cycles?: PlanQuotaCycle[]
}
export interface PlanQuotaFilteredModel { agent: string; model: string; reason: string; count: number }
export interface PlanQuotaResult {
  calculatedAt: number
  groups: PlanQuotaGroup[]
  filteredModels: PlanQuotaFilteredModel[]
  missingVendors: Array<{ vendor: PlanQuotaVendor; reason: string }>
}
