import {
  PLAN_QUOTA_CATALOG, PLAN_QUOTA_VENDORS, PLAN_QUOTA_WINDOW_MS,
  type PlanQuotaApiPrice, type PlanQuotaConfig, type PlanQuotaCurrency, type PlanQuotaCycle, type PlanQuotaEstimate,
  type PlanQuotaFilteredModel, type PlanQuotaGroup, type PlanQuotaHistoryGroup, type PlanQuotaModel, type PlanQuotaMultiples,
  type PlanQuotaObservation, type PlanQuotaPrice, type PlanQuotaResetReason, type PlanQuotaResult, type PlanQuotaUsage, type PlanQuotaVendor
} from './planQuotaTypes.ts'

const DAY = 86400_000
const RESET_TOLERANCE = 120_000
/** Weekly snapshots can differ by the server's minute-level rounding (27s–2m). */
const WEEKLY_RESET_TOLERANCE = 5 * 60_000
const WEEKLY_WINDOW_MS = PLAN_QUOTA_WINDOW_MS.weekly
/** A same-`resetsAt` official reset only counts when usage stays collapsed for this long. */
const OFFICIAL_REBOUND_MS = 10 * 60_000
const CYCLE_ID_BUCKET_MS = 300_000
const THIRD_PARTY = /ferry-|trae-|openrouter-|bonsai|uniagent(?:-model:|-)|<synthetic>/i
const GEMINI_MODELS = new Set(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.8-flash-cyber'])
const GOOGLE_OTHER_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'gpt-oss-120b'])
export const PLAN_QUOTA_AGENT_VENDOR: Partial<Record<string, PlanQuotaVendor>> = {
  codex: 'openai', antigravity: 'google', claude: 'anthropic', grok: 'xai', kimi: 'moonshot', zcode: 'zhipu'
}
export const GEMINI_POOL = 'Gemini Models'
export const GOOGLE_OTHER_POOL = 'Claude and GPT models'
const DEFAULT_POOL = 'account'

export function planQuotaKey(vendor: PlanQuotaVendor, value?: string): string {
  const raw = (value ?? '').trim().toLowerCase()
  const key = raw.replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')
  if (vendor === 'openai' && ['pro_lite', 'prolite'].includes(key)) return 'prolite'
  if (vendor === 'xai' && /^super_?grok(?:_?heavy)?$/.test(key)) return key.replaceAll('_', '')
  if (vendor === 'xai' && key.startsWith('subscription_tier_')) return planQuotaKey(vendor, key.slice(18))
  if (vendor === 'zhipu' && /^glm_coding_plan_(lite|pro|max)_(cn|global)$/.test(key)) return key.slice(16)
  if (vendor === 'google') {
    if (['g1_pro_tier', 'google_ai_pro', 'ai_pro'].includes(key)) return 'ai_pro'
    if (['g1_ultra_lite_tier', 'google_ai_ultra_5x', 'google_ai_ultra_lite', 'ai_ultra_lite', 'ultra_lite'].includes(key)) return 'ai_ultra_lite'
    if (['g1_ultra_tier', 'google_ai_ultra_20x', 'google_ai_ultra', 'ai_ultra'].includes(key)) return 'ai_ultra'
    if (['free_tier', 'g1_free_tier', 'standard_tier', 'google_ai_free', 'free'].includes(key)) return 'free'
  }
  return /^[a-z0-9_]{1,64}$/.test(key) && !['glm_coding_plan', 'subscription', 'unknown'].includes(key) ? key : 'unknown'
}

export function planQuotaPrice(vendor: PlanQuotaVendor, planKey: string, config: PlanQuotaConfig): PlanQuotaPrice | undefined {
  const catalog = PLAN_QUOTA_CATALOG[vendor]
  return config.planOverrides[vendor + ':' + planKey] ?? (Object.hasOwn(catalog, planKey) ? catalog[planKey] : undefined)
}

export function convertPlanQuotaCurrency(amount: number, from: PlanQuotaCurrency, to: PlanQuotaCurrency, usdToCnyRate: number): number {
  return from === to ? amount : to === 'CNY' ? amount * usdToCnyRate : amount / usdToCnyRate
}

export function planQuotaMultiples(
  model: Pick<PlanQuotaModel, 'fiveHour' | 'weekly'>, price: PlanQuotaPrice | undefined, rate: number
): PlanQuotaMultiples {
  const fee = price && convertPlanQuotaCurrency(price.monthlyPrice, price.currency, 'USD', rate)
  const weekly = fee && model.weekly ? model.weekly.fullWindowCostUsd / fee : null
  const fiveHour = fee && !model.weekly && model.fiveHour ? model.fiveHour.fullWindowCostUsd / fee : null
  const valid = (value: number | null): number | null => value !== null && Number.isFinite(value) && value > 0 ? value : null
  return { monthlyMultiple: valid(weekly === null ? null : weekly * 30 / 7), weeklyMultiple: valid(weekly), fiveHourMultiple: valid(fiveHour) }
}

type Classification = { vendor: PlanQuotaVendor; poolId: string; model: string; unpriced?: boolean } | { reason: string }

