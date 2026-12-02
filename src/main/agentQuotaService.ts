import { EventEmitter } from 'node:events'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { qoderOperation } from './qoderSdk'
import type { AgentDef, CodexRateLimits } from '../shared/types'
import type { CodexSourceQuota } from '../shared/codexSources'
import { accountQuota, hasQuotaData, supportsAgentQuota, type AgentQuotaSnapshot, type AgentQuotaUpdate } from '../shared/agentQuota'
import { getCodexRateLimits, queryAppServerRateLimits, refreshCodexRateLimits } from './codexRateLimits'
import { getClaudeRateLimits } from './claudeRateLimits'
import { getDeepSeekQuota } from './deepseekService'
import { queryStepCodeQuota } from './stepcode/quota'
import type { GrokQuotaService } from './grokQuota'
import type { ZCodeQuotaService } from './zcode/quota'
import { KimiQuotaService } from './kimiQuota'
import { getAntigravityQuota } from './antigravityQuota'
import { resolveUserDataHome } from './userData'

export interface AgentQuotaPolicy {
  idleCacheMs: number
  staleRetryMs: number
  postTurnDebounceMs: number
  postTurnCooldownMs: number
  midTurnRefreshMs: number
  popoverDirtyCooldownMs: number
}

export interface AgentQuotaServiceOptions {
  cacheFile?: string | null
  observations?: Pick<import('./planQuotaObservations').PlanQuotaObservations, 'record'>
  now?: () => number
  warmUpConcurrency?: number
  warmUpFreshMs?: number
  persistDebounceMs?: number
  policyFor?: (adapter: AgentDef['adapter']) => Partial<AgentQuotaPolicy>
  queryOverride?: (agent: AgentDef, force: boolean, providerId?: string) => Promise<CodexSourceQuota | null>
  readCodexDiskLimits?: () => Promise<CodexRateLimits | null>
  readClaudeLiveLimits?: () => CodexRateLimits | null
}

interface CacheEntry {
  adapter: AgentDef['adapter']
  agentId: string
  bin: string
  providerId?: string
  checkedAt: number
  fromDisk: boolean
  quota: CodexSourceQuota | null
}

interface PersistedQuotaFile {
  schemaVersion: 1
  entries: Array<{
    key: string
    adapter: AgentDef['adapter']
    agentId: string
    bin: string
    providerId?: string
    checkedAt: number
    quota: CodexSourceQuota
  }>
}

const DEFAULT_LIGHT_POLICY: AgentQuotaPolicy = {
  idleCacheMs: 2 * 60_000,
  staleRetryMs: 30_000,
  postTurnDebounceMs: 1_500,
  postTurnCooldownMs: 15_000,
  midTurnRefreshMs: 45_000,
  popoverDirtyCooldownMs: 5_000
}

const DEFAULT_CLI_POLICY: AgentQuotaPolicy = {
  idleCacheMs: 3 * 60_000,
  staleRetryMs: 30_000,
  postTurnDebounceMs: 2_500,
  postTurnCooldownMs: 30_000,
  midTurnRefreshMs: 90_000,
  popoverDirtyCooldownMs: 8_000
}

const DEFAULT_HEAVY_POLICY: AgentQuotaPolicy = {
  idleCacheMs: 3 * 60_000,
  staleRetryMs: 45_000,
  postTurnDebounceMs: 3_000,
  postTurnCooldownMs: 45_000,
  midTurnRefreshMs: 120_000,
  popoverDirtyCooldownMs: 10_000
}

const WARM_UP_TIER: Partial<Record<AgentDef['adapter'], number>> = {
  deepseek: 0,
  zcode: 0,
  kimi: 0,
  codex: 1,
  traex: 1,
  antigravity: 1,
  grok: 1,
  qoder: 2
}

const LIVE_PUSH_SKIP_TURN_MS = 5_000
const DEFAULT_WARM_UP_CONCURRENCY = 2
const DEFAULT_WARM_UP_FRESH_MS = 30_000
const DEFAULT_PERSIST_DEBOUNCE_MS = 300

function basePolicyFor(adapter: AgentDef['adapter']): AgentQuotaPolicy {
  if (adapter === 'deepseek' || adapter === 'zcode' || adapter === 'kimi') return DEFAULT_LIGHT_POLICY
  if (adapter === 'qoder') return DEFAULT_HEAVY_POLICY
  return DEFAULT_CLI_POLICY
}

