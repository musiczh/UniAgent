import type { PermissionModeDef, PermissionModeId } from './types.ts'
import { isProviderQuotaExceeded } from './providerErrors.ts'

export const ANTIGRAVITY_BIN = 'agy'
export const ANTIGRAVITY_SESSION_START_TIMEOUT_MS = 60_000
export const ANTIGRAVITY_IDLE_RECYCLE_MS = 15 * 60_000
export const ANTIGRAVITY_PERMISSION_MODES: PermissionModeDef[] = [
  { id: 'ask', label: '请求批准', hint: '使用 Antigravity 原生 default 策略，文件修改与命令执行按规则请求确认。' },
  { id: 'auto-edit', label: '自动编辑', hint: '自动允许工作区文件编辑，命令仍按原生规则审批（accept-edits）。' },
  { id: 'approve-for-me', label: '帮我批准', hint: '使用原生 Auto 策略与终端沙箱，危险操作仍需确认。' },
  { id: 'full-access', label: '完全放开', hint: '跳过工具权限确认，适合已信任的任务与工作区。' }
]
export function antigravityMode(permission?: PermissionModeId): string {
  return permission === 'auto-edit' ? 'accept-edits' : permission === 'approve-for-me' ? 'auto' : 'default'
}

/** Detect an Antigravity executor quota-exhaustion warning line (e.g. `\n⚠ Individual quota reached...`). */
export function isAntigravityQuotaNotice(text: string): boolean {
  if (!text.includes('⚠')) return false
  return text.split(/\r?\n/).some(raw => {
    const match = /^⚠\uFE0F?\s*(.+)$/.exec(raw.trim())
    if (!match) return false
    const detail = match[1]
    return isProviderQuotaExceeded(detail) || /\bexhausted your capacity\b|\bRESOURCE_EXHAUSTED\b/i.test(detail)
  })
}