export function classifyPlanQuotaUsage(event: PlanQuotaUsage, canonical: string): Classification {
  const vendor = PLAN_QUOTA_AGENT_VENDOR[event.agent]
  const raw = event.rawModel?.trim().toLowerCase() ?? ''
  const provider = event.modelProvider?.trim().toLowerCase() ?? ''
  const excluded = { reason: '非原厂模型或第三方会话' }
  const accept = (poolId = DEFAULT_POOL): Classification => ({ vendor: vendor!, poolId, model: canonical })
  if (!vendor) return { reason: '企业、本地或按量付费渠道' }
  if (event.thirdParty || THIRD_PARTY.test(raw) || THIRD_PARTY.test(provider)) return excluded
  switch (vendor) {
    case 'openai': {
      const official = /^(?:gpt-[a-z0-9]|o[134](?:[-.]|$)|codex(?:[-.]|$))/
      const slug = raw.replace(/^openai\//, '')
      return (!provider || provider === 'openai') && !slug.includes('/') && official.test(slug) && official.test(canonical) ? accept() : excluded
    }
    case 'google':
      if (raw === 'gemini-flash-worker-agy') return { vendor, poolId: GEMINI_POOL, model: raw, unpriced: true }
      if (raw.includes('/') || (!raw.startsWith('gemini-') && !/^(?:claude-(?:opus|sonnet)-5[-.]5|gpt-oss-120b)(?:-|$)/.test(raw))) return excluded
      if (GEMINI_MODELS.has(canonical)) return accept(GEMINI_POOL)
      return GOOGLE_OTHER_MODELS.has(canonical) ? accept(GOOGLE_OTHER_POOL) : excluded
    case 'anthropic': {
      const official = /^claude-(?:fable|opus|sonnet|haiku)-[\da-z]/
      return (!provider || provider === 'anthropic') && !/ferry|trae|deepseek|doubao|mimo|gpt/.test(raw) &&
        !raw.includes('/') && official.test(raw) && official.test(canonical) ? accept() : excluded
    }
    case 'xai':
      return (!provider || provider === 'xai') && raw.startsWith('grok-') && canonical.startsWith('grok-') && !raw.includes('/') ? accept() : excluded
    case 'moonshot': {
      const official = /^(?:kimi-[a-z0-9]|k[23](?:[.\d-]|$))/
      const slug = raw.replace(/^kimi-code\//, '')
      return (!provider || provider === 'kimi-code' || provider === 'moonshot') && !slug.includes('/') && official.test(slug) && official.test(canonical) ? accept() : excluded
    }
    case 'zhipu':
      return provider === 'zhipu-coding-plan-api-key' && ['https://open.bigmodel.cn', 'https://api.z.ai'].includes(event.providerOrigin ?? '') &&
        /^glm-[\da-z]/.test(raw) && !raw.includes('/') && /^glm-[\da-z]/.test(canonical) ? accept() : excluded
  }
}

interface Totals { input: number; cached: number; tokens: number; cost: number; samples: number; delta: number }
interface PricedUsage { event: PlanQuotaUsage; model: string; price: PlanQuotaApiPrice | null; cost: number }

function totals(): Totals { return { input: 0, cached: 0, tokens: 0, cost: 0, samples: 0, delta: 0 } }
function tokens(row: PricedUsage): number { return row.event.inputTokens + row.event.outputTokens }
function addUsage(target: Totals, row: PricedUsage): void {
  target.input += row.event.inputTokens
  target.cached += Math.min(row.event.cachedInputTokens, row.event.inputTokens)
  target.tokens += tokens(row)
  target.cost += row.cost
  target.samples++
}
function positive(value: number): boolean { return Number.isFinite(value) && value > 0 }
function addSegment(target: Totals, source: Totals, delta: number): void {
  target.input += source.input
  target.cached += source.cached
  target.tokens += source.tokens
  target.cost += source.cost
  target.samples++
  target.delta += delta
}
function estimate(value: Totals, method: 'direct' | 'pool', fullWindowCostUsd: number, deltaPercent: number, samples: number): PlanQuotaEstimate | null {
  const fullWindowTokens = fullWindowCostUsd / value.cost * value.tokens
  const averagePriceUsd = value.cost / value.tokens * 1e6
  if (![fullWindowCostUsd, fullWindowTokens, averagePriceUsd].every(positive)) return null
  return {
    method, fullWindowTokens, fullWindowCostUsd, averagePriceUsd, deltaPercent, samples,
    inputTokens: value.input, cachedInputTokens: value.cached, cacheHitRate: value.input > 0 ? value.cached / value.input : null
  }
}

interface Samples {
  direct: Map<string, Totals>
  pool: Totals
  used: Map<string, Totals>
  prices: Map<string, PlanQuotaApiPrice>
  threshold: number
}
function samples(): Samples {
  return { direct: new Map(), pool: totals(), used: new Map(), prices: new Map(), threshold: 1 }
}
function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key)
  if (value === undefined) { value = create(); map.set(key, value) }
  return value
}
function modelUsage(sample: Samples, rows: readonly PricedUsage[]): void {
  for (const row of rows) {
    if (!row.price) continue
    addUsage(getOrCreate(sample.used, row.model, totals), row)
    sample.prices.set(row.model, row.price)
  }
}
function assess(sample: Samples, rows: readonly PricedUsage[], delta: number, precise: boolean, direct: boolean): boolean {
  const pool = totals()
  let unpriced = 0
  const models = new Set<string>()
  for (const row of rows) {
    if (!row.price) { unpriced += tokens(row); continue }
    models.add(row.model)
    addUsage(pool, row)
  }
  if (!positive(pool.cost) || unpriced / (pool.tokens + unpriced) > 0.05) return false
  sample.threshold = Math.max(sample.threshold, precise ? 1 : 3)
  addSegment(sample.pool, pool, delta)
  if (direct && unpriced === 0 && models.size === 1) addSegment(getOrCreate(sample.direct, rows[0].model, totals), pool, delta)
  return true
}
function validObservation(point: PlanQuotaObservation, now: number): boolean {
  return Object.hasOwn(PLAN_QUOTA_VENDORS, point.vendor) && Object.hasOwn(PLAN_QUOTA_WINDOW_MS, point.kind) && !!point.poolId && !!point.planKey &&
    positive(point.capturedAt) && point.capturedAt <= now && Number.isFinite(point.resetsAt) &&
    point.capturedAt >= point.resetsAt - PLAN_QUOTA_WINDOW_MS[point.kind] - RESET_TOLERANCE &&
    point.capturedAt <= point.resetsAt + RESET_TOLERANCE &&
    Number.isFinite(point.usedPercent) && point.usedPercent >= 0 && point.usedPercent <= 100
}
function lane(vendor: PlanQuotaVendor, poolId: string, scope?: string): string {
  return JSON.stringify([vendor, poolId, scope ?? ''])
}
function priceIsValid(price: PlanQuotaApiPrice | null): price is PlanQuotaApiPrice {
  return !!price && positive(price.input) && positive(price.output) &&
    (price.cachedInput === null || Number.isFinite(price.cachedInput) && price.cachedInput >= 0)
}

