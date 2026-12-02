/**
 * Built-in official model price catalog (USD per 1M tokens) and deterministic
 * model-identifier canonicalization rules.
 *
 * All built-in rates were verified against official provider pricing pages and
 * first-party LiteLLM entries on 2026-11-19. Fast / Priority rates are only
 * included where the provider officially publishes explicit priority rates.
 */

export interface ModelRates {
  /** $ / 1M input tokens (non-cached). null = unknown → unpriceable. */
  input: number | null
  /** $ / 1M cached-hit input tokens. */
  cachedInput: number | null
  /** $ / 1M output tokens. null → unpriceable. */
  output: number | null
}

export interface BuiltinModelPrice extends ModelRates {
  /** Explicit per-model Fast / Priority prices, when officially offered. */
  fast?: ModelRates
}

/**
 * Bump when built-in official rates or matching rules change so existing
 * `source: "auto"` rows in `pricing.json` are cleanly refreshed while
 * `source: "manual"` overrides remain untouched.
 */
export const PRICING_CATALOG_VERSION = 2
export const PRICING_CATALOG_UPDATED_AT = '2026-11-19'

/** Official canonical model prices (USD per 1M tokens). Keys are lowercase canonical IDs. */
export const BUILTIN_MODEL_PRICES: Record<string, BuiltinModelPrice> = {
  // ---- OpenAI / Codex ----
  'gpt-6.2-sol': { input: 2, cachedInput: 0.1, output: 10, fast: { input: 4, cachedInput: 0.2, output: 20 } },
  'gpt-6.2-astra': { input: 8, cachedInput: 0.4, output: 40, fast: { input: 16, cachedInput: 0.8, output: 80 } },
  'gpt-6.2-astra-law': { input: 8, cachedInput: 0.4, output: 40 },
  'gpt-6.1-sol': { input: 2, cachedInput: 0.1, output: 10, fast: { input: 4, cachedInput: 0.2, output: 20 } },
  'gpt-6.1-terra': { input: 1, cachedInput: 0.05, output: 5, fast: { input: 2, cachedInput: 0.1, output: 10 } },
  'gpt-6-sol': { input: 2, cachedInput: 0.2, output: 10, fast: { input: 4, cachedInput: 0.4, output: 20 } },
  'gpt-6-astra': { input: 10, cachedInput: 1, output: 50, fast: { input: 20, cachedInput: 2, output: 100 } },
  'gpt-6-astra-law': { input: 10, cachedInput: 1, output: 50 },
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01, output: 0.5, fast: { input: 0.2, cachedInput: 0.02, output: 1 } },
  'gpt-6-cyber': { input: 20, cachedInput: 2, output: 100 },
  'gpt-6-rosalind': { input: 15, cachedInput: 1.5, output: 75 },
  'gpt-5.6-sol': { input: 4, cachedInput: 0.4, output: 20, fast: { input: 8, cachedInput: 0.8, output: 40 } },
  'gpt-5.6': { input: 4, cachedInput: 0.4, output: 20, fast: { input: 8, cachedInput: 0.8, output: 40 } },
  'gpt-5.6-terra': { input: 2, cachedInput: 0.2, output: 12, fast: { input: 4, cachedInput: 0.4, output: 24 } },
  'gpt-5.6-luna': { input: 0.2, cachedInput: 0.02, output: 1.2, fast: { input: 0.4, cachedInput: 0.04, output: 2.4 } },
  'gpt-5.6-cyber': { input: 12.5, cachedInput: 1.25, output: 75 },
  'gpt-5.5': { input: 5, cachedInput: 0.5, output: 30, fast: { input: 12.5, cachedInput: 1.25, output: 75 } },
  'gpt-5.5-pro': { input: 30, cachedInput: null, output: 180 },
  'gpt-5.5-cyber': { input: 12.5, cachedInput: 1.25, output: 75 },
  'gpt-5.4': { input: 2.5, cachedInput: 0.25, output: 15, fast: { input: 5, cachedInput: 0.5, output: 30 } },
  'gpt-5.4-mini': { input: 0.75, cachedInput: 0.075, output: 4.5, fast: { input: 1.5, cachedInput: 0.15, output: 9 } },
  'gpt-5.4-nano': { input: 0.2, cachedInput: 0.02, output: 1.25 },
  'gpt-5.4-pro': { input: 30, cachedInput: null, output: 180 },
  'gpt-5.3-codex': { input: 1.75, cachedInput: 0.175, output: 14, fast: { input: 3.5, cachedInput: 0.35, output: 28 } },
  'gpt-5.2-codex': { input: 1.75, cachedInput: 0.175, output: 14 },
  'gpt-5.2': { input: 1.75, cachedInput: 0.175, output: 14, fast: { input: 3.5, cachedInput: 0.35, output: 28 } },
  'gpt-5.2-pro': { input: 21, cachedInput: null, output: 168 },
  'gpt-5.1-codex': { input: 1.25, cachedInput: 0.125, output: 10 },
  'gpt-5.1-codex-max': { input: 1.25, cachedInput: 0.125, output: 10 },
  'gpt-5.1-codex-mini': { input: 0.25, cachedInput: 0.025, output: 2 },
  'gpt-5.1': { input: 1.25, cachedInput: 0.125, output: 10, fast: { input: 2.5, cachedInput: 0.25, output: 20 } },
  'gpt-5': { input: 1.25, cachedInput: 0.125, output: 10, fast: { input: 2.5, cachedInput: 0.25, output: 20 } },
  'gpt-5-codex': { input: 1.25, cachedInput: 0.125, output: 10 },
  'gpt-5-mini': { input: 0.25, cachedInput: 0.025, output: 2, fast: { input: 0.45, cachedInput: 0.045, output: 3.6 } },
  'gpt-5-nano': { input: 0.05, cachedInput: 0.005, output: 0.4 },
  o3: { input: 2, cachedInput: 0.5, output: 8, fast: { input: 3.5, cachedInput: 0.875, output: 14 } },
  'o3-pro': { input: 20, cachedInput: null, output: 80 },
  'o4-mini': { input: 1.1, cachedInput: 0.275, output: 4.4, fast: { input: 2, cachedInput: 0.5, output: 8 } },
  'gpt-4.1': { input: 2, cachedInput: 0.5, output: 8, fast: { input: 3.5, cachedInput: 0.875, output: 14 } },
  'gpt-4.1-mini': { input: 0.4, cachedInput: 0.1, output: 1.6, fast: { input: 0.7, cachedInput: 0.175, output: 2.8 } },
  'gpt-4.1-nano': { input: 0.1, cachedInput: 0.025, output: 0.4, fast: { input: 0.2, cachedInput: 0.05, output: 0.8 } },
  'gpt-4o': { input: 2.5, cachedInput: 1.25, output: 10, fast: { input: 4.25, cachedInput: 2.125, output: 17 } },
  'gpt-4o-mini': { input: 0.15, cachedInput: 0.075, output: 0.6, fast: { input: 0.25, cachedInput: 0.125, output: 1 } },
  'gpt-oss-120b': { input: 0.15, cachedInput: 0.075, output: 0.6 },
  'gpt-oss-20b': { input: 0.075, cachedInput: 0.0375, output: 0.3 },

  // ---- Anthropic / Claude ----
  'claude-fable-5-2': { input: 8, cachedInput: 0.2, output: 40, fast: { input: 16, cachedInput: 0.4, output: 80 } },
  'claude-fable-5-1': { input: 10, cachedInput: 0.25, output: 50 },
  'claude-fable-5': { input: 10, cachedInput: 1, output: 50 },
  'claude-opus-5-5': { input: 4, cachedInput: 0.2, output: 20, fast: { input: 8, cachedInput: 0.4, output: 40 } },
  'claude-opus-5': { input: 5, cachedInput: 0.5, output: 25, fast: { input: 10, cachedInput: 1, output: 50 } },
  'claude-sonnet-5-5': { input: 2, cachedInput: 0.1, output: 10 },
  'claude-sonnet-5': { input: 2, cachedInput: 0.2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, cachedInput: 0.01, output: 0.5 },
  'claude-opus-4-8': { input: 5, cachedInput: 0.5, output: 25 },
  'claude-opus-4-7': { input: 5, cachedInput: 0.5, output: 25 },
  'claude-opus-4-6': { input: 5, cachedInput: 0.5, output: 25 },
  'claude-opus-4-5': { input: 5, cachedInput: 0.5, output: 25 },
  'claude-opus-4-1': { input: 15, cachedInput: 1.5, output: 75 },
  'claude-opus-4': { input: 15, cachedInput: 1.5, output: 75 },
  'claude-sonnet-4-6': { input: 3, cachedInput: 0.3, output: 15 },
  'claude-sonnet-4-5': { input: 3, cachedInput: 0.3, output: 15 },
  'claude-sonnet-4': { input: 3, cachedInput: 0.3, output: 15 },
  'claude-haiku-4-5': { input: 1, cachedInput: 0.1, output: 5 },

  // ---- Google / Gemini / Antigravity ----
  'gemini-4-neon': { input: 3, cachedInput: 0.15, output: 15, fast: { input: 5.4, cachedInput: 0.27, output: 27 } },
  // Introductory Gemini 4 Argon & Carbon list rates through Nov 2026 (live first-party LiteLLM updates automatically after Dec 1).
  'gemini-4-argon': { input: 2, cachedInput: 0.1, output: 10, fast: { input: 3.6, cachedInput: 0.18, output: 18 } },
  'gemini-4-carbon': { input: 2, cachedInput: 0.1, output: 10, fast: { input: 3.6, cachedInput: 0.18, output: 18 } },
  'gemini-4-hydrogen': { input: 1.5, cachedInput: 0.075, output: 7.5, fast: { input: 2.7, cachedInput: 0.135, output: 13.5 } },
  'gemini-3.8-flash': { input: 0.75, cachedInput: 0.075, output: 3.75, fast: { input: 1.35, cachedInput: 0.135, output: 6.75 } },
  'gemini-3.8-flash-cyber': { input: 1.5, cachedInput: 0.15, output: 7.5, fast: { input: 2.7, cachedInput: 0.27, output: 13.5 } },
  'gemini-3.7-flash': { input: 0.75, cachedInput: 0.075, output: 3.75, fast: { input: 1.35, cachedInput: 0.135, output: 6.75 } },
  'gemini-3.6-flash': { input: 0.75, cachedInput: 0.075, output: 3.75, fast: { input: 1.35, cachedInput: 0.135, output: 6.75 } },
  'gemini-3.5-flash': { input: 1.5, cachedInput: 0.15, output: 9, fast: { input: 2.7, cachedInput: 0.27, output: 16.2 } },
  'gemini-3.5-flash-lite': { input: 0.3, cachedInput: 0.03, output: 2.5, fast: { input: 0.54, cachedInput: 0.054, output: 4.5 } },
  'gemini-3.1-pro-preview': { input: 2, cachedInput: 0.2, output: 12, fast: { input: 3.6, cachedInput: 0.36, output: 21.6 } },
  'gemini-3.1-flash-lite': { input: 0.25, cachedInput: 0.025, output: 1.5, fast: { input: 0.45, cachedInput: 0.045, output: 2.7 } },
  'gemini-3-flash-preview': { input: 0.5, cachedInput: 0.05, output: 3, fast: { input: 0.9, cachedInput: 0.09, output: 5.4 } },
  'gemini-2.5-pro': { input: 1.25, cachedInput: 0.125, output: 10, fast: { input: 2.25, cachedInput: 0.225, output: 18 } },
  'gemini-2.5-flash': { input: 0.3, cachedInput: 0.03, output: 2.5, fast: { input: 0.54, cachedInput: 0.054, output: 4.5 } },
  'gemini-2.5-flash-lite': { input: 0.1, cachedInput: 0.01, output: 0.4, fast: { input: 0.18, cachedInput: 0.018, output: 0.72 } },

  // ---- DeepSeek (peak list rates; DeepSeek Harness uses peak/off-peak via deepseekPricing.ts) ----
  'deepseek-flash': { input: 0.3, cachedInput: 0.006, output: 1.2 },
  'deepseek-v4-pro': { input: 1.32, cachedInput: 0.044, output: 3.96 },
  'deepseek-chat': { input: 0.28, cachedInput: 0.028, output: 0.42 },
  'deepseek-reasoner': { input: 0.28, cachedInput: 0.028, output: 0.42 },

  // ---- xAI / Grok ----
  'grok-4.7': { input: 2, cachedInput: 0.5, output: 6 },
  'grok-4.7-build-fast': { input: 4, cachedInput: 1, output: 12 },
  'grok-4.6': { input: 2, cachedInput: 0.5, output: 6 },
  'grok-4.5': { input: 2, cachedInput: 0.3, output: 6 },
  'grok-4.3': { input: 1.25, cachedInput: 0.2, output: 2.5 },
  'grok-4.20-reasoning': { input: 1.25, cachedInput: 0.2, output: 2.5 },
  'grok-4.20-non-reasoning': { input: 1.25, cachedInput: 0.2, output: 2.5 },
  'grok-build-0.1': { input: 1, cachedInput: 0.2, output: 2 },
  'grok-code-fast-1': { input: 1, cachedInput: 0.2, output: 2 },

  // ---- Moonshot / Kimi ----
  'kimi-k3.1-pro': { input: 2, cachedInput: 0.2, output: 10 },
  'kimi-k3.1-pro-highspeed': { input: 4, cachedInput: 0.2, output: 20 },
  'kimi-k3': { input: 3, cachedInput: 0.3, output: 15 },
  'kimi-k2.8-preview': { input: 1, cachedInput: 0.25, output: 4 },
  'kimi-k2.7-code': { input: 0.95, cachedInput: 0.19, output: 4 },
  'kimi-k2.7-code-highspeed': { input: 1.9, cachedInput: 0.38, output: 8 },
  'kimi-k2.6': { input: 0.95, cachedInput: 0.16, output: 4 },
  'kimi-k2.5': { input: 0.6, cachedInput: 0.1, output: 3 },
  'kimi-k2-thinking': { input: 0.6, cachedInput: 0.1, output: 2.5 },
  'kimi-k2': { input: 0.6, cachedInput: 0.15, output: 2.5 },

  // ---- Zhipu / GLM ----
  'glm-5.3': { input: 1.4, cachedInput: 0.26, output: 4.4 },
  'glm-5.3-flash': { input: 0.15, cachedInput: 0.03, output: 0.5 },
  'glm-5.2': { input: 1.4, cachedInput: 0.26, output: 4.4 },
  'glm-5.1': { input: 1.4, cachedInput: 0.26, output: 4.4 },
  'glm-5-turbo': { input: 1.2, cachedInput: 0.24, output: 4 },
  'glm-5-code': { input: 1.2, cachedInput: 0.3, output: 5 },
  'glm-5': { input: 1, cachedInput: 0.2, output: 3.2 },
  'glm-4.7': { input: 0.6, cachedInput: 0.11, output: 2.2 },
  'glm-4.7-flash': { input: 0.07, cachedInput: 0.01, output: 0.4 },
  'glm-4.6': { input: 0.6, cachedInput: 0.11, output: 2.2 },
  'glm-4.5': { input: 0.6, cachedInput: null, output: 2.2 },
  'glm-4.5-air': { input: 0.2, cachedInput: null, output: 1.1 },

  // ---- Xiaomi MiMo ----
  'mimo-v2.6-pro': { input: 0.435, cachedInput: 0.0036, output: 0.87 },
  'mimo-v2.6-pro-ultraspeed': { input: 4.35, cachedInput: 0.036, output: 8.7 },
  'mimo-v2.6-flash': { input: 0.14, cachedInput: 0.0028, output: 0.28 },
  'mimo-v2.5-pro': { input: 0.435, cachedInput: 0.0036, output: 0.87 },
  'mimo-v2.5': { input: 0.14, cachedInput: 0.0028, output: 0.28 },
  'mimo-v2-pro': { input: 1.1, cachedInput: 0.22, output: 3.3 },
  'mimo-v2-omni': { input: 0.44, cachedInput: 0.088, output: 2.2 },
  'mimo-v2-flash': { input: 0.11, cachedInput: 0.024, output: 0.33 },

  // ---- MiniMax ----
  'minimax-m3.1-flash': { input: 0.15, cachedInput: 0.015, output: 0.6 },
  'minimax-m3': { input: 0.3, cachedInput: 0.06, output: 1.2 },
  'minimax-m2.7-highspeed': { input: 0.6, cachedInput: 0.06, output: 2.4 },
  'minimax-m2.7': { input: 0.3, cachedInput: 0.06, output: 1.2 },
  'minimax-m2.5': { input: 0.3, cachedInput: 0.03, output: 1.2 },
  'minimax-m2.5-lightning': { input: 0.3, cachedInput: 0.03, output: 2.4 },
  'minimax-m2.1': { input: 0.3, cachedInput: 0.03, output: 1.2 },
  'minimax-m2.1-lightning': { input: 0.3, cachedInput: 0.03, output: 2.4 },
  'minimax-m2': { input: 0.3, cachedInput: 0.03, output: 1.2 },

  // ---- Alibaba Qwen ----
  'qwen4-max': { input: 1.5, cachedInput: 0.075, output: 4.5 },
  'qwen3.8-max': { input: 2, cachedInput: 0.25, output: 6 },
  'qwen3.8-flash': { input: 0.15, cachedInput: 0.016, output: 0.47 },
  'qwen3.5-397b-a17b': { input: 0.6, cachedInput: 0.12, output: 3.6 },
  'qwen3.5-122b-a10b': { input: 0.4, cachedInput: null, output: 3.2 },
  'qwen3.5-35b-a3b': { input: 0.25, cachedInput: null, output: 2 },
  'qwen3.5-27b': { input: 0.3, cachedInput: null, output: 2.4 },

  // ---- ByteDance Doubao / Seed ----
  'doubao-seed-2.1-pro': { input: 0.8625, cachedInput: 0.1725, output: 4.3125 },
  'doubao-seed-2.1-turbo': { input: 0.43125, cachedInput: 0.08625, output: 2.15625 },
  'doubao-seed-2.1-lite': { input: 0.115, cachedInput: 0.023, output: 0.388125 },
  'doubao-seed-2.0-pro': { input: 0.4822, cachedInput: 0.09644, output: 2.411 },
  'doubao-seed-2.0-mini': { input: 0.030136, cachedInput: 0.006027, output: 0.30136 },
  'doubao-seed-code': { input: 0.4822, cachedInput: 0.09644, output: 2.411 }
}

