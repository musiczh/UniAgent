import assert from 'node:assert/strict'
import {
  calibratePlanQuota, classifyPlanQuotaUsage, convertPlanQuotaCurrency, GEMINI_POOL, GOOGLE_OTHER_POOL, planQuotaKey, planQuotaMultiples,
  planQuotaPrice, recomputePlanQuotaMultiples
} from '../src/shared/planQuotaCalibration.ts'
import { DEFAULT_PLAN_QUOTA_CONFIG, type PlanQuotaObservation, type PlanQuotaUsage } from '../src/shared/planQuotaTypes.ts'

const start = Date.UTC(2026, 10, 25)
const minute = 60_000
const now = start + 360 * minute
const usage = (at: number, rawModel = 'gpt-6.2-sol', patch: Partial<PlanQuotaUsage> = {}): PlanQuotaUsage => ({
  agent: 'codex', rawModel, at: start + at * minute, inputTokens: 1000, cachedInputTokens: 500, outputTokens: 100, ...patch
})
function quota(at: number, usedPercent: number, patch: Partial<PlanQuotaObservation> = {}): PlanQuotaObservation {
  return { vendor: 'openai', planKey: 'plus', poolId: 'account', kind: '5h', capturedAt: start + at * minute,
    resetsAt: start + 300 * minute, usedPercent, precise: false, ...patch }
}
const lookup = (model: string) => model === 'gpt-new-unknown' ? null : model.endsWith('astra') || model.endsWith('neon')
  ? { input: 20, cachedInput: 2, output: 40 } : { input: 2, cachedInput: .2, output: 4 }
const run = (events: PlanQuotaUsage[], points: PlanQuotaObservation[]) => calibratePlanQuota(events, points, model => model, lookup, DEFAULT_PLAN_QUOTA_CONFIG, now)
const near = (got: number | null | undefined, expected: number): void => assert.ok(got != null && Math.abs(got - expected) < 1e-8, `${got} != ${expected}`)

const whitelist: Array<[string, string, Partial<PlanQuotaUsage>, string?]> = [
  ['codex', 'gpt-6.2-sol', { modelProvider: 'openai' }], ['codex', 'o3-mini', {}], ['codex', 'codex-mini', {}],
  ['antigravity', 'gemini-pro-orchestrator-carbon', {}, 'gemini-4-carbon'],
  ['antigravity', 'claude-opus-5-5-high', {}, 'claude-opus-5-5'],
  ['claude', 'claude-fable-5', {}], ['grok', 'grok-4.7-build-fast', {}], ['kimi', 'kimi-code/kimi-k3.1-pro', {}, 'kimi-k3.1-pro'],
  ['kimi', 'k2.5', {}], ['zcode', 'glm-5.3', { modelProvider: 'zhipu-coding-plan-api-key', providerOrigin: 'https://api.z.ai' }]
]
for (const [agent, model, patch, canonical] of whitelist) {
  assert.ok('vendor' in classifyPlanQuotaUsage(usage(0, model, { agent, ...patch }), canonical ?? model), `${agent} ${model}`)
}
const denied: Array<[string, string, Partial<PlanQuotaUsage>?, string?]> = [
  ...['uniagent-ferry', 'uniagent-source', 'uniagent-local', 'custom', 'azure'].map(provider => ['codex', 'gpt-6.2-sol', { modelProvider: provider }] as const),
  ...['ferry-gpt-6.2-sol', 'trae-gpt-6.2-sol', 'k3-256k', 'deepseek-flash', 'openrouter-gpt-6.2-sol', 'uniagent-model:test', 'bonsai-gpt-6.2-sol']
    .map(model => ['codex', model, {}, 'gpt-6.2-sol'] as const),
  ...['claude-deepseek-x', 'claude-doubao-x', 'claude-gpt-x', '<synthetic>', 'mimo-v2', 'claude-opus-5-5-ferry']
    .map(model => ['claude', model, {}, 'claude-opus-5-5'] as const),
  ['claude', 'claude-opus-5-5', { thirdParty: true }], ['grok', 'glm-5.3'], ['antigravity', 'thirdparty/gemini-4-neon', {}, 'gemini-4-neon'],
  ['kimi', 'uniagent-abc/kimi-k3.1-pro', {}, 'kimi-k3.1-pro'], ['kimi', 'thirdparty/k2.5', {}, 'k2.5'],
  ['zcode', 'glm-5.3', { modelProvider: 'bigmodel-api', providerOrigin: 'https://open.bigmodel.cn' }],
  ['zcode', 'glm-5.3', { modelProvider: 'personal:uniagent-abc', providerOrigin: 'https://open.bigmodel.cn' }],
  ['zcode', 'glm-5.3', { modelProvider: 'zhipu-coding-plan-api-key', providerOrigin: 'https://example.com' }],
  ['traex', 'gpt-6.2-sol'], ['deepseek', 'deepseek-v4-pro'], ['kimi-api', 'kimi-k3.1-pro'], ['mimo', 'mimo-v2.6-pro'], ['bonsai', 'bonsai']
].map(entry => [...entry]) as typeof denied
for (const [agent, model, patch, canonical] of denied) {
  assert.ok('reason' in classifyPlanQuotaUsage(usage(0, model, { agent, ...patch }), canonical ?? model), `${agent} ${model}`)
}

const lateReset = start + 500 * minute
const direct = run([
  usage(12), usage(18), usage(24), usage(28, 'gpt-6.2-astra'), usage(29), usage(47),
  usage(306, 'gpt-6.2-astra', { planKey: 'prolite' }), usage(308, 'gpt-6.2-sol', { planKey: 'plus' })
], [
  quota(10, 0), quota(15, 0), quota(20, 0), quota(25, 3), quota(30, 6),
  quota(50, 1), // usedPercent fell; token at 47 must never enter a positive segment
  quota(305, 0, { planKey: 'prolite', resetsAt: lateReset }), quota(310, 4, { planKey: 'prolite', resetsAt: lateReset })
])
const plus = direct.groups.find(group => group.planKey === 'plus')!
const sol = plus.models.find(row => row.model === 'gpt-6.2-sol')!.fiveHour!
assert.equal(sol.method, 'direct')
assert.equal(sol.deltaPercent, 3)
assert.equal(sol.samples, 1)
near(sol.fullWindowTokens, 110_000)
near(sol.fullWindowCostUsd, .15)
near(sol.cacheHitRate, .5)
const mixed = plus.models.find(row => row.model === 'gpt-6.2-astra')!.fiveHour!
assert.equal(mixed.method, 'pool')
near(mixed.fullWindowCostUsd, .35)
near(mixed.fullWindowTokens, .35 / .015 * 1100)
const proLite = direct.groups.find(group => group.planKey === 'prolite')!
assert.deepEqual(proLite.models.map(row => row.model), ['gpt-6.2-astra'])
near(proLite.models[0].fiveHour?.fullWindowTokens, 27_500)
assert.equal(proLite.models[0].monthlyMultiple, null)
assert.ok(proLite.models[0].fiveHourMultiple! > 0)