/** Confirmed collapse used by both window kinds to detect an early official reset. */
function confirmedCollapse(
  highWater: number, point: PlanQuotaObservation, points: readonly PlanQuotaObservation[], index: number, tolerance: number
): boolean {
  const drop = highWater - point.usedPercent
  if (!(drop >= 10 || (highWater >= 5 && point.usedPercent <= highWater * 0.3))) return false
  if (point.usedPercent > Math.max(15, highWater * 0.5)) return false
  for (let next = index + 1; next < points.length && points[next].capturedAt <= point.capturedAt + OFFICIAL_REBOUND_MS; next++) {
    const candidate = points[next]
    if (candidate.planKey === point.planKey && Math.abs(candidate.resetsAt - point.resetsAt) <= tolerance && candidate.usedPercent >= highWater - 2) return false
  }
  return true
}

/**
 * Five-hour windows keep their original single-window contract. Only the increment
 * settlement changes: a minor regression never lowers the high-water anchor, so the
 * subsequent rebound cannot count the same Δ% twice.
 */
function fiveHourLaneEstimates(
  points: PlanQuotaObservation[], ledger: readonly PricedUsage[], now: number, poolId: string
): Map<string, PlanQuotaModel[]> {
  const byPlan = new Map<string, { all: Samples; recent: Samples; latest: PlanQuotaObservation }>()
  const planStart = new Map<string, number>()
  let next = 0
  let anchor: PlanQuotaObservation | undefined
  let epochStart = -Infinity
  let segment: PricedUsage[] = []
  let segmentRecent = false
  let highWater = 0
  let anchorPrecise = true
  const remember = (sample: Samples, interval: readonly PricedUsage[]): void => { modelUsage(sample, interval) }
  for (let index = 0; index < points.length; index++) {
    const point = points[index]
    const recent = point.capturedAt >= now - 30 * DAY
    const sample = getOrCreate(byPlan, point.planKey, () => ({ all: samples(), recent: samples(), latest: point }))
    sample.latest = point
    if (!anchor && point.vendor === 'google' && point.planKey !== 'unknown') {
      epochStart = point.capturedAt
      planStart.set(point.planKey, point.capturedAt)
    }
    const switched = !!anchor && anchor.planKey !== point.planKey
    if (switched) {
      epochStart = point.capturedAt
      planStart.set(point.planKey, point.capturedAt)
    }
    const windowStart = Math.max(epochStart, point.resetsAt - PLAN_QUOTA_WINDOW_MS['5h'])
    const interval: PricedUsage[] = []
    while (next < ledger.length && ledger[next].event.at <= point.capturedAt) {
      const row = ledger[next++]
      if (row.event.at >= windowStart && (!row.event.planKey || row.event.planKey === point.planKey)) interval.push(row)
    }
    if (!anchor) {
      remember(sample.all, interval)
      if (recent) remember(sample.recent, interval)
      anchor = point; highWater = point.usedPercent; anchorPrecise = point.precise
      segment = []; segmentRecent = recent
      continue
    }
    if (switched) {
      anchor = point; highWater = point.usedPercent; anchorPrecise = point.precise
      segment = []; segmentRecent = recent
      continue
    }
    if (point.resetsAt < anchor.resetsAt - RESET_TOLERANCE) {
      // A delayed snapshot of an older 5h window must not split the current one.
      remember(sample.all, interval)
      if (recent) remember(sample.recent, interval)
      for (const row of interval) segment.push(row)
      continue
    }
    const sameWindow = Math.abs(point.resetsAt - anchor.resetsAt) <= RESET_TOLERANCE
    const advanced = point.resetsAt > anchor.resetsAt + RESET_TOLERANCE
    const natural = advanced && point.capturedAt >= anchor.resetsAt - RESET_TOLERANCE
    const early = point.capturedAt < anchor.resetsAt - RESET_TOLERANCE
    const official = early && (advanced || sameWindow) ? confirmedCollapse(highWater, point, points, index, RESET_TOLERANCE) : false
    if (natural || official) {
      const start = natural ? anchor.resetsAt : point.capturedAt
      remember(sample.all, interval)
      if (recent) remember(sample.recent, interval)
      epochStart = start
      planStart.set(point.planKey, start)
      anchor = point; highWater = point.usedPercent; anchorPrecise = point.precise
      segment = []; segmentRecent = recent
      continue
    }
    for (const row of interval) segment.push(row)
    remember(sample.all, interval)
    if (recent) remember(sample.recent, interval)
    if (point.usedPercent > highWater) {
      const delta = point.usedPercent - highWater
      const precise = anchorPrecise && point.precise
      assess(sample.all, segment, delta, precise, true)
      if (segmentRecent) assess(sample.recent, segment, delta, precise, true)
      highWater = point.usedPercent
      anchorPrecise = point.precise
      segment = []
      segmentRecent = recent
    }
    // A minor regression keeps `highWater` (the monotonic anchor); later observations
    // settle the whole pending bucket once they exceed it.
    anchor = point
  }

  const result = new Map<string, PlanQuotaModel[]>()
  for (const [planKey, sample] of byPlan) {
    const latest = sample.latest
    const ready = (target: Samples): boolean => target.pool.delta >= target.threshold
    let pool = ready(sample.recent) ? sample.recent.pool : ready(sample.all) ? sample.all.pool : null
    if (!pool && latest.resetsAt > now && latest.usedPercent >= (latest.precise ? 1 : 3)) {
      const start = Math.max(planStart.get(planKey) ?? -Infinity, latest.resetsAt - PLAN_QUOTA_WINDOW_MS['5h'])
      const active = ledger.filter(row => row.event.at >= start && row.event.at <= latest.capturedAt &&
        (!row.event.planKey || row.event.planKey === planKey))
      const bootstrap = samples()
      if (assess(bootstrap, active, latest.usedPercent, latest.precise, false) && bootstrap.pool.delta >= bootstrap.threshold) {
        pool = bootstrap.pool
      }
    }
    const rows: PlanQuotaModel[] = []
    for (const [model, price] of sample.all.prices) {
      const recentDirect = sample.recent.direct.get(model)
      const allDirect = sample.all.direct.get(model)
      const direct = recentDirect && recentDirect.delta >= sample.recent.threshold ? recentDirect
        : allDirect && allDirect.delta >= sample.all.threshold ? allDirect : null
      const used = sample.recent.used.get(model) ?? sample.all.used.get(model)
      if (!used) continue
      const value = direct ? estimate(direct, 'direct', direct.cost * 100 / direct.delta, direct.delta, direct.samples)
        : pool ? estimate(used, 'pool', pool.cost * 100 / pool.delta, pool.delta, used.samples) : null
      if (!value) continue
      rows.push({ model, poolId, apiPrice: price, fiveHour: value, weekly: null, monthlyMultiple: null, weeklyMultiple: null, fiveHourMultiple: null })
    }
    result.set(planKey, rows)
  }
  return result
}

