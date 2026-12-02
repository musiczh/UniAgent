import type { TurnInterruption, TurnInterruptionKind } from './types'

export type { TurnInterruption, TurnInterruptionKind }

export const TURN_INTERRUPTION_KINDS: readonly TurnInterruptionKind[] = ['user', 'error', 'exception', 'unexpected']

const INTERRUPTION_LABELS: Record<TurnInterruptionKind, string> = {
  user: '用户主动中断',
  error: '执行错误',
  exception: '执行异常',
  unexpected: '意外中断'
}

/** 正文里展示的中断类别名；未知类别按意外中断处理，避免渲染空标签。 */
export function turnInterruptionLabel(kind: TurnInterruptionKind): string {
  return INTERRUPTION_LABELS[kind] ?? INTERRUPTION_LABELS.unexpected
}

export function isTurnInterruptionKind(value: unknown): value is TurnInterruptionKind {
  return typeof value === 'string' && (TURN_INTERRUPTION_KINDS as readonly string[]).includes(value)
}

const MAX_REASON_LENGTH = 2_000
const MAX_DETAIL_LENGTH = 8_000

/**
 * sessions.json / 诊断日志都是外部输入，中断记录必须只保留已知字段并截断长度，
 * 否则损坏或超长的原因会污染恢复后的时间线。
 */
export function sanitizeTurnInterruption(value: unknown): TurnInterruption | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  if (!isTurnInterruptionKind(record.kind)) return undefined
  const reason = typeof record.reason === 'string' ? record.reason.trim().slice(0, MAX_REASON_LENGTH) : ''
  const detail = typeof record.detail === 'string' ? record.detail.trim().slice(0, MAX_DETAIL_LENGTH) : ''
  return {
    kind: record.kind,
    ...(reason ? { reason } : {}),
    ...(detail ? { detail } : {})
  }
}

/**
 * Normalized provider stop reasons that mean "the Agent stopped on purpose
 * without finishing". `end_turn`/`cancelled` deliberately map to nothing: they
 * are the clean-finish and plain-cancel cases handled elsewhere.
 */
const STOP_REASON_EXCEPTIONS: Record<string, string> = {
  quota_exhausted: '额度已耗尽，本轮执行被终止。',
  max_tokens: '达到模型输出 token 上限，本轮回复未完成。',
  max_turn_requests: '达到模型请求次数上限，本轮执行已停止。',
  refusal: '模型拒绝继续执行本轮任务。'
}

/** 异常 stopReason → 中文原因；非异常返回 undefined。 */
export function stopReasonExceptionReason(stopReason: unknown): string | undefined {
  return typeof stopReason === 'string' ? STOP_REASON_EXCEPTIONS[stopReason] : undefined
}

/** 原生回合/投递 ID 统一校验：非空、无控制字符、长度受限（写入 sessions.json 前必过）。 */
export function nativeIdentityString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 200 || /[\u0000-\u001f\u007f]/.test(trimmed)) return undefined
  return trimmed
}

export const USER_INTERRUPTION_REASON = '用户主动中断'
export const UNEXPECTED_INTERRUPTION_REASON = '本轮在完成前意外中断，未生成最终回复。'
export const UNEXPECTED_PARTIAL_INTERRUPTION_REASON = '本轮在完成前意外中断，回复可能不完整。'
export const USER_PARTIAL_INTERRUPTION_REASON = '本轮由用户主动中断，回复可能不完整。'
export const USER_WITHOUT_REPLY_REASON = '本轮由用户主动中断，未生成最终回复。'
export const ERROR_INTERRUPTION_REASON = '执行过程中发生错误，本轮已中断。'
export const RESTART_INTERRUPTION_REASON = '应用意外退出或重启，本轮执行已中断'
