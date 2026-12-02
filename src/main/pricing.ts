import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { resolveUserDataHome } from './userData.ts'
import {
  BUILTIN_FAMILY_ALIASES,
  BUILTIN_MODEL_PRICES,
  PRICING_CATALOG_UPDATED_AT,
  PRICING_CATALOG_VERSION,
  canonicalModelIdFromCandidates,
  resolveModelCandidates,
  unwrapModelEnvelope,
  type BuiltinModelPrice,
  type ModelRates
} from './pricingCatalog.ts'
import { isDeepSeekPeak, isDeepSeekPeakPricedModel } from './deepseekPricing.ts'

/**
 * Token pricing (Doc5 T1 §5). Prices live in a *user-editable* config file
 * `~/.uniagent/pricing.json`, seeded automatically by the app (detected models +
 * built-in official catalog + auto-discovered LiteLLM prices) and hand-tunable
 * by the user. Units are USD per 1M tokens. Fast rates are optional and never
 * inferred from standard rates.
 *
 * Lookup precedence: manual > exact auto > canonical auto > built-in official
 * catalog > alias/prefix fallback. Auto reconciliation only ever fills or
 * refreshes `source:"auto"` entries — it never overwrites `source:"manual"`.
 */
export interface ModelPrice extends ModelRates {
  /** Explicit per-model Fast / priority prices, when known. */
  fast?: ModelRates
  source: 'manual' | 'auto'
  updatedAt?: string
  note?: string
  confidence?: 'low'
}

export interface PricingFile {
  version: number
  catalogVersion?: number
  models: Record<string, ModelPrice>
}

export interface PricingLookupOptions {
  userDataHome?: string
  extraHints?: string[]
}

export interface ComputeCostOptions extends PricingLookupOptions {
  fastMode?: boolean
  exactModel?: boolean
  allowSourceHints?: boolean
  /** Event timestamp for time-of-use schedules (e.g. DeepSeek peak/off-peak). */
  at?: number | Date
}

export type ReconcileModelInput = string | { id: string; label?: string }

const USER_DATA_HOME = resolveUserDataHome(join(homedir(), '.uniagent-public'))
const PRICING_FILE = join(USER_DATA_HOME, 'pricing.json')
const LITELLM_CACHE = join(USER_DATA_HOME, 'litellm_prices.json')
const LITELLM_URL =
  'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
const LITELLM_TTL_MS = 24 * 60 * 60 * 1000

/** Well-known Claude family aliases for loose fallback. */
const ALIASES = ['fable', 'opus', 'sonnet', 'haiku']

const OFFICIAL_SLASH_PREFIXES = [
  'openai/',
  'anthropic/',
  'gemini/',
  'deepseek/',
  'xai/',
  'moonshot/',
  'zai/',
  'minimax/',
  'xiaomi_mimo/',
  'dashscope/',
  'volcengine/'
]

const OFFICIAL_DOT_PREFIXES = ['openai.', 'anthropic.', 'global.openai.', 'global.anthropic.']

const IGNORED_REGISTRY_RE =
  /(?:^|\/)(?:ollama|lemonade|chatgpt)\/|(?:^|\.)(?:us-gov|us|eu|au|jp|apac|in)\.|batch|^ft:|bedrock|vertex_ai|azure/i

interface CachedSourceMetadata {
  path: string
  mtimeMs: number
  size: number
  hints: Map<string, string[]>
  /** Source model id -> human-readable label (e.g. `trae-<hash>` -> `DeepSeek-V4.1-Flash Max`). */
  labels: Map<string, string>
  /** Model-source ids present in the file. A known source never borrows another source's metadata. */
  sourceIds: Set<string>
  /** Source-scoped hints keyed by `${sourceId}\u0000${modelId}`. */
  sourceHints: Map<string, string[]>
  /** Source-scoped labels keyed by `${sourceId}\u0000${modelId}`. */
  sourceLabels: Map<string, string>
}

let cachedSourceMetadata: CachedSourceMetadata | null = null

const MODEL_SOURCE_PROVIDER_PREFIX = 'uniagent-'

const sourceScopedKey = (sourceId: string, modelId: string): string => sourceId + '\u0000' + modelId.toLowerCase()

/**
 * Model-source id carried by a Harness route (`["uniagent-<sourceId>","<model>"]`)
 * or a UniAgent model envelope (`uniagent-model:third-party:<sourceId>:<model>`).
 * Undefined for official providers (e.g. `deepseek-official`) and plain ids.
 */
