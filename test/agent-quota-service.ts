import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentQuotaService } from '../src/main/agentQuotaService'
import type { AgentQuotaUpdate } from '../src/shared/agentQuota'
import type { CodexSourceQuota } from '../src/shared/codexSources'
import type { AgentDef, CodexRateLimits } from '../src/shared/types'

function makeAgent(id: string, adapter: AgentDef['adapter'] = id as AgentDef['adapter']): AgentDef {
  return {
    id,
    name: id,
    adapter,
    bin: `/fixture/bin/${id}`,
    installed: true,
    models: [],
    capabilities: { modelSelect: false, reasoningEffort: false, permissionModes: [{ id: 'ask', label: '询问' }] },
    lifecycle: { availability: 'available', auth: 'authenticated', health: 'healthy', updateStatus: 'current', checkedAt: 1 }
  }
}

function makeQuota(usedPercent: number, capturedAt: number, extra: Partial<CodexSourceQuota> = {}): CodexSourceQuota {
  return {
    status: 'ready',
    kind: 'windows',
    capturedAt,
    windows: [{ label: '5 小时限额', usedPercent }],
    ...extra
  }
}

function makeLimits(usedPercent: number, capturedAt: number, resetsAt = 1_900_000_000): CodexRateLimits {
  return {
    primary: { usedPercent, windowMinutes: 300, resetsAt },
    secondary: { usedPercent: usedPercent / 2, windowMinutes: 10080, resetsAt: resetsAt + 86_400 },
    planType: 'plus',
    capturedAt
  }
}

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const directory = await mkdtemp(join(tmpdir(), 'ua-agent-quota-'))
const cacheFile = join(directory, 'agent-quota-cache.json')
const corruptCacheFile = join(directory, 'corrupt-quota-cache.json')

