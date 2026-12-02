import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'uniagent-pricing-matching-'))
const previousHome = process.env.HOME
const previousUserData = process.env.UNIAGENT_USER_DATA
const previousDshHome = process.env.DSH_HOME

process.env.HOME = root
process.env.UNIAGENT_USER_DATA = join(root, '.uniagent-public')
process.env.DSH_HOME = join(root, '.dsh')

const near = (actual: number | null | undefined, expected: number, label: string): void => {
  assert.ok(
    actual != null && Math.abs(actual - expected) < 1e-9,
    `${label}: expected ${expected}, got ${actual}`
  )
}

const sampleUsage = { inputTokens: 1_000_000, cachedInputTokens: 500_000, outputTokens: 100_000 }
const calc = (input: number, cachedInput: number, output: number): number =>
  0.5 * input + 0.5 * cachedInput + 0.1 * output

try {
  mkdirSync(join(root, '.uniagent-public', 'model-sources'), { recursive: true })
  writeFileSync(
    join(root, '.uniagent-public', 'model-sources', 'settings.json'),
    JSON.stringify({
      version: 1,
      revision: 'rev-1',
      sources: [
        {
          id: 'src-enterprise',
          name: 'Enterprise Gateway',
          preset: 'custom',
          enabled: true,
          revision: 1,
          endpoints: [],
          models: [
            {
              id: 'opaque-8238554de7f21d88af4f612a',
              label: 'GPT-6.1-Sol',
              routes: [{ endpointId: 'openai-responses', upstreamModel: 'gpt-6.1-sol:gpt-6.1-sol__dev' }]
            },
            {
              id: 'corp-62sol-alias',
              label: 'Ferry 6.2sol',
              routes: [{ endpointId: 'openai-responses', upstreamModel: 'ferry-gpt-6.2sol' }]
            },
            {
              id: 'opaque-ds-flash',
              label: 'Enterprise DeepSeek Flash',
              routes: [{ endpointId: 'openai-responses', upstreamModel: 'deepseek-v4.1-flash' }]
            }
          ]
        },
        {
          id: 'src-claude-gateway',
          name: 'Claude Gateway',
          preset: 'custom',
          enabled: true,
          revision: 1,
          endpoints: [],
          models: [
            {
              // Same opaque id as the enterprise source: the route provider must
              // decide which label and upstream model apply.
              id: 'opaque-8238554de7f21d88af4f612a',
              label: 'Claude Opus via Gateway',
              routes: [{ endpointId: 'anthropic-messages', upstreamModel: 'claude-opus-5-5' }]
            }
          ]
        }
      ],
      bindings: [],
      aliases: {},
      port: 0,
      receipts: []
    })
  )

  const pricing = await import('../src/main/pricing.ts')
  const { projectAntigravityTranscript } = await import('../src/main/antigravityHistoryWorker.ts')
  const { getNativeTokenUsage } = await import('../src/main/nativeTokenUsage.ts')

  const emptyFile = { version: 1, models: {} }

  // 1) Antigravity models (Gemini 4 family, orchestrators, Claude 5.5, GPT-OSS)
  const expectedStandard: Array<[string, number, number, number]> = [
    ['gemini-4-neon', 3, 0.15, 15],
    ['gemini-4-neon-xhigh', 3, 0.15, 15],
    ['gemini-pro-orchestrator-neon', 3, 0.15, 15],
    ['gemini-4-argon', 2, 0.1, 10],
    ['gemini-pro-orchestrator-argon', 2, 0.1, 10],
    ['gemini-pro-orchestrator-carbon', 2, 0.1, 10],
    ['gemini-4-hydrogen-tiered-high', 1.5, 0.075, 7.5],
    ['gemini-4-argon-high', 2, 0.1, 10],
    ['gemini-4-argon-low', 2, 0.1, 10],
    ['gemini-pro-orchestrator-g1-pro', 2, 0.1, 10],
    ['gemini-4-carbon', 2, 0.1, 10],
    ['nika-openai/google/gemini-4-carbon', 2, 0.1, 10],
    ['gemini-4-hydrogen', 1.5, 0.075, 7.5],
    ['gemini-4-hydrogen-high', 1.5, 0.075, 7.5],
    ['gemini-3.8-flash', 0.75, 0.075, 3.75],
    ['claude-opus-5-5-high', 4, 0.2, 20],
    ['claude-sonnet-5-5', 2, 0.1, 10],
    ['claude-haiku-5-5', 0.1, 0.01, 0.5],
    ['claude-fable-5-2', 8, 0.2, 40],
    ['claude-fable-5-1[1m]', 10, 0.25, 50],
    ['gpt-oss-120b-medium', 0.15, 0.075, 0.6],

    // 2) Codex / OpenAI latest models + Ferry & shorthand matching
    ['gpt-6.2-sol', 2, 0.1, 10],
    ['ferry-gpt-6.2sol', 2, 0.1, 10],
    ['gpt 6.2sol', 2, 0.1, 10],
    ['6.2sol', 2, 0.1, 10],
    ['6-2-sol', 2, 0.1, 10],
    ['ferry-gpt-6-2-sol-max', 2, 0.1, 10],
    ['gpt-6.2-astra', 8, 0.4, 40],
    ['6.2astra', 8, 0.4, 40],
    ['ferry-gpt-6-1-sol', 2, 0.1, 10],
    ['uniagent-model:third-party:ferry:ferry-gpt-6-1-sol-max', 2, 0.1, 10],
    ['claude-gpt-6-1-sol', 2, 0.1, 10],
    ['uniagent-model:third-party:ferry:claude-gpt-6-1-sol-max%5B1m%5D', 2, 0.1, 10],
    ['6.1terra', 1, 0.05, 5],
    ['ferry-gpt-6-astra', 10, 1, 50],
    ['6luna', 0.1, 0.01, 0.5],
    ['ferry-gpt-5-5-max', 5, 0.5, 30],
    ['ferry-gpt-5-4', 2.5, 0.25, 15],
    ['ai_agent_proxy_responses/gpt-5.3-codex-2026-02-24', 1.75, 0.175, 14],
    ['ai_agent_proxy_responses/gpt-5.1-codex-max-20251204', 1.25, 0.125, 10],

    // 3) DeepSeek, Grok, Kimi, GLM, MiMo, MiniMax, Qwen, Doubao Seed + wrappers
    ['DeepSeek-V4.1-Flash', 0.3, 0.006, 1.2],
    ['ferry-deepseek-v4-1-flash-max', 0.3, 0.006, 1.2],
    ['uniagent-model:third-party:ferry:ferry-deepseek-v4-1-flash-max', 0.3, 0.006, 1.2],
    ['claude-deepseek-v4-1-flash-max', 0.3, 0.006, 1.2],
    ['["uniagent-abc","deepseek-v4.1-flash-economy"]', 0.3, 0.006, 1.2],
    ['ferry-deepseek-v4-pro-max', 1.32, 0.044, 3.96],
    ['grok/grok-4.7@500k', 2, 0.5, 6],
    ['grok-4.7-build', 2, 0.5, 6],
    ['grok/grok-4.7-build-fast@500k', 4, 1, 12],
    ['kimi-code/k3-256k', 3, 0.3, 15],
    ['uniagent-model:third-party:kimi:k3', 3, 0.3, 15],
    ['kimi-code/k3.1-pro', 2, 0.2, 10],
    ['kimi-code/k3.1-pro-highspeed', 4, 0.2, 20],
    ['kimi-code/kimi-for-coding', 0.95, 0.19, 4],
    ['uniagent-abc/kimi-k2.8-preview', 1, 0.25, 4],
    ['zcode:["personal:uniagent-abc","GLM-5.3"]', 1.4, 0.26, 4.4],
    ['zcode:["personal:uniagent-abc","GLM-5.3-Flash"]', 0.15, 0.03, 0.5],
    ['zcode:["personal:uniagent-abc","glm-latest"]', 1.4, 0.26, 4.4],
    ['uniagent-model:third-party:mimo:mimo-v2.6-pro', 0.435, 0.0036, 0.87],
    ['uniagent-model:third-party:mimo:mimo-v2.6-flash', 0.14, 0.0028, 0.28],
    ['m:minimax:MiniMax-M3.1-Flash:v:thinking', 0.15, 0.015, 0.6],
    ['nika-anthropic/minimax/m3.1-flash-token-plan', 0.15, 0.015, 0.6],
    ['m:minimax:MiniMax-M3:v:', 0.3, 0.06, 1.2],
    ['nika-anthropic/minimax/MiniMax-M2.7-highspeed', 0.6, 0.06, 2.4],
    ['nika-openai/qwen/qwen4-max', 1.5, 0.075, 4.5],
    ['nika-anthropic/qwen/qwen3.8-max', 2, 0.25, 6],
    ['ferry-gemini-3-1-pro', 2, 0.2, 12],
    ['ferry-gemini-3-1-pro-max', 2, 0.2, 12],
    ['ferry-gemini-3-flash', 0.5, 0.05, 3],
    ['Seed-2.1-Pro-0915', 0.8625, 0.1725, 4.3125],
    ['ferry-doubao-seed-2-1-pro-max', 0.8625, 0.1725, 4.3125],
    ['claude-doubao-seed-2-1-pro', 0.8625, 0.1725, 4.3125],
    ['ferry-doubao-seed-2-1-turbo', 0.43125, 0.08625, 2.15625],
    ['ferry-doubao-seed-code-max', 0.4822, 0.09644, 2.411],

    // 4) UniAgent model-sources opaque ID resolution
    ['opaque-8238554de7f21d88af4f612a', 2, 0.1, 10],
    ['uniagent-model:third-party:src-enterprise:opaque-8238554de7f21d88af4f612a', 2, 0.1, 10],
    ['["uniagent-src-enterprise","corp-62sol-alias"]', 2, 0.1, 10]
  ]

  for (const [modelId, input, cachedInput, output] of expectedStandard) {
    near(
      pricing.computeCost(sampleUsage, modelId, emptyFile),
      calc(input, cachedInput, output),
      `standard cost for ${modelId}`
    )
    near(
      pricing.computeCost(sampleUsage, modelId, emptyFile, { exactModel: true }),
      calc(input, cachedInput, output),
      `exactModel cost for ${modelId}`
    )
  }

  // Time-of-use DeepSeek peak/off-peak pricing when `at` is supplied
  const dsPeak = Date.parse('2026-11-25T09:24:44Z') // 17:24 Beijing Wednesday (peak)
  const dsOffPeak = Date.parse('2026-11-25T11:42:01Z') // 19:42 Beijing Wednesday (off-peak)
  near(
    pricing.computeCost(sampleUsage, 'uniagent-model:third-party:ferry:ferry-deepseek-v4-1-flash-max', emptyFile, { at: dsPeak }),
    calc(0.3, 0.006, 1.2),
    'wrapped DeepSeek 4.1 flash peak rate'
  )
  near(
    pricing.computeCost(sampleUsage, 'uniagent-model:third-party:ferry:ferry-deepseek-v4-1-flash-max', emptyFile, { at: dsOffPeak }),
    calc(0.3, 0.006, 1.2) * 0.5,
    'wrapped DeepSeek 4.1 flash off-peak rate (50%)'
  )
  near(
    pricing.computeCost(sampleUsage, 'opaque-ds-flash', emptyFile, { at: dsOffPeak }),
    calc(0.3, 0.006, 1.2) * 0.5,
    'opaque DeepSeek model-source alias respects off-peak rate'
  )
  near(
    pricing.computeCost(sampleUsage, 'gpt-6.2-sol', emptyFile, { at: dsOffPeak }),
    calc(2, 0.1, 10),
    'non-DeepSeek models ignore DeepSeek off-peak schedule'
  )
  const manualDsPricing = {
    version: 1,
    models: {
      'deepseek-flash': { input: 1, cachedInput: 0.1, output: 4, source: 'manual' as const }
    }
  }
  near(
    pricing.computeCost(sampleUsage, 'uniagent-model:third-party:ferry:ferry-deepseek-v4-1-flash-max', manualDsPricing, { at: dsOffPeak }),
    calc(1, 0.1, 4),
    'manual DeepSeek price override is not halved during off-peak'
  )

  // Fast / Priority rates
  near(pricing.computeCost(sampleUsage, 'gpt-6.2-sol', emptyFile, { fastMode: true }), calc(4, 0.2, 20), 'gpt-6.2-sol fast')
  near(pricing.computeCost(sampleUsage, '6.2sol', emptyFile, { fastMode: true }), calc(4, 0.2, 20), '6.2sol fast')
  near(pricing.computeCost(sampleUsage, 'gpt-6.2-astra', emptyFile, { fastMode: true }), calc(16, 0.8, 80), 'gpt-6.2-astra fast')
  near(pricing.computeCost(sampleUsage, 'gemini-4-neon', emptyFile, { fastMode: true }), calc(5.4, 0.27, 27), 'gemini-4-neon fast')
  near(pricing.computeCost(sampleUsage, 'claude-opus-5-5', emptyFile, { fastMode: true }), calc(8, 0.4, 40), 'claude-opus-5-5 fast')
  near(pricing.computeCost(sampleUsage, 'claude-fable-5-2', emptyFile, { fastMode: true }), calc(16, 0.4, 80), 'claude-fable-5-2 fast')
  assert.equal(
    pricing.computeCost(sampleUsage, 'claude-sonnet-5-5', emptyFile, { fastMode: true }),
    null,
    'claude-sonnet-5-5 has no fast mode rate'
  )

  // Future model generalization via canonical rules against pricing.json
  const futurePricing = {
    version: 1,
    models: {
      'gpt-6.9-sol': { input: 3, cachedInput: 0.15, output: 15, source: 'auto' as const }
    }
  }
  near(pricing.computeCost(sampleUsage, 'ferry-gpt-6.9sol', futurePricing, { exactModel: true }), calc(3, 0.15, 15), 'future ferry-gpt-6.9sol')
  near(pricing.computeCost(sampleUsage, '6.9sol', futurePricing, { exactModel: true }), calc(3, 0.15, 15), 'future 6.9sol')

  // Negative & safety boundaries
  assert.equal(pricing.computeCost(sampleUsage, 'uniagent-model:local:bonsai:bonsai-2%3A27b-pq2', emptyFile), null, 'local weights stay unpriced')
  assert.equal(pricing.computeCost(sampleUsage, 'unknown-vendor-model', emptyFile), null)
  assert.equal(pricing.computeCost(sampleUsage, '5.5-pro', emptyFile, { exactModel: true }), null, 'bare 5.5-pro must not match Gemini')
  assert.equal(pricing.canonicalModelId('ferry-gpt-6.2sol'), 'gpt-6.2-sol')
  assert.equal(pricing.canonicalModelId('6.2sol'), 'gpt-6.2-sol')
  assert.equal(pricing.canonicalModelId('opaque-8238554de7f21d88af4f612a'), 'gpt-6.1-sol')

  // Manual override always wins over built-in & auto, and reconcilePricing refreshes stale reseller auto entries
  pricing.savePricing({
    version: 1,
    models: {
      'DeepSeek-V4.1-Flash': { input: 0.01, cachedInput: 0, output: 1.2, source: 'auto', updatedAt: '2026-10-15' },
      'ferry-gpt-6.2sol': { input: null, cachedInput: null, output: null, source: 'auto', updatedAt: '2026-11-18' },
      'gpt-6.2-sol': { input: 9, cachedInput: 0.9, output: 90, source: 'manual', updatedAt: '2026-11-18' }
    }
  })
  writeFileSync(
    join(root, '.uniagent-public', 'litellm_prices.json'),
    JSON.stringify({
      'coralbricks/deepseek-v4.1-flash': { input_cost_per_token: 0.01e-6, cache_read_input_token_cost: 0, output_cost_per_token: 1.2e-6 },
      'gpt-6.2-sol': {
        input_cost_per_token: 2e-6,
        cache_read_input_token_cost: 0.1e-6,
        output_cost_per_token: 10e-6,
        input_cost_per_token_priority: 4e-6,
        cache_read_input_token_cost_priority: 0.2e-6,
        output_cost_per_token_priority: 20e-6
      }
    })
  )
  const reconciled = await pricing.reconcilePricing([
    'DeepSeek-V4.1-Flash',
    'ferry-gpt-6.2sol',
    'gemini-4-neon',
    { id: 'custom-label-id', label: 'GPT-6.2-Astra' }
  ])
  assert.equal(reconciled.models['DeepSeek-V4.1-Flash'].input, 0.3, 'official DeepSeek price replaces stale reseller auto price')
  assert.equal(reconciled.models['DeepSeek-V4.1-Flash'].cachedInput, 0.006)
  assert.equal(reconciled.models['ferry-gpt-6.2sol'].input, 2, 'ferry-gpt-6.2sol reconciled via canonical gpt-6.2-sol')
  assert.equal(reconciled.models['gemini-4-neon'].input, 3, 'gemini-4-neon populated from built-in catalog when missing in LiteLLM')
  assert.equal(reconciled.models['custom-label-id'].input, 8, 'reconcilePricing uses label hint for opaque IDs')
  assert.equal(reconciled.models['gpt-6.2-sol'].input, 9, 'manual override is never overwritten')
  near(
    pricing.computeCost(sampleUsage, '6.2sol', reconciled),
    calc(9, 0.9, 90),
    'shorthand 6.2sol honors user manual override on canonical gpt-6.2-sol'
  )

  // Antigravity transcript replay includes computed cost
  const transcript = projectAntigravityTranscript(
    [
      { type: 'USER_INPUT', step_index: 0, created_at: '2026-11-19T01:00:00Z', content: '<USER_REQUEST>hi</USER_REQUEST>' },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-11-19T01:00:02Z',
        content: 'done',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 500_000,
        cache_read_tokens: 500_000,
        output_tokens: 100_000
      }
    ],
    'agy-cost-proof'
  )
  const agyUsage = transcript.events.find((e) => e.payload.kind === 'usage')?.payload.usage
  near(agyUsage?.cost, calc(3, 0.15, 15), 'Antigravity transcript replay cost for gemini-4-neon-xhigh')

  // Native token usage dynamically reprices already-cached finalized days & classifies families
  pricing.savePricing({ version: 1, models: {} })
  writeFileSync(
    join(root, '.uniagent-public', 'token-usage-cache.json'),
    JSON.stringify({
      version: 7,
      timeZone: 'Asia/Shanghai',
      sessions: {},
      days: {
        '2026-11-10': [
          {
            filePath: '/cached/ferry',
            agentId: 'codex',
            modelId: 'ferry-gpt-6-1-sol',
            projectPath: '/work/App',
            updatedAt: Date.parse('2026-11-10T02:00:00Z'),
            inputTokens: 1_000_000,
            outputTokens: 100_000,
            cachedInputTokens: 500_000,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            cost: null
          },
          {
            filePath: '/cached/short',
            agentId: 'codex',
            modelId: '6.2sol',
            projectPath: '/work/App',
            updatedAt: Date.parse('2026-11-10T03:00:00Z'),
            inputTokens: 1_000_000,
            outputTokens: 100_000,
            cachedInputTokens: 500_000,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            cost: null
          },
          {
            filePath: '/cached/opaque',
            agentId: 'codex',
            modelId: 'opaque-8238554de7f21d88af4f612a',
            projectPath: '/work/App',
            updatedAt: Date.parse('2026-11-10T04:00:00Z'),
            inputTokens: 1_000_000,
            outputTokens: 100_000,
            cachedInputTokens: 500_000,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            cost: null
          },
          {
            filePath: '/cached/claude-ds',
            agentId: 'claude',
            modelId: 'claude-deepseek-v4-1-flash-max',
            projectPath: '/work/App',
            updatedAt: Date.parse('2026-11-10T05:00:00Z'), // 13:00 Beijing Tuesday (off-peak lunch)
            inputTokens: 1_000_000,
            outputTokens: 100_000,
            cachedInputTokens: 500_000,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            cost: null
          },
          {
            filePath: '/cached/codex-ds-peak',
            agentId: 'codex',
            modelId: 'uniagent-model:third-party:ferry:ferry-deepseek-v4-1-flash-max',
            projectPath: '/work/App',
            updatedAt: Date.parse('2026-11-10T02:00:00Z'), // 10:00 Beijing Tuesday (peak)
            inputTokens: 1_000_000,
            outputTokens: 100_000,
            cachedInputTokens: 500_000,
            cacheWriteTokens: 0,
            reasoningTokens: 0,
            cost: null
          }
        ]
      },
      finalizedDays: ['2026-11-10'],
      historyStart: '2026-11-10',
      deepseekDecoder: 1,
      hourlyRevision: 1
    })
  )
  const profile = await getNativeTokenUsage({
    period: 'day',
    start: '2026-11-10',
    end: '2026-11-10',
    now: '2026-11-19T04:00:00Z',
    timeZone: 'Asia/Shanghai'
  })
  assert.ok(!('unavailable' in profile))
  const byModel = new Map(profile.modelBreakdown.map((row) => [row.model, row]))
  near(byModel.get('ferry-gpt-6-1-sol')?.cost, calc(2, 0.1, 10), 'cached ferry-gpt-6-1-sol repriced')
  assert.equal(byModel.get('ferry-gpt-6-1-sol')?.family, 'OpenAI')
  near(byModel.get('6.2sol')?.cost, calc(2, 0.1, 10), 'cached 6.2sol repriced')
  assert.equal(byModel.get('6.2sol')?.family, 'OpenAI')
  near(byModel.get('opaque-8238554de7f21d88af4f612a')?.cost, calc(2, 0.1, 10), 'cached opaque source model repriced')
  assert.equal(byModel.get('opaque-8238554de7f21d88af4f612a')?.family, 'OpenAI')
  near(byModel.get('claude-deepseek-v4-1-flash-max')?.cost, calc(0.3, 0.006, 1.2) * 0.5, 'cached claude-deepseek repriced with off-peak discount')
  assert.equal(byModel.get('claude-deepseek-v4-1-flash-max')?.family, 'DeepSeek')
  near(byModel.get('uniagent-model:third-party:ferry:ferry-deepseek-v4-1-flash-max')?.cost, calc(0.3, 0.006, 1.2), 'cached codex wrapped DeepSeek repriced at peak rate')
  assert.equal(byModel.get('uniagent-model:third-party:ferry:ferry-deepseek-v4-1-flash-max')?.family, 'DeepSeek')

  // 6) Harness routes and opaque model-source ids: the UI needs a readable
  // label, and a third-party route must still resolve to a priceable model.
  const { modelLabelFor, computeCost } = pricing
  assert.equal(modelLabelFor('["uniagent-src-enterprise","opaque-8238554de7f21d88af4f612a"]'), 'GPT-6.1-Sol', 'route resolves to the source model label')
  assert.equal(modelLabelFor('uniagent-model:third-party:src-enterprise:opaque-ds-flash'), 'Enterprise DeepSeek Flash', 'envelope resolves to the source model label')
  assert.equal(modelLabelFor('opaque-ds-flash'), 'Enterprise DeepSeek Flash', 'plain opaque source id resolves to its label')
  assert.equal(
    modelLabelFor('["uniagent-src-claude-gateway","opaque-8238554de7f21d88af4f612a"]'),
    'Claude Opus via Gateway',
    'two sources reusing one model id resolve their own label'
  )
  assert.equal(modelLabelFor('["unknown-provider","trae-unknown"]'), 'trae-unknown', 'unknown routes fall back to the unwrapped model id instead of raw JSON')
  assert.equal(modelLabelFor('gpt-6.2-sol'), undefined, 'plain readable ids keep using the id')
  assert.equal(modelLabelFor('uniagent-model:local:ollama:deepseek-flash'), undefined, 'local models carry no source label')
  assert.equal(modelLabelFor('uniagent-model:third-party:src-enterprise:opaque-ds-flash', { fallback: false }), 'Enterprise DeepSeek Flash')
  assert.equal(modelLabelFor('["uniagent-src-enterprise","missing-model"]', { fallback: false }), undefined, 'fallback:false never degrades a label to a raw id')

  // The same opaque id must price against the upstream route of its own source.
  const sameIdUsage = { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 }
  near(computeCost(sameIdUsage, '["uniagent-src-enterprise","opaque-8238554de7f21d88af4f612a"]', emptyFile), 2, 'enterprise source prices GPT-6.1-Sol')
  near(computeCost(sameIdUsage, '["uniagent-src-claude-gateway","opaque-8238554de7f21d88af4f612a"]', emptyFile), 4, 'claude gateway source prices Claude Opus')

  const { deepseekRouteCost } = await import('../src/main/deepseekUsageCost.ts')
  const routeOffPeak = Date.parse('2026-10-19T04:30:00.000Z')
  near(deepseekRouteCost({ uncachedInputTokens: 1_000_000, outputTokens: 0 }, '["deepseek-official","deepseek-flash"]', routeOffPeak), 0.15, 'official route keeps DeepSeek off-peak pricing')
  near(deepseekRouteCost({ uncachedInputTokens: 1_000_000, outputTokens: 0 }, '["uniagent-src-enterprise","opaque-ds-flash"]', routeOffPeak), 0.15, 'third-party route prices through source metadata')
  assert.equal(deepseekRouteCost({ uncachedInputTokens: 1_000_000, outputTokens: 0 }, '["uniagent-src-enterprise","missing-model"]', routeOffPeak), null, 'unknown routes stay unpriceable')
  // A manual price must win for a third-party route even when its upstream is a
  // known DeepSeek model that also has an official list price.
  const manualPricing = {
    version: 1 as const,
    models: { 'deepseek-v4.1-flash': { input: 4, cachedInput: 1, output: 8, source: 'manual' as const } }
  }
  near(
    deepseekRouteCost({ uncachedInputTokens: 1_000_000, outputTokens: 0 }, '["uniagent-src-enterprise","opaque-ds-flash"]', routeOffPeak, { pricing: manualPricing }),
    4,
    'manual rate overrides the official DeepSeek list price for a third-party route'
  )
  near(
    deepseekRouteCost({ uncachedInputTokens: 1_000_000, outputTokens: 0 }, '["uniagent-src-enterprise","opaque-ds-flash"]', routeOffPeak),
    0.15,
    'without a manual rate the catalog price applies'
  )

  console.log('model-pricing-matching: latest catalog, Antigravity/Codex/Claude/Ferry/UniAgent matching, authority ranking and cached repricing passed')
} finally {
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  if (previousUserData === undefined) delete process.env.UNIAGENT_USER_DATA
  else process.env.UNIAGENT_USER_DATA = previousUserData
  if (previousHome === undefined) delete process.env.HOME
  else process.env.HOME = previousHome
  rmSync(root, { recursive: true, force: true })
}