export function modelSourceIdFor(rawModelId: string | undefined): string | undefined {
  if (typeof rawModelId !== 'string') return undefined
  const trimmed = rawModelId.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      const provider = Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0].trim() : ''
      if (provider.toLowerCase().startsWith(MODEL_SOURCE_PROVIDER_PREFIX)) {
        return provider.slice(MODEL_SOURCE_PROVIDER_PREFIX.length).toLowerCase() || undefined
      }
    } catch {
      /* literal string */
    }
    return undefined
  }
  if (trimmed.startsWith('uniagent-model:')) {
    const parts = trimmed.slice('uniagent-model:'.length).split(':')
    if (parts.length >= 3 && parts[0] !== 'local' && parts[1].trim()) return parts[1].trim().toLowerCase()
  }
  return undefined
}

function roundRate(v: number): number {
  return Math.round(v * 1e12) / 1e6
}

function ensureDir(): void {
  try {
    mkdirSync(join(PRICING_FILE, '..'), { recursive: true })
  } catch {
    /* ignore */
  }
}

function modelSourcesSettingsPath(userDataHome?: string): string {
  const base = userDataHome || resolveUserDataHome()
  const primary = join(base, 'model-sources', 'settings.json')
  if (existsSync(primary)) return primary
  const fallback = join(USER_DATA_HOME, 'model-sources', 'settings.json')
  return existsSync(fallback) ? fallback : primary
}

interface ModelSourceMetadata {
  hints: Map<string, string[]>
  labels: Map<string, string>
  sourceIds: Set<string>
  sourceHints: Map<string, string[]>
  sourceLabels: Map<string, string>
}

/**
 * Read non-sensitive model metadata (`id`, `label`, `routes[].upstreamModel`)
 * from UniAgent's `model-sources/settings.json` so opaque or user-aliased
 * model IDs (e.g. `trae-<hash>`) resolve to their underlying model and label.
 *
 * Metadata is indexed both globally and per source: two sources may reuse a
 * model id (e.g. two Claude gateways), and a selection that names its source
 * must resolve against that source only.
 */
function loadModelSourceMetadata(userDataHome?: string): ModelSourceMetadata {
  const empty: ModelSourceMetadata = {
    hints: new Map(), labels: new Map(), sourceIds: new Set(), sourceHints: new Map(), sourceLabels: new Map()
  }
  const filePath = modelSourcesSettingsPath(userDataHome)
  try {
    const st = statSync(filePath)
    if (
      cachedSourceMetadata &&
      cachedSourceMetadata.path === filePath &&
      cachedSourceMetadata.mtimeMs === st.mtimeMs &&
      cachedSourceMetadata.size === st.size
    ) {
      return cachedSourceMetadata
    }
    if (st.size > 4 * 1024 * 1024) return empty
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    const hints = new Map<string, string[]>()
    const labels = new Map<string, string>()
    const sourceIds = new Set<string>()
    const sourceHints = new Map<string, string[]>()
    const sourceLabels = new Map<string, string>()
    for (const source of Array.isArray(raw?.sources) ? raw.sources : []) {
      const sourceId = typeof source?.id === 'string' && source.id.trim() ? source.id.trim().toLowerCase() : ''
      if (sourceId) sourceIds.add(sourceId)
      for (const model of Array.isArray(source?.models) ? source.models : []) {
        if (typeof model?.id !== 'string' || !model.id.trim()) continue
        const key = model.id.trim().toLowerCase()
        const values: string[] = []
        for (const route of Array.isArray(model.routes) ? model.routes : []) {
          if (typeof route?.upstreamModel === 'string' && route.upstreamModel.trim()) {
            values.push(route.upstreamModel.trim())
          }
        }
        const label = typeof model.label === 'string' && model.label.trim() ? model.label.trim() : ''
        if (label) {
          values.push(label)
          if (!labels.has(key)) labels.set(key, label)
        }
        if (values.length) {
          const existing = hints.get(key) || []
          for (const v of values) if (!existing.includes(v)) existing.push(v)
          hints.set(key, existing)
        }
        if (!sourceId) continue
        const scoped = sourceScopedKey(sourceId, key)
        if (label && !sourceLabels.has(scoped)) sourceLabels.set(scoped, label)
        if (values.length) {
          const existing = sourceHints.get(scoped) || []
          for (const v of values) if (!existing.includes(v)) existing.push(v)
          sourceHints.set(scoped, existing)
        }
      }
    }
    cachedSourceMetadata = { path: filePath, mtimeMs: st.mtimeMs, size: st.size, hints, labels, sourceIds, sourceHints, sourceLabels }
    return cachedSourceMetadata
  } catch {
    return empty
  }
}