try {
  const codex = makeAgent('codex')
  const traex = makeAgent('traex')
  const claude = makeAgent('claude')
  const antigravity = makeAgent('antigravity')
  const kimi = makeAgent('kimi')
  const deepseek = makeAgent('deepseek')
  const grok = makeAgent('grok')
  const qoder = makeAgent('qoder')
  const zcode = makeAgent('zcode')
  const nika = makeAgent('nika')
  const mcode = makeAgent('mcode')
  const generic = makeAgent('generic')
  const allAgents = [codex, traex, claude, antigravity, kimi, deepseek, grok, qoder, nika, mcode, generic]

  // 1. Restart persistence, instant cache read, corrupted fallback, and bounded warmUp concurrency
  let clock = 1_000_000
  let claudeLive: CodexRateLimits | null = null
  const stubGrok = { get: async () => null, close: async () => {} } as any
  const stubZCode = { get: async () => null } as any

  const service1 = new AgentQuotaService(stubGrok, stubZCode, {
    cacheFile,
    now: () => clock,
    persistDebounceMs: 10,
    queryOverride: async (agent) => {
      if (agent.id === 'deepseek') return { status: 'ready', kind: 'balance', capturedAt: clock, balances: [{ currency: 'CNY', total: '42.50' }] }
      const pct: Record<string, number> = { codex: 12, antigravity: 24, kimi: 36, qoder: 48 }
      return makeQuota(pct[agent.id] ?? 10, clock)
    },
    readClaudeLiveLimits: () => claudeLive,
    readCodexDiskLimits: async () => null
  })

  for (const agent of [codex, antigravity, kimi, deepseek, qoder]) {
    await service1.get(agent)
  }
  claudeLive = makeLimits(18, clock)
  service1.remember('claude', claudeLive, allAgents)
  await service1.close()

  await writeFile(corruptCacheFile, '{broken-json', 'utf8')
  const corruptService = new AgentQuotaService(stubGrok, stubZCode, {
    cacheFile: corruptCacheFile,
    readClaudeLiveLimits: () => null,
    readCodexDiskLimits: async () => null
  })
  assert.deepEqual(await corruptService.getCachedSnapshots(allAgents), [], 'corrupted cache file degrades gracefully')
  await corruptService.close()

  let service2Queries = 0
  let inFlight = 0
  let maxInFlight = 0
  const warmOrder: string[] = []
  const warmEvents: AgentQuotaUpdate[] = []
  const service2 = new AgentQuotaService(stubGrok, stubZCode, {
    cacheFile,
    now: () => clock,
    warmUpConcurrency: 2,
    warmUpFreshMs: 30_000,
    persistDebounceMs: 10,
    queryOverride: async (agent) => {
      service2Queries++
      warmOrder.push(agent.id)
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await wait(15)
      inFlight--
      return agent.id === 'deepseek'
        ? { status: 'ready', kind: 'balance', capturedAt: clock, balances: [{ currency: 'CNY', total: '40.00' }] }
        : makeQuota(55, clock)
    },
    readClaudeLiveLimits: () => null,
    readCodexDiskLimits: async () => null
  })
  service2.on('changed', update => warmEvents.push(update))

  const instant = await service2.getCachedSnapshots(allAgents)
  assert.equal(service2Queries, 0, 'getCachedSnapshots must not spawn queries')
  assert.deepEqual(
    instant.map(item => item.agentId).sort(),
    ['antigravity', 'claude', 'codex', 'deepseek', 'kimi', 'qoder'],
    'restart immediately exposes all persisted agent quotas'
  )

  const claudeFromDisk = await service2.get(claude)
  assert.equal(claudeFromDisk?.windows?.[0]?.usedPercent, 18, 'Claude quota persists across restart even when in-memory live limits start empty')

  clock += 5_000
  await service2.warmUp([codex, antigravity, kimi, deepseek, qoder, claude, nika, mcode, generic])
  assert.equal(service2Queries, 0, 'warmUp skips probes while disk cache is still within warmUpFreshMs')

  clock += 35_000
  await service2.warmUp([qoder, codex, claude, kimi, deepseek, antigravity, nika, mcode, generic])
  assert.equal(service2Queries, 5, 'warmUp refreshes only active-query quota agents, excluding claude and non-quota adapters')
  assert.ok(maxInFlight <= 2 && maxInFlight === 2, `warmUp must respect concurrency=2 (observed ${maxInFlight})`)
  assert.ok(warmOrder.indexOf('deepseek') < warmOrder.indexOf('qoder') && warmOrder.indexOf('kimi') < warmOrder.indexOf('qoder'),
    'warmUp prioritizes lightweight HTTP/warm adapters before heavy daemon adapters')
  assert.equal(warmEvents.filter(item => item.quota?.status === 'ready').length, 5)
  await service2.close()

  // 2. Cold-start remember() populates cache & emits immediately without prior get()
  let coldQueries = 0
  const coldEvents: AgentQuotaUpdate[] = []
  const coldService = new AgentQuotaService(stubGrok, stubZCode, {
    cacheFile: null,
    now: () => clock,
    queryOverride: async () => {
      coldQueries++
      return makeQuota(99, clock)
    },
    readCodexDiskLimits: async () => null,
    readClaudeLiveLimits: () => null
  })
  coldService.on('changed', update => coldEvents.push(update))
  coldService.remember('codex', makeLimits(25, clock), allAgents)
  coldService.remember('traex', makeLimits(35, clock), allAgents)
  assert.deepEqual(coldEvents.map(event => [event.agentId, event.quota?.windows?.[0]?.usedPercent]), [
    ['codex', 25],
    ['traex', 35]
  ])
  assert.equal((await coldService.get(codex))?.windows?.[0]?.usedPercent, 25)
  assert.equal((await coldService.get(traex))?.windows?.[0]?.usedPercent, 35)
  assert.equal(coldQueries, 0, 'cold-start remember must satisfy subsequent get without querying')
  await coldService.close()

  // 3. Conversation-driven refreshes, cooldown/debounce merging, mid-turn throttling, dirty popover refresh, expired reset, error retention, null cleanup & close safety
  let liveClock = 2_000_000
  const callsByAgent: Record<string, number> = {}
  const simulatedPercent: Record<string, number> = { kimi: 10, antigravity: 15, grok: 20, codex: 30 }
  const liveEvents: AgentQuotaUpdate[] = []
  const liveCacheFile = join(directory, 'live-quota-cache.json')
  let failAntigravity = false
  let returnNullGrok = false

  const grokForceCalls: Array<{ bin?: string; force: boolean }> = []
  const zcodeForceCalls: Array<{ providerId?: string; force: boolean }> = []
  const fakeGrok = {
    get: async (bin: string | undefined, force = false) => {
      grokForceCalls.push({ bin, force })
      if (returnNullGrok) return { status: 'unsupported' as const, capturedAt: liveClock, message: 'none' }
      return {
        status: 'ready' as const,
        capturedAt: liveClock,
        planType: 'SuperGrok',
        window: { label: '周限额', usedPercent: simulatedPercent.grok }
      }
    },
    close: async () => {}
  } as any
  const fakeZCode = {
    get: async (providerId: string | undefined, force = false) => {
      zcodeForceCalls.push({ providerId, force })
      return { ...makeQuota(simulatedPercent.zcode ?? 40, liveClock), providerId: providerId ?? 'glm-default' }
    }
  } as any

  const liveService = new AgentQuotaService(fakeGrok, fakeZCode, {
    cacheFile: liveCacheFile,
    now: () => liveClock,
    persistDebounceMs: 10,
    policyFor: (adapter) => ({
      idleCacheMs: 60_000,
      staleRetryMs: 15_000,
      postTurnDebounceMs: 25,
      postTurnCooldownMs: 120,
      midTurnRefreshMs: 80,
      popoverDirtyCooldownMs: 40,
      ...(adapter === 'qoder' ? { postTurnCooldownMs: 150 } : {})
    }),
    queryOverride: async (agent) => {
      callsByAgent[agent.id] = (callsByAgent[agent.id] ?? 0) + 1
      if (agent.id === 'antigravity' && failAntigravity) throw new Error('network_error')
      return makeQuota(simulatedPercent[agent.id] ?? 5, liveClock, {
        windows: [{ label: '5 小时限额', usedPercent: simulatedPercent[agent.id] ?? 5, resetsAt: liveClock + 500 }]
      })
    },
    readCodexDiskLimits: async () => null,
    readClaudeLiveLimits: () => null
  })
  liveService.on('changed', update => liveEvents.push(update))

  // 3a. Single notifyTurnCompleted refreshes after debounce
  simulatedPercent.kimi = 14
  liveService.notifyTurnCompleted(kimi)
  assert.equal(callsByAgent.kimi ?? 0, 0, 'notifyTurnCompleted debounces rather than querying synchronously')
  await wait(45)
  assert.equal(callsByAgent.kimi, 1)
  assert.equal(liveEvents.at(-1)?.agentId, 'kimi')
  assert.equal(liveEvents.at(-1)?.quota?.windows?.[0]?.usedPercent, 14)

  // 3b. Burst of 4 turn completions is throttled by cooldown and still captures the last value
  liveClock += 10
  for (const pct of [21, 22, 23, 28]) {
    simulatedPercent.kimi = pct
    liveService.notifyTurnCompleted(kimi)
    await wait(5)
  }
  await wait(40)
  assert.equal(callsByAgent.kimi, 1, 'burst completions wait out cooldown before re-querying')
  liveClock += 130
  await wait(110)
  assert.equal(callsByAgent.kimi, 2, 'trailing cooldown refresh captures latest turn consumption')
  assert.equal((await liveService.get(kimi))?.windows?.[0]?.usedPercent, 28)

  // 3c. Codex live push within 5s skips trailing subprocess refresh
  liveService.remember('codex', makeLimits(33, liveClock), allAgents)
  liveService.notifyTurnCompleted(codex)
  await wait(160)
  assert.equal(callsByAgent.codex ?? 0, 0, 'fresh live push suppresses redundant turn-completed subprocess query')

  // 3d. Long-turn notifyTurnActivity refreshes at most once per midTurnRefreshMs
  await liveService.get(antigravity)
  assert.equal(callsByAgent.antigravity, 1)
  liveClock += 30
  simulatedPercent.antigravity = 19
  liveService.notifyTurnActivity(antigravity)
  await wait(15)
  assert.equal(callsByAgent.antigravity, 1, 'mid-turn activity does not refresh before midTurnRefreshMs')
  liveClock += 60
  simulatedPercent.antigravity = 27
  liveService.notifyTurnActivity(antigravity)
  liveService.notifyTurnActivity(antigravity)
  await wait(15)
  assert.equal(callsByAgent.antigravity, 2, 'reaching midTurnRefreshMs triggers a single mid-turn refresh')
  assert.equal(liveEvents.at(-1)?.quota?.windows?.[0]?.usedPercent, 27)

  // 3e. Expired reset window invalidates cache without looping when backend keeps old resetsAt
  liveClock += 520
  simulatedPercent.antigravity = 0
  const afterReset = await liveService.get(antigravity, false)
  assert.equal(callsByAgent.antigravity, 3, 'expired resetsAt triggers fresh query')
  assert.equal(afterReset?.windows?.[0]?.usedPercent, 0)

  // 3f. Failed refresh retains previous valid snapshot with stale: true while disk retains clean snapshot
  liveClock += 70_000
  failAntigravity = true
  const staleSnap = await liveService.get(antigravity, true)
  assert.equal(staleSnap?.stale, true)
  assert.equal(staleSnap?.status, 'error')
  assert.equal(staleSnap?.windows?.[0]?.usedPercent, 0)
  await wait(30)
  const persisted = JSON.parse(await readFile(liveCacheFile, 'utf8'))
  const persistedAntigravity = persisted.entries.find((entry: any) => entry.agentId === 'antigravity')
  assert.equal(persistedAntigravity?.quota?.status, 'ready', 'persisted disk snapshot remains clean without transient error flags')
  assert.equal(persistedAntigravity?.quota?.stale, undefined)
  failAntigravity = false

  // 3g. Dirty-after-cooldown popover open cancels timer and refreshes immediately; force=true reaches Grok/ZCode; null clears cache
  const directService = new AgentQuotaService(fakeGrok, fakeZCode, {
    cacheFile: join(directory, 'direct-cache.json'),
    now: () => liveClock,
    persistDebounceMs: 10,
    policyFor: () => ({
      idleCacheMs: 60_000,
      staleRetryMs: 15_000,
      postTurnDebounceMs: 30,
      postTurnCooldownMs: 200,
      midTurnRefreshMs: 90,
      popoverDirtyCooldownMs: 40
    })
  })
  const directEvents: AgentQuotaUpdate[] = []
  directService.on('changed', update => directEvents.push(update))

  assert.equal((await directService.get(grok, false))?.windows?.[0]?.usedPercent, 20)
  assert.equal(grokForceCalls.at(-1)?.force, true, 'active refresh bypasses GrokQuotaService 5-minute internal cache')

  // Seed default zcode cache first, then refresh explicit providerId -> updates default cache too
  await directService.get(zcode, false)
  assert.equal(zcodeForceCalls.at(-1)?.force, true, 'active refresh bypasses ZCodeQuotaService 5-minute internal cache')
  simulatedPercent.zcode = 66
  await directService.get(zcode, true, 'glm-default')
  assert.equal((await directService.get(zcode, false))?.windows?.[0]?.usedPercent, 66, 'default zcode snapshot mirrors updated active provider')

  liveClock += 50
  simulatedPercent.grok = 44
  directService.notifyTurnCompleted(grok)
  const openedAfterDirty = await directService.get(grok, false)
  assert.equal(openedAfterDirty?.windows?.[0]?.usedPercent, 44, 'opening popover after popoverDirtyCooldownMs refreshes dirty cache immediately')

  // Null result clears cache & disk entry
  returnNullGrok = true
  const cleared = await directService.get(grok, true)
  assert.equal(cleared, null)
  assert.equal(directEvents.at(-1)?.agentId, 'grok')
  assert.equal(directEvents.at(-1)?.quota, null)
  assert.equal((await directService.getCachedSnapshots([grok])).length, 0)

  // close() cancels pending timers cleanly
  returnNullGrok = false
  const callsBeforeClose = grokForceCalls.length
  liveClock += 500
  directService.notifyTurnCompleted(grok)
  await directService.close()
  await wait(230)
  assert.equal(grokForceCalls.length, callsBeforeClose, 'close() cancels pending trailing refresh timers')

  await liveService.close()
  console.log('agent-quota-service: persistence, warmUp concurrency, cold remember, debounce/cooldown, dirty open, force bypass & cleanup passed')
} finally {
  await rm(directory, { recursive: true, force: true })
}