const reset = run([usage(12), usage(299, 'gpt-6.2-astra'), usage(320)], [
  quota(10, 95), quota(16, 98, { resetsAt: start + 301 * minute }),
  quota(310, 0, { resetsAt: start + 600 * minute }), quota(330, 3, { resetsAt: start + 600 * minute })
])
assert.deepEqual(reset.groups[0].models.map(row => row.model), ['gpt-6.2-sol'])
assert.equal(reset.groups[0].models[0].fiveHour?.deltaPercent, 6)

const google = (at: number, model: string, tokens = 1000) => usage(at, model, { agent: 'antigravity', inputTokens: tokens, cachedInputTokens: 0 })
const gq = (at: number, ratio: number, poolId = GEMINI_POOL) => quota(at, ratio, {
  vendor: 'google', poolId, planKey: 'unknown', resetsAt: start + 500 * minute, precise: true
})
const cold = run([
  google(216, 'gemini-4-carbon'), google(224, 'gemini-4-neon'), google(228, 'gemini-flash-worker-agy', 10),
  google(229, 'claude-sonnet-5-5')
], [gq(235, 1.1), gq(235, 2, GOOGLE_OTHER_POOL)])
const coldModels = cold.groups[0].models
assert.equal(coldModels.length, 3)
assert.ok(coldModels.every(row => row.fiveHour?.method === 'pool' && row.fiveHourMultiple === null))
const carbon = coldModels.find(row => row.model === 'gemini-4-carbon')!.fiveHour!
const neon = coldModels.find(row => row.model === 'gemini-4-neon')!.fiveHour!
near(carbon.fullWindowTokens, neon.fullWindowTokens * 10)
assert.equal(carbon.fullWindowCostUsd, neon.fullWindowCostUsd)
assert.notEqual(carbon.fullWindowCostUsd, coldModels.find(row => row.poolId === GOOGLE_OTHER_POOL)?.fiveHour?.fullWindowCostUsd)
assert.match(cold.filteredModels[0].reason, /worker/)
const contaminated = run([google(216, 'gemini-4-carbon'), google(223, 'gemini-flash-worker-agy', 1000)], [gq(210, 0), gq(235, 8)])
assert.deepEqual(contaminated.groups, [])
assert.deepEqual(run([usage(12, 'gpt-new-unknown'), usage(13, 'gpt-6.2-sol', { inputTokens: Infinity }), usage(14, 'gpt-6.2-sol', { inputTokens: 0, outputTokens: 0 })],
  [quota(10, 0), quota(20, 10)]).groups, [])
assert.deepEqual(run([usage(12)], [quota(10, 0), quota(20, 2.99)]).groups, [])
assert.deepEqual(run([google(215, 'gemini-4-neon')], [gq(225, .99)]).groups, [])
assert.deepEqual(run([google(150, 'gemini-4-neon')], [gq(225, 10)]).groups, [])
assert.deepEqual(run([], [gq(225, 10)]).groups, [])

const weeklyWindow = { ...carbon, fullWindowCostUsd: 42 }
const fee = { monthlyPrice: 144, currency: 'CNY' as const }
const multiplier = planQuotaMultiples({ fiveHour: carbon, weekly: weeklyWindow }, fee, 7.2)
near(multiplier.monthlyMultiple, 9)
near(multiplier.weeklyMultiple, 2.1)
assert.equal(multiplier.fiveHourMultiple, null)
assert.equal(planQuotaMultiples({ fiveHour: carbon, weekly: weeklyWindow }, undefined, 7.2).monthlyMultiple, null)
assert.equal(planQuotaMultiples({ fiveHour: carbon, weekly: null }, fee, 7.2).weeklyMultiple, null)
near(planQuotaMultiples({ fiveHour: carbon, weekly: null }, fee, 7.2).fiveHourMultiple, carbon.fullWindowCostUsd / 20)
near(convertPlanQuotaCurrency(20, 'USD', 'CNY', 7.2), 144)
near(convertPlanQuotaCurrency(144, 'CNY', 'USD', 7.2), 20)
assert.equal(planQuotaKey('openai', 'Pro Lite'), 'prolite')
assert.equal(planQuotaKey('xai', 'SuperGrok Heavy'), 'supergrokheavy')
assert.equal(planQuotaKey('zhipu', 'GLM Coding Plan'), 'unknown')
assert.equal(planQuotaKey('moonshot', '订阅套餐'), 'unknown')

// ---------------------------------------------------------------------------
// Weekly cycles: natural expiry, official resets, high-water anti-jitter, history
// ---------------------------------------------------------------------------
const WEEK = 7 * 24 * 60 * 60_000
const HOUR = 3_600_000
const weeklyStart = Date.UTC(2026, 0, 5)
const usageAt = (at: number, rawModel = 'gpt-6.2-sol', patch: Partial<PlanQuotaUsage> = {}): PlanQuotaUsage => ({
  agent: 'codex', rawModel, at: weeklyStart + at, inputTokens: 1000, cachedInputTokens: 500, outputTokens: 100, ...patch
})
const weeklyPoint = (at: number, usedPercent: number, resetsAt: number, patch: Partial<PlanQuotaObservation> = {}): PlanQuotaObservation => ({
  vendor: 'openai', planKey: 'plus', poolId: 'account', kind: 'weekly', capturedAt: weeklyStart + at,
  resetsAt: weeklyStart + resetsAt, usedPercent, precise: false, ...patch
})
const fiveHourPoint = (at: number, usedPercent: number, resetsAt: number, patch: Partial<PlanQuotaObservation> = {}): PlanQuotaObservation => ({
  vendor: 'openai', planKey: 'plus', poolId: 'account', kind: '5h', capturedAt: weeklyStart + at,
  resetsAt: weeklyStart + resetsAt, usedPercent, precise: false, ...patch
})
const weeklyRun = (events: PlanQuotaUsage[], points: PlanQuotaObservation[], now = weeklyStart + 15 * 24 * HOUR,
  archived?: Parameters<typeof calibratePlanQuota>[6]) =>
  calibratePlanQuota(events, points, model => model, lookup, DEFAULT_PLAN_QUOTA_CONFIG, now, archived)