function sourceHintsFor(rawModelId: string, userDataHome?: string): string[] {
  const { inner, isLocal } = unwrapModelEnvelope(rawModelId)
  if (!inner || isLocal) return []
  const metadata = loadModelSourceMetadata(userDataHome)
  const modelId = inner.toLowerCase()
  const sourceId = modelSourceIdFor(rawModelId)
  // A selection that names a known source resolves against that source only:
  // reusing another source's upstream route would mis-price the same model id.
  if (sourceId && metadata.sourceIds.has(sourceId)) {
    const scoped = metadata.sourceHints.get(sourceScopedKey(sourceId, modelId))
    return scoped?.length ? scoped : []
  }
  if (!metadata.hints.size) return []
  const direct = metadata.hints.get(modelId)
  if (direct?.length) return direct
  const slash = modelId.lastIndexOf('/')
  if (slash >= 0) {
    const tail = metadata.hints.get(modelId.slice(slash + 1))
    if (tail?.length) return tail
  }
  return []
}

/**
 * Human-readable model label for UI surfaces (team metrics, history tables).
 * Agent envelopes and Harness routes are unwrapped first, so a raw
 * `["uniagent-<source>","trae-<hash>"]` selection never leaks into the UI:
 * the source's own label wins, then the unwrapped model id. With
 * `fallback: false` only a real model-source label is returned, so a missing
 * source config never replaces a stored label with an opaque id.
 */
export function modelLabelFor(
  rawModelId: string | undefined,
  options?: { userDataHome?: string; fallback?: boolean }
): string | undefined {
  if (typeof rawModelId !== 'string') return undefined
  const trimmed = rawModelId.trim()
  if (!trimmed) return undefined
  const { inner, isLocal } = unwrapModelEnvelope(trimmed)
  if (isLocal) return undefined
  const metadata = loadModelSourceMetadata(options?.userDataHome)
  const sourceId = modelSourceIdFor(trimmed)
  const knownSource = !!sourceId && metadata.sourceIds.has(sourceId)
  const lookup = (modelId: string): string | undefined => {
    if (knownSource) return metadata.sourceLabels.get(sourceScopedKey(sourceId!, modelId))
    if (sourceId) return undefined
    return metadata.labels.get(modelId.toLowerCase())
  }
  const direct = lookup(trimmed)
  if (direct) return direct
  if (inner && inner !== trimmed) {
    const label = lookup(inner)
    if (label) return label
    if (options?.fallback === false) return undefined
    return inner
  }
  return undefined
}

function builtinEntry(key: string): ModelPrice | null {
  const rates: BuiltinModelPrice | undefined = BUILTIN_MODEL_PRICES[key]
  if (!rates) return null
  return {
    input: rates.input,
    cachedInput: rates.cachedInput,
    output: rates.output,
    ...(rates.fast ? { fast: { ...rates.fast } } : {}),
    source: 'auto',
    updatedAt: PRICING_CATALOG_UPDATED_AT
  }
}

function findInFile(
  models: Record<string, ModelPrice>,
  candidates: string[]
): { key: string; price: ModelPrice } | null {
  const byLower = new Map<string, { key: string; price: ModelPrice }>()
  for (const [key, price] of Object.entries(models)) {
    if (!isPriceable(price)) continue
    const lower = key.toLowerCase()
    const prev = byLower.get(lower)
    if (!prev || (price.source === 'manual' && prev.price.source !== 'manual')) {
      byLower.set(lower, { key, price })
    }
  }
  // Prefer manual canonical hits before auto canonical hits.
  for (const preferManual of [true, false]) {
    for (const candidate of candidates) {
      const hit = byLower.get(candidate)
      if (hit && (preferManual ? hit.price.source === 'manual' : true)) return hit
    }
  }
  return null
}