interface CycleSlice {
  startedAt: number
  endedAt: number
  closed: boolean
  points: PlanQuotaObservation[]
}
interface CycleDraft {
  planKey: string
  poolId: string
  cycleId: string
  startedAt: number
  endedAt: number
  resetsAt: number
  resetReason: PlanQuotaResetReason
  status: 'active' | 'closed'
  peakUsedPercent: number
  latestUsedPercent: number
  latest: PlanQuotaObservation
  upgradedFromUnknown?: boolean
  /** Continuous observability inside one quota window. A plan switch pauses the
   * current slice and a later return starts a new one, so tokens observed while
   * another account was on duty never leak into this cycle's Δ%. */
  slices: CycleSlice[]
}

function cycleId(poolId: string, resetsAt: number, epoch: number): string {
  return `${poolId}:${Math.round(resetsAt / CYCLE_ID_BUCKET_MS)}:${epoch}`
}
function activeSlice(cycle: CycleDraft): CycleSlice {
  return cycle.slices[cycle.slices.length - 1]
}
function startSlice(cycle: CycleDraft, point: PlanQuotaObservation, startedAt: number): CycleSlice {
  const slice: CycleSlice = { startedAt, endedAt: point.capturedAt, closed: false, points: [point] }
  cycle.slices.push(slice)
  cycle.latest = point
  cycle.endedAt = Math.max(cycle.endedAt, point.capturedAt)
  cycle.latestUsedPercent = point.usedPercent
  if (point.usedPercent > cycle.peakUsedPercent) cycle.peakUsedPercent = point.usedPercent
  return slice
}
function newCycle(
  point: PlanQuotaObservation, poolId: string, reason: PlanQuotaResetReason, id: string, startedAt: number
): CycleDraft {
  const cycle: CycleDraft = {
    planKey: point.planKey, poolId, cycleId: id, startedAt, endedAt: point.capturedAt,
    resetsAt: point.resetsAt, resetReason: reason, status: 'active',
    peakUsedPercent: point.usedPercent, latestUsedPercent: point.usedPercent,
    latest: point, slices: []
  }
  startSlice(cycle, point, startedAt)
  return cycle
}
function appendCycle(cycle: CycleDraft, point: PlanQuotaObservation): void {
  const slice = activeSlice(cycle)
  if (slice.closed) {
    startSlice(cycle, point, point.capturedAt)
    return
  }
  slice.points.push(point)
  slice.endedAt = Math.max(slice.endedAt, point.capturedAt)
  cycle.latest = point
  cycle.endedAt = Math.max(cycle.endedAt, point.capturedAt)
  cycle.latestUsedPercent = point.usedPercent
  if (point.usedPercent > cycle.peakUsedPercent) cycle.peakUsedPercent = point.usedPercent
}
function pauseActiveSlice(cycle: CycleDraft, pauseAt: number): CycleSlice {
  const slice = activeSlice(cycle)
  slice.endedAt = Math.max(slice.endedAt, pauseAt)
  slice.closed = true
  cycle.endedAt = Math.max(cycle.endedAt, slice.endedAt)
  return slice
}
function closeCycle(cycle: CycleDraft, endedAt: number): void {
  cycle.status = 'closed'
  cycle.endedAt = Math.max(cycle.endedAt, endedAt)
  for (const slice of cycle.slices) {
    if (slice.closed) continue
    slice.endedAt = Math.max(slice.endedAt, cycle.endedAt)
    slice.closed = true
  }
}

/**
 * Splits a single quota pool timeline at resets, plan changes and account switches.
 * Natural expiry requires the scheduled reset to have arrived; an early official
 * reset is either a refreshed `resetsAt` or a confirmed in-place collapse.
 * Switching plans pauses the current slice; returning to a known plan resumes its
 * same window as a new slice instead of fabricating a fake reset.
 */