const natural = weeklyRun([
  usageAt(30 * 60_000), usageAt(90 * 60_000), usageAt(WEEK + 30 * 60_000, 'gpt-6.2-astra')
], [
  weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 30, WEEK), weeklyPoint(2 * HOUR, 60, WEEK),
  weeklyPoint(WEEK + 6 * 60_000, 0, 2 * WEEK), weeklyPoint(WEEK + HOUR, 40, 2 * WEEK)
], weeklyStart + 8 * 24 * HOUR)
const naturalGroup = natural.groups[0]
assert.equal(naturalGroup.cycles?.length, 2)
assert.deepEqual(naturalGroup.cycles?.map(cycle => [cycle.resetReason, cycle.status]), [['initial', 'closed'], ['natural', 'active']])
const firstCycle = naturalGroup.cycles![0]
const secondCycle = naturalGroup.cycles![1]
assert.equal(firstCycle.startedAt, weeklyStart)
assert.equal(firstCycle.endedAt, weeklyStart + WEEK)
assert.equal(firstCycle.resetsAt, weeklyStart + WEEK)
near(firstCycle.poolWeekly?.fullWindowCostUsd, .005)
assert.equal(firstCycle.poolWeekly?.deltaPercent, 60)
assert.equal(firstCycle.peakUsedPercent, 60)
assert.equal(firstCycle.latestUsedPercent, 60)
assert.equal(secondCycle.startedAt, weeklyStart + WEEK)
assert.equal(secondCycle.resetsAt, weeklyStart + 2 * WEEK)
assert.equal(secondCycle.latestUsedPercent, 40)
assert.equal(secondCycle.poolWeekly?.deltaPercent, 40)
assert.deepEqual(secondCycle.models.map(row => [row.model, row.weekly?.method, row.weekly?.deltaPercent]), [['gpt-6.2-astra', 'direct', 40]])
const secondSol = naturalGroup.models.find(row => row.model === 'gpt-6.2-sol')!
assert.equal(secondSol.fromPreviousCycle, true, 'the previous cycle keeps the model that the new cycle has not used yet')
assert.equal(secondSol.sourceCycleId, firstCycle.cycleId)
assert.equal(secondSol.sourceCycleStartedAt, firstCycle.startedAt)
assert.equal(secondSol.sourceCycleEndedAt, firstCycle.endedAt)
assert.equal(naturalGroup.models.find(row => row.model === 'gpt-6.2-astra')?.fromPreviousCycle, undefined)
assert.match(firstCycle.cycleId, /^account:\d+:0$/)

const switched = weeklyRun([usageAt(HOUR / 2), usageAt(2.5 * HOUR), usageAt(4.5 * HOUR)], [
  weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 10, WEEK),
  weeklyPoint(2 * HOUR, 0, WEEK, { planKey: 'pro' }), weeklyPoint(3 * HOUR, 10, WEEK, { planKey: 'pro' }),
  weeklyPoint(4 * HOUR, 40, WEEK), weeklyPoint(5 * HOUR, 50, WEEK)
], weeklyStart + 6 * HOUR)
const switchedPlus = switched.groups.find(group => group.planKey === 'plus')!.cycles!
assert.deepEqual(switchedPlus.map(cycle => [cycle.status, cycle.poolWeekly?.deltaPercent]), [['closed', 10], ['active', 10]])
assert.notEqual(switchedPlus[0].cycleId, switchedPlus[1].cycleId)
near(switchedPlus[1].poolWeekly?.fullWindowTokens, 11_000)
assert.equal(switched.groups.find(group => group.planKey === 'pro')?.cycles?.[0].status, 'closed')

const missedWeek = weeklyRun([usageAt(HOUR / 2), usageAt(2 * WEEK - HOUR / 2), usageAt(2 * WEEK + HOUR / 2)], [
  weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 10, WEEK), weeklyPoint(2 * WEEK + HOUR, 10, 3 * WEEK)
], weeklyStart + 2 * WEEK + 2 * HOUR)
assert.deepEqual(missedWeek.groups[0].cycles?.map(cycle => [cycle.startedAt, cycle.endedAt]), [
  [weeklyStart, weeklyStart + WEEK], [weeklyStart + 2 * WEEK, weeklyStart + 2 * WEEK + HOUR]
])
near(missedWeek.groups[0].cycles?.[1].poolWeekly?.fullWindowTokens, 11_000)

const delayedOfficial = weeklyRun([usageAt(HOUR / 2), usageAt(2.5 * HOUR)], [
  weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 50, WEEK), weeklyPoint(3 * HOUR, 10, WEEK + 2 * HOUR)
], weeklyStart + 4 * HOUR)
assert.equal(delayedOfficial.groups[0].cycles?.[1].startedAt, weeklyStart + 2 * HOUR)
near(delayedOfficial.groups[0].cycles?.[1].poolWeekly?.fullWindowTokens, 11_000)

const coldExpired = weeklyRun([usageAt(HOUR / 2)], [weeklyPoint(HOUR, 10, WEEK)], weeklyStart + WEEK)
assert.equal(coldExpired.groups[0]?.cycles?.[0].status, 'closed')
near(coldExpired.groups[0]?.cycles?.[0].poolWeekly?.fullWindowTokens, 11_000)

const noUsage = weeklyRun([], [weeklyPoint(HOUR, 0, WEEK)], weeklyStart + 2 * HOUR)
assert.equal(noUsage.groups[0]?.cycles?.[0].status, 'active', 'a reset is visible before any local usage')