function findAliasInFile(
  models: Record<string, ModelPrice>,
  rawId: string,
  candidates: string[],
  manualOnly: boolean
): ModelPrice | null {
  const probes = [rawId.toLowerCase(), ...candidates]
  const cands: Array<{ key: string; val: ModelPrice }> = []
  for (const [key, val] of Object.entries(models)) {
    if (!isPriceable(val)) continue
    if (manualOnly && val.source !== 'manual') continue
    const k = key.toLowerCase()
    if (probes.includes(k)) continue
    const matched = probes.some(
      (id) => id.includes(k) || k.includes(id) || ALIASES.some((a) => id.includes(a) && k.includes(a))
    )
    if (matched) cands.push({ key, val })
  }
  if (!cands.length) return null
  cands.sort((a, b) => {
    const manualDiff = (a.val.source === 'manual' ? -1 : 1) - (b.val.source === 'manual' ? -1 : 1)
    if (manualDiff !== 0) return manualDiff
    return b.key.length - a.key.length
  })
  return cands[0].val
}

function withBuiltinFast(price: ModelPrice, candidates: string[]): ModelPrice {
  if (price.fast || price.source === 'manual') return price
  for (const candidate of candidates) {
    const builtin = BUILTIN_MODEL_PRICES[candidate]
    if (builtin?.fast) return { ...price, fast: { ...builtin.fast } }
  }
  return price
}

export function loadPricing(path = PRICING_FILE): PricingFile {
  try {
    if (existsSync(path)) {
      const raw = JSON.parse(readFileSync(path, 'utf8'))
      if (raw && typeof raw === 'object' && raw.models) return raw as PricingFile
    }
  } catch {
    /* fall through to empty */
  }
  return { version: 1, models: {} }
}

export function savePricing(file: PricingFile): void {
  ensureDir()
  try {
    writeFileSync(PRICING_FILE, JSON.stringify(file, null, 2), 'utf8')
  } catch {
    /* best effort */
  }
}

/**
 * Resolve a raw model ID (including Ferry / UniAgent wrappers, shorthands such
 * as `ferry-gpt-6.2sol` or `6.2sol`, and registered model-source opaque IDs)
 * to its canonical lowercase model ID.
 */
export function canonicalModelId(
  modelId: string | undefined,
  userDataHome?: string,
  extraHints: string[] = []
): string | undefined {
  if (!modelId) return undefined
  const direct = resolveModelCandidates(modelId, extraHints)
  if (direct.isLocal) return direct.candidates[0]
  const knownDirect = direct.candidates.find(
    (c) => Object.hasOwn(BUILTIN_MODEL_PRICES, c) || Object.hasOwn(BUILTIN_FAMILY_ALIASES, c)
  )
  if (knownDirect) return BUILTIN_FAMILY_ALIASES[knownDirect] ?? knownDirect
  const sourceHints = sourceHintsFor(modelId, userDataHome)
  if (sourceHints.length) {
    const expanded = resolveModelCandidates(modelId, [...extraHints, ...sourceHints])
    return canonicalModelIdFromCandidates(expanded.candidates)
  }
  return canonicalModelIdFromCandidates(direct.candidates)
}