function detectWeeklyCycles(points: readonly PlanQuotaObservation[], poolId: string, now: number): CycleDraft[] {
  const cycles: CycleDraft[] = []
  const epochs = new Map<string, number>()
  const lastByPlan = new Map<string, CycleDraft>()
  const open = (point: PlanQuotaObservation, reason: PlanQuotaResetReason, start: number): CycleDraft => {
    const key = JSON.stringify([point.planKey, cycleId(poolId, point.resetsAt, 0)])
    const epoch = epochs.get(key) ?? 0
    epochs.set(key, epoch + 1)
    const cycle = newCycle(point, poolId, reason, cycleId(poolId, point.resetsAt, epoch), start)
    cycles.push(cycle)
    lastByPlan.set(point.planKey, cycle)
    return cycle
  }
  let current: CycleDraft | undefined
  let seenKnownPlan = false
  for (let index = 0; index < points.length; index++) {
    let point = points[index]
    const inferredStart = Math.min(point.capturedAt, Math.max(0, point.resetsAt - WEEKLY_WINDOW_MS))
    if (!current) {
      current = open(point, 'initial', point.vendor === 'google' && point.planKey !== 'unknown' ? point.capturedAt : inferredStart)
      if (point.planKey !== 'unknown') seenKnownPlan = true
      continue
    }
    const sameWindow = Math.abs(point.resetsAt - current.resetsAt) <= WEEKLY_RESET_TOLERANCE
    if (point.planKey !== current.planKey && sameWindow) {
      if (point.vendor !== 'google') {
        if (point.planKey === 'unknown') point = { ...point, planKey: current.planKey }
        else if (current.planKey === 'unknown') {
          current.planKey = point.planKey
          lastByPlan.set(point.planKey, current)
        }
      } else if (
        current.planKey === 'unknown' &&
        point.planKey !== 'unknown' &&
        !seenKnownPlan &&
        point.capturedAt <= current.resetsAt &&
        !confirmedCollapse(current.peakUsedPercent, point, points, index, WEEKLY_RESET_TOLERANCE)
      ) {
        // Legacy pre-upgrade observations in the currently open window were recorded
        // before Antigravity tier detection existed; the first verified tier read for
        // the exact same resetsAt claims this active window cleanly.
        current.planKey = point.planKey
        current.upgradedFromUnknown = true
        if (!lastByPlan.has(point.planKey)) current.resetReason = 'initial'
        if (lastByPlan.get('unknown') === current) lastByPlan.delete('unknown')
        lastByPlan.set(point.planKey, current)
        const epochKey = JSON.stringify([point.planKey, cycleId(poolId, current.resetsAt, 0)])
        epochs.set(epochKey, Math.max(epochs.get(epochKey) ?? 0, 1))
      }
    }
    if (point.planKey !== 'unknown') seenKnownPlan = true

    if (point.planKey !== current.planKey) {
      const previous = point.vendor === 'google' && point.planKey === 'unknown' ? undefined : lastByPlan.get(point.planKey)
      if (point.vendor !== 'google') {
        closeCycle(current, Math.min(current.resetsAt, point.capturedAt))
        const reason = !previous ? 'initial' : point.capturedAt >= previous.resetsAt - WEEKLY_RESET_TOLERANCE ? 'natural' : 'official'
        const start = inferredStart > current.endedAt ? inferredStart : point.capturedAt
        current = open(point, reason, start)
        continue
      }
      if (previous && point.resetsAt < previous.resetsAt - WEEKLY_RESET_TOLERANCE) continue
      const paused = pauseActiveSlice(current, Math.min(current.resetsAt, point.capturedAt))
      if (current.resetsAt <= point.capturedAt) current.status = 'closed'

      if (previous && Math.abs(point.resetsAt - previous.resetsAt) <= WEEKLY_RESET_TOLERANCE &&
          point.capturedAt <= previous.resetsAt) {
        const early = point.capturedAt < previous.resetsAt - WEEKLY_RESET_TOLERANCE
        if (early && confirmedCollapse(previous.peakUsedPercent, point, points, index, WEEKLY_RESET_TOLERANCE)) {
          closeCycle(previous, point.capturedAt)
          current = open(point, 'official', point.capturedAt)
          continue
        }
        startSlice(previous, point, point.capturedAt)
        current = previous
        continue
      }

      if (previous) {
        closeCycle(previous, previous.resetsAt <= point.capturedAt
          ? Math.max(previous.endedAt, previous.resetsAt) : previous.endedAt)
      }
      const natural = !!previous && point.capturedAt >= previous.resetsAt
      const reason: PlanQuotaResetReason = !previous ? 'initial' : natural ? 'natural' : 'official'
      let start = inferredStart > paused.endedAt && point.usedPercent === 0 ? inferredStart : point.capturedAt
      if (natural && previous) start = Math.max(start, previous.resetsAt)
      current = open(point, reason, start)
      continue
    }

    if (point.resetsAt < current.resetsAt - WEEKLY_RESET_TOLERANCE) continue
    const sameCluster = Math.abs(point.resetsAt - current.resetsAt) <= WEEKLY_RESET_TOLERANCE
    if (sameCluster) {
      if (point.capturedAt > current.resetsAt) continue
      const early = point.capturedAt < current.resetsAt - WEEKLY_RESET_TOLERANCE
      if (early && confirmedCollapse(current.peakUsedPercent, point, points, index, WEEKLY_RESET_TOLERANCE)) {
        closeCycle(current, point.capturedAt)
        current = open(point, 'official', point.capturedAt)
        continue
      }
      appendCycle(current, point)
      continue
    }
    const natural = point.capturedAt >= current.resetsAt
    const start = natural ? Math.max(current.resetsAt, inferredStart)
      : inferredStart > current.endedAt ? inferredStart : point.capturedAt
    closeCycle(current, natural ? current.resetsAt : start)
    current = open(point, natural ? 'natural' : 'official', start)
  }
  for (const cycle of cycles) {
    if (cycle.status === 'active' && cycle.resetsAt <= now) {
      cycle.status = 'closed'
      cycle.endedAt = Math.max(cycle.endedAt, cycle.resetsAt)
      for (const slice of cycle.slices) {
        if (slice.closed) continue
        slice.endedAt = Math.max(slice.endedAt, cycle.endedAt)
        slice.closed = true
      }
    }
  }
  return cycles
}

/** Assigns every priced event to at most one observable slice on the account timeline. */
function assignWeeklyUsage(cycles: readonly CycleDraft[], ledger: readonly PricedUsage[]): Map<CycleSlice, PricedUsage[]> {
  const assigned = new Map<CycleSlice, PricedUsage[]>()
  const slices = cycles.flatMap(cycle => cycle.slices.map(slice => ({ cycle, slice })))
    .sort((a, b) => a.slice.startedAt - b.slice.startedAt)
  let index = 0
  for (const row of ledger) {
    const at = row.event.at
    while (index + 1 < slices.length && at >= slices[index + 1].slice.startedAt) index++
    const match = slices[index]
    if (!match || at < match.slice.startedAt || at > match.slice.endedAt ||
        (match.slice.closed && at === match.slice.endedAt) ||
        (row.event.planKey && row.event.planKey !== match.cycle.planKey)) continue
    getOrCreate(assigned, match.slice, () => []).push(row)
  }
  return assigned
}