function hasExpiredResetWindow(quota: CodexSourceQuota | null | undefined, now: number, checkedAt: number): boolean {
  if (quota?.kind !== 'windows' || !Array.isArray(quota.windows)) return false
  return quota.windows.some(win =>
    typeof win.resetsAt === 'number' && Number.isFinite(win.resetsAt) && win.resetsAt <= now && checkedAt < win.resetsAt
  )
}

function cleanForPersistence(quota: CodexSourceQuota | null | undefined): CodexSourceQuota | null {
  if (!hasQuotaData(quota) || !quota) return null
  const { stale: _stale, message: _message, ...rest } = quota
  return { ...rest, status: 'ready' }
}

/** Dispatch from the available Agent list, keeping failed queries separate from real zero quota. */
export class AgentQuotaService extends EventEmitter {
  private readonly kimi = new KimiQuotaService()
  private readonly cache = new Map<string, CacheEntry>()
  private readonly flights = new Map<string, Promise<CodexSourceQuota | null>>()
  private readonly dirtyAt = new Map<string, number>()
  private readonly lastQueryStartedAt = new Map<string, number>()
  private readonly lastLivePushAt = new Map<string, number>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly cacheFile: string | null
  private readonly now: () => number
  private readonly warmUpConcurrency: number
  private readonly warmUpFreshMs: number
  private readonly persistDebounceMs: number
  private readonly policyOverride?: (adapter: AgentDef['adapter']) => Partial<AgentQuotaPolicy>
  private readonly queryOverride?: (agent: AgentDef, force: boolean, providerId?: string) => Promise<CodexSourceQuota | null>
  private readonly readCodexDiskLimits: () => Promise<CodexRateLimits | null>
  private readonly readClaudeLiveLimits: () => CodexRateLimits | null
  private loaded = false
  private loadPromise?: Promise<void>
  private persistTimer?: ReturnType<typeof setTimeout>
  private persistDirty = false
  private persistChain: Promise<void> = Promise.resolve()
  private closed = false
  private readonly antigravityClosing = new AbortController()

  constructor(
    private readonly grok: GrokQuotaService,
    private readonly zcode: ZCodeQuotaService,
    private readonly options: AgentQuotaServiceOptions = {}
  ) {
    super()
    this.cacheFile = options.cacheFile === undefined ? join(resolveUserDataHome(), 'agent-quota-cache.json') : options.cacheFile
    this.now = options.now ?? (() => Date.now())
    this.warmUpConcurrency = Math.max(1, options.warmUpConcurrency ?? DEFAULT_WARM_UP_CONCURRENCY)
    this.warmUpFreshMs = options.warmUpFreshMs ?? DEFAULT_WARM_UP_FRESH_MS
    this.persistDebounceMs = options.persistDebounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS
    this.policyOverride = options.policyFor
    this.queryOverride = options.queryOverride
    this.readCodexDiskLimits = options.readCodexDiskLimits ?? getCodexRateLimits
    this.readClaudeLiveLimits = options.readClaudeLiveLimits ?? getClaudeRateLimits
    if (this.cacheFile === null) this.loaded = true
  }

  private policy(adapter: AgentDef['adapter']): AgentQuotaPolicy {
    const base = basePolicyFor(adapter)
    const extra = this.policyOverride?.(adapter)
    return extra ? { ...base, ...extra } : base
  }

  private cacheKey(agent: Pick<AgentDef, 'adapter' | 'bin'>, providerId?: string): string {
    return JSON.stringify([agent.adapter, agent.bin, agent.adapter === 'zcode' ? providerId : undefined])
  }

  private emitChange(agentId: string, providerId: string | undefined, quota: CodexSourceQuota | null): void {
    const payload: AgentQuotaUpdate = {
      agentId,
      ...(providerId !== undefined ? { providerId } : {}),
      quota: quota ? { ...quota, agentId } : null
    }
    this.emit('changed', payload)
  }

  private ensureLoaded(): Promise<void> {
    if (this.loaded) return Promise.resolve()
    if (!this.loadPromise) {
      this.loadPromise = this.loadFromDisk().finally(() => {
        this.loaded = true
        this.loadPromise = undefined
      })
    }
    return this.loadPromise
  }