// Official reset: refreshed resetsAt and same-resetsAt collapse (epoch increments).
const officialA = weeklyRun([usageAt(30 * 60_000), usageAt(24 * HOUR + 30 * 60_000)], [
  weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 20, WEEK),
  weeklyPoint(24 * HOUR, 0, 8 * 24 * HOUR), weeklyPoint(25 * HOUR, 20, 8 * 24 * HOUR)
], weeklyStart + 26 * HOUR)
assert.deepEqual(officialA.groups[0].cycles?.map(cycle => [cycle.resetReason, cycle.status]), [['initial', 'closed'], ['official', 'active']])
assert.equal(officialA.groups[0].cycles?.[1].startedAt, weeklyStart + 24 * HOUR)
const officialB = weeklyRun([usageAt(30 * 60_000), usageAt(90 * 60_000), usageAt(150 * 60_000)], [
  weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 80, WEEK), weeklyPoint(2 * HOUR, 5, WEEK), weeklyPoint(3 * HOUR, 40, WEEK)
], weeklyStart + 4 * HOUR)
assert.equal(officialB.groups[0].cycles?.length, 2)
assert.equal(officialB.groups[0].cycles?.[0].peakUsedPercent, 80)
assert.equal(officialB.groups[0].cycles?.[1].resetReason, 'official')
assert.match(officialB.groups[0].cycles![1].cycleId, /:1$/)
assert.equal(officialB.groups[0].cycles?.[1].poolWeekly?.deltaPercent, 35)
const rebound = weeklyRun([usageAt(30 * 60_000), usageAt(90 * 60_000), usageAt(150 * 60_000)], [
  weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 80, WEEK), weeklyPoint(2 * HOUR, 5, WEEK),
  weeklyPoint(2 * HOUR + 5 * 60_000, 79, WEEK), weeklyPoint(3 * HOUR, 82, WEEK)
], weeklyStart + 4 * HOUR)
assert.equal(rebound.groups[0].cycles?.length, 1, 'a rebound within 10 minutes is not an official reset')
assert.equal(rebound.groups[0].cycles?.[0].poolWeekly?.deltaPercent, 82)
assert.equal(rebound.groups[0].cycles?.[0].peakUsedPercent, 82)

// Monotonic high-water: 70 -> 69 -> 71 settles only Δ1, never Δ2 again.
const fiveJitter = weeklyRun([usageAt(30 * 60_000), usageAt(90 * 60_000), usageAt(150 * 60_000)], [
  fiveHourPoint(0, 0, 300 * 60_000), fiveHourPoint(HOUR, 70, 300 * 60_000),
  fiveHourPoint(2 * HOUR, 69, 300 * 60_000), fiveHourPoint(3 * HOUR, 71, 300 * 60_000)
], weeklyStart + 4 * HOUR)
near(fiveJitter.groups[0].models[0].fiveHour?.deltaPercent, 71)
assert.deepEqual(fiveJitter.groups[0].cycles, [])
const weeklyJitter = weeklyRun([usageAt(30 * 60_000), usageAt(90 * 60_000), usageAt(150 * 60_000)], [
  weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 70, WEEK), weeklyPoint(2 * HOUR, 69, WEEK), weeklyPoint(3 * HOUR, 71, WEEK)
], weeklyStart + 4 * HOUR)
assert.equal(weeklyJitter.groups[0].cycles?.[0].poolWeekly?.deltaPercent, 71)
const floatJitter = weeklyRun([
  usageAt(30 * 60_000, 'gemini-4-neon', { agent: 'antigravity' }),
  usageAt(90 * 60_000, 'gemini-4-neon', { agent: 'antigravity' }),
  usageAt(150 * 60_000, 'gemini-4-neon', { agent: 'antigravity' })
], [
  { ...fiveHourPoint(0, 0, 300 * 60_000, { vendor: 'google', planKey: 'unknown', precise: true }) },
  { ...fiveHourPoint(HOUR, 71.52, 300 * 60_000, { vendor: 'google', planKey: 'unknown', precise: true }) },
  { ...fiveHourPoint(2 * HOUR, 71.23, 300 * 60_000, { vendor: 'google', planKey: 'unknown', precise: true }) },
  { ...fiveHourPoint(3 * HOUR, 72.13, 300 * 60_000, { vendor: 'google', planKey: 'unknown', precise: true }) }
].map(point => ({ ...point, poolId: GEMINI_POOL })), weeklyStart + 4 * HOUR)
near(floatJitter.groups[0].models[0].fiveHour?.deltaPercent, 72.13)

// A replayed old-resets snapshot must not create a fake cycle or pollute the new one.
const lateSnapshot = weeklyRun([usageAt(30 * 60_000), usageAt(WEEK + 30 * 60_000)], [
  weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 50, WEEK),
  weeklyPoint(WEEK + 5 * 60_000, 0, 2 * WEEK), weeklyPoint(WEEK + HOUR, 30, 2 * WEEK),
  weeklyPoint(WEEK + 2 * HOUR, 55, WEEK)
], weeklyStart + 3 * HOUR + WEEK)
assert.equal(lateSnapshot.groups[0].cycles?.length, 2)
assert.equal(lateSnapshot.groups[0].cycles?.[1].resetReason, 'natural')
assert.equal(lateSnapshot.groups[0].cycles?.[1].poolWeekly?.deltaPercent, 30)

// Two interleaved windows stay isolated: no merged/fake cycle and no cross-window cost.
const interleaved = weeklyRun([usageAt(30 * 60_000), usageAt(HOUR + 30 * 60_000), usageAt(3 * HOUR)], [
  weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 0, 7 * 24 * HOUR + HOUR), weeklyPoint(2 * HOUR, 20, WEEK), weeklyPoint(3 * HOUR, 30, 7 * 24 * HOUR + HOUR)
], weeklyStart + 4 * HOUR)
assert.equal(interleaved.groups[0].cycles?.length, 1)
assert.equal(interleaved.groups[0].cycles?.[0].resetReason, 'official')
assert.equal(interleaved.groups[0].cycles?.[0].poolWeekly?.deltaPercent, 30)