function resolvePrice(
  modelId: string | undefined,
  file?: PricingFile,
  options?: ComputeCostOptions
): ModelPrice | null {
  if (!modelId) return null
  const p = file || loadPricing()
  const exactOnly = !!(options?.exactModel || options?.fastMode)

  // 1) Exact literal match in pricing.json (case-sensitive then case-insensitive).
  const exactDirect = p.models[modelId]
  if (exactDirect && isPriceable(exactDirect)) {
    if (!options?.fastMode) return exactDirect
    const { candidates } = resolveModelCandidates(modelId, options.extraHints)
    return withBuiltinFast(exactDirect, candidates)
  }
  const lowerRaw = modelId.toLowerCase()
  for (const [key, val] of Object.entries(p.models)) {
    if (key.toLowerCase() === lowerRaw && isPriceable(val)) {
      if (!options?.fastMode) return val
      const { candidates } = resolveModelCandidates(modelId, options.extraHints)
      return withBuiltinFast(val, candidates)
    }
  }

  // 2) Deterministic canonical resolution (wrappers, prefixes, separators, shorthands).
  const direct = resolveModelCandidates(modelId, options?.extraHints)
  if (direct.isLocal) return null

  const canonicalInFile = findInFile(p.models, direct.candidates)
  if (canonicalInFile) {
    return options?.fastMode ? withBuiltinFast(canonicalInFile.price, direct.candidates) : canonicalInFile.price
  }

  // 3) Manual alias overrides in pricing.json take precedence over built-in defaults.
  if (!exactOnly) {
    const manualAlias = findAliasInFile(p.models, modelId, direct.candidates, true)
    if (manualAlias) return manualAlias
  }

  // 4) Built-in official model catalog.
  for (const candidate of direct.candidates) {
    const builtin = builtinEntry(candidate)
    if (builtin) return builtin
  }

  // 5) UniAgent model-sources metadata resolution (e.g. opaque IDs with label/upstreamModel).
  const sourceHints = options?.allowSourceHints === false ? [] : sourceHintsFor(modelId, options?.userDataHome)
  if (sourceHints.length) {
    const expanded = resolveModelCandidates(modelId, [...(options?.extraHints || []), ...sourceHints])
    const expandedInFile = findInFile(p.models, expanded.candidates)
    if (expandedInFile) {
      return options?.fastMode ? withBuiltinFast(expandedInFile.price, expanded.candidates) : expandedInFile.price
    }
    for (const candidate of expanded.candidates) {
      const builtin = builtinEntry(candidate)
      if (builtin) return builtin
    }
  }

  if (exactOnly) {
    // Bare Claude aliases like `opus` / `sonnet` / `haiku` / `fable` resolve only when exact.
    const exactAliasTarget = BUILTIN_FAMILY_ALIASES[direct.candidates[0] || '']
    if (exactAliasTarget) {
      const fromFile = findInFile(p.models, [exactAliasTarget])
      if (fromFile) return fromFile.price
      return builtinEntry(exactAliasTarget)
    }
    return null
  }

  // 6) Bare Claude family alias or loose auto alias/prefix fallback in pricing.json.
  for (const candidate of direct.candidates) {
    const target = BUILTIN_FAMILY_ALIASES[candidate]
    if (target) {
      const fromFile = findInFile(p.models, [target])
      if (fromFile) return fromFile.price
      const builtin = builtinEntry(target)
      if (builtin) return builtin
    }
  }

  const autoAlias = findAliasInFile(p.models, modelId, direct.candidates, false)
  if (autoAlias) return autoAlias

  // Last-resort fallback for future versioned Claude models (e.g. `claude-opus-6`).
  const futureClaude = direct.candidates.find((c) => /^claude-(fable|opus|sonnet|haiku)-/.test(c))
  if (futureClaude) {
    const tier = /^claude-(fable|opus|sonnet|haiku)-/.exec(futureClaude)?.[1]
    if (tier && BUILTIN_FAMILY_ALIASES[tier]) return builtinEntry(BUILTIN_FAMILY_ALIASES[tier])
  }

  return null
}

/**
 * Resolve a model's price. Exact id first, then canonical normalization,
 * manual overrides, built-in official catalog, and alias/prefix fallback.
 * Returns null when nothing priceable is found.
 */
export function priceFor(
  modelId: string | undefined,
  file?: PricingFile,
  options?: ComputeCostOptions
): ModelPrice | null {
  return resolvePrice(modelId, file, options)
}

function isPriceable(p: ModelPrice): boolean {
  return p != null && p.input != null && p.output != null
}

function timeOfUseFactor(
  modelId: string | undefined,
  resolved: ModelPrice,
  options?: ComputeCostOptions
): number {
  if (options?.at === undefined || options?.fastMode || resolved.source === 'manual') return 1
  if (!modelId) return 1
  const direct = resolveModelCandidates(modelId, options.extraHints)
  if (direct.isLocal) return 1
  let canonical = canonicalModelIdFromCandidates(direct.candidates)
  if (!isDeepSeekPeakPricedModel(canonical) && options.allowSourceHints !== false) {
    const hints = sourceHintsFor(modelId, options.userDataHome)
    if (hints.length) {
      const expanded = resolveModelCandidates(modelId, [...(options.extraHints || []), ...hints])
      canonical = canonicalModelIdFromCandidates(expanded.candidates)
    }
  }
  if (!isDeepSeekPeakPricedModel(canonical)) return 1
  return isDeepSeekPeak(options.at) ? 1 : 0.5
}

/**
 * Cost in USD for one turn (Doc5 T1 §5.3). Cached-hit input is billed at the
 * cheaper cachedInput rate (falling back to input when unset for standard mode).
 * Fast mode needs an exact/canonical model and all rates required by the observed usage.
 */