function estimateWeeklyCycle(
  draft: CycleDraft, assigned: ReadonlyMap<CycleSlice, PricedUsage[]>, fiveHourByModel: Map<string, PlanQuotaModel['fiveHour']>
): PlanQuotaCycle {
  const all = samples()
  let lastSlice: CycleSlice | undefined
  let lastPoint: PlanQuotaObservation | undefined
  for (const slice of draft.slices) {
    if (!slice.points.length) continue
    const rows = assigned.get(slice) ?? []
    let cursor = 0
    const consume = (limit: number): PricedUsage[] => {
      const interval: PricedUsage[] = []
      while (cursor < rows.length && rows[cursor].event.at <= limit) interval.push(rows[cursor++])
      return interval
    }
    const first = slice.points[0]
    modelUsage(all, consume(first.capturedAt))
    let highWater = first.usedPercent
    let anchorPrecise = first.precise
    let segment: PricedUsage[] = []
    for (let index = 1; index < slice.points.length; index++) {
      const point = slice.points[index]
      const interval = consume(point.capturedAt)
      for (const row of interval) segment.push(row)
      modelUsage(all, interval)
      if (point.usedPercent > highWater) {
        const delta = point.usedPercent - highWater
        assess(all, segment, delta, anchorPrecise && point.precise, true)
        highWater = point.usedPercent
        anchorPrecise = point.precise
        segment = []
      }
    }
    lastSlice = slice
    lastPoint = slice.points[slice.points.length - 1]
  }

  let pool = all.pool.delta >= all.threshold ? all.pool : null
  if (!pool && lastSlice && lastPoint) {
    const sliceFullWindowCovered = lastSlice.startedAt <= draft.resetsAt - WEEKLY_WINDOW_MS + WEEKLY_RESET_TOLERANCE
    const sliceFirst = lastSlice.points[0]
    if (lastPoint.usedPercent >= (lastPoint.precise ? 1 : 3) && (sliceFullWindowCovered || sliceFirst.usedPercent === 0)) {
      const rows = assigned.get(lastSlice) ?? []
      const active = rows.filter(row => row.event.at >= lastSlice!.startedAt && row.event.at <= lastPoint!.capturedAt)
      const bootstrap = samples()
      if (assess(bootstrap, active, lastPoint.usedPercent, lastPoint.precise, false) && bootstrap.pool.delta >= bootstrap.threshold) {
        pool = bootstrap.pool
      }
    }
  }
  const poolWeekly = pool ? estimate(pool, 'pool', pool.cost * 100 / pool.delta, pool.delta, pool.samples) : null
  const models: PlanQuotaModel[] = []
  for (const [model, price] of all.prices) {
    const direct = all.direct.get(model)
    const used = all.used.get(model)
    if (!used) continue
    const value = direct && direct.delta >= all.threshold ? estimate(direct, 'direct', direct.cost * 100 / direct.delta, direct.delta, direct.samples)
      : pool ? estimate(used, 'pool', pool.cost * 100 / pool.delta, pool.delta, used.samples) : null
    if (!value) continue
    models.push({
      model, poolId: draft.poolId, apiPrice: price,
      fiveHour: fiveHourByModel.get(model) ?? null,
      weekly: value, monthlyMultiple: null, weeklyMultiple: null, fiveHourMultiple: null
    })
  }
  const cycle: PlanQuotaCycle = {
    cycleId: draft.cycleId, poolId: draft.poolId, startedAt: draft.startedAt, endedAt: draft.endedAt,
    resetsAt: draft.resetsAt, resetReason: draft.resetReason, status: draft.status,
    peakUsedPercent: draft.peakUsedPercent, latestUsedPercent: draft.latestUsedPercent,
    poolWeekly, models
  }
  return cycle
}

type HistoryGroup = PlanQuotaHistoryGroup

interface GroupState {
  vendor: PlanQuotaVendor
  planKey: string
  scope?: string
  fiveRows: PlanQuotaModel[]
  cycles: PlanQuotaCycle[]
  cyclesWithoutUsage: Set<string>
  observations: PlanQuotaObservation[]
}
function groupKey(vendor: PlanQuotaVendor, planKey: string, scope?: string): string {
  return JSON.stringify([vendor, planKey, scope ?? ''])
}
function modelKey(row: Pick<PlanQuotaModel, 'poolId' | 'model'>): string { return JSON.stringify([row.poolId, row.model]) }

function mergeHistoryCycles(state: GroupState, history: readonly HistoryGroup[]): PlanQuotaCycle[] {
  const merged = new Map<string, PlanQuotaCycle>()
  // Reset buckets only identify a cycle within its plan and provider scope.
  const live = new Set(state.cycles.filter(cycle => cycle.status === 'active' || !state.cyclesWithoutUsage.has(cycle.cycleId))
    .map(cycle => cycle.cycleId))
  for (const cycle of state.cycles) {
    if (cycle.status === 'active' || cycle.poolWeekly || cycle.models.length) merged.set(cycle.cycleId, cycle)
  }
  for (const group of history) {
    if (group.vendor !== state.vendor || group.planKey !== state.planKey || (group.scope ?? '') !== (state.scope ?? '')) continue
    if (!Array.isArray(group.cycles)) continue
    for (const cycle of group.cycles) {
      if (!cycle || typeof cycle.cycleId !== 'string' || !Array.isArray(cycle.models)) continue
      if (live.has(cycle.cycleId)) continue
      if (cycle.status !== 'closed' || (!cycle.poolWeekly && !cycle.models.length)) continue
      if (!merged.has(cycle.cycleId)) merged.set(cycle.cycleId, cycle)
    }
  }
  return [...merged.values()].sort((a, b) => a.startedAt - b.startedAt || a.poolId.localeCompare(b.poolId))
}

