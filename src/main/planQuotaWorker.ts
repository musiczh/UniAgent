import { createReadStream } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { parentPort, workerData } from 'node:worker_threads'
import { calibratePlanQuota, planQuotaKey, recomputePlanQuotaMultiples } from '../shared/planQuotaCalibration'
import type { PlanQuotaApiPrice, PlanQuotaConfig, PlanQuotaCycle, PlanQuotaHistoryGroup, PlanQuotaObservation, PlanQuotaResult, PlanQuotaUsage, PlanQuotaVendor } from '../shared/planQuotaTypes'
import type { CodexSourceQuota } from '../shared/codexSources'
import { accountQuota } from '../shared/agentQuota'
import { normalizeCodexRateLimits } from './codexRateLimits'
import { decodeRolloutBatch, isCompressedRollout } from './historyCompression'
import { discoverPlanQuotaHistory, readPlanQuotaNativeEvents, type HistoryJob } from './nativeTokenUsage'
import { loadPricing, priceFor } from './pricing'
import { canonicalModelIdFromCandidates, resolveModelCandidates } from './pricingCatalog'
import { PlanQuotaObservations, quotaObservations, readPlanQuotaObservations } from './planQuotaObservations'
import { readClaudePlanType } from './claudeRateLimits'
import { mergeZCodeConfig } from './zcode/catalog'

interface Events { usage: PlanQuotaUsage[]; observations: PlanQuotaObservation[] }
interface CachedLedger extends Events { mtimeMs: number; size: number }
interface Cache { version: number; files: Record<string, CachedLedger>; result: PlanQuotaResult | null }
interface PlanQuotaHistoryFile { version: number; groups: PlanQuotaHistoryGroup[] }
const CACHE_VERSION = 4
const HISTORY_VERSION = 1
const MAX_HISTORY_CYCLES = 260

const string = (value: unknown): string | undefined => typeof value === 'string' && value.length <= 200 ? value : undefined
const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0

function counts(usage: any): [number, number, number] {
  return [count(usage?.input_tokens), count(usage?.cached_input_tokens), count(usage?.output_tokens)]
}

export async function readPlanQuotaRollout(file: string): Promise<Events> {
  const result: Events = { usage: [], observations: [] }
  const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity })
  const responses = new Set<string>()
  const lastPoints = new Map<string, { first: PlanQuotaObservation; last: PlanQuotaObservation }>()
  let provider: string | undefined
  let turnProvider: string | undefined
  let model: string | undefined
  let serviceTier: string | undefined
  let previous: [number, number, number] = [0, 0, 0]
  let precise: PlanQuotaUsage[] = []
  try {
    for await (const line of lines) {
      if (!/"(?:session_meta|turn_context|token_count|token_usage_record)"/.test(line)) continue
      let item: any
      try { item = JSON.parse(line) } catch { continue }
      const data = item.payload
      if (!data) continue
      if (item.type === 'session_meta') provider = string(data.model_provider)
      if (item.type === 'turn_context') {
        model = string(data.model) ?? model
        turnProvider = string(data.model_provider)
        serviceTier = string(data.service_tier)
      }
      const at = Date.parse(item.timestamp)
      if (!Number.isFinite(at)) continue
      const usage = (values: [number, number, number], planKey?: string): PlanQuotaUsage => ({
        agent: 'codex', at, rawModel: string(data.model) ?? model, modelProvider: string(data.model_provider) ?? turnProvider ?? provider,
        serviceTier: string(data.service_tier) ?? serviceTier, planKey,
        inputTokens: values[0], cachedInputTokens: values[1], outputTokens: values[2]
      })
      if (item.type === 'token_usage_record' && data.usage) {
        const id = string(data.response_id)
        if (id && responses.has(id)) continue
        if (id) responses.add(id)
        precise.push(usage(counts(data.usage)))
      }
      if (data.type !== 'token_count') continue
      const raw = data.rate_limits
      const planKey = typeof raw?.plan_type === 'string' ? planQuotaKey('openai', raw.plan_type) : undefined
      const accountLimit = !raw?.limit_id || raw.limit_id === 'codex'
      if (accountLimit && (!provider || provider === 'openai') && (!turnProvider || turnProvider === 'openai')) {
        const quota = accountQuota(normalizeCodexRateLimits(raw, at))
        if (quota) for (const point of quotaObservations('codex', quota)) {
          const prior = lastPoints.get(point.kind)
          if (prior && prior.last.usedPercent === point.usedPercent && prior.last.resetsAt === point.resetsAt && prior.last.planKey === point.planKey) prior.last = point
          else {
            if (prior && prior.last !== prior.first) result.observations.push(prior.last)
            result.observations.push(point)
            lastPoints.set(point.kind, { first: point, last: point })
          }
        }
      }
      const current = data.info?.total_token_usage ? counts(data.info.total_token_usage) : undefined
      if (precise.length) {
        result.usage.push(...precise.map(event => ({ ...event, planKey })))
        precise = []
      } else if (current) {
        const delta = current.map((value, i) => value >= previous[i] ? value - previous[i] : value) as typeof current
        if (delta[0] > 0 || delta[2] > 0) result.usage.push(usage(delta, planKey))
      } else if (data.info?.last_token_usage) {
        result.usage.push(usage(counts(data.info.last_token_usage), planKey))
      }
      if (current) previous = current
    }
    result.usage.push(...precise)
    for (const { first, last } of lastPoints.values()) if (last !== first) result.observations.push(last)
  } finally { lines.close() }
  return result
}