// A pending (just reset) cycle keeps its skeleton and falls back to the previous cycle.
const pending = weeklyRun([usageAt(30 * 60_000)], [
  weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 50, WEEK), weeklyPoint(WEEK + 10 * 60_000, 0, 2 * WEEK)
], weeklyStart + 8 * 24 * HOUR)
assert.equal(pending.groups[0].cycles?.length, 2)
assert.equal(pending.groups[0].cycles?.[1].status, 'active')
assert.equal(pending.groups[0].cycles?.[1].poolWeekly, null)
assert.deepEqual(pending.groups[0].cycles?.[1].models, [])
const pendingRow = pending.groups[0].models[0]
assert.equal(pendingRow.model, 'gpt-6.2-sol')
assert.equal(pendingRow.fromPreviousCycle, true)
assert.equal(pendingRow.sourceCycleId, pending.groups[0].cycles?.[0].cycleId)

// 5h values are associated with the weekly cycle whose observation range overlaps it.
const mixedWindows = weeklyRun([usageAt(30 * 60_000)], [
  fiveHourPoint(0, 0, 300 * 60_000), fiveHourPoint(HOUR, 10, 300 * 60_000),
  weeklyPoint(HOUR, 0, WEEK), weeklyPoint(1.5 * HOUR, 60, WEEK)
], weeklyStart + 2 * HOUR)
const mixedCycle = mixedWindows.groups[0].cycles?.[0]
assert.equal(mixedCycle?.models[0].weekly?.deltaPercent, 60)
near(mixedCycle?.models[0].fiveHour?.deltaPercent, 10)

const independentFiveHour = weeklyRun([usageAt(HOUR / 2), usageAt(WEEK + HOUR / 2)], [
  fiveHourPoint(0, 0, 5 * HOUR), fiveHourPoint(HOUR, 10, 5 * HOUR),
  weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 20, WEEK),
  fiveHourPoint(WEEK, 0, WEEK + 5 * HOUR), fiveHourPoint(WEEK + HOUR, 50, WEEK + 5 * HOUR),
  weeklyPoint(WEEK, 0, 2 * WEEK), weeklyPoint(WEEK + HOUR, 30, 2 * WEEK)
], weeklyStart + WEEK + 2 * HOUR)
assert.deepEqual(independentFiveHour.groups[0].cycles?.map(cycle => cycle.models[0].fiveHour?.deltaPercent), [10, 50])

// Archived cycles survive, are sorted, recomputed with the current config and never
// duplicate a cycle that the live observation window already produced.
const liveOnly = weeklyRun([usageAt(30 * 60_000)], [weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 50, WEEK)], weeklyStart + 2 * HOUR)
const liveCycle = liveOnly.groups[0].cycles![0]
const archiveCycle = (cycleId: string, startedAt: number, cost: number): any => ({
  cycleId, poolId: 'account', startedAt, endedAt: startedAt + WEEK, resetsAt: startedAt + WEEK,
  resetReason: 'initial', status: 'closed', peakUsedPercent: 90, latestUsedPercent: 90,
  poolWeekly: {
    method: 'pool', fullWindowTokens: 1, fullWindowCostUsd: cost, cacheHitRate: .9, averagePriceUsd: 1,
    deltaPercent: 90, samples: 1, inputTokens: 100, cachedInputTokens: 90
  },
  models: [{
    model: 'gpt-old', poolId: 'account', apiPrice: { input: 2, cachedInput: .2, output: 4 },
    fiveHour: null, weekly: {
      method: 'direct', fullWindowTokens: 1, fullWindowCostUsd: cost, cacheHitRate: .9, averagePriceUsd: 1,
      deltaPercent: 90, samples: 1, inputTokens: 100, cachedInputTokens: 90
    },
    monthlyMultiple: null, weeklyMultiple: null, fiveHourMultiple: null
  }]
})
const archivedMerge = weeklyRun([usageAt(30 * 60_000)], [weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 50, WEEK)], weeklyStart + 2 * HOUR, [{
  vendor: 'openai', planKey: 'plus', cycles: [archiveCycle('old:1:0', weeklyStart - 2 * WEEK, 10), archiveCycle(liveCycle.cycleId, weeklyStart, 999)]
}])
assert.deepEqual(archivedMerge.groups[0].cycles?.map(cycle => cycle.cycleId), ['old:1:0', liveCycle.cycleId])
near(archivedMerge.groups[0].cycles?.find(cycle => cycle.cycleId === liveCycle.cycleId)?.poolWeekly?.fullWindowCostUsd, liveCycle.poolWeekly?.fullWindowCostUsd)
const archivedRow = archivedMerge.groups[0].models.find(row => row.model === 'gpt-old')!
assert.equal(archivedRow.fromPreviousCycle, true)
assert.equal(archivedRow.sourceCycleId, 'old:1:0')

// A live, non-measurable cycle still supersedes its archived copy (never resurrected).
const supersededId = `account:${Math.round((weeklyStart + WEEK) / 300_000)}:0`
const superseded = weeklyRun([usageAt(30 * 60_000)], [weeklyPoint(HOUR, 0, WEEK)], weeklyStart + WEEK + HOUR, [{
  vendor: 'openai', planKey: 'plus', cycles: [{ ...archiveCycle(supersededId, weeklyStart, 99) }]
}])
assert.equal(superseded.groups.length, 0, 'archive cannot resurrect a cycle still covered by live observations')
const repricedConfig = { ...DEFAULT_PLAN_QUOTA_CONFIG, planOverrides: { 'openai:plus': { monthlyPrice: 20, currency: 'USD' as const, tier: 'ChatGPT Plus' } } }
recomputePlanQuotaMultiples(archivedMerge, repricedConfig)
near(archivedMerge.groups[0].models.find(row => row.model === 'gpt-old')?.monthlyMultiple, 10 / 20 * 30 / 7)
near(archivedMerge.groups[0].cycles?.find(cycle => cycle.cycleId === 'old:1:0')?.models[0].monthlyMultiple, 10 / 20 * 30 / 7)
assert.ok(archivedMerge.groups[0].models.find(row => row.model === 'gpt-old')?.weeklyMultiple)