export function computeCost(
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number },
  modelId: string | undefined,
  file?: PricingFile,
  options?: ComputeCostOptions
): number | null {
  const prices = file || loadPricing()
  const resolved = resolvePrice(modelId, prices, options)
  const price: ModelRates | undefined = options?.fastMode ? resolved?.fast : resolved ?? undefined
  if (!resolved || !price || price.input == null || price.output == null) return null
  if (options?.fastMode && usage.cachedInputTokens > 0 && price.cachedInput == null) return null
  const cachedRate = price.cachedInput ?? price.input
  const nonCached = Math.max(0, usage.inputTokens - usage.cachedInputTokens)
  const factor = timeOfUseFactor(modelId, resolved, options)
  const cost =
    ((nonCached / 1e6) * price.input +
      (usage.cachedInputTokens / 1e6) * cachedRate +
      (usage.outputTokens / 1e6) * price.output) *
    factor
  return Number.isFinite(cost) ? cost : null
}

interface RegistryHit extends ModelRates {
  fast?: ModelRates
  authoritative: boolean
}

function readRegistryRow(row: any, exact: boolean, authoritative: boolean): RegistryHit | null {
  if (!row || typeof row !== 'object') return null
  const toM = (v: any): number | null => (typeof v === 'number' && Number.isFinite(v) ? roundRate(v) : null)
  const input = toM(row.input_cost_per_token)
  const output = toM(row.output_cost_per_token)
  const cachedInput = toM(row.cache_read_input_token_cost)
  if (input == null || output == null) return null
  const fastInput = toM(row.input_cost_per_token_priority)
  const fastOutput = toM(row.output_cost_per_token_priority)
  const fast =
    exact && fastInput != null && fastOutput != null
      ? { input: fastInput, cachedInput: toM(row.cache_read_input_token_cost_priority), output: fastOutput }
      : undefined
  return { input, cachedInput, output, ...(fast ? { fast } : {}), authoritative }
}

interface RegistryIndex {
  exact: Map<string, { key: string; row: any }>
  officialBySlug: Map<string, { key: string; row: any; rank: number }>
  fallbackBySlug: Map<string, { key: string; row: any }>
  raw: Record<string, any>
}

function buildRegistryIndex(reg: Record<string, any>): RegistryIndex {
  const exact = new Map<string, { key: string; row: any }>()
  const officialBySlug = new Map<string, { key: string; row: any; rank: number }>()
  const fallbackBySlug = new Map<string, { key: string; row: any }>()

  for (const [key, row] of Object.entries(reg)) {
    if (!row || typeof row !== 'object') continue
    if (typeof row.input_cost_per_token !== 'number' || typeof row.output_cost_per_token !== 'number') continue
    const k = key.toLowerCase()
    if (!exact.has(k)) exact.set(k, { key, row })

    if (IGNORED_REGISTRY_RE.test(k)) continue

    let officialSlug: string | null = null
    let rank = 10
    if (!k.includes('/') && !OFFICIAL_DOT_PREFIXES.some((p) => k.startsWith(p))) {
      officialSlug = k
      rank = 0
    } else {
      for (const prefix of OFFICIAL_SLASH_PREFIXES) {
        if (k.startsWith(prefix)) {
          officialSlug = k.slice(prefix.length)
          rank = 1
          break
        }
      }
      if (!officialSlug) {
        for (const prefix of OFFICIAL_DOT_PREFIXES) {
          if (k.startsWith(prefix)) {
            officialSlug = k.slice(prefix.length)
            rank = 2
            break
          }
        }
      }
    }

    if (officialSlug) {
      const prev = officialBySlug.get(officialSlug)
      const hasFast = typeof row.input_cost_per_token_priority === 'number'
      const prevHasFast = typeof prev?.row?.input_cost_per_token_priority === 'number'
      if (!prev || rank < prev.rank || (rank === prev.rank && hasFast && !prevHasFast)) {
        officialBySlug.set(officialSlug, { key, row, rank })
      }
    } else {
      const slash = k.lastIndexOf('/')
      const slug = slash >= 0 ? k.slice(slash + 1) : k
      if (slug && (row.input_cost_per_token > 0 || row.output_cost_per_token > 0)) {
        const prev = fallbackBySlug.get(slug)
        if (!prev || key.length < prev.key.length) {
          fallbackBySlug.set(slug, { key, row })
        }
      }
    }
  }

  return { exact, officialBySlug, fallbackBySlug, raw: reg }
}