function dynamicModels(state: GroupState, cycles: readonly PlanQuotaCycle[]): PlanQuotaModel[] {
  const rows: PlanQuotaModel[] = []
  const seen = new Set<string>()
  const latestByPool = new Set<string>()
  const push = (row: PlanQuotaModel, cycle?: PlanQuotaCycle): void => {
    const key = modelKey(row)
    if (seen.has(key)) return
    seen.add(key)
    rows.push(cycle ? {
      ...row, fromPreviousCycle: true, sourceCycleId: cycle.cycleId,
      sourceCycleStartedAt: cycle.startedAt, sourceCycleEndedAt: cycle.endedAt
    } : { ...row })
  }
  for (let index = cycles.length - 1; index >= 0; index--) {
    const cycle = cycles[index]
    const source = latestByPool.has(cycle.poolId) ? cycle : undefined
    for (const row of cycle.models) push(row, source)
    latestByPool.add(cycle.poolId)
  }
  for (const row of state.fiveRows) {
    const key = modelKey(row)
    if (seen.has(key)) continue
    seen.add(key)
    rows.push({ ...row })
  }
  return rows
}

function archivedGroups(input: readonly PlanQuotaHistoryGroup[] | undefined): HistoryGroup[] {
  if (!Array.isArray(input)) return []
  return input.filter((group): group is HistoryGroup => !!group && Object.hasOwn(PLAN_QUOTA_VENDORS, group.vendor) &&
    typeof group.planKey === 'string' && Array.isArray(group.cycles))
}

/**
 * Recomputes subscription multiples after a price/rate change. Both the dynamic
 * main-table rows and every stored cycle snapshot are refreshed in place.
 */
export function recomputePlanQuotaMultiples(result: PlanQuotaResult, config: PlanQuotaConfig): PlanQuotaResult {
  for (const group of result.groups) {
    const price = planQuotaPrice(group.vendor, group.planKey, config)
    for (const row of group.models) Object.assign(row, planQuotaMultiples(row, price, config.usdToCnyRate))
    for (const cycle of group.cycles ?? []) {
      for (const row of cycle.models) Object.assign(row, planQuotaMultiples(row, price, config.usdToCnyRate))
    }
  }
  return result
}