async function json(path: string): Promise<any> {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch { return undefined }
}

async function claudeThirdPartySessions(userData: string): Promise<Set<string>> {
  const sessions = await json(join(userData, 'sessions.json'))
  if (!Array.isArray(sessions)) return new Set()
  return new Set(sessions.filter(session => session?.config?.agentId === 'claude' && typeof session.nativeSessionId === 'string' &&
    (session.config.modelSource?.kind === 'third-party' || /^uniagent-model:/.test(session.config.model ?? '')))
    .map(session => session.nativeSessionId))
}

async function zcodeOfficialProviders(userData: string): Promise<Map<string, string>> {
  const runtime = await json(join(userData, 'zcode', 'runtime.json'))
  if (typeof runtime?.personalProviderConfigPath !== 'string') return new Map()
  const personal = (await json(runtime.personalProviderConfigPath))?.config?.providerConfigRules
  const builtin = typeof runtime.resourceRoot === 'string'
    ? (await json(join(runtime.resourceRoot, 'provider', 'zcode-builtin.json')))?.config?.providerConfigRules : undefined
  const array = (value: unknown): any[] => Array.isArray(value) ? value : []
  const rules = new Map<string, any>()
  for (const rule of [...array(builtin?.providerRules), ...array(personal?.providerRules)]) {
    if (typeof rule?.providerId !== 'string' || /^(?:personal:uniagent-|bigmodel-api$)/i.test(rule.providerId)) continue
    rules.set(rule.providerId, mergeZCodeConfig(rules.get(rule.providerId), rule))
  }
  const result = new Map<string, string>()
  for (const [id, rule] of rules) {
    const template = array(builtin?.templateRules).find(item => item?.templateId === rule.templateId)
    const config = mergeZCodeConfig(template?.config, rule.config)
    if (config?.access?.type !== 'zhipu-coding-plan-api-key') continue
    try {
      const origin = new URL(config.api.baseUrl).origin
      if (['https://open.bigmodel.cn', 'https://api.z.ai'].includes(origin)) result.set(id, origin)
    } catch { /* Invalid endpoint. */ }
  }
  return result
}

async function loadObservations(userData: string, providers: Map<string, string>): Promise<PlanQuotaObservation[]> {
  const [observations, cached, claudePlan] = await Promise.all([
    readPlanQuotaObservations(join(userData, 'plan-quota-observations.jsonl')),
    json(join(userData, 'agent-quota-cache.json')),
    readClaudePlanType()
  ])
  if (cached?.schemaVersion === 1 && Array.isArray(cached.entries)) for (const entry of cached.entries) {
    if (!entry?.quota) continue
    const quota = entry.quota as CodexSourceQuota & { providerId?: string }
    observations.push(...quotaObservations(entry.adapter, quota, quota.providerId ?? entry.providerId, claudePlan))
  }
  return observations.filter(point => point.vendor !== 'zhipu' || point.scope && providers.has(point.scope))
}