/** Bare family aliases (e.g., Claude Code's `opus` / `sonnet` / `haiku` / `fable`). */
export const BUILTIN_FAMILY_ALIASES: Record<string, string> = {
  fable: 'claude-fable-5-2',
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5'
}

export interface UnwrappedModelId {
  inner: string
  isLocal: boolean
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/**
 * Unwrap UniAgent / agent envelope formats into the underlying model slug:
 * - `uniagent-model:<kind>:<sourceId>:<encodedModel>`
 * - `zcode:["<provider>","<model>"]`
 * - `["<provider>","<model>"]`
 * - `m:<provider>:<encodedModel>:<kind>[:<variant>]`
 */
export function unwrapModelEnvelope(raw: string): UnwrappedModelId {
  let value = raw.trim()
  let isLocal = false
  for (let depth = 0; depth < 4; depth++) {
    if (value.startsWith('uniagent-model:')) {
      const rest = value.slice('uniagent-model:'.length)
      const first = rest.indexOf(':')
      const second = first >= 0 ? rest.indexOf(':', first + 1) : -1
      if (first > 0 && second > first) {
        const kind = rest.slice(0, first)
        if (kind === 'local') isLocal = true
        value = safeDecode(rest.slice(second + 1)).trim()
        continue
      }
    }
    if (value.startsWith('zcode:')) {
      value = value.slice('zcode:'.length).trim()
      continue
    }
    if (value.startsWith('[')) {
      try {
        const parsed = JSON.parse(value)
        if (Array.isArray(parsed)) {
          const last = [...parsed].reverse().find((item) => typeof item === 'string' && item.trim())
          if (typeof last === 'string') {
            value = last.trim()
            continue
          }
        }
      } catch {
        /* keep literal string */
      }
    }
    if (value.startsWith('m:')) {
      const parts = value.split(':')
      if (parts.length >= 4 && parts[2]) {
        value = safeDecode(parts[2]).trim()
        continue
      }
    }
    break
  }
  return { inner: value, isLocal }
}

const NON_CLAUDE_AFTER_CLAUDE_RE =
  /^(?:gpt|deepseek|gemini|doubao|seed|qwen|glm|kimi|k[23](?:[.-]|$)|mimo|minimax|grok|openrouter|\d+(?:[.-]\d+)?[-.]?(?:sol|astra|terra|luna|cyber|rosalind))/

const TRAILING_MODIFIER_RES = [
  /-\d{4}-\d{2}-\d{2}$/,
  /-\d{8}$/,
  /-\d{6}$/,
  /-\d{4}$/,
  /-(?:off|none|minimal|low|medium|high|xhigh|ultra|thinking)$/,
  /-(?:max|auto|preview|latest|token-plan|economy|build|customtools)$/
]

function stripRouteDecorations(raw: string): string {
  let value = raw.trim()
  const slash = value.lastIndexOf('/')
  if (slash >= 0) value = value.slice(slash + 1)
  value = value
    .replace(/\[[0-9]+[km]\]$/i, '')
    .replace(/@[0-9]+[km]$/i, '')
    .replace(/-v\d+:\d+$/i, '')
    .replace(/__(?:dev|max|prod|preview)$/i, '')
    .trim()
    .toLowerCase()
  value = value.replace(
    /^(?:(?:us-gov|us|eu|au|jp|apac|in|global)\.)?(?:anthropic|openai|google|moonshotai|zai|xai|minimax)\./,
    ''
  )
  value = value.replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '')
  for (let i = 0; i < 3; i++) {
    if (value.startsWith('ferry-')) {
      value = value.slice('ferry-'.length)
      continue
    }
    if (value.startsWith('claude-') && NON_CLAUDE_AFTER_CLAUDE_RE.test(value.slice('claude-'.length))) {
      value = value.slice('claude-'.length)
      continue
    }
    if (value.startsWith('coding-xiaomi-')) {
      value = value.slice('coding-xiaomi-'.length)
      continue
    }
    if (value.startsWith('coding-') && /^(?:kimi|mimo|glm|deepseek|doubao|seed|qwen|minimax)/.test(value.slice('coding-'.length))) {
      value = value.slice('coding-'.length)
      continue
    }
    break
  }
  return value
}

