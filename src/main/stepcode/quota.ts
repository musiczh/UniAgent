/**
 * Step Plan quota projection.
 *
 * Only a personal Plan credential can report usage; a pay-as-you-go platform key
 * (`platform_*`) or an explicit `STEP_API_KEY` gateway credential has no
 * subscription to report on, so those return `null` rather than a fake zero.
 *
 * The snapshot contract is the one the official CLI decodes
 * (`packages/coding-agent/src/step/usage/account.ts`, `schema_version: 1`):
 * `plan.family === 'coding'` exposes a 5-hour and a weekly window, while
 * `plan.family === 'token'` exposes credit buckets instead.
 */

import type { CodexSourceQuota, CodexSourceQuotaWindow } from '../../shared/codexSources.ts'
import type { StepCodeProfileId } from '../../shared/stepcode.ts'
import { readStepCodeCredential, stepCodeEndpointUrl, stepCodeProfiles } from './auth.ts'

/** A coding window id in the official snapshot. */
type StepWindowId = 'five_hour' | 'weekly'

const WINDOW_LABELS: Record<StepWindowId, string> = {
  five_hour: '5 小时限额',
  weekly: '周限额'
}

const WINDOW_MINUTES: Record<StepWindowId, number> = {
  five_hour: 300,
  weekly: 10_080
}

const BUCKET_LABELS: Record<string, string> = {
  subscription: '套餐 Credits',
  topup: '加购 Credits'
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function finitePercent(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined
}

function finiteTime(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000 ? value : undefined
}

/** Coding plans report two named windows; keep their official order. */
function projectCodingWindows(windows: unknown): CodexSourceQuotaWindow[] {
  if (!Array.isArray(windows)) return []
  const order: StepWindowId[] = ['five_hour', 'weekly']
  const projected: CodexSourceQuotaWindow[] = []
  for (const raw of windows) {
    const window = asRecord(raw)
    if (!window || !order.includes(window.id as StepWindowId)) continue
    const id = window.id as StepWindowId
    const usedPercent = finitePercent(window.used_percent)
    if (usedPercent === undefined) continue
    const resetsAt = finiteTime(window.resets_at_ms)
    projected.push({
      label: WINDOW_LABELS[id],
      usedPercent,
      usedPercentExact: usedPercent,
      windowMinutes: WINDOW_MINUTES[id],
      ...(resetsAt ? { resetsAt } : {})
    })
  }
  return projected.sort((a, b) => (a.windowMinutes ?? 0) - (b.windowMinutes ?? 0))
}

/** Token plans report credit buckets instead of time windows. */
function projectCreditBuckets(buckets: unknown): CodexSourceQuotaWindow[] {
  if (!Array.isArray(buckets)) return []
  const rank = (type: string): number => (type === 'subscription' ? 0 : type === 'topup' ? 1 : 2)
  const projected: Array<{ window: CodexSourceQuotaWindow; rank: number }> = []
  for (const raw of buckets) {
    const bucket = asRecord(raw)
    if (!bucket) continue
    const type = typeof bucket.type === 'string' ? bucket.type : ''
    const usedPercent = finitePercent(bucket.used_percent)
    if (!type || usedPercent === undefined) continue
    // Prefer the reset moment; an expiring top-up only has an expiry.
    const boundary = finiteTime(bucket.resets_at_ms) ?? finiteTime(bucket.expires_at_ms)
    projected.push({
      rank: rank(type),
      window: {
        label: BUCKET_LABELS[type] ?? type,
        usedPercent,
        usedPercentExact: usedPercent,
        ...(boundary ? { resetsAt: boundary } : {})
      }
    })
  }
  return projected.sort((a, b) => a.rank - b.rank).map(entry => entry.window)
}

/**
 * Project a `schema_version: 1` snapshot onto UniAgent's quota shape.
 * Returns `null` when the payload has no displayable quota at all.
 */
export function projectStepCodeUsage(payload: unknown, capturedAt = Date.now()): CodexSourceQuota | null {
  const record = asRecord(payload)
  if (!record || record.schema_version !== 1) return null
  const plan = asRecord(record.plan)
  const quota = asRecord(record.quota)
  if (!plan || !quota) return null
  const family = plan.family
  if (family === 'coding') {
    const windows = projectCodingWindows(quota.windows)
    if (!windows.length) return null
    const planName = typeof plan.name === 'string' && plan.name.trim() ? plan.name.trim() : undefined
    return { status: 'ready', kind: 'windows', windows, capturedAt, ...(planName ? { planType: planName } : {}) }
  }
  if (family === 'token') {
    const windows = projectCreditBuckets(quota.credit_buckets)
    if (!windows.length) return null
    const planName = typeof plan.name === 'string' && plan.name.trim() ? plan.name.trim() : undefined
    return { status: 'ready', kind: 'windows', windows, capturedAt, ...(planName ? { planType: planName } : {}) }
  }
  // `family: 'none'` means the account has no plan to report (e.g. a pay-as-you-go
  // key). That is "unsupported", not an empty-but-healthy quota.
  return null
}

export interface StepCodeQuotaInput {
  profile: StepCodeProfileId
  access: string
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  timeoutMs?: number
}

/** Fetch and project the Plan usage snapshot. Never throws for a non-Plan credential. */
export async function fetchStepCodeQuota(input: StepCodeQuotaInput): Promise<CodexSourceQuota | null> {
  const endpoints = stepCodeProfiles(input.env ?? process.env)[input.profile]
  if (!endpoints || endpoints.accessMode !== 'step_plan') return null
  let usageUrl: string
  // The credential travels in this request, so a tampered endpoint is reported
  // instead of being fetched.
  try {
    usageUrl = stepCodeEndpointUrl(`${endpoints.baseUrl}/v1/usage`, 'Step Plan 额度服务').toString()
  } catch (error) {
    return { status: 'error', message: error instanceof Error ? error.message : 'Step Plan 额度服务地址无效，请检查配置后重试' }
  }
  const timeout = AbortSignal.timeout(input.timeoutMs ?? 12_000)
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetch(usageUrl, {
      method: 'GET',
      redirect: 'error',
      headers: { authorization: `Bearer ${input.access}`, accept: 'application/json' },
      signal
    })
  } catch {
    return { status: 'error', message: 'Step Plan 额度查询失败，请检查网络后重试' }
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    const message = response.status === 401 || response.status === 403
      ? 'Step Plan 凭据无法查询额度，请重新登录'
      : response.status === 404
        ? '当前平台暂未开放 Step Plan 额度查询'
        : 'Step Plan 额度暂时不可用，请稍后重试'
    return { status: response.status === 404 ? 'unsupported' : 'error', message }
  }
  let body: unknown
  try { body = await response.json() } catch { return { status: 'error', message: 'Step Plan 额度响应无法解析' } }
  return projectStepCodeUsage(body)
}

/**
 * Quota for the credential UniAgent would actually launch with.
 * `STEP_API_KEY` overrides the stored credential and has no personal Plan, so it
 * short-circuits to `null` — matching the CLI's own eligibility rule.
 */
export async function queryStepCodeQuota(env: NodeJS.ProcessEnv = process.env): Promise<CodexSourceQuota | null> {
  if (env.STEP_API_KEY?.trim()) return null
  const credential = await readStepCodeCredential(env)
  if (!credential || credential.type !== 'oauth') return null
  return fetchStepCodeQuota({ profile: credential.profile, access: credential.access, env })
}