async function scanLedgers(jobs: HistoryJob[], previous: Cache['files'], userData: string): Promise<Cache['files']> {
  const files: Cache['files'] = Object.create(null)
  const expired: HistoryJob[] = []
  for (const job of jobs) {
    const cached = previous[job.file]
    if (cached?.size === job.size && cached.mtimeMs === job.mtimeMs) files[job.file] = cached
    else expired.push(job)
  }
  const parse = async (job: HistoryJob, file = job.file): Promise<void> => {
    try {
      const events = job.agentId === 'codex' ? await readPlanQuotaRollout(file)
        : { usage: await readPlanQuotaNativeEvents(job), observations: [] }
      files[job.file] = { ...events, size: job.size, mtimeMs: job.mtimeMs }
    } catch { /* Vanished, locked, or undecodable. Retry on the next refresh. */ }
  }
  const compressed = expired.filter(job => job.agentId === 'codex' && isCompressedRollout(job.file))
  for (const job of expired) if (job.agentId !== 'codex' || !isCompressedRollout(job.file)) await parse(job)
  if (!compressed.length) return files
  const directory = await mkdtemp(join(tmpdir(), 'ua-plan-quota-'))
  try {
    for (let i = 0; i < compressed.length; i += 24) {
      const batch = compressed.slice(i, i + 24)
      const decode = batch.map((job, j) => ({ src: job.file, dst: join(directory, `${i + j}.jsonl`), error: join(directory, `${i + j}.error`) }))
      try {
        await decodeRolloutBatch(decode, userData)
        for (const [j, job] of batch.entries()) {
          if (await access(decode[j].error).then(() => true, () => false)) continue
          await parse(job, decode[j].dst)
        }
      } catch { /* External decoder can be installed or repaired between refreshes. */ break }
      await Promise.all(decode.flatMap(job => [rm(job.dst, { force: true }), rm(job.error, { force: true })]))
    }
  } finally { await rm(directory, { recursive: true, force: true }).catch(() => {}) }
  return files
}

function validCycle(value: unknown): value is PlanQuotaCycle {
  const cycle = value as PlanQuotaCycle | undefined
  return !!cycle && typeof cycle.cycleId === 'string' && typeof cycle.poolId === 'string' &&
    Number.isFinite(cycle.startedAt) && Number.isFinite(cycle.endedAt) && Number.isFinite(cycle.resetsAt) &&
    (cycle.status === 'active' || cycle.status === 'closed') &&
    (cycle.resetReason === 'initial' || cycle.resetReason === 'natural' || cycle.resetReason === 'official') &&
    Number.isFinite(cycle.peakUsedPercent) && Number.isFinite(cycle.latestUsedPercent) &&
    Array.isArray(cycle.models) && cycle.models.every(row => !!row && typeof row.model === 'string' &&
      typeof row.poolId === 'string' && !!row.apiPrice)
}

export async function readPlanQuotaHistory(file: string): Promise<PlanQuotaHistoryGroup[]> {
  const saved = await json(file) as PlanQuotaHistoryFile | PlanQuotaHistoryGroup[] | undefined
  const groups = Array.isArray(saved) ? saved : Array.isArray(saved?.groups) ? saved.groups : []
  const valid: PlanQuotaHistoryGroup[] = []
  for (const group of groups) {
    if (!group || typeof group.vendor !== 'string' || typeof group.planKey !== 'string' || !Array.isArray(group.cycles)) continue
    const cycles = group.cycles.filter(validCycle)
    if (cycles.length) valid.push({ vendor: group.vendor as PlanQuotaVendor, planKey: group.planKey, ...(group.scope ? { scope: group.scope } : {}), cycles })
  }
  return valid
}

async function writePlanQuotaHistory(file: string, result: PlanQuotaResult): Promise<void> {
  // Calibration already merged the archive and removed superseded cycles.
  const groups = result.groups.flatMap(({ vendor, planKey, scope, cycles }) => {
    const closed = cycles?.filter(cycle => cycle.status === 'closed' && (cycle.poolWeekly || cycle.models.length)).slice(-MAX_HISTORY_CYCLES)
    return closed?.length ? [{ vendor, planKey, ...(scope ? { scope } : {}), cycles: closed }] : []
  })
  const payload: PlanQuotaHistoryFile = { version: HISTORY_VERSION, groups }
  const temp = file + '.tmp'
  await writeFile(temp, JSON.stringify(payload), { mode: 0o600 })
  await rename(temp, file)
}