/**
 * Normalize a single stripped model slug into canonical provider naming.
 * Works generically for future version numbers too (e.g. `6.3sol` -> `gpt-6.3-sol`).
 */
export function canonicalizeSlug(slug: string): string {
  const s = slug.trim().toLowerCase().replace(/^(gemini-4-(?:neon|argon|carbon|hydrogen))-tiered(?:-[a-z]+)?$/, '$1')
  if (!s) return ''

  // ---- OpenAI GPT tiers (sol / astra / terra / luna / cyber / rosalind) ----
  const gptTier = /^(?:gpt[-.]?)?(\d+)(?:[-.](\d+))?[-.]?(sol|astra(?:-law)?|terra|luna|cyber|rosalind)$/.exec(s)
  if (gptTier) {
    const [, major, minor, tier] = gptTier
    const version = minor && minor !== '0' ? `${major}.${minor}` : major
    return `gpt-${version}-${tier}`
  }

  // ---- OpenAI GPT Codex variants ----
  const gptCodex = /^(?:gpt[-.]?)?(\d+)(?:[-.](\d+))?[-.]?(codex(?:-(?:max|mini|spark))?)$/.exec(s)
  if (gptCodex) {
    const [, major, minor, variant] = gptCodex
    const version = minor && minor !== '0' ? `${major}.${minor}` : major
    return `gpt-${version}-${variant}`
  }

  // ---- OpenAI GPT numeric versions (gpt-5-5 -> gpt-5.5, gpt-5-4-mini -> gpt-5.4-mini) ----
  const gptNumeric = /^gpt[-.]?(\d+)(?:[-.](\d+))?(?:-(mini|nano|pro))?$/.exec(s)
  if (gptNumeric) {
    const [, major, minor, variant] = gptNumeric
    const version = minor ? `${major}.${minor}` : major
    return `gpt-${version}${variant ? '-' + variant : ''}`
  }

  // ---- OpenAI GPT-OSS ----
  const gptOss = /^gpt[-.]?oss[-.]?(\d+b)$/.exec(s)
  if (gptOss) return `gpt-oss-${gptOss[1]}`

  // ---- Anthropic Claude (both `opus-5.5` and `5.5-opus` orderings) ----
  const claudeTierFirst = /^(?:claude[-.]?)?(opus|sonnet|haiku|fable)[-.]?(\d+)(?:[-.](\d+))?$/.exec(s)
  if (claudeTierFirst) {
    const [, tier, major, minor] = claudeTierFirst
    return `claude-${tier}-${major}${minor ? '-' + minor : ''}`
  }
  const claudeVerFirst = /^(?:claude[-.]?)?(\d+)(?:[-.](\d+))?[-.]?(opus|sonnet|haiku|fable)$/.exec(s)
  if (claudeVerFirst) {
    const [, major, minor, tier] = claudeVerFirst
    return `claude-${tier}-${major}${minor ? '-' + minor : ''}`
  }

  // ---- Google Gemini 4 & Antigravity orchestrators / codenames ----
  if (/^(?:gemini[-.]?)?(?:pro[-.]?orchestrator[-.]?)?(?:4(?:\.0)?[-.]?)?neon$/.test(s)) return 'gemini-4-neon'
  if (/^(?:gemini[-.]?)?(?:pro[-.]?orchestrator[-.]?(?:g1[-.]?pro|argon)|g1[-.]?pro|(?:4(?:\.0)?[-.]?)?argon)$/.test(s)) {
    return 'gemini-4-argon'
  }
  if (/^(?:gemini[-.]?)?(?:pro[-.]?orchestrator[-.]?)?(?:4(?:\.0)?[-.]?)?carbon$/.test(s)) return 'gemini-4-carbon'
  if (/^(?:gemini[-.]?)?(?:4(?:\.0)?[-.]?)?hydrogen$/.test(s)) return 'gemini-4-hydrogen'

  // ---- Google Gemini numeric generations ----
  const geminiNum =
    /^gemini[-.]?(\d+)(?:[-.](\d+))?[-.]?(pro|flash(?:-lite|-cyber)?)(?:-(preview))?$/.exec(s) ||
    /^(2[-.]5|3(?:[-.][15678])?)[-.]?(flash(?:-lite|-cyber)?)(?:-(preview))?$/.exec(s)
  if (geminiNum) {
    if (s.startsWith('gemini')) {
      const [, major, minor, tier, preview] = geminiNum
      const version = minor && minor !== '0' ? `${major}.${minor}` : major
      if (version === '3.1' && tier === 'pro') return 'gemini-3.1-pro-preview'
      if (version === '3' && tier === 'flash') return 'gemini-3-flash-preview'
      if (version === '3.1' && tier === 'flash-lite') return 'gemini-3.1-flash-lite'
      return `gemini-${version}-${tier}${preview && !['3.1', '3'].includes(version) ? '-preview' : ''}`
    }
    const [, rawVer, tier] = geminiNum
    const version = rawVer.replace(/-/g, '.')
    if (version === '3' && tier === 'flash') return 'gemini-3-flash-preview'
    if (version === '3.1' && tier === 'flash-lite') return 'gemini-3.1-flash-lite'
    return `gemini-${version}-${tier}`
  }

  // ---- DeepSeek ----
  if (/^deepseek[-.]?(?:v?4(?:[-.]1)?[-.]?)?flash(?:-(?:economy|vision-exp))?$/.test(s)) return 'deepseek-flash'
  if (/^deepseek[-.]?v?4(?:\.0)?[-.]?pro$/.test(s)) return 'deepseek-v4-pro'

  // ---- Moonshot / Kimi ----
  if (/^(?:kimi[-.]?)?k3[-.]1[-.]?pro[-.]?highspeed$/.test(s)) return 'kimi-k3.1-pro-highspeed'
  if (/^(?:kimi[-.]?)?k3[-.]1[-.]?pro$/.test(s)) return 'kimi-k3.1-pro'
  if (/^(?:kimi[-.]?)?k3(?:-(?:256k?|128k?|1m))?$/.test(s)) return 'kimi-k3'
  if (/^(?:kimi[-.]?for[-.]?coding|(?:kimi[-.]?)?k2[-.]7[-.]?code)[-.]?highspeed$/.test(s)) {
    return 'kimi-k2.7-code-highspeed'
  }
  if (/^(?:kimi[-.]?for[-.]?coding|(?:kimi[-.]?)?k2[-.]7[-.]?code)$/.test(s)) return 'kimi-k2.7-code'
  if (/^(?:kimi[-.]?)?k2[-.]8(?:-preview)?$/.test(s)) return 'kimi-k2.8-preview'
  if (/^(?:kimi[-.]?)?k2[-.]6$/.test(s)) return 'kimi-k2.6'
  if (/^(?:kimi[-.]?)?k2[-.]5(?:-gpt)?$/.test(s)) return 'kimi-k2.5'
  if (/^(?:kimi[-.]?)?k2[-.]?thinking$/.test(s)) return 'kimi-k2-thinking'
  if (/^(?:kimi[-.]?)?k2(?:-gpt)?$/.test(s)) return 'kimi-k2'

  // ---- Zhipu / GLM ----
  if (s === 'glm-latest') return 'glm-5.3'
  const glm = /^glm[-.]?(\d+)(?:[-.](\d+))?(?:-(flash|turbo|code|air))?$/.exec(s)
  if (glm) {
    const [, major, minor, variant] = glm
    return `glm-${major}${minor ? '.' + minor : ''}${variant ? '-' + variant : ''}`
  }

  // ---- Xiaomi MiMo ----
  const mimo = /^mimo[-.]?v?(\d+)(?:[-.](\d+))?(?:-(pro-ultraspeed|pro|flash|omni))?$/.exec(s)
  if (mimo) {
    const [, major, minor, variant] = mimo
    return `mimo-v${major}${minor ? '.' + minor : ''}${variant ? '-' + variant : ''}`
  }

  // ---- MiniMax ----
  const minimaxFull = /^minimax[-.]?m?(\d+)(?:[-.](\d+))?(?:-(flash|highspeed|lightning))?$/.exec(s)
  if (minimaxFull) {
    const [, major, minor, variant] = minimaxFull
    return `minimax-m${major}${minor ? '.' + minor : ''}${variant ? '-' + variant : ''}`
  }
  const minimaxShort = /^m(\d+)[-.](\d+)[-.](flash|highspeed|lightning)$/.exec(s)
  if (minimaxShort) {
    const [, major, minor, variant] = minimaxShort
    return `minimax-m${major}.${minor}-${variant}`
  }

  // ---- xAI Grok ----
  if (/^grok[-.]?4[-.]7[-.]?(?:build[-.]?)?fast$/.test(s)) return 'grok-4.7-build-fast'
  const grokVer = /^grok[-.]?(\d+)(?:[-.](\d+))?(?:-build)?$/.exec(s)
  if (grokVer) {
    const [, major, minor] = grokVer
    return `grok-${major}${minor ? '.' + minor : ''}`
  }
  const grok420 = /^grok[-.]?4[-.]20[-.]?(reasoning|non-reasoning)$/.exec(s)
  if (grok420) return `grok-4.20-${grok420[1]}`

  // ---- Alibaba Qwen ----
  if (/^qwen[-.]?4(?:\.0)?[-.]?max$/.test(s)) return 'qwen4-max'
  if (/^(?:qwen[-.]?3[-.]8[-.]?max|qmodel[-.]?38max)$/.test(s)) return 'qwen3.8-max'
  if (/^qwen[-.]?3[-.]8[-.]?flash$/.test(s)) return 'qwen3.8-flash'
  const qwen35 = /^qwen[-.]?3[-.]5[-.]?(397b-a17b|122b-a10b|35b-a3b|27b)$/.exec(s)
  if (qwen35) return `qwen3.5-${qwen35[1]}`

  // ---- ByteDance Doubao / Seed ----
  const doubaoSeed = /^(?:doubao[-.]?)?seed[-.]?(\d+)[-.](\d+)[-.]?(pro|turbo|lite|mini)$/.exec(s)
  if (doubaoSeed) {
    const [, major, minor, tier] = doubaoSeed
    return `doubao-seed-${major}.${minor}-${tier}`
  }
  if (/^(?:doubao[-.]?)?seed[-.]?code$/.test(s)) return 'doubao-seed-code'

  return s
}