  private async loadFromDisk(): Promise<void> {
    if (!this.cacheFile) return
    let raw: unknown
    try {
      raw = JSON.parse(await readFile(this.cacheFile, 'utf8'))
    } catch {
      return
    }
    if (!raw || typeof raw !== 'object' || (raw as PersistedQuotaFile).schemaVersion !== 1) return
    const entries = (raw as PersistedQuotaFile).entries
    if (!Array.isArray(entries)) return
    for (const item of entries) {
      if (!item || typeof item !== 'object') continue
      if (typeof item.key !== 'string' || typeof item.agentId !== 'string' || typeof item.adapter !== 'string' || typeof item.bin !== 'string') continue
      if (!supportsAgentQuota(item.adapter)) continue
      if (typeof item.checkedAt !== 'number' || !Number.isFinite(item.checkedAt)) continue
      const clean = cleanForPersistence(item.quota)
      if (!clean) continue
      const existing = this.cache.get(item.key)
      // Preserve live in-memory updates that arrived before disk hydration completed.
      if (existing && (!existing.fromDisk || (existing.quota?.capturedAt ?? 0) >= (clean.capturedAt ?? 0))) continue
      this.cache.set(item.key, {
        adapter: item.adapter,
        agentId: item.agentId,
        bin: item.bin,
        ...(typeof item.providerId === 'string' && item.providerId ? { providerId: item.providerId } : {}),
        checkedAt: item.checkedAt,
        fromDisk: true,
        quota: clean
      })
    }
  }

