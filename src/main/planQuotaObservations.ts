import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { CodexSourceQuota } from '../shared/codexSources'
import { GEMINI_POOL, GOOGLE_OTHER_POOL, PLAN_QUOTA_AGENT_VENDOR, planQuotaKey } from '../shared/planQuotaCalibration'
import type { PlanQuotaObservation, PlanQuotaWindowKind } from '../shared/planQuotaTypes'
import { readClaudePlanType } from './claudeRateLimits'

export function quotaObservations(
  adapter: string, quota: CodexSourceQuota, providerId?: string, claudePlan?: string
): PlanQuotaObservation[] {
  const vendor = PLAN_QUOTA_AGENT_VENDOR[adapter]
  const capturedAt = quota.capturedAt
  if (!vendor || quota.status !== 'ready' || quota.stale || quota.kind !== 'windows' || !capturedAt ||
      !Number.isFinite(capturedAt) || (vendor === 'zhipu' && (!providerId || /^personal:uniagent-|^bigmodel-api$/i.test(providerId)))) return []
  const preciseInterface = vendor === 'google' || vendor === 'anthropic' || vendor === 'moonshot'
  return (quota.windows ?? []).flatMap(window => {
    const resetsAt = window.resetsAt
    const usedPercent = window.usedPercentExact ?? window.usedPercent
    if (!resetsAt || !Number.isFinite(resetsAt) || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return []
    const kind: PlanQuotaWindowKind | undefined = window.windowMinutes === 300 || /(?:^| · )5\s*(?:小时|h)\b|(?:^| · )5\s*小时/.test(window.label) ? '5h'
      : window.windowMinutes === 10080 || /(?:^| · )(?:每周|周限额|周额度|weekly\b)/i.test(window.label) ? 'weekly' : undefined
    if (!kind) return []
    let poolId = 'account'
    if (vendor === 'google') {
      const group = window.label.split(' · ')[0].toLowerCase()
      if (group === GEMINI_POOL.toLowerCase()) poolId = GEMINI_POOL
      else if (group === GOOGLE_OTHER_POOL.toLowerCase()) poolId = GOOGLE_OTHER_POOL
      else return []
    }
    const planKey = planQuotaKey(vendor, quota.planType ?? (vendor === 'anthropic' ? claudePlan : undefined))
    return [{ vendor, planKey, poolId, kind, capturedAt, resetsAt, usedPercent,
      precise: preciseInterface || !Number.isInteger(usedPercent),
      ...(vendor === 'zhipu' ? { scope: providerId } : {}) }]
  })
}

function identity(point: PlanQuotaObservation): string {
  return JSON.stringify([point.vendor, point.poolId, point.kind, point.scope ?? ''])
}

export async function readPlanQuotaObservations(file: string): Promise<PlanQuotaObservation[]> {
  const text = await readFile(file, 'utf8').catch(() => '')
  return text.split('\n').flatMap(line => {
    if (!line) return []
    try {
      const point = JSON.parse(line) as PlanQuotaObservation
      return point && typeof point.vendor === 'string' && typeof point.poolId === 'string' &&
        typeof point.planKey === 'string' && (point.kind === '5h' || point.kind === 'weekly') ? [point] : []
    } catch { return [] }
  })
}

const OBSERVATION_LIMITS = { rows: 50_000, bytes: 12 * 1024 * 1024 }
const RESET_DETECTION_TOLERANCE = 5 * 60_000

export class PlanQuotaObservations {
  private pending = Promise.resolve()
  private last = new Map<string, PlanQuotaObservation>()
  private initialized = false
  private count = 0
  private bytes = 0

  constructor(private readonly file: string, private readonly limits = OBSERVATION_LIMITS,
    private readonly claudePlan = readClaudePlanType,
    private readonly onRecorded?: (info: { resetDetected: boolean }) => void) {}

  record(adapter: string, quota: CodexSourceQuota, providerId?: string): void {
    if (!PLAN_QUOTA_AGENT_VENDOR[adapter] || quota.status !== 'ready' || quota.stale || quota.kind !== 'windows') return
    this.pending = this.pending.then(async () => {
      const points = quotaObservations(adapter, quota, providerId, adapter === 'claude' ? await this.claudePlan() : undefined)
      if (!points.length) return
      if (!this.initialized) {
        const existing = await readPlanQuotaObservations(this.file)
        for (const point of existing) this.last.set(identity(point), point)
        this.count = existing.length
        this.bytes = existing.reduce((sum, point) => sum + Buffer.byteLength(JSON.stringify(point) + '\n'), 0)
        await mkdir(dirname(this.file), { recursive: true })
        this.initialized = true
      }
      const changed = points.filter(point => {
        const previous = this.last.get(identity(point))
        return !previous || point.capturedAt >= previous.capturedAt &&
          (previous.usedPercent !== point.usedPercent || previous.resetsAt !== point.resetsAt || previous.planKey !== point.planKey)
      })
      if (!changed.length) return
      const lines = changed.map(point => JSON.stringify(point) + '\n')
      await appendFile(this.file, lines.join(''), { mode: 0o600 })
      const resetDetected = changed.some(point => {
        const previous = this.last.get(identity(point))
        return !!previous && (previous.planKey !== point.planKey ||
          Math.abs(point.resetsAt - previous.resetsAt) > RESET_DETECTION_TOLERANCE ||
          point.usedPercent <= previous.usedPercent - 10 && point.usedPercent <= previous.usedPercent * 0.5)
      })
      for (const point of changed) this.last.set(identity(point), point)
      this.count += lines.length
      this.bytes += Buffer.byteLength(lines.join(''))
      if (this.count > this.limits.rows || this.bytes > this.limits.bytes) await this.compact()
      try { this.onRecorded?.({ resetDetected }) } catch { /* Observers must never break observation storage. */ }
    }).catch(() => {})
  }

  flush(): Promise<void> { return this.pending }

  private async compact(): Promise<void> {
    const rows = await readPlanQuotaObservations(this.file)
    const kept: string[] = []
    let bytes = 0
    for (let i = rows.length - 1; i >= 0 && kept.length < this.limits.rows; i--) {
      const line = JSON.stringify(rows[i]) + '\n'
      const next = bytes + Buffer.byteLength(line)
      if (next > this.limits.bytes) break
      bytes = next
      kept.push(line)
    }
    const temp = this.file + '.tmp'
    await writeFile(temp, kept.reverse().join(''), { mode: 0o600 })
    await rename(temp, this.file)
    this.count = kept.length
    this.bytes = bytes
  }
}