// Intermittent missing planKey (`unknown`) on the same resetsAt keeps one continuous cycle.
const grokOnly = calibratePlanQuota(
  [usageAt(30 * 60_000, 'grok-4.6', { agent: 'grok' }), usageAt(90 * 60_000, 'grok-4.6', { agent: 'grok' })],
  [
    weeklyPoint(0, 24, WEEK, { vendor: 'xai', planKey: 'supergrok' }),
    weeklyPoint(HOUR, 29, WEEK, { vendor: 'xai', planKey: 'unknown' }),
    weeklyPoint(2 * HOUR, 32, WEEK, { vendor: 'xai', planKey: 'supergrok' })
  ],
  model => model, lookup, DEFAULT_PLAN_QUOTA_CONFIG, weeklyStart + 3 * HOUR
)
assert.equal(grokOnly.groups.length, 1)
assert.equal(grokOnly.groups[0].planKey, 'supergrok')
assert.equal(grokOnly.groups[0].cycles?.length, 1)
assert.equal(grokOnly.groups[0].cycles?.[0].poolWeekly?.deltaPercent, 8)

// Mid-window truncated cycle after plan switch refuses bootstrap from pre-existing usedPercent,
// and returning to a previously seen plan after its prior reset is labeled `natural`.
const midSwitch = weeklyRun([
  usageAt(30 * 60_000), usageAt(2 * HOUR + 30 * 60_000), usageAt(WEEK + 2 * HOUR)
], [
  weeklyPoint(0, 0, WEEK), weeklyPoint(HOUR, 10, WEEK),
  weeklyPoint(2 * HOUR, 73, WEEK + 2 * 24 * HOUR, { planKey: 'prolite' }),
  weeklyPoint(WEEK + HOUR, 0, 2 * WEEK), weeklyPoint(WEEK + 3 * HOUR, 10, 2 * WEEK)
], weeklyStart + WEEK + 4 * HOUR)
assert.equal(midSwitch.groups.find(group => group.planKey === 'prolite')?.cycles?.every(cycle => cycle.poolWeekly === null) ?? true, true)
assert.equal(midSwitch.groups.find(group => group.planKey === 'plus')?.cycles?.[1].resetReason, 'natural')

// ---------------------------------------------------------------------------
// Google tiers, multi-account slices and unknown -> known plan migration
// ---------------------------------------------------------------------------
assert.equal(planQuotaKey('google', 'g1-pro-tier'), 'ai_pro')
assert.equal(planQuotaKey('google', 'google_ai_pro'), 'ai_pro')
assert.equal(planQuotaKey('google', 'ai_pro'), 'ai_pro')
assert.equal(planQuotaKey('google', 'g1-ultra-lite-tier'), 'ai_ultra_lite')
assert.equal(planQuotaKey('google', 'Google AI Ultra 5x'), 'ai_ultra_lite')
assert.equal(planQuotaKey('google', 'google_ai_ultra_lite'), 'ai_ultra_lite')
assert.equal(planQuotaKey('google', 'g1-ultra-tier'), 'ai_ultra')
assert.equal(planQuotaKey('google', 'Google AI Ultra 20x'), 'ai_ultra')
assert.equal(planQuotaKey('google', 'free-tier'), 'free')
assert.equal(planQuotaKey('google', 'g1-free-tier'), 'free')
assert.equal(planQuotaKey('google', 'standard-tier'), 'free')
assert.equal(planQuotaKey('google', 'Google AI Free'), 'free')

const DAY = 24 * HOUR
const gUsage = (at: number): PlanQuotaUsage => usageAt(at, 'gemini-4-neon', { agent: 'antigravity' })
const gWeekly = (at: number, usedPercent: number, resetsAt: number, planKey: string): PlanQuotaObservation =>
  weeklyPoint(at, usedPercent, resetsAt, { vendor: 'google', planKey, poolId: GEMINI_POOL, precise: true })
const gFive = (at: number, usedPercent: number, resetsAt: number, planKey: string): PlanQuotaObservation =>
  fiveHourPoint(at, usedPercent, resetsAt, { vendor: 'google', planKey, poolId: GEMINI_POOL, precise: true })
const googleConfig = { ...DEFAULT_PLAN_QUOTA_CONFIG, planOverrides: {
  'google:unknown': { monthlyPrice: 19.99, currency: 'USD' as const, tier: 'Google AI Pro' }
} }
const gArchive = (cycleId: string, startedAt: number): any => ({
  cycleId, poolId: GEMINI_POOL, startedAt, endedAt: startedAt + 5 * DAY, resetsAt: startedAt + 5 * DAY,
  resetReason: 'initial', status: 'closed', peakUsedPercent: 100, latestUsedPercent: 100,
  poolWeekly: {
    method: 'pool', fullWindowTokens: 1, fullWindowCostUsd: 20, cacheHitRate: .9, averagePriceUsd: 1,
    deltaPercent: 90, samples: 1, inputTokens: 100, cachedInputTokens: 90
  },
  models: [{
    model: 'gemini-4-neon', poolId: GEMINI_POOL, apiPrice: { input: 20, cachedInput: 2, output: 40 },
    fiveHour: null, weekly: {
      method: 'direct', fullWindowTokens: 1, fullWindowCostUsd: 20, cacheHitRate: .9, averagePriceUsd: 1,
      deltaPercent: 90, samples: 1, inputTokens: 100, cachedInputTokens: 90
    },
    monthlyMultiple: null, weeklyMultiple: null, fiveHourMultiple: null
  }]
})