export async function runPlanQuota(
  userData: string, config: PlanQuotaConfig, refresh = true, now = Date.now(),
  discover: (userData: string) => Promise<HistoryJob[]> = discoverPlanQuotaHistory
): Promise<PlanQuotaResult | null> {
  const cacheFile = join(userData, 'plan-quota-cache.json')
  const historyFile = join(userData, 'plan-quota-history.json')
  const saved = await json(cacheFile) as Cache | undefined
  const cache = saved?.version === CACHE_VERSION && saved.files ? saved : undefined
  // A previous cache still owns the expensive per-file ledger parse. Reuse it while
  // the calibration itself is re-run under the new cache/algorithm version.
  const reusableFiles = saved && typeof saved.version === 'number' && saved.version >= 2 &&
    saved.files && typeof saved.files === 'object' && Object.values(saved.files).every(entry =>
      !!entry && Number.isFinite(entry.size) && Number.isFinite(entry.mtimeMs) &&
      Array.isArray(entry.usage) && Array.isArray(entry.observations)) ? saved.files : undefined
  if (!refresh) {
    const result = cache?.result
    if (!result || !Array.isArray(result.groups)) return null
    return recomputePlanQuotaMultiples(result, config)
  }
  const [jobs, thirdParty, providers, history] = await Promise.all([
    discover(userData), claudeThirdPartySessions(userData), zcodeOfficialProviders(userData), readPlanQuotaHistory(historyFile)
  ])
  const [files, observations] = await Promise.all([scanLedgers(jobs, reusableFiles ?? {}, userData), loadObservations(userData, providers)])
  const usage: PlanQuotaUsage[] = []
  const claudeMessages = new Map<string, PlanQuotaUsage>()
  for (const [file, parsed] of Object.entries(files)) {
    for (const event of parsed.usage) {
      if (event.agent === 'zcode') {
        const origin = event.scope && providers.get(event.scope)
        usage.push({ ...event, modelProvider: origin ? 'zhipu-coding-plan-api-key' : undefined, providerOrigin: origin || undefined })
      } else if (event.agent === 'claude') {
        const row = thirdParty.has(basename(file, '.jsonl')) ? { ...event, thirdParty: true } : event
        if (!row.eventId) usage.push(row)
        else {
          const previous = claudeMessages.get(row.eventId)
          if (!previous || row.thirdParty || !previous.thirdParty && row.outputTokens > previous.outputTokens) claudeMessages.set(row.eventId, row)
        }
      } else usage.push(event)
    }
    for (const point of parsed.observations) observations.push(point)
  }
  for (const event of claudeMessages.values()) usage.push(event)
  const pricing = loadPricing(join(userData, 'pricing.json'))
  const canonical = new Map<string, string>()
  const prices = new Map<string, PlanQuotaApiPrice | null>()
  const result = calibratePlanQuota(usage, observations, raw => {
    if (!canonical.has(raw)) canonical.set(raw, canonicalModelIdFromCandidates(resolveModelCandidates(raw).candidates) ?? '')
    return canonical.get(raw)!
  }, (model, event) => {
    const fastMode = /^(fast|priority)$/.test(event.serviceTier ?? '')
    const key = JSON.stringify([event.rawModel, model, fastMode])
    if (!prices.has(key)) {
      const options = { userDataHome: userData, exactModel: true, fastMode, allowSourceHints: false }
      const entry = priceFor(event.rawModel, pricing, options) ?? priceFor(model, pricing, options)
      const rate = fastMode ? entry?.fast : entry
      prices.set(key, rate?.input != null && rate.output != null
        ? { input: rate.input, cachedInput: rate.cachedInput, output: rate.output } : null)
    }
    return prices.get(key)!
  }, config, now, history)
  try {
    await mkdir(userData, { recursive: true })
    await Promise.allSettled([
      writeFile(cacheFile + '.tmp', JSON.stringify({ version: CACHE_VERSION, files, result } satisfies Cache), { mode: 0o600 })
        .then(() => rename(cacheFile + '.tmp', cacheFile)),
      writePlanQuotaHistory(historyFile, result)
    ])
  } catch { /* The current result is still usable. */ }
  return result
}

if (parentPort && workerData?.planQuotaUserData) {
  let pending = Promise.resolve()
  const port = parentPort
  const userData = workerData.planQuotaUserData as string
  const observer = new PlanQuotaObservations(join(userData, 'plan-quota-observations.jsonl'), undefined, undefined,
    ({ resetDetected }) => { port.postMessage({ event: 'observations-changed', resetDetected }) })
  port.on('message', ({ id, config, action, adapter, quota, providerId }) => {
    if (action === 'record') {
      observer.record(adapter, quota, providerId)
      return
    }
    pending = pending.then(async () => {
      try {
        if (action === 'refresh' || action === 'flush') await observer.flush()
        const result = action === 'flush' ? null : await runPlanQuota(userData, config, action === 'refresh')
        port.postMessage({ id, result })
      } catch {
        port.postMessage({ id, error: '套餐额度测算读取失败，请重试' })
      }
    })
  })
}