/** Match a model id + canonical candidates against the LiteLLM registry with authority ranking. */
function matchRegistry(
  index: RegistryIndex,
  modelId: string,
  candidates: string[],
  authoritativeOnly = false
): RegistryHit | null {
  const probes = [modelId.toLowerCase(), ...candidates]
  const seen = new Set<string>()
  const uniqueProbes = probes.filter((p) => (p && !seen.has(p) ? (seen.add(p), true) : false))

  // 1) Exact key or first-party official provider key.
  for (const probe of uniqueProbes) {
    const exact = index.exact.get(probe)
    if (exact && !IGNORED_REGISTRY_RE.test(exact.key)) {
      const hit = readRegistryRow(exact.row, true, true)
      if (hit) return hit
    }
    const official = index.officialBySlug.get(probe)
    if (official) {
      const hit = readRegistryRow(official.row, true, true)
      if (hit) return hit
    }
  }

  if (authoritativeOnly) return null

  // 2) Fallback third-party provider key (never used if built-in official catalog has the model).
  for (const probe of uniqueProbes) {
    const fallback = index.fallbackBySlug.get(probe)
    if (fallback) {
      const hit = readRegistryRow(fallback.row, false, false)
      if (hit) return hit
    }
  }

  // 3) Loose Claude family alias scan as last resort.
  for (const alias of ALIASES) {
    if (!uniqueProbes.some((p) => p.includes(alias))) continue
    let best: { key: string; row: any } | null = null
    for (const [key, row] of Object.entries(index.raw)) {
      const k = key.toLowerCase()
      if (IGNORED_REGISTRY_RE.test(k) || !k.includes(alias)) continue
      if (typeof row?.input_cost_per_token !== 'number' || typeof row?.output_cost_per_token !== 'number') continue
      if (!best || key.length < best.key.length) best = { key, row }
    }
    if (best) {
      const hit = readRegistryRow(best.row, false, false)
      if (hit) return hit
    }
  }
  return null
}

function resolveReconciledRates(
  id: string,
  label: string | undefined,
  registryIndex: RegistryIndex | null,
  alreadyPriced: boolean,
  refreshCatalog: boolean
): (ModelRates & { fast?: ModelRates }) | null {
  const sourceHints = sourceHintsFor(id)
  const extraHints = [...(label ? [label] : []), ...sourceHints]
  const { candidates, isLocal } = resolveModelCandidates(id, extraHints)
  if (isLocal) return null

  let builtin: BuiltinModelPrice | undefined
  for (const candidate of candidates) {
    if (Object.hasOwn(BUILTIN_MODEL_PRICES, candidate)) {
      builtin = BUILTIN_MODEL_PRICES[candidate]
      break
    }
  }
  if (!builtin && candidates.length) {
    const aliasTarget = BUILTIN_FAMILY_ALIASES[candidates[0]]
    if (aliasTarget) builtin = BUILTIN_MODEL_PRICES[aliasTarget]
  }

  if (alreadyPriced && !refreshCatalog) {
    // Existing up-to-date entries only need exact/authoritative Fast rate checks
    // (avoid scanning the whole registry for loose aliases on every startup).
    const authHit = registryIndex ? matchRegistry(registryIndex, id, candidates, true) : null
    if (authHit) {
      const fast = authHit.fast ?? builtin?.fast
      return {
        input: authHit.input,
        cachedInput: authHit.cachedInput ?? builtin?.cachedInput ?? null,
        output: authHit.output,
        ...(fast ? { fast } : {})
      }
    }
    return builtin ? { ...builtin, ...(builtin.fast ? { fast: { ...builtin.fast } } : {}) } : null
  }

  // Prefer authoritative first-party LiteLLM (so official price updates propagate),
  // then built-in official catalog (beating third-party LiteLLM resellers),
  // then third-party LiteLLM fallback for long-tail models.
  const authHit = registryIndex ? matchRegistry(registryIndex, id, candidates, true) : null
  if (authHit) {
    const fast = authHit.fast ?? builtin?.fast
    return {
      input: authHit.input,
      cachedInput: authHit.cachedInput ?? builtin?.cachedInput ?? null,
      output: authHit.output,
      ...(fast ? { fast } : {})
    }
  }
  if (builtin) {
    return {
      input: builtin.input,
      cachedInput: builtin.cachedInput,
      output: builtin.output,
      ...(builtin.fast ? { fast: { ...builtin.fast } } : {})
    }
  }
  if (registryIndex) {
    const fallbackHit = matchRegistry(registryIndex, id, candidates, false)
    if (fallbackHit) {
      return {
        input: fallbackHit.input,
        cachedInput: fallbackHit.cachedInput,
        output: fallbackHit.output,
        ...(fallbackHit.fast ? { fast: fallbackHit.fast } : {})
      }
    }
  }
  return null
}