// A Pro <-> Ultra switcher keeps one cycle per plan, pauses/resumes the same window
// and never attributes the other plan's tokens or launches a fake official reset.
const switchResets = WEEK
const switchPoints = [
  gWeekly(0, 0, switchResets, 'ai_pro'), gWeekly(HOUR, 10, switchResets, 'ai_pro'),
  gWeekly(2 * HOUR, 30, switchResets, 'ai_ultra_lite'), gWeekly(3 * HOUR, 40, switchResets, 'ai_ultra_lite'),
  gWeekly(4 * HOUR, 20, switchResets, 'ai_pro'), gWeekly(5 * HOUR, 30, switchResets, 'ai_pro')
]
const switchEvents = [gUsage(HOUR / 2), gUsage(2.5 * HOUR), gUsage(4.5 * HOUR)]
const switchRun = calibratePlanQuota(switchEvents, switchPoints, model => model, lookup, DEFAULT_PLAN_QUOTA_CONFIG, weeklyStart + 6 * HOUR)
const proCycles = switchRun.groups.find(group => group.planKey === 'ai_pro')!.cycles!
const ultraCycles = switchRun.groups.find(group => group.planKey === 'ai_ultra_lite')!.cycles!
assert.equal(proCycles.length, 1, 'returning to Pro resumes its window instead of faking a reset')
assert.equal(proCycles[0].status, 'active')
assert.equal(proCycles[0].poolWeekly?.deltaPercent, 20)
near(proCycles[0].poolWeekly?.fullWindowTokens, 11_000)
assert.equal(ultraCycles.length, 1)
assert.equal(ultraCycles[0].status, 'active')
assert.equal(ultraCycles[0].poolWeekly?.deltaPercent, 10)
near(ultraCycles[0].poolWeekly?.fullWindowTokens, 11_000)
const historicalPro = { ...gArchive(proCycles[0].cycleId, weeklyStart), resetsAt: proCycles[0].resetsAt }
const archiveAlongsideUltra = calibratePlanQuota([gUsage(HOUR / 2)], [
  gWeekly(0, 0, switchResets, 'ai_ultra_lite'), gWeekly(HOUR, 10, switchResets, 'ai_ultra_lite')
], model => model, lookup, DEFAULT_PLAN_QUOTA_CONFIG, weeklyStart + 2 * HOUR,
[{ vendor: 'google', planKey: 'ai_pro', cycles: [historicalPro] }])
assert.deepEqual(archiveAlongsideUltra.groups.find(group => group.planKey === 'ai_pro')?.cycles?.map(cycle => cycle.cycleId),
  [proCycles[0].cycleId], 'an Ultra cycle with the same reset timestamp cannot evict archived Pro history')
const switchExpired = calibratePlanQuota(switchEvents, switchPoints, model => model, lookup, DEFAULT_PLAN_QUOTA_CONFIG, weeklyStart + WEEK + HOUR)
assert.equal(switchExpired.groups.find(group => group.planKey === 'ai_pro')?.cycles?.[0].status, 'closed')
assert.equal(switchExpired.groups.find(group => group.planKey === 'ai_ultra_lite')?.cycles?.[0].status, 'closed')

// Returning to Pro and hitting a confirmed same-resets collapse creates `:1`.
const collapsePoints = [
  gWeekly(0, 0, switchResets, 'ai_pro'), gWeekly(HOUR, 10, switchResets, 'ai_pro'),
  gWeekly(2 * HOUR, 30, switchResets, 'ai_ultra_lite'),
  gWeekly(4 * HOUR, 20, switchResets, 'ai_pro'), gWeekly(4.5 * HOUR, 3, switchResets, 'ai_pro'),
  gWeekly(5 * HOUR, 4, switchResets, 'ai_pro')
]
const collapse = calibratePlanQuota([gUsage(HOUR / 2), gUsage(4.25 * HOUR), gUsage(4.75 * HOUR)], collapsePoints,
  model => model, lookup, DEFAULT_PLAN_QUOTA_CONFIG, weeklyStart + 6 * HOUR)
const collapsedPro = collapse.groups.find(group => group.planKey === 'ai_pro')!.cycles!
assert.deepEqual(collapsedPro.map(cycle => [cycle.resetReason, cycle.status]), [['initial', 'closed'], ['official', 'active']])
assert.match(collapsedPro[1].cycleId, /:1$/)
assert.equal(collapsedPro[1].poolWeekly?.deltaPercent, 1)

// A probe timeout can hide a switch even if both accounts reset at the same time.
const unknownBack = calibratePlanQuota([gUsage(HOUR / 2), gUsage(1.5 * HOUR)], [
  gWeekly(0, 0, switchResets, 'ai_pro'), gWeekly(HOUR, 10, switchResets, 'ai_pro'), gWeekly(2 * HOUR, 20, switchResets, 'unknown')
], model => model, lookup, DEFAULT_PLAN_QUOTA_CONFIG, weeklyStart + 4 * HOUR)
assert.equal(unknownBack.groups.find(group => group.planKey === 'ai_pro')?.cycles?.[0].poolWeekly?.deltaPercent, 10)
assert.equal(unknownBack.groups.find(group => group.planKey === 'unknown')?.cycles?.[0].latestUsedPercent, 20)

// A fee override prices unknown usage without changing its identity.
const fiveOnly = calibratePlanQuota([gUsage(30 * minute)], [
  gFive(0, 0, 5 * HOUR, 'unknown'), gFive(HOUR, 10, 5 * HOUR, 'unknown')
], model => model, lookup, googleConfig, weeklyStart + 2 * HOUR)
assert.equal(fiveOnly.groups[0].planKey, 'unknown')
near(fiveOnly.groups[0].models[0].fiveHour?.deltaPercent, 10)
assert.ok((fiveOnly.groups[0].models[0].fiveHourMultiple ?? 0) > 0)

// Legacy unverified history stays intact, while a verified Ultra reset gets its own window.
const migrationNow = weeklyStart + 6 * DAY + 12 * HOUR
const migrationResets = 13 * DAY + 9 * HOUR
const migrationPoints = [
  gWeekly(6 * DAY + 7 * HOUR, 0, 10 * DAY, 'ai_pro'),
  gWeekly(6 * DAY + 8 * HOUR, 20, 10 * DAY, 'ai_pro'),
  gWeekly(6 * DAY + 9 * HOUR, 0, migrationResets, 'ai_ultra_lite'),
  gWeekly(6 * DAY + 10 * HOUR, 20, migrationResets, 'ai_ultra_lite'),
  gFive(6 * DAY + 9 * HOUR + 10 * minute, 0, 6 * DAY + 14 * HOUR, 'ai_ultra_lite'),
  gFive(6 * DAY + 9 * HOUR + 50 * minute, 10, 6 * DAY + 14 * HOUR, 'ai_ultra_lite')
]
const migration = calibratePlanQuota([gUsage(6 * DAY + 7.5 * HOUR), gUsage(6 * DAY + 9.5 * HOUR)],
  migrationPoints, model => model, lookup, googleConfig, migrationNow, [
    { vendor: 'google', planKey: 'unknown', cycles: [gArchive('gem-old', weeklyStart - 6 * DAY)] }
  ])
