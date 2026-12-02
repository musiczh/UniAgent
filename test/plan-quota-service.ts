import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { formatAntigravityTier, getAntigravityQuota, getAntigravityTier, parseAntigravityQuota } from '../src/main/antigravityQuota'
import { AppSettingsStore } from '../src/main/appSettingsStore'
import { readClaudePlanType } from '../src/main/claudeRateLimits'
import type { HistoryJob } from '../src/main/nativeTokenUsage'
import { PlanQuotaObservations, quotaObservations, readPlanQuotaObservations } from '../src/main/planQuotaObservations'
import { PlanQuotaService } from '../src/main/planQuotaService'
import { readPlanQuotaHistory, readPlanQuotaRollout, runPlanQuota } from '../src/main/planQuotaWorker'
import { SettingsService } from '../src/main/settingsService'
import { DEFAULT_PLAN_QUOTA_CONFIG, PLAN_QUOTA_SETTINGS_PATH } from '../src/shared/planQuotaTypes'

const root = await mkdtemp(join(tmpdir(), 'ua-plan-quota-test-'))
const now = Date.UTC(2026, 10, 25, 14)
const reset = now + 3600_000
const observationPath = join(root, 'plan-quota-observations.jsonl')
try {
  const collector = new PlanQuotaObservations(observationPath, { rows: 3, bytes: 5000 }, async () => 'claude_pro')
  const record = (usedPercent: number, capturedAt: number, planType = 'plus') => collector.record('codex', {
    kind: 'windows', status: 'ready', capturedAt, planType, windows: [{ label: '5 小时限额', usedPercent, resetsAt: reset }]
  })
  record(1, now - 500)
  record(1, now - 400)
  record(3, now - 300)
  record(3, now - 200, 'prolite')
  record(5, now - 100, 'prolite')
  record(99, now - 150, 'prolite')
  await collector.flush()
  let observations = await readPlanQuotaObservations(observationPath)
  assert.deepEqual(observations.map(point => [point.usedPercent, point.planKey]), [[3, 'plus'], [3, 'prolite'], [5, 'prolite']])
  const before = await readFile(observationPath, 'utf8')
  const restarted = new PlanQuotaObservations(observationPath)
  restarted.record('codex', { status: 'ready', kind: 'windows', capturedAt: now, planType: 'prolite', windows: [{ label: '5 小时限额', usedPercent: 5, resetsAt: reset }] })
  await restarted.flush()
  assert.equal(await readFile(observationPath, 'utf8'), before, 'dedupe survives reopening')
  const byBytes = new PlanQuotaObservations(join(root, 'bounded.jsonl'), { rows: 100, bytes: 300 })
  for (let i = 1; i < 5; i++) byBytes.record('codex', { status: 'ready', kind: 'windows', capturedAt: now + i, planType: 'plus', windows: [{ label: '5 小时限额', usedPercent: i, resetsAt: reset }] })
  await byBytes.flush()
  assert.ok((await stat(join(root, 'bounded.jsonl'))).size <= 300)
  assert.deepEqual((await readPlanQuotaObservations(join(root, 'bounded.jsonl'))).map(point => point.usedPercent), [4])
  const claude = join(root, '.claude.json')
  for (const [type, tier, expected] of [
    ['claude_pro', 'default_claude_ai', 'claude_pro'],
    ['claude_max', 'rate_limit_tier_5x', 'claude_max_5x'],
    ['claude_max', 'default_claude_max_20x', 'claude_max_20x'],
    ['claude_max', 'unrecognized', undefined]
  ]) {
    await writeFile(claude, JSON.stringify({ oauthAccount: { organizationType: type, organizationRateLimitTier: tier, emailAddress: 'test@example.invalid' } }))
    assert.equal(await readClaudePlanType(claude), expected)
  }
  assert.ok(!before.includes('example.invalid'))

  const agy = parseAntigravityQuota({ command: { data: { groups: [
    { name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: .987654321, reset_time: new Date(reset).toISOString() }] },
    { name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: .7654321, reset_time: new Date(reset).toISOString() }] }
  ] } } }, now - 10)
  assert.equal(agy.windows?.[0].usedPercent, 1.2)
  assert.equal(agy.windows?.[0].usedPercentExact, 1.2346)
  assert.deepEqual(quotaObservations('antigravity', agy).map(point => [point.poolId, point.usedPercent, point.precise]),
    [['Gemini Models', 1.2346, true], ['Claude and GPT models', 23.4568, true]])
  const kimi = quotaObservations('kimi', { status: 'ready', kind: 'windows', capturedAt: now, planType: '订阅套餐',
    windows: [{ label: '每周额度', usedPercent: 1, resetsAt: reset }] })
  assert.equal(kimi[0]?.precise, true, 'floating ratio interfaces keep their threshold at whole percent values')
  assert.deepEqual(quotaObservations('grok', { status: 'ready', kind: 'windows', capturedAt: now, windows: [{ label: '月限额', usedPercent: 80, resetsAt: reset }] }), [])

  const raw = (ms: number, type: string, payload: unknown) => JSON.stringify({ timestamp: new Date(now + ms).toISOString(), type, payload })
  const snapshot = (used: number, input: number) => ({
    type: 'token_count', rate_limits: { plan_type: 'plus', limit_id: 'codex', primary: { used_percent: used, window_minutes: 300, resets_at: reset / 1000 } },
    info: { total_token_usage: { input_tokens: input, cached_input_tokens: input / 2, output_tokens: input / 10 } }
  })
  const stream = (input: number) => [
    raw(-60_000, 'session_meta', { model_provider: 'openai' }),
    raw(-59_000, 'turn_context', { model: 'gpt-6.2-sol', service_tier: 'priority' }),
    raw(-40_000, 'event_msg', snapshot(6, 0)),
    raw(-25_000, 'turn_context', { model: 'gpt-6.2-sol' }),
    raw(-20_000, 'event_msg', snapshot(10, input)),
    raw(-19_000, 'event_msg', snapshot(10, input)),
    '{interrupted json'
  ].join('\n') + '\n'
  const ledger = join(root, 'rollout-fixture.jsonl')
  const compressed = join(root, 'rollout-fixture2.jsonl.zst')
  await writeFile(ledger, stream(1000))
  const rolloutFiles = [ledger]
  const compressedInput = typeof zlib.zstdCompressSync === 'function' ? 2000 : 0
  if (compressedInput) {
    await writeFile(compressed, zlib.zstdCompressSync(Buffer.from(stream(compressedInput))))
    rolloutFiles.push(compressed)
  }
  const parsed = await readPlanQuotaRollout(ledger)
  assert.deepEqual(parsed.usage.map(row => [row.rawModel, row.modelProvider, row.inputTokens, row.serviceTier, row.planKey]), [
    ['gpt-6.2-sol', 'openai', 1000, undefined, 'plus']
  ])
  assert.deepEqual(parsed.observations.map(point => point.usedPercent), [6, 10, 10])

  // Put observations from this synthetic timeline alone into the worker.
  await writeFile(observationPath, '')
  const discover = async () => Promise.all(rolloutFiles.map(async file => {
    const info = await stat(file)
    return { file, agentId: 'codex', mtimeMs: info.mtimeMs, size: info.size, startDay: '2026-11-25', endDay: '2026-11-25' } satisfies HistoryJob
  }))
  assert.equal(await runPlanQuota(root, DEFAULT_PLAN_QUOTA_CONFIG, false, now, discover), null)
  const first = await runPlanQuota(root, DEFAULT_PLAN_QUOTA_CONFIG, true, now, discover)
  assert.equal(first?.groups[0].models[0].fiveHour?.fullWindowTokens, (1000 + compressedInput) * 27.5)
  assert.deepEqual(await runPlanQuota(root, DEFAULT_PLAN_QUOTA_CONFIG, false, now, discover), first)
  const unchanged = (await discover())[0]
  await writeFile(ledger, stream(9000))
  await utimes(ledger, unchanged.mtimeMs / 1000, unchanged.mtimeMs / 1000)
  const sameFingerprint = async () => [unchanged, ...(await discover()).slice(1)]
  assert.equal((await runPlanQuota(root, DEFAULT_PLAN_QUOTA_CONFIG, true, now, sameFingerprint))?.groups[0].models[0].fiveHour?.fullWindowTokens, (1000 + compressedInput) * 27.5)
  await writeFile(ledger, stream(12000))
  assert.equal((await runPlanQuota(root, DEFAULT_PLAN_QUOTA_CONFIG, true, now, discover))?.groups[0].models[0].fiveHour?.fullWindowTokens, (12000 + compressedInput) * 27.5)
  const data = JSON.parse(await readFile(join(root, 'plan-quota-cache.json'), 'utf8'))
  assert.equal(Object.keys(data.files).length, rolloutFiles.length)

  const zcode = join(root, 'zcode')
  await mkdir(zcode)
  const zcodeConfig = join(zcode, 'provider_config.json')
  await writeFile(join(zcode, 'runtime.json'), JSON.stringify({ personalProviderConfigPath: zcodeConfig }))
  const provider = (providerId: string, type: string, baseUrl: string) => ({ providerId, config: { access: { type }, api: { baseUrl } } })
  await writeFile(zcodeConfig, JSON.stringify({ config: { providerConfigRules: { providerRules: [
    provider('glm-plan', 'zhipu-coding-plan-api-key', 'https://open.bigmodel.cn/api/paas/v4'),
    provider('bigmodel-api', 'bigmodel-api', 'https://open.bigmodel.cn/api/paas/v4'),
    provider('personal:uniagent-test', 'zhipu-coding-plan-api-key', 'https://open.bigmodel.cn/api/paas/v4'),
    provider('arbitrary', 'zhipu-coding-plan-api-key', 'https://example.invalid')
  ] } } }))
  const database = join(zcode, 'session.sqlite')
  const Sqlite = createRequire(import.meta.url)('better-sqlite3')
  const db = new Sqlite(database)
  try {
    db.exec(`CREATE TABLE session (id TEXT, directory TEXT);
      INSERT INTO session VALUES ('one', '/fixture');
      CREATE TABLE model_usage (session_id TEXT, model_id TEXT, provider_id TEXT, started_at INTEGER, completed_at INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_input_tokens INTEGER, cache_creation_input_tokens INTEGER, reasoning_tokens INTEGER);`)
    const insert = db.prepare("INSERT INTO model_usage VALUES ('one', 'GLM-5.3', ?, ?, ?, ?, 100, 50, 0, 0)")
    for (const id of ['glm-plan', 'bigmodel-api', 'personal:uniagent-test', 'arbitrary']) insert.run(id, now - 1500, now - 1000, 1000)
  } finally { db.close() }
  const zcodeQuota = quotaObservations('zcode', { status: 'ready', kind: 'windows', capturedAt: now - 500,
    planType: 'GLM Coding Plan', windows: [{ label: '5 小时额度', usedPercent: 4, resetsAt: reset }]
  }, 'glm-plan')
  await writeFile(observationPath, zcodeQuota.map(point => JSON.stringify(point)).join('\n'))
  const zcodeStat = await stat(database)
  const zcodeScan = await runPlanQuota(root, DEFAULT_PLAN_QUOTA_CONFIG, true, now, async () => [{
    file: database, agentId: 'zcode', mtimeMs: zcodeStat.mtimeMs, size: zcodeStat.size, startDay: '2026-11-25', endDay: '2026-11-25'
  }])
  const glm = zcodeScan?.groups[0]
  assert.equal(glm?.scope, 'glm-plan')
  assert.equal(glm?.models[0].model, 'glm-5.3')
  assert.equal(glm?.models[0].fiveHour?.fullWindowTokens, 27_500)
  assert.equal(zcodeScan?.filteredModels[0].count, 3)

  const store = new AppSettingsStore(root)
  const service = new SettingsService({
    appSettings: () => store.get(), patchSettings: patch => store.set(patch),
    assistant: async () => { throw new Error('unused') }, saveAssistant: async () => { throw new Error('unused') }, agents: () => []
  })
  const read = async (path = PLAN_QUOTA_SETTINGS_PATH) => await service.read(path) as { revision: string; value: any; children: Array<{ path: string }> }
  assert.ok((await read('/general')).children.some(entry => entry.path === PLAN_QUOTA_SETTINGS_PATH))
  const initial = await read()
  assert.deepEqual(initial.value, DEFAULT_PLAN_QUOTA_CONFIG)
  await service.update(PLAN_QUOTA_SETTINGS_PATH, { usdToCnyRate: 7.65, planOverrides: { 'google:unknown': { monthlyPrice: 19.99, currency: 'USD', tier: 'Google AI Pro' } } }, initial.revision)
  assert.equal(store.get().planQuota?.usdToCnyRate, 7.65)
  const feePath = PLAN_QUOTA_SETTINGS_PATH + '/planOverrides/google:unknown/monthlyPrice'
  assert.equal((await read(feePath)).value, 19.99)
  await service.update(feePath, 18.5, (await read(feePath)).revision)
  assert.equal(store.get().planQuota?.planOverrides['google:unknown']?.monthlyPrice, 18.5)
  await assert.rejects(service.update(feePath, 0, (await read(feePath)).revision), /invalid/)
  await assert.rejects(service.update(feePath, 20, initial.revision), /revision_conflict/)
  assert.throws(() => store.set({ planQuota: { usdToCnyRate: Infinity } }), /invalid/)
  assert.throws(() => store.set({ planQuota: { planOverrides: { 'moonshot:unknown': { currency: 'CNY' } } } }), /必填/)
  await service.update(PLAN_QUOTA_SETTINGS_PATH, { planOverrides: { 'google:unknown': null } }, (await read()).revision)
  assert.deepEqual(store.get().planQuota?.planOverrides, {})
  observations = await readPlanQuotaObservations(observationPath)
  assert.deepEqual(observations, zcodeQuota)
  // Observation callback: reports only real appended changes and detects resets.
  const callbacks: Array<{ resetDetected: boolean }> = []
  const callbackPath = join(root, 'callback-observations.jsonl')
  const callbackCollector = new PlanQuotaObservations(callbackPath, { rows: 100, bytes: 100_000 }, async () => undefined, info => callbacks.push(info))
  const callbackReset = now + 7200_000
  const recordCallback = (usedPercent: number, capturedAt: number, resetsAt = callbackReset): void => callbackCollector.record('codex', {
    status: 'ready', kind: 'windows', capturedAt, planType: 'plus', windows: [{ label: '5 小时限额', usedPercent, resetsAt }]
  })
  recordCallback(0, now - 500)
  recordCallback(0, now - 400)
  recordCallback(10, now - 300)
  recordCallback(10, now - 200)
  recordCallback(60, now - 100)
  recordCallback(5, now - 50)
  recordCallback(6, now, callbackReset + 600_000)
  await callbackCollector.flush()
  assert.deepEqual(callbacks, [{ resetDetected: false }, { resetDetected: false }, { resetDetected: false }, { resetDetected: true }, { resetDetected: true }])
  assert.equal((await readPlanQuotaObservations(callbackPath)).length, 5)
  callbackCollector.record('codex', { status: 'ready', kind: 'windows', capturedAt: now + 10, planType: 'pro',
    windows: [{ label: '5 小时限额', usedPercent: 6, resetsAt: callbackReset }] })
  await callbackCollector.flush()
  assert.deepEqual(callbacks.at(-1), { resetDetected: true }, 'a plan/tier change triggers the fast refresh path')

  // Weekly cycles persist to plan-quota-history.json and survive observation rollover.
  const now2 = Date.UTC(2026, 10, 26, 12)
  const hour = 3600_000
  const reset5 = now2 + hour
  const weeklyReset = now2 - 24 * hour
  const nextWeeklyReset = now2 + 6 * 24 * hour
  const historyRoot = join(root, 'history')
  await mkdir(historyRoot)
  const historyObservation = join(historyRoot, 'plan-quota-observations.jsonl')
  await writeFile(historyObservation, [
    { vendor: 'openai', planKey: 'plus', poolId: 'account', kind: 'weekly', capturedAt: now2 - 48 * hour, resetsAt: weeklyReset, usedPercent: 0, precise: false },
    { vendor: 'openai', planKey: 'plus', poolId: 'account', kind: 'weekly', capturedAt: now2 - 36 * hour, resetsAt: weeklyReset, usedPercent: 50, precise: false },
    { vendor: 'openai', planKey: 'plus', poolId: 'account', kind: 'weekly', capturedAt: now2 - 23 * hour, resetsAt: nextWeeklyReset, usedPercent: 0, precise: false },
    { vendor: 'openai', planKey: 'plus', poolId: 'account', kind: 'weekly', capturedAt: now2 - 22 * hour, resetsAt: nextWeeklyReset, usedPercent: 40, precise: false }
  ].map(point => JSON.stringify(point)).join('\n'))
  const weeklyLine = (at: number, used: number, total: number): string => JSON.stringify({
    timestamp: new Date(now2 + at).toISOString(), type: 'event_msg', payload: {
      type: 'token_count', rate_limits: { plan_type: 'plus', limit_id: 'codex', primary: { used_percent: used, window_minutes: 300, resets_at: reset5 / 1000 } },
      info: { total_token_usage: { input_tokens: total, cached_input_tokens: 0, output_tokens: 0 } }
    }
  })
  const weeklyRollout = join(historyRoot, 'weekly-rollout.jsonl')
  await writeFile(weeklyRollout, [
    JSON.stringify({ timestamp: new Date(now2 - 48 * hour).toISOString(), type: 'session_meta', payload: { model_provider: 'openai' } }),
    JSON.stringify({ timestamp: new Date(now2 - 47 * hour).toISOString(), type: 'turn_context', payload: { model: 'gpt-6.2-sol' } }),
    weeklyLine(-40 * hour, 50, 1000),
    weeklyLine(-23 * hour, 0, 1000),
    weeklyLine(-22 * hour, 40, 3000)
  ].join('\n') + '\n')
  const weeklyStat = await stat(weeklyRollout)
  const discoverWeekly = async () => [{ file: weeklyRollout, agentId: 'codex', mtimeMs: weeklyStat.mtimeMs, size: weeklyStat.size,
    startDay: '2026-11-25', endDay: '2026-11-26' } satisfies HistoryJob]
  const weeklyFirst = await runPlanQuota(historyRoot, DEFAULT_PLAN_QUOTA_CONFIG, true, now2, discoverWeekly)
  const weeklyGroup = weeklyFirst?.groups.find(group => group.planKey === 'plus')
  assert.equal(weeklyGroup?.cycles?.length, 2)
  assert.equal(weeklyGroup?.cycles?.[0].status, 'closed')
  assert.ok(weeklyGroup?.cycles?.[0].poolWeekly, 'closed weekly cycle is measurable')
  const archived = await readPlanQuotaHistory(join(historyRoot, 'plan-quota-history.json'))
  assert.equal(archived.length, 1)
  assert.deepEqual(archived[0].cycles.map(cycle => cycle.cycleId), [weeklyGroup!.cycles![0].cycleId])
  await writeFile(historyObservation, '')
  const afterRollover = await runPlanQuota(historyRoot, DEFAULT_PLAN_QUOTA_CONFIG, true, now2, discoverWeekly)
  const archivedOnly = afterRollover?.groups.find(group => group.planKey === 'plus')
  assert.deepEqual(archivedOnly?.cycles?.map(cycle => cycle.cycleId), [weeklyGroup!.cycles![0].cycleId])
  await writeFile(historyObservation, JSON.stringify({ vendor: 'openai', planKey: 'plus', poolId: 'account', kind: 'weekly',
    capturedAt: now2 - 36 * hour, resetsAt: weeklyReset, usedPercent: 50, precise: false }))
  const withoutLedger = await runPlanQuota(historyRoot, DEFAULT_PLAN_QUOTA_CONFIG, true, now2, async () => [])
  assert.deepEqual(withoutLedger?.groups[0]?.cycles?.map(cycle => cycle.cycleId), [weeklyGroup!.cycles![0].cycleId],
    'a temporary loss of all local usage retains the last measurable archive')
  await writeFile(historyObservation, JSON.stringify({ vendor: 'openai', planKey: 'plus', poolId: 'account', kind: 'weekly',
    capturedAt: now2 - 36 * hour, resetsAt: weeklyReset, usedPercent: 0, precise: false }))
  const invalidated = await runPlanQuota(historyRoot, DEFAULT_PLAN_QUOTA_CONFIG, true, now2, discoverWeekly)
  assert.equal(invalidated?.groups[0]?.cycles?.length ?? 0, 0, 'live evidence supersedes the old archive')
  await writeFile(historyObservation, '')
  const afterInvalidation = await runPlanQuota(historyRoot, DEFAULT_PLAN_QUOTA_CONFIG, true, now2, discoverWeekly)
  assert.equal(afterInvalidation?.groups[0]?.cycles?.length ?? 0, 0, 'the superseded archived cycle cannot reappear')

  // Cache version migration reuses parsed ledgers instead of re-reading .zst files.
  const migrationRoot = join(root, 'migration')
  await mkdir(migrationRoot)
  const garbage = join(migrationRoot, 'garbage.jsonl')
  await writeFile(garbage, 'this is not a rollout and must never be parsed\n')
  const garbageStat = await stat(garbage)
  await writeFile(join(migrationRoot, 'plan-quota-observations.jsonl'), [
    { vendor: 'openai', planKey: 'plus', poolId: 'account', kind: '5h', capturedAt: now2 - 2000, resetsAt: now2 + hour, usedPercent: 0, precise: false },
    { vendor: 'openai', planKey: 'plus', poolId: 'account', kind: '5h', capturedAt: now2 - 1000, resetsAt: now2 + hour, usedPercent: 10, precise: false }
  ].map(point => JSON.stringify(point)).join('\n'))
  const oldHistory = { version: 1, groups: [{
    vendor: 'openai', planKey: 'plus', cycles: [{
      cycleId: 'old:1:0', poolId: 'account', startedAt: now2 - 14 * 24 * hour, endedAt: now2 - 7 * 24 * hour,
      resetsAt: now2 - 7 * 24 * hour, resetReason: 'initial', status: 'closed', peakUsedPercent: 90, latestUsedPercent: 90,
      poolWeekly: { method: 'pool', fullWindowTokens: 1, fullWindowCostUsd: 10, cacheHitRate: .9, averagePriceUsd: 1, deltaPercent: 90, samples: 1, inputTokens: 100, cachedInputTokens: 90 },
      models: [{ model: 'gpt-old', poolId: 'account', apiPrice: { input: 2, cachedInput: .2, output: 4 }, fiveHour: null,
        weekly: { method: 'direct', fullWindowTokens: 1, fullWindowCostUsd: 10, cacheHitRate: .9, averagePriceUsd: 1, deltaPercent: 90, samples: 1, inputTokens: 100, cachedInputTokens: 90 },
        monthlyMultiple: null, weeklyMultiple: null, fiveHourMultiple: null }]
    }]
  }] }
  const malformedCycle = { ...oldHistory.groups[0].cycles[0], cycleId: 'broken', models: [null] }
  await writeFile(join(migrationRoot, 'plan-quota-history.json'), JSON.stringify({ ...oldHistory, groups: [
    { ...oldHistory.groups[0], cycles: [...oldHistory.groups[0].cycles, malformedCycle] }
  ] }))
  await writeFile(join(migrationRoot, 'plan-quota-cache.json'), JSON.stringify({
    version: 2,
    files: { [garbage]: { size: garbageStat.size, mtimeMs: garbageStat.mtimeMs, observations: [], usage: [{
      agent: 'codex', at: now2 - 1500, rawModel: 'gpt-6.2-sol', modelProvider: 'openai', planKey: 'plus',
      inputTokens: 1000, cachedInputTokens: 0, outputTokens: 0
    }] } },
    result: null
  }))
  const discoverGarbage = async () => [{ file: garbage, agentId: 'codex', mtimeMs: garbageStat.mtimeMs, size: garbageStat.size,
    startDay: '2026-11-26', endDay: '2026-11-26' } satisfies HistoryJob]
  assert.equal(await runPlanQuota(migrationRoot, DEFAULT_PLAN_QUOTA_CONFIG, false, now2, discoverGarbage), null, 'an old-version result is invalidated')
  const migrated = await runPlanQuota(migrationRoot, DEFAULT_PLAN_QUOTA_CONFIG, true, now2, discoverGarbage)
  assert.equal(migrated?.groups[0].models.find(row => row.model === 'gpt-6.2-sol')?.fiveHour?.fullWindowTokens, 10_000)
  assert.deepEqual(migrated?.groups[0].cycles?.map(cycle => cycle.cycleId), ['old:1:0'])
  assert.equal(JSON.parse(await readFile(join(migrationRoot, 'plan-quota-cache.json'), 'utf8')).version, 4)
  const priced = await runPlanQuota(migrationRoot, { ...DEFAULT_PLAN_QUOTA_CONFIG, planOverrides: {
    'openai:plus': { monthlyPrice: 20, currency: 'USD', tier: 'ChatGPT Plus' }
  } }, false, now2, discoverGarbage)
  const repricedArchived = priced?.groups[0].cycles?.[0].models[0]
  assert.ok(Math.abs((repricedArchived?.monthlyMultiple ?? 0) - 10 / 20 * 30 / 7) < 1e-8, 'cached cycles are repriced')

  // Debounced background refresh on observation changes, with an injectable worker.
  class FakeWorker {
    sent: any[] = []
    holdRefresh = false
    private listeners = new Map<string, Array<(value: any) => void>>()
    result: any = { calculatedAt: now2, groups: [{ vendor: 'openai', planKey: 'plus', scope: undefined, observations: [], models: [], cycles: [] }],
      filteredModels: [], missingVendors: [] }
    on(event: string, listener: (value: any) => void): this {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
      return this
    }
    emit(event: string, value: unknown): void { for (const listener of this.listeners.get(event) ?? []) listener(value) }
    postMessage(message: any): void {
      this.sent.push(message)
      queueMicrotask(() => {
        if (message.action === 'flush') {
          for (const request of this.sent.filter(item => item.action === 'refresh' && this.holdRefresh)) {
            this.emit('message', { id: request.id, result: this.result })
          }
          this.emit('message', { id: message.id, result: null })
        } else if (message.action === 'get' || (message.action === 'refresh' && !this.holdRefresh)) {
          this.emit('message', { id: message.id, result: this.result })
        }
      })
    }
    unref(): void {}
    async terminate(): Promise<number> { return 0 }
  }
  const fake = new FakeWorker()
  const quotaService = new PlanQuotaService(root, { workerFactory: () => fake as any, resetDebounceMs: 15, incrementalDebounceMs: 80 })
  const updated = new Promise<any>(resolve => quotaService.once('updated', resolve))
  assert.ok(await quotaService.get(DEFAULT_PLAN_QUOTA_CONFIG))
  assert.equal(fake.sent.filter(message => message.action === 'refresh').length, 0)
  fake.emit('message', { event: 'observations-changed', resetDetected: true })
  fake.emit('message', { event: 'observations-changed', resetDetected: false })
  await new Promise(resolve => setTimeout(resolve, 45))
  assert.equal(fake.sent.filter(message => message.action === 'refresh').length, 1, 'incremental updates cannot postpone a reset')
  const emitted = await Promise.race([updated, new Promise(resolve => setTimeout(() => resolve('timeout'), 500))])
  assert.notEqual(emitted, 'timeout', 'a short debounce refreshes after a detected reset')
  assert.equal(fake.sent.filter(message => message.action === 'refresh').length, 1)
  fake.emit('message', { event: 'observations-changed', resetDetected: false })
  await quotaService.close()
  await new Promise(resolve => setTimeout(resolve, 120))
  assert.equal(fake.sent.filter(message => message.action === 'refresh').length, 1, 'close clears the pending debounce')

  const unopenedWorker = new FakeWorker()
  unopenedWorker.result.groups[0].cycles = [{ status: 'active', resetsAt: Date.now() + 80 }]
  const unopened = new PlanQuotaService(root, {
    workerFactory: () => unopenedWorker as any, getConfig: () => DEFAULT_PLAN_QUOTA_CONFIG, incrementalDebounceMs: 5
  })
  unopened.record('codex', { status: 'ready', kind: 'windows', windows: [] })
  unopenedWorker.emit('message', { event: 'observations-changed', resetDetected: false })
  const firstBackground = await Promise.race([
    new Promise(resolve => unopened.once('updated', resolve)), new Promise(resolve => setTimeout(() => resolve(null), 500))
  ])
  assert.ok(firstBackground, 'observations are processed before opening the quota tab')
  unopenedWorker.result.groups[0].cycles = []
  const expirationRefresh = await Promise.race([
    new Promise(resolve => unopened.once('updated', resolve)), new Promise(resolve => setTimeout(() => resolve(null), 500))
  ])
  assert.ok(expirationRefresh, 'active cycles are refreshed at expiry even without a new observation')
  unopenedWorker.holdRefresh = true
  const closingFlight = unopened.refresh(DEFAULT_PLAN_QUOTA_CONFIG)
  await unopened.close()
  assert.ok(await closingFlight, 'closing waits for the in-flight result before terminating')
  assert.equal(unopenedWorker.sent.at(-1).action, 'flush')
  // Antigravity tier formatting, planType plumbing and observable-tier cache.
  assert.equal(formatAntigravityTier({ id: 'g1-pro-tier' }), 'Google AI Pro')
  assert.equal(formatAntigravityTier({ id: 'g1-ultra-lite-tier' }), 'Google AI Ultra 5x')
  assert.equal(formatAntigravityTier({ id: 'g1-ultra-tier' }), 'Google AI Ultra 20x')
  assert.equal(formatAntigravityTier({ id: 'free-tier' }), 'Google AI Free')
  assert.equal(formatAntigravityTier({ id: 'g1-free-tier' }), 'Google AI Free')
  assert.equal(formatAntigravityTier({ id: 'standard-tier' }), 'Google AI Free')
  assert.equal(formatAntigravityTier({ id: 'future-tier', name: 'Future Plan' }), 'Future Plan')
  assert.equal(formatAntigravityTier({ id: 'g1-pro-tier', name: 'Ignored' }), 'Google AI Pro')
  assert.equal(formatAntigravityTier({ id: '  ' }), undefined)
  assert.equal(formatAntigravityTier(null), undefined)
  const tieredQuota = parseAntigravityQuota({ command: { data: { groups: [
    { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: .8, reset_time: new Date(reset).toISOString() }] }
  ] } } }, 100, 'Google AI Pro')
  assert.equal(tieredQuota.planType, 'Google AI Pro')
  assert.equal('planType' in parseAntigravityQuota({ command: { data: { groups: [
    { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: .8 }] }
  ] } } }, 100), false)
  assert.deepEqual(quotaObservations('antigravity', tieredQuota).map(point => point.planKey), ['ai_pro'])
  const ultraQuota = parseAntigravityQuota({ command: { data: { groups: [
    { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: .8, reset_time: new Date(reset).toISOString() }] }
  ] } } }, 100, 'Google AI Ultra 5x')
  assert.deepEqual(quotaObservations('antigravity', ultraQuota).map(point => point.planKey), ['ai_ultra_lite'])

  const usageJson = (weeklyUsed: number, resetsAt: number): string => JSON.stringify({ command: { data: { groups: [
    { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 1 - weeklyUsed / 100, reset_time: new Date(resetsAt).toISOString() }] }
  ] } } })
  const clockStart = Date.UTC(2026, 11, 1, 12)
  const week = 7 * 24 * 3600_000
  let activeTier: string | undefined = 'Google AI Pro'
  const sameWindows = { execUsage: async () => usageJson(20, clockStart + week), fetchTier: async () => activeTier }
  assert.equal((await getAntigravityQuota('/bin/agy-switch', sameWindows)).planType, 'Google AI Pro')
  activeTier = 'Google AI Ultra 20x'
  assert.equal((await getAntigravityQuota('/bin/agy-switch', sameWindows)).planType, 'Google AI Ultra 20x',
    'the same binary, reset and usage percentage can belong to a different account')
  activeTier = undefined
  assert.equal((await getAntigravityQuota('/bin/agy-switch', sameWindows)).planType, undefined,
    'a failed probe does not attach an old plan, even when the window is unchanged')
  activeTier = 'Google AI Pro'
  const switchedInFlight = await getAntigravityQuota('/bin/agy-switch', { ...sameWindows, execUsage: async () => {
    activeTier = 'Google AI Ultra 20x'
    return sameWindows.execUsage()
  } })
  assert.equal(switchedInFlight.planType, undefined, 'a switch between usage and tier reads leaves the plan unverified')
  assert.equal(switchedInFlight.windows?.[0].usedPercent, 20, 'tier ambiguity does not suppress raw quota')
  const abort = new AbortController()
  let usageStarted = false
  const cancelled = getAntigravityQuota('/bin/agy-switch', {
    ...sameWindows, signal: abort.signal,
    fetchTier: async () => { abort.abort(); return 'Google AI Pro' },
    execUsage: async () => { usageStarted = true; return sameWindows.execUsage() }
  })
  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.equal(usageStarted, false, 'shutdown does not start another CLI operation')

  const fakeAgy = join(root, 'agy-probe-fixture')
  const fakeHome = join(root, 'agy-home')
  const probePath = join(root, 'agy-probe-dir')
  await mkdir(join(fakeHome, '.gemini', 'config'), { recursive: true })
  await writeFile(join(fakeHome, '.gemini', 'config', 'config.json'), '{"fixture":true}')
  await writeFile(fakeAgy, `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs')
const { createInterface } = require('node:readline')
const gemini = process.argv[process.argv.indexOf('--gemini-dir') + 1]
if (JSON.parse(readFileSync(gemini + '/config/config.json', 'utf8')).fixture !== true) process.exit(2)
writeFileSync(${JSON.stringify(probePath)}, process.cwd())
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line)
  const result = method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} }
    : method === 'session/new' ? { sessionId: 'fixture', _meta: { antigravity: { tier: { id: 'g1-ultra-tier' } } } } : {}
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + String.fromCharCode(10))
})
`, { mode: 0o700 })
  const probeEnv = { ...process.env, HOME: fakeHome, GEMINI_API_KEY: undefined }
  assert.equal(await getAntigravityTier(fakeAgy, 2_000, probeEnv), 'Google AI Ultra 20x',
    'the real ACP connection verifies tier metadata using the isolated auth settings')
  await assert.rejects(stat(await readFile(probePath, 'utf8')), { code: 'ENOENT' })
  console.log('Plan quota service: bounded & deduplicated observations, Claude metadata, Antigravity precision, rollout/zstd cache and shared settings passed')
  console.log('Plan quota history, cache migration and debounced background updates passed')
  console.log('Antigravity tier: same-window account switch, in-flight ambiguity, auth settings and ACP cleanup passed')
} finally {
  await rm(root, { recursive: true, force: true })
}
