import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { ACPConnection } from './acp/acpConnection.ts'
import { discoverAntigravityHistoryRoots } from './antigravityHistory.ts'
import { antigravityRuntimeEnv } from './antigravityService.ts'
import type { CodexSourceQuota } from '../shared/codexSources.ts'

const execFileP = promisify(execFile)

export type AntigravityTierInfo = { id?: string; name?: string }

/** Human-readable subscription tier for UI and plan-quota attribution. */
export function formatAntigravityTier(tier: AntigravityTierInfo | null | undefined): string | undefined {
  const rawId = typeof tier?.id === 'string' ? tier.id.trim() : ''
  const id = rawId.toLowerCase()
  const name = typeof tier?.name === 'string' ? tier.name.trim() : ''
  switch (id) {
    case 'g1-pro-tier': return 'Google AI Pro'
    case 'g1-ultra-lite-tier': return 'Google AI Ultra 5x'
    case 'g1-ultra-tier': return 'Google AI Ultra 20x'
    case 'free-tier':
    case 'g1-free-tier':
    case 'standard-tier': return 'Google AI Free'
    default: return name || rawId || undefined
  }
}

export function parseAntigravityQuota(value: unknown, capturedAt = Date.now(), planType?: string): CodexSourceQuota {
  const raw = typeof value === 'string' ? JSON.parse(value) : value
  const groups = (raw as any)?.command?.data?.groups
  if (!Array.isArray(groups)) throw new Error('Antigravity 额度格式无效')
  const windows = groups.flatMap(group => (Array.isArray(group?.buckets) ? group.buckets : []).flatMap((bucket: any) => {
    if (typeof bucket?.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction)) return []
    const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN
    const usedPercentExact = Math.round(Math.max(0, Math.min(1, 1 - bucket.remaining_fraction)) * 1_000_000) / 10_000
    return [{ label: `${typeof group.name === 'string' ? group.name : 'Antigravity'} · ${bucket.window === '5h' ? '5 小时' : bucket.window === 'weekly' ? '周限额' : bucket.name || '限额'}`,
      usedPercent: Math.round(Math.max(0, Math.min(1, 1 - bucket.remaining_fraction)) * 1000) / 10,
      usedPercentExact,
      ...(Number.isFinite(reset) ? { resetsAt: reset } : {}),
      ...(bucket.window === '5h' ? { windowMinutes: 300 } : bucket.window === 'weekly' ? { windowMinutes: 10080 } : {}) }]
  }))
  if (!windows.length) throw new Error('Antigravity 尚未提供可用额度')
  return { status: 'ready', kind: 'windows', windows, capturedAt, ...(planType ? { planType } : {}) }
}

/** Reads the tier in an isolated session using the same auth settings as the native probe. */
export async function getAntigravityTier(
  bin: string, timeoutMs = 12_000, env = { ...process.env, ...antigravityRuntimeEnv() }
): Promise<string | undefined> {
  let directory: string | undefined
  let connection: ACPConnection | undefined
  let sessionId: string | undefined
  try {
    directory = await mkdtemp(join(tmpdir(), 'ua-agy-tier-'))
    const home = env.HOME || homedir()
    const copy = async (from: string, to: string): Promise<boolean> => {
      await mkdir(dirname(to), { recursive: true, mode: 0o700 })
      try { await cp(from, to); return true }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        return false
      }
    }
    for (const root of await discoverAntigravityHistoryRoots(home)) {
      if (await copy(join(root, 'settings.json'), join(directory, 'gemini', 'data', 'settings.json'))) break
    }
    await copy(join(home, '.gemini', 'config', 'config.json'), join(directory, 'gemini', 'config', 'config.json'))
    connection = new ACPConnection({
      bin, args: ['acp', '--process-per-session', '--disable-telemetry', '--gemini-dir', join(directory, 'gemini'),
        '--app-data-dir', 'data', '--log-file', join(directory, 'acp.log')],
      cwd: directory, env, providerLabel: 'Antigravity', recoveryScope: 'antigravity'
    })
    const deadline = Date.now() + timeoutMs
    const remaining = (): number => Math.max(1, deadline - Date.now())
    await connection.initialize(remaining())
    if (env.GEMINI_API_KEY) await connection.request('authenticate', { methodId: 'gemini-api-key' }, remaining())
    const session = await connection.request('session/new', { cwd: directory, mcpServers: [] }, remaining())
    if (typeof session?.sessionId !== 'string' || !session.sessionId) return undefined
    sessionId = session.sessionId
    return formatAntigravityTier(session._meta?.antigravity?.tier)
  } catch {
    return undefined
  } finally {
    if (sessionId) await connection?.request('session/close', { sessionId }, 2_000).catch(() => {})
    const stopped = connection ? await connection.closeAndWait().then(() => true, () => false) : true
    if (stopped && directory) await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  }
}

export interface AntigravityQuotaDeps {
  execUsage?: (bin: string) => Promise<string>
  fetchTier?: (bin: string) => Promise<string | undefined>
  now?: () => number
  signal?: AbortSignal
}

/** Bracket the independent usage query with tier reads to detect a switch in flight. */
export async function getAntigravityQuota(bin: string, deps: AntigravityQuotaDeps = {}): Promise<CodexSourceQuota> {
  const now = deps.now ?? Date.now
  const execUsage = deps.execUsage ?? (async (value: string): Promise<string> => (await execFileP(value,
    ['-p', '/usage', '--output-format', 'json'],
    { cwd: tmpdir(), env: { ...process.env, ...antigravityRuntimeEnv() }, timeout: 15_000,
      maxBuffer: 1024 * 1024, windowsHide: true, signal: deps.signal })).stdout)
  const fetchTier = deps.fetchTier ?? getAntigravityTier
  const readTier = async (): Promise<string | undefined> => {
    try { return await fetchTier(bin) } catch { return undefined }
  }
  deps.signal?.throwIfAborted()
  const before = await readTier()
  deps.signal?.throwIfAborted()
  const quota = parseAntigravityQuota(await execUsage(bin), now())
  if (!before || deps.signal?.aborted) return quota
  const after = await readTier()
  return before === after ? { ...quota, planType: after } : quota
}