export function calibratePlanQuota(
  events: readonly PlanQuotaUsage[], observations: readonly PlanQuotaObservation[],
  canonicalize: (raw: string) => string, lookup: (model: string, event: PlanQuotaUsage) => PlanQuotaApiPrice | null,
  config: PlanQuotaConfig, now = Date.now(), archived?: readonly PlanQuotaHistoryGroup[]
): PlanQuotaResult {
  const rows = new Map<string, PricedUsage[]>()
  const filtered = new Map<string, PlanQuotaFilteredModel>()
  const seenNative = new Set<PlanQuotaVendor>()
  function exclude(event: PlanQuotaUsage, reason: string): void {
    const model = typeof event.rawModel === 'string' && event.rawModel ? event.rawModel.slice(0, 160) : '未知模型'
    getOrCreate(filtered, JSON.stringify([event.agent, model, reason]), () => ({ agent: event.agent, model, reason, count: 0 })).count++
  }
  for (const event of events) {
    if (!positive(event.at) || event.at > now || ![event.inputTokens, event.cachedInputTokens, event.outputTokens].every(n => Number.isFinite(n) && n >= 0) ||
      !positive(event.inputTokens + event.outputTokens)) continue
    const raw = typeof event.rawModel === 'string' ? event.rawModel : ''
    const canonical = raw ? canonicalize(raw) : ''
    const vendor = PLAN_QUOTA_AGENT_VENDOR[event.agent]
    if (!raw && vendor && vendor !== 'google' && vendor !== 'zhipu' && !event.thirdParty &&
        (!event.modelProvider || event.modelProvider === (vendor === 'moonshot' ? 'kimi-code' : vendor))) {
      exclude(event, '原生记录缺少模型标识')
      getOrCreate(rows, lane(vendor, DEFAULT_POOL, event.scope), () => []).push({ event, model: '', price: null, cost: 0 })
      continue
    }
    const result = classifyPlanQuotaUsage(event, canonical)
    if ('reason' in result) { exclude(event, result.reason); continue }
    seenNative.add(result.vendor)
    const price = result.unpriced ? null : lookup(result.model, event)
    const cached = Math.min(event.cachedInputTokens, event.inputTokens)
    const cost = priceIsValid(price)
      ? ((event.inputTokens - cached) * price.input + cached * (price.cachedInput ?? price.input) + event.outputTokens * price.output) / 1e6 : 0
    const priceable = priceIsValid(price) && Number.isFinite(cost) && cost >= 0
    if (!priceable) exclude(event, result.unpriced ? '内部 worker，无公开 API 定价' : '缺少有效 API 定价')
    getOrCreate(rows, lane(result.vendor, result.poolId, event.scope), () => []).push({
      event, model: result.model, price: priceable ? price : null, cost: priceable ? cost : 0
    })
  }

  const pointLanes = new Map<string, PlanQuotaObservation[]>()
  const seenQuota = new Set<PlanQuotaVendor>()
  for (const point of observations) {
    if (!validObservation(point, now)) continue
    seenQuota.add(point.vendor)
    getOrCreate(pointLanes, JSON.stringify([lane(point.vendor, point.poolId, point.scope), point.kind]), () => []).push(point)
  }
  for (const points of pointLanes.values()) points.sort((a, b) => a.capturedAt - b.capturedAt)

  const groups = new Map<string, GroupState>()
  const stateFor = (vendor: PlanQuotaVendor, planKey: string, scope?: string): GroupState =>
    getOrCreate(groups, groupKey(vendor, planKey, scope), () => ({
      vendor, planKey, ...(scope ? { scope } : {}), fiveRows: [], cycles: [], cyclesWithoutUsage: new Set(), observations: []
    }))

  const weeklyLanes: Array<{ latest: PlanQuotaObservation; poolLane: string; drafts: CycleDraft[] }> = []
  const upgradedSlices = new Map<string, Array<{ startedAt: number; endedAt: number; closed: boolean; planKey: string }>>()
  for (const points of pointLanes.values()) {
    const latest = points[points.length - 1]
    if (latest.kind !== 'weekly') continue
    const poolLane = lane(latest.vendor, latest.poolId, latest.scope)
    const drafts = detectWeeklyCycles(points, latest.poolId, now)
    weeklyLanes.push({ latest, poolLane, drafts })
    for (const draft of drafts) {
      if (!draft.upgradedFromUnknown || !draft.slices.length) continue
      const firstSlice = draft.slices[0]
      getOrCreate(upgradedSlices, poolLane, () => []).push({
        startedAt: firstSlice.startedAt, endedAt: firstSlice.endedAt, closed: firstSlice.closed, planKey: draft.planKey
      })
    }
  }

  for (const [key, rawPoints] of pointLanes) {
    const latest = rawPoints[rawPoints.length - 1]
    if (latest.kind !== '5h') continue
    const poolLane = lane(latest.vendor, latest.poolId, latest.scope)
    const claims = upgradedSlices.get(poolLane)
    const points = claims?.length ? rawPoints.map(point => {
      if (point.planKey !== 'unknown') return point
      const claim = claims.find(slice => point.capturedAt >= slice.startedAt &&
        (slice.closed ? point.capturedAt < slice.endedAt : point.capturedAt <= slice.endedAt))
      return claim ? { ...point, planKey: claim.planKey } : point
    }) : rawPoints
    if (claims?.length) pointLanes.set(key, points)
    const ledger = rows.get(poolLane) ?? []
    ledger.sort((a, b) => a.event.at - b.event.at)
    const estimates = fiveHourLaneEstimates(points, ledger, now, latest.poolId)
    for (const [planKey, models] of estimates) stateFor(latest.vendor, planKey, latest.scope).fiveRows.push(...models)
    const latestByPlan = new Map<string, PlanQuotaObservation>()
    for (const point of points) latestByPlan.set(point.planKey, point)
    for (const [planKey, point] of latestByPlan) {
      if (point.resetsAt > now) stateFor(latest.vendor, planKey, latest.scope).observations.push(point)
    }
  }

  for (const { latest, poolLane, drafts } of weeklyLanes) {
    const ledger = rows.get(poolLane) ?? []
    ledger.sort((a, b) => a.event.at - b.event.at)
    const assigned = assignWeeklyUsage(drafts, ledger)
    const fivePoints = pointLanes.get(JSON.stringify([poolLane, '5h'])) ?? []
    const slices = drafts.flatMap(draft => draft.slices.map(slice => ({ draft, slice })))
      .sort((a, b) => a.slice.startedAt - b.slice.startedAt)
    const fiveByDraft = new Map<CycleDraft, Map<string, PlanQuotaModel['fiveHour']>>()
    let cursor = 0
    for (const { draft, slice } of slices) {
      const localPoints: PlanQuotaObservation[] = []
      while (cursor < fivePoints.length && (fivePoints[cursor].capturedAt < slice.endedAt ||
          (!slice.closed && fivePoints[cursor].capturedAt === slice.endedAt))) {
        const point = fivePoints[cursor++]
        if (point.capturedAt >= slice.startedAt && point.planKey === draft.planKey) localPoints.push(point)
      }
      const localRows = assigned.get(slice)
      if (!localRows?.length || !localPoints.length) continue
      const localFive = fiveHourLaneEstimates(localPoints, localRows, Math.min(now, slice.endedAt), draft.poolId).get(draft.planKey) ?? []
      const byModel = getOrCreate(fiveByDraft, draft, () => new Map())
      for (const row of localFive) byModel.set(row.model, row.fiveHour)
    }
    for (const draft of drafts) {
      const cycle = estimateWeeklyCycle(draft, assigned, fiveByDraft.get(draft) ?? new Map())
      const state = stateFor(latest.vendor, draft.planKey, latest.scope)
      state.cycles.push(cycle)
      if (!draft.slices.some(slice => assigned.get(slice)?.length)) state.cyclesWithoutUsage.add(cycle.cycleId)
      if (draft.status === 'active' && draft.latest.resetsAt > now) {
        state.observations.push({ ...draft.latest, planKey: draft.planKey })
      }
    }
  }

  const history = archivedGroups(archived)
  for (const group of history) stateFor(group.vendor, group.planKey, group.scope)

  const resultGroups: PlanQuotaGroup[] = []
  for (const state of groups.values()) {
    const cycles = mergeHistoryCycles(state, history)
    const models = dynamicModels(state, cycles)
    if (!models.length && !cycles.length) continue
    resultGroups.push({
      vendor: state.vendor, planKey: state.planKey, ...(state.scope ? { scope: state.scope } : {}),
      observations: state.observations, models, cycles
    })
  }

  resultGroups.sort((a, b) => Object.keys(PLAN_QUOTA_VENDORS).indexOf(a.vendor) - Object.keys(PLAN_QUOTA_VENDORS).indexOf(b.vendor) ||
    Number(b.observations.length > 0) - Number(a.observations.length > 0) || a.planKey.localeCompare(b.planKey))
  for (const group of resultGroups) {
    const price = planQuotaPrice(group.vendor, group.planKey, config)
    for (const row of group.models) Object.assign(row, planQuotaMultiples(row, price, config.usdToCnyRate))
    for (const cycle of group.cycles ?? []) {
      for (const row of cycle.models) Object.assign(row, planQuotaMultiples(row, price, config.usdToCnyRate))
    }
  }
  return {
    calculatedAt: now, groups: resultGroups,
    filteredModels: [...filtered.values()].sort((a, b) => b.count - a.count),
    missingVendors: (Object.keys(PLAN_QUOTA_VENDORS) as PlanQuotaVendor[]).filter(vendor => !resultGroups.some(group => group.vendor === vendor))
      .map(vendor => ({ vendor, reason: !seenNative.has(vendor) ? '没有可归属的本机原厂模型消耗' : !seenQuota.has(vendor) ? '缺少可用的 5h 或周额度观测' : '同窗口有效样本不足或无法定价' }))
  }
}
