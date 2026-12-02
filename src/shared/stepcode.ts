/** Step Code Agent integration contract (shared between main, preload and renderer). */

import type { PermissionModeDef } from './types'

export const STEPCODE_BIN = 'step'

export const STEPCODE_IPC = {
  get: 'stepcode:get',
  check: 'stepcode:check',
  install: 'stepcode:install',
  signIn: 'stepcode:sign-in',
  cancel: 'stepcode:cancel',
  reopen: 'stepcode:reopen'
} as const

/** Account region; decides which developer center the browser flow belongs to. */
export type StepCodeRegion = 'cn' | 'global'

/**
 * Two independent ways to reach Step:
 * - `step_plan` — Coding Plan subscription (browser OAuth or a plan-scoped key).
 * - `platform`  — Step Platform pay-as-you-go API key.
 */
export type StepCodeAccessMode = 'step_plan' | 'platform'

/** The four official profiles StepCode itself ships (see upstream `onboarding.ts`). */
export type StepCodeProfileId = 'step_plan' | 'step_plan_oversea' | 'platform_cn' | 'platform_oversea'

export interface StepCodeConnectionInput {
  apiKey?: string
  region?: StepCodeRegion
  accessMode?: StepCodeAccessMode
}

export type StepCodeStatus = 'uninstalled' | 'needs-auth' | 'ready' | 'failed'
export type StepCodePhase = 'idle' | 'checking' | 'installing' | 'login' | 'verifying' | 'cancelled' | 'failed'

export interface StepCodeConnectionSnapshot {
  installed: boolean
  version: string
  bin?: string
  dataDir: string
  status: StepCodeStatus
  phase: StepCodePhase
  cancellable: boolean
  message?: string
  region: StepCodeRegion
  accessMode: StepCodeAccessMode
  profile?: StepCodeProfileId
  needsLogin: boolean
  loginMethod?: 'step_plan' | 'step_plan_oversea' | 'api_key' | null
  account?: string
}

/**
 * Permission tiers StepCode exposes through `STEP_PERMISSION_PRESET`.
 *
 * The preset is the source of truth for what the agent may do; `--approval-mode`
 * and `--non-interactive-approval` are derived from it so the CLI's own policy
 * engine agrees with the tier the user picked.
 */
export const STEPCODE_PERMISSION_MODES: PermissionModeDef[] = [
  {
    id: 'ask',
    label: '请求批准',
    hint: '修改文件或执行命令前先请求批准（STEP_PERMISSION_PRESET=ask + --approval-mode confirm）'
  },
  {
    id: 'approve-for-me',
    label: '帮我批准',
    hint: '常规操作自动执行，只有被判定为潜在危险的操作才询问（STEP_PERMISSION_PRESET=approve-for-me + --approval-mode auto）'
  },
  {
    id: 'full-access',
    label: '完全访问',
    hint: '所有操作都不再确认，包括危险命令，仅在可信环境使用（STEP_PERMISSION_PRESET=full-access + 自动放行 RPC 审批）'
  }
]

/** CLI arguments derived from a permission tier, shared by the runner and its tests. */
export function stepCodePermissionArgs(mode: string): { args: string[]; env: Record<string, string> } {
  switch (mode) {
    case 'ask':
      return { args: ['--approval-mode', 'confirm'], env: { STEP_PERMISSION_PRESET: 'ask' } }
    case 'full-access':
      // `--approval-mode auto` outranks the preset upstream and would silently
      // downgrade this tier to "Approve for Me" (verified against step 0.1.8:
      // the status line stays `Mode: Approve for Me` and the full-access opt-in
      // never appears). Only the preset may select the tier.
      return {
        args: ['--non-interactive-approval', 'allow'],
        env: { STEP_PERMISSION_PRESET: 'full-access' }
      }
    default:
      return { args: ['--approval-mode', 'auto'], env: { STEP_PERMISSION_PRESET: 'approve-for-me' } }
  }
}

/** Map a region + access mode onto the official profile id. */
export function stepCodeProfileId(region: StepCodeRegion, accessMode: StepCodeAccessMode): StepCodeProfileId {
  if (accessMode === 'step_plan') return region === 'global' ? 'step_plan_oversea' : 'step_plan'
  return region === 'global' ? 'platform_oversea' : 'platform_cn'
}

/** Reverse lookup: which region/mode a stored profile belongs to. */
export function stepCodeProfileSelection(profile: string | undefined): {
  region: StepCodeRegion
  accessMode: StepCodeAccessMode
} | undefined {
  switch (profile) {
    case 'step_plan': return { region: 'cn', accessMode: 'step_plan' }
    case 'step_plan_oversea': return { region: 'global', accessMode: 'step_plan' }
    case 'platform_cn': return { region: 'cn', accessMode: 'platform' }
    case 'platform_oversea': return { region: 'global', accessMode: 'platform' }
    default: return undefined
  }
}