/**
 * Expand one raw model string (plus optional extra hints such as model-source
 * labels/upstream routes) into ordered lowercase canonical lookup candidates,
 * most specific first.
 */
export function resolveModelCandidates(rawModelId: string, extraHints: string[] = []): {
  candidates: string[]
  isLocal: boolean
} {
  const unwrapped = unwrapModelEnvelope(rawModelId)
  if (!unwrapped.inner) return { candidates: [], isLocal: unwrapped.isLocal }
  if (unwrapped.isLocal) return { candidates: [unwrapped.inner.toLowerCase()], isLocal: true }

  const out: string[] = []
  const seen = new Set<string>()
  const push = (value: string): void => {
    const v = value.trim().toLowerCase()
    if (v && !seen.has(v)) {
      seen.add(v)
      out.push(v)
    }
  }

  const expandOne = (input: string): void => {
    const { inner, isLocal } = unwrapModelEnvelope(input)
    if (!inner || isLocal) return
    const stripped = stripRouteDecorations(inner)
    if (!stripped) return

    // Always try unstripped canonical + stripped forms before peeling trailing
    // modifiers so models like `qwen4-max` or `gpt-5.1-codex-max` match whole.
    const peelQueue: string[] = [stripped]
    let current = stripped
    for (let step = 0; step < 4; step++) {
      let next = current
      for (const re of TRAILING_MODIFIER_RES) {
        if (re.test(next)) {
          next = next.replace(re, '')
          break
        }
      }
      if (!next || next === current) break
      peelQueue.push(next)
      current = next
    }

    for (const item of peelQueue) {
      const canonical = canonicalizeSlug(item)
      if (canonical && canonical !== item) push(canonical)
      push(item)
    }
  }

  // Push direct canonicalizations from rawModelId first, then any metadata hints.
  expandOne(unwrapped.inner)
  for (const hint of extraHints) {
    if (!hint) continue
    // Model-source upstream routes may be `configName:modelName` (e.g. `gpt-6.1-sol:gpt-6.1-sol__dev`).
    for (const part of hint.split(':')) {
      if (part.trim()) expandOne(part)
    }
  }

  return { candidates: out, isLocal: false }
}

/**
 * Return the preferred canonical lowercase model ID for pricing / family display,
 * preferring known built-in canonical keys when available.
 */
export function canonicalModelIdFromCandidates(candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    if (Object.hasOwn(BUILTIN_MODEL_PRICES, candidate)) return candidate
  }
  for (const candidate of candidates) {
    const alias = BUILTIN_FAMILY_ALIASES[candidate]
    if (alias) return alias
  }
  return candidates[0]
}