/**
 * Reconcile pricing for a fresh set of detected models (Doc5 T1 §5.3):
 *  1. add any missing model to the file as an empty auto entry (so the user sees
 *     the full list to hand-fill);
 *  2. fill / refresh `source:"auto"` entries from authoritative LiteLLM +
 *     built-in official catalog + model matching rules — never touching
 *     `source:"manual"`.
 * Best-effort: any failure (offline, parse) falls back seamlessly to the
 * built-in official catalog.
 */
export async function reconcilePricing(models: ReconcileModelInput[]): Promise<PricingFile> {
  const file = loadPricing()
  const today = new Date().toISOString().slice(0, 10)
  let dirty = false
  const labels = new Map<string, string>()

  // 1) Ensure every detected model is at least listed.
  for (const item of models) {
    const id = typeof item === 'string' ? item : item?.id
    const label = typeof item === 'string' ? undefined : item?.label
    if (!id) continue
    if (label && label !== id) labels.set(id, label)
    if (!file.models[id]) {
      file.models[id] = { input: null, cachedInput: null, output: null, source: 'auto', updatedAt: today }
      dirty = true
    }
  }

  // 2) Fill / refresh auto entries from authoritative LiteLLM + built-in catalog.
  const registry = await loadLiteLLM().catch(() => null)
  const registryIndex = registry ? buildRegistryIndex(registry) : null
  const refreshCatalog = (file.catalogVersion ?? 0) < PRICING_CATALOG_VERSION

  for (const [id, entry] of Object.entries(file.models)) {
    if (entry.source === 'manual') continue // never override manual
    const alreadyPriced = isPriceable(entry)
    const hit = resolveReconciledRates(id, labels.get(id), registryIndex, alreadyPriced, refreshCatalog)
    if (!hit) continue

    const next: ModelPrice = { ...entry }
    if (!alreadyPriced || refreshCatalog) {
      const standardChanged = next.input !== hit.input || next.output !== hit.output
      next.input = hit.input
      next.output = hit.output
      if (hit.cachedInput != null) {
        next.cachedInput = hit.cachedInput
      } else if (standardChanged) {
        next.cachedInput = null
      }
      if (!alreadyPriced || standardChanged || next.cachedInput !== entry.cachedInput) {
        next.updatedAt = today
      }
    }
    if (hit.fast) {
      next.fast = hit.fast
    } else {
      delete next.fast
    }
    if (JSON.stringify(entry) !== JSON.stringify(next)) {
      file.models[id] = next
      dirty = true
    }
  }

  if (refreshCatalog) {
    file.catalogVersion = PRICING_CATALOG_VERSION
    dirty = true
  }

  if (dirty) savePricing(file)
  return file
}

/** Load the LiteLLM price registry with a local 24h cache + graceful offline. */
async function loadLiteLLM(): Promise<Record<string, any> | null> {
  try {
    if (existsSync(LITELLM_CACHE)) {
      const age = Date.now() - statSync(LITELLM_CACHE).mtimeMs
      if (age < LITELLM_TTL_MS) {
        return JSON.parse(readFileSync(LITELLM_CACHE, 'utf8'))
      }
    }
  } catch {
    /* stale/corrupt cache → refetch */
  }
  try {
    const res = await fetch(LITELLM_URL, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) throw new Error('http ' + res.status)
    const json = await res.json()
    ensureDir()
    try {
      writeFileSync(LITELLM_CACHE, JSON.stringify(json), 'utf8')
    } catch {
      /* ignore cache write */
    }
    return json as Record<string, any>
  } catch {
    // Offline: fall back to a stale cache if present.
    try {
      if (existsSync(LITELLM_CACHE)) return JSON.parse(readFileSync(LITELLM_CACHE, 'utf8'))
    } catch {
      /* ignore */
    }
    return null
  }
}
