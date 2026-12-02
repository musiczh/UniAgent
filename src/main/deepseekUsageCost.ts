import { computeCost, modelSourceIdFor, type PricingFile } from './pricing.ts'
import { deepseekCost, type DeepSeekTokenUsage } from './deepseekPricing.ts'

export interface DeepSeekRouteCostOptions {
  pricing?: PricingFile
  userDataHome?: string
}

/**
 * Cost for one DeepSeek Harness usage sample.
 *
 * A Harness model selection is a route (`["<provider>","<model>"]`). Official
 * DeepSeek providers bill on the published peak/off-peak schedule, so those
 * routes keep using `deepseekCost`. Third-party model-source providers (for
 * example `["uniagent-<sourceId>","trae-<hash>"]`) bill through their own
 * gateway: their opaque model id only resolves to a priceable model through the
 * shared pricing catalog and the source's upstream-model metadata, and a manual
 * price in `pricing.json` must win over DeepSeek's official list price.
 *
 * Returns null when neither path can price the route (local or unknown model),
 * so the UI keeps showing `—` instead of a misleading zero.
 */
export function deepseekRouteCost(
  usage: DeepSeekTokenUsage,
  model: string | undefined,
  at: number,
  options: DeepSeekRouteCostOptions = {}
): number | null {
  if (!modelSourceIdFor(model)) {
    const official = deepseekCost(usage, model, at)
    if (official !== null) return official
  }
  const count = (value: number | undefined): number =>
    typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0
  const cachedInputTokens = count(usage.cacheReadTokens)
  const inputTokens = count(usage.uncachedInputTokens) + cachedInputTokens + count(usage.cacheWriteTokens)
  const outputTokens = count(usage.outputTokens)
  if (inputTokens <= 0 && outputTokens <= 0) return null
  return computeCost(
    { inputTokens, outputTokens, cachedInputTokens },
    model,
    options.pricing,
    { at, ...(options.userDataHome ? { userDataHome: options.userDataHome } : {}) }
  )
}