const migratedUltra = migration.groups.find(group => group.planKey === 'ai_ultra_lite')!
const migratedPro = migration.groups.find(group => group.planKey === 'ai_pro')!
assert.equal(migratedUltra.cycles?.length, 1)
assert.equal(migratedUltra.cycles?.[0].poolWeekly?.deltaPercent, 20)
assert.equal(migratedUltra.cycles?.[0].models.find(row => row.model === 'gemini-4-neon')?.fiveHour?.deltaPercent, 10)
assert.equal(planQuotaPrice('google', 'ai_ultra_lite', googleConfig)?.monthlyPrice, 99.99)
assert.equal(migratedPro.cycles?.[0].poolWeekly?.deltaPercent, 20)
assert.deepEqual(migration.groups.find(group => group.planKey === 'unknown')?.cycles?.map(cycle => cycle.cycleId), ['gem-old'])

const earlyPoints = [
  gWeekly(0, 0, WEEK, 'ai_ultra'),
  gWeekly(HOUR, 20, WEEK, 'ai_ultra'),
  gWeekly(2 * HOUR, 40, WEEK, 'ai_pro'),
  gWeekly(3 * HOUR, 0, WEEK + 3 * HOUR, 'ai_ultra'),
  gWeekly(4 * HOUR, 10, WEEK + 3 * HOUR, 'ai_ultra')
]
const early = calibratePlanQuota([gUsage(.5 * HOUR), gUsage(3.5 * HOUR)], earlyPoints, model => model, lookup,
  googleConfig, weeklyStart + 5 * HOUR)
assert.deepEqual(early.groups.find(group => group.planKey === 'ai_ultra')?.cycles?.map(cycle => cycle.resetReason), ['initial', 'official'])
assert.equal(early.groups.find(group => group.planKey === 'ai_ultra')?.cycles?.[1].poolWeekly?.deltaPercent, 10)

// First verified tier observation claims an already-open pre-upgrade `unknown` window
// (both weekly and 5h) without touching closed historical `unknown` cycles.
const preUpgradeReset = 13 * DAY + 9 * HOUR
const preUpgradeStart = 6 * DAY + 9 * HOUR
const preUpgradeNow = weeklyStart + 6 * DAY + 12 * HOUR
const preUpgrade = calibratePlanQuota(
  [gUsage(preUpgradeStart + 30 * minute)],
  [
    gWeekly(preUpgradeStart, 0, preUpgradeReset, 'unknown'),
    gWeekly(preUpgradeStart + HOUR, 20, preUpgradeReset, 'unknown'),
    gWeekly(preUpgradeStart + 2 * HOUR, 20, preUpgradeReset, 'ai_ultra_lite'),
    gFive(preUpgradeStart, 0, preUpgradeStart + 5 * HOUR, 'unknown'),
    gFive(preUpgradeStart + HOUR, 10, preUpgradeStart + 5 * HOUR, 'unknown'),
    gFive(preUpgradeStart + 2 * HOUR, 10, preUpgradeStart + 5 * HOUR, 'ai_ultra_lite')
  ],
  model => model,
  lookup,
  googleConfig,
  preUpgradeNow,
  [{ vendor: 'google', planKey: 'unknown', cycles: [gArchive('Gemini Models:5987027:0', weeklyStart - 2 * DAY)] }]
)
const claimedUltra = preUpgrade.groups.find(group => group.planKey === 'ai_ultra_lite')!
const legacyUnknown = preUpgrade.groups.find(group => group.planKey === 'unknown')!
assert.equal(claimedUltra.cycles?.length, 1)
assert.equal(claimedUltra.cycles?.[0].resetReason, 'initial')
assert.equal(claimedUltra.cycles?.[0].poolWeekly?.deltaPercent, 20)
assert.equal(claimedUltra.cycles?.[0].models[0].fiveHour?.deltaPercent, 10)
assert.deepEqual(claimedUltra.observations.map(point => point.kind).sort(), ['5h', 'weekly'])
assert.deepEqual(legacyUnknown.cycles?.map(cycle => cycle.cycleId), ['Gemini Models:5987027:0'])
assert.equal(legacyUnknown.observations.length, 0)
assert.equal(legacyUnknown.models.every(row => !row.fiveHour), true)

// Once any known tier has appeared, a subsequent `unknown` probe timeout cannot be
// claimed into another tier even if resetsAt matches.
const noClaimAfterKnown = calibratePlanQuota(
  [gUsage(HOUR / 2), gUsage(2.5 * HOUR), gUsage(4.5 * HOUR)],
  [
    gWeekly(0, 0, WEEK, 'ai_pro'),
    gWeekly(HOUR, 10, WEEK, 'ai_pro'),
    gWeekly(2 * HOUR, 0, WEEK + 2 * HOUR, 'unknown'),
    gWeekly(3 * HOUR, 15, WEEK + 2 * HOUR, 'unknown'),
    gWeekly(4 * HOUR, 20, WEEK + 2 * HOUR, 'ai_ultra_lite'),
    gWeekly(5 * HOUR, 25, WEEK + 2 * HOUR, 'ai_ultra_lite')
  ],
  model => model,
  lookup,
  googleConfig,
  weeklyStart + 6 * HOUR
)
assert.equal(noClaimAfterKnown.groups.find(group => group.planKey === 'unknown')?.cycles?.[0].poolWeekly?.deltaPercent, 15)
assert.equal(noClaimAfterKnown.groups.find(group => group.planKey === 'ai_ultra_lite')?.cycles?.[0].poolWeekly?.deltaPercent, 5)

console.log('Plan quota calibration: whitelist, concurrent timeline, thresholds, resets, plans, pooled contamination, currency and multipliers passed')
console.log('Plan quota weekly cycles: expiry, official resets, high-water anti-jitter, late snapshots, lane isolation, fallback, 5h association, archive merge and repricing passed')
console.log('Plan quota multi-account: Google tier normalization, Pro/Ultra slices, official resets and unverified history passed')