  private schedulePersist(): void {
    if (!this.cacheFile || this.closed) return
    this.persistDirty = true
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined
      void this.flushPersist()
    }, this.persistDebounceMs)
    this.persistTimer.unref?.()
  }

  private flushPersist(): Promise<void> {
    if (!this.cacheFile || !this.persistDirty) return this.persistChain
    const cacheFile = this.cacheFile
    this.persistChain = this.persistChain.then(async () => {
      await this.ensureLoaded()
      if (!this.persistDirty) return
      this.persistDirty = false
      const snapshot: PersistedQuotaFile = {
        schemaVersion: 1,
        entries: []
      }
      for (const [key, entry] of this.cache) {
        const clean = cleanForPersistence(entry.quota)
        if (!clean) continue
        snapshot.entries.push({
          key,
          adapter: entry.adapter,
          agentId: entry.agentId,
          bin: entry.bin,
          ...(entry.providerId !== undefined ? { providerId: entry.providerId } : {}),
          checkedAt: entry.quota?.stale ? 0 : entry.checkedAt,
          quota: clean
        })
      }
      await mkdir(dirname(cacheFile), { recursive: true })
      const tempFile = `${cacheFile}.tmp.${process.pid}`
      await writeFile(tempFile, JSON.stringify(snapshot), { mode: 0o600 })
      await rename(tempFile, cacheFile)
    }).catch(() => {})
    return this.persistChain
  }

  async getCachedSnapshots(agents: AgentDef[], zcodeProviderId?: string): Promise<AgentQuotaSnapshot[]> {
    await this.ensureLoaded()
    const claudeLive = accountQuota(this.readClaudeLiveLimits())
    if (claudeLive) {
      for (const agent of agents) {
        if (agent.adapter !== 'claude') continue
        const key = this.cacheKey(agent)
        const existing = this.cache.get(key)
        if (!existing?.quota || (claudeLive.capturedAt ?? 0) > (existing.quota.capturedAt ?? 0)) {
          this.cache.set(key, { adapter: agent.adapter, agentId: agent.id, bin: agent.bin, checkedAt: claudeLive.capturedAt ?? this.now(), fromDisk: false, quota: claudeLive })
          this.schedulePersist()
        }
      }
    }
    const codexAgents = agents.filter(agent => agent.adapter === 'codex')
    if (codexAgents.length) {
      const codexDisk = accountQuota(await this.readCodexDiskLimits().catch(() => null))
      if (codexDisk) {
        for (const agent of codexAgents) {
          const key = this.cacheKey(agent)
          const existing = this.cache.get(key)
          if (!existing?.quota || (codexDisk.capturedAt ?? 0) > (existing.quota.capturedAt ?? 0)) {
            this.cache.set(key, { adapter: agent.adapter, agentId: agent.id, bin: agent.bin, checkedAt: codexDisk.capturedAt ?? this.now(), fromDisk: true, quota: codexDisk })
            this.schedulePersist()
          }
        }
      }
    }
    const results: AgentQuotaSnapshot[] = []
    for (const agent of agents) {
      if (!supportsAgentQuota(agent.adapter)) continue
      const providerId = agent.adapter === 'zcode' ? zcodeProviderId : undefined
      let entry = this.cache.get(this.cacheKey(agent, providerId))
      if (!entry && agent.adapter === 'zcode' && providerId) {
        const fallback = this.cache.get(this.cacheKey(agent, undefined))
        if ((fallback?.quota as { providerId?: string } | null)?.providerId === providerId) entry = fallback
      }
      if (entry && hasQuotaData(entry.quota)) results.push({ ...entry.quota!, agentId: agent.id })
    }
    return results
  }

  async warmUp(agents: AgentDef[], zcodeProviderId?: string): Promise<void> {
    if (this.closed) return
    await this.ensureLoaded()
    const targets = agents
      .filter(agent => supportsAgentQuota(agent.adapter) && agent.adapter !== 'claude')
      .sort((a, b) => (WARM_UP_TIER[a.adapter] ?? 1) - (WARM_UP_TIER[b.adapter] ?? 1))
    let index = 0
    await Promise.all(Array.from({ length: Math.min(this.warmUpConcurrency, targets.length) }, async () => {
      while (!this.closed && index < targets.length) {
        const agent = targets[index++]
        const providerId = agent.adapter === 'zcode' ? zcodeProviderId : undefined
        const key = this.cacheKey(agent, providerId)
        const entry = this.cache.get(key)
        const now = this.now()
        if (entry && now - entry.checkedAt < this.warmUpFreshMs && !hasExpiredResetWindow(entry.quota, now, entry.checkedAt)) continue
        await this.get(agent, false, providerId).catch(() => null)
      }
    }))
  }

  async get(agent: AgentDef, force = false, providerId?: string): Promise<AgentQuotaSnapshot | null> {
    if (this.closed || !supportsAgentQuota(agent.adapter)) return null
    await this.ensureLoaded()
    const effectiveProviderId = agent.adapter === 'zcode' ? providerId : undefined
    const key = this.cacheKey(agent, effectiveProviderId)

    if (agent.adapter === 'claude') {
      const existing = this.cache.get(key)
      const live = accountQuota(this.readClaudeLiveLimits())
      if (live && (!existing?.quota || (live.capturedAt ?? 0) >= (existing.quota.capturedAt ?? 0))) {
        const changed = JSON.stringify(existing?.quota ?? null) !== JSON.stringify(live)
        this.cache.set(key, { adapter: agent.adapter, agentId: agent.id, bin: agent.bin, checkedAt: this.now(), fromDisk: false, quota: live })
        if (changed) {
          this.options.observations?.record('claude', live)
          this.schedulePersist()
          this.emitChange(agent.id, undefined, live)
        }
        return { ...live, agentId: agent.id }
      }
      return existing && hasQuotaData(existing.quota) ? { ...existing.quota!, agentId: agent.id } : null
    }

    const existingFlight = this.flights.get(key)
    if (existingFlight) {
      const quota = await existingFlight
      return quota && { ...quota, agentId: agent.id }
    }

    if (!force) {
      const entry = this.cache.get(key)
      if (entry) {
        const now = this.now()
        const policy = this.policy(agent.adapter)
        const expired = hasExpiredResetWindow(entry.quota, now, entry.checkedAt)
        const dirty = this.dirtyAt.get(key) ?? 0
        const lastStarted = this.lastQueryStartedAt.get(key) ?? 0
        const needsDirtyRefresh = dirty > lastStarted && now - lastStarted >= policy.popoverDirtyCooldownMs
        const ttl = entry.quota?.stale ? policy.staleRetryMs : policy.idleCacheMs
        const freshEnough = entry.fromDisk
          ? now - entry.checkedAt < this.warmUpFreshMs
          : now - entry.checkedAt < ttl
        if (!expired && !needsDirtyRefresh && freshEnough) {
          return entry.quota && { ...entry.quota, agentId: agent.id }
        }
      }
    }

    const quota = await this.refreshKey(agent, key, effectiveProviderId, force)
    return quota && { ...quota, agentId: agent.id }
  }

  private refreshKey(agent: AgentDef, key: string, providerId: string | undefined, force: boolean): Promise<CodexSourceQuota | null> {
    const existingFlight = this.flights.get(key)
    if (existingFlight) return existingFlight

    const pendingTimer = this.timers.get(key)
    if (pendingTimer) {
      clearTimeout(pendingTimer)
      this.timers.delete(key)
    }

    const startedAt = this.now()
    this.lastQueryStartedAt.set(key, startedAt)

    const flight = (async () => {
      let quota: CodexSourceQuota | null
      let failed = false
      try {
        quota = this.queryOverride
          ? await this.queryOverride(agent, force, providerId)
          : await this.query(agent, true, providerId)
        if (quota?.status === 'error') throw new Error('quota_query_failed')
        if (!hasQuotaData(quota)) quota = null
      } catch {
        failed = true
        const cachedPrevious = cleanForPersistence(this.cache.get(key)?.quota)
        const previous = cachedPrevious ?? (agent.adapter === 'codex' ? accountQuota(await this.readCodexDiskLimits().catch(() => null)) : null)
        quota = hasQuotaData(previous) ? { ...previous!, stale: true, status: 'error', message: '额度刷新失败，显示上次结果' } : null
      }
      const current = this.cache.get(key)?.quota
      if (current && quota && (current.capturedAt ?? 0) > (quota.capturedAt ?? 0)) {
        quota = failed || quota.stale ? { ...current, stale: true, status: 'error', message: '额度刷新失败，显示上次结果' } : current
      }
      const checkedAt = this.now()
      this.cache.set(key, {
        adapter: agent.adapter,
        agentId: agent.id,
        bin: agent.bin,
        ...(providerId !== undefined ? { providerId } : {}),
        checkedAt,
        fromDisk: false,
        quota
      })
      if (agent.adapter === 'zcode' && providerId) {
        const defaultKey = this.cacheKey(agent, undefined)
        const defaultEntry = this.cache.get(defaultKey)
        const defaultProviderId = (defaultEntry?.quota as { providerId?: string } | null)?.providerId
        if (defaultEntry && (defaultProviderId === undefined || defaultProviderId === providerId)) {
          this.cache.set(defaultKey, {
            adapter: agent.adapter,
            agentId: agent.id,
            bin: agent.bin,
            checkedAt,
            fromDisk: false,
            quota
          })
          this.emitChange(agent.id, undefined, quota)
        }
      }
      if (!failed && quota) this.options.observations?.record(agent.adapter, quota, (quota as { providerId?: string }).providerId ?? providerId)
      this.schedulePersist()
      this.emitChange(agent.id, providerId, quota)
      return quota
    })()

    this.flights.set(key, flight)
    void flight.finally(() => {
      if (this.flights.get(key) === flight) this.flights.delete(key)
      if (!this.closed && (this.dirtyAt.get(key) ?? 0) > startedAt) {
        this.scheduleTrailingRefresh(agent, key, providerId)
      }
    }).catch(() => {})
    return flight
  }

  remember(adapter: AgentDef['adapter'], limits: CodexRateLimits, matchingAgents?: AgentDef[]): void {
    const quota = accountQuota(limits)
    if (!quota) return
    this.options.observations?.record(adapter, quota)
    const targets = new Map<string, { agentId: string; bin: string }>()
    for (const agent of matchingAgents ?? []) {
      if (agent.adapter === adapter) targets.set(this.cacheKey(agent), { agentId: agent.id, bin: agent.bin })
    }
    for (const [key, entry] of this.cache) {
      if (entry.adapter === adapter && !targets.has(key)) targets.set(key, { agentId: entry.agentId, bin: entry.bin })
    }
    const now = this.now()
    for (const [key, target] of targets) {
      const existing = this.cache.get(key)
      if (existing?.quota && (existing.quota.capturedAt ?? 0) > (quota.capturedAt ?? 0)) continue
      const timer = this.timers.get(key)
      if (timer) {
        clearTimeout(timer)
        this.timers.delete(key)
      }
      this.cache.set(key, { adapter, agentId: target.agentId, bin: target.bin, checkedAt: now, fromDisk: false, quota })
      this.lastLivePushAt.set(key, now)
      this.schedulePersist()
      this.emitChange(target.agentId, undefined, quota)
    }
  }

  notifyTurnActivity(agent: AgentDef, providerId?: string): void {
    if (this.closed || !supportsAgentQuota(agent.adapter)) return
    if (agent.adapter === 'claude' || agent.adapter === 'codex') return
    const effectiveProviderId = agent.adapter === 'zcode' ? providerId : undefined
    const key = this.cacheKey(agent, effectiveProviderId)
    const now = this.now()
    this.dirtyAt.set(key, now)
    if (this.flights.has(key) || this.timers.has(key)) return
    const policy = this.policy(agent.adapter)
    if (now - (this.lastLivePushAt.get(key) ?? 0) < policy.midTurnRefreshMs) return
    const entry = this.cache.get(key)
    const lastRefresh = Math.max(this.lastQueryStartedAt.get(key) ?? 0, entry && !entry.fromDisk ? entry.checkedAt : 0)
    if (now - lastRefresh >= policy.midTurnRefreshMs) {
      void this.refreshKey(agent, key, effectiveProviderId, false).catch(() => {})
    }
  }

  notifyTurnCompleted(agent: AgentDef, providerId?: string): void {
    if (this.closed || !supportsAgentQuota(agent.adapter) || agent.adapter === 'claude') return
    const effectiveProviderId = agent.adapter === 'zcode' ? providerId : undefined
    const key = this.cacheKey(agent, effectiveProviderId)
    const now = this.now()
    if (now - (this.lastLivePushAt.get(key) ?? 0) < LIVE_PUSH_SKIP_TURN_MS) return
    this.dirtyAt.set(key, now)
    this.scheduleTrailingRefresh(agent, key, effectiveProviderId)
  }

  private scheduleTrailingRefresh(agent: AgentDef, key: string, providerId: string | undefined): void {
    if (this.closed) return
    const existing = this.timers.get(key)
    if (existing) clearTimeout(existing)
    const now = this.now()
    const policy = this.policy(agent.adapter)
    const sinceLast = now - (this.lastQueryStartedAt.get(key) ?? 0)
    const delay = Math.max(policy.postTurnDebounceMs, Math.max(0, policy.postTurnCooldownMs - sinceLast))
    const timer = setTimeout(() => {
      if (this.timers.get(key) === timer) this.timers.delete(key)
      if (this.closed || this.flights.has(key)) return
      void this.refreshKey(agent, key, providerId, false).catch(() => {})
    }, delay)
    timer.unref?.()
    this.timers.set(key, timer)
  }

  private async query(agent: AgentDef, force: boolean, providerId?: string): Promise<CodexSourceQuota | null> {
    switch (agent.adapter) {
      case 'antigravity': return getAntigravityQuota(agent.bin, { signal: this.antigravityClosing.signal })
      case 'codex': return accountQuota(await refreshCodexRateLimits(agent.bin))
      case 'traex': return accountQuota(await queryAppServerRateLimits(agent.bin))
      case 'claude': return accountQuota(this.readClaudeLiveLimits())
      case 'qoder': {
        const usage = await qoderOperation(agent.bin, 'usage')
        const windows = ([['套餐 Credits', usage?.userQuota], ['加购 Credits', usage?.addOnQuota]] as const).flatMap(([label, bucket]) => {
          const percentage = bucket?.percentage ?? (bucket?.total > 0 && typeof bucket.used === 'number' ? bucket.used / bucket.total * 100 : undefined)
          return typeof percentage === 'number' && Number.isFinite(percentage) ? [{ label, usedPercent: Math.max(0, Math.min(100, percentage)) }] : []
        })
        return windows.length ? { status: 'ready', kind: 'windows', windows, planType: usage.userType, capturedAt: this.now() } : null
      }
      case 'kimi': return this.kimi.get(agent.bin)
      case 'deepseek': return getDeepSeekQuota()
      // A pay-as-you-go Step key has no plan to report, so this returns null
      // instead of a fake zero quota.
      case 'stepcode': return queryStepCodeQuota()
      case 'grok': {
        const quota = await this.grok.get(agent.bin, force)
        if (quota?.status === 'error' || quota?.status === 'needs-auth') throw new Error('grok_quota_failed')
        return quota?.status === 'ready' && quota.window ? { status: 'ready', kind: 'windows', capturedAt: quota.capturedAt, planType: quota.planType, windows: [quota.window] } : null
      }
      case 'zcode': return this.zcode.get(providerId, force)
      default: return null // No account quota contract is advertised by this adapter.
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.antigravityClosing.abort()
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    if (this.persistTimer) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
    }
    await Promise.allSettled([...this.flights.entries()].filter(([key]) => key.startsWith('["antigravity",')).map(([, flight]) => flight))
    await this.flushPersist()
    await this.kimi.close()
  }
}
