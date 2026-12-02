import { parseScheduleExpression } from './automationSchedule'
import type { TaskScope } from './task'
import type { AutomationDetail, AutomationEditPatch, NativeAutomationInput } from './types'

export type AutomationMcpClearField = 'model' | 'reasoningEffort'

const MCP_AUTOMATION_PATCH_KEYS = new Set([
  'name',
  'prompt',
  'schedule',
  'agentId',
  'projectId',
  'taskScope',
  'permissionMode',
  'model',
  'reasoningEffort',
  'dayMode',
  'status'
])

export function automationTaskScope(input: Pick<NativeAutomationInput, 'taskScope' | 'projectId'>): TaskScope {
  const scope = input.taskScope
  if (scope !== undefined) {
    const key = scope?.kind === 'space' ? 'projectId' : scope?.kind === 'requirement' ? 'requirementId' : undefined
    const id = scope?.kind === 'space' ? scope.projectId : scope?.kind === 'requirement' ? scope.requirementId : undefined
    if (!key || typeof id !== 'string' || !id.trim() ||
      Object.keys(scope).some(field => field !== 'kind' && field !== key) ||
      (input.projectId !== undefined && (scope.kind !== 'space' || input.projectId !== scope.projectId))) {
      throw new Error('请选择一个有效的空间或需求')
    }
    return { ...scope }
  }
  if (typeof input.projectId !== 'string' || !input.projectId.trim()) throw new Error('请选择有效的空间或需求')
  return { kind: 'space', projectId: input.projectId }
}

export function mergeAutomationPatch(input: NativeAutomationInput, patch: AutomationEditPatch): NativeAutomationInput {
  if (patch.taskScope !== undefined) automationTaskScope(patch)
  const { status: _status, model, reasoningEffort, ...rest } = patch
  const scope = patch.taskScope ?? (patch.projectId !== undefined ? { kind: 'space' as const, projectId: patch.projectId } : undefined)
  const next: NativeAutomationInput = scope
    ? { ...input, ...rest, taskScope: scope, projectId: scope.kind === 'space' ? scope.projectId : undefined }
    : { ...input, ...rest }
  if (Object.prototype.hasOwnProperty.call(patch, 'model')) {
    next.model = typeof model === 'string' ? (model || undefined) : (model === null || model === undefined ? undefined : model)
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'reasoningEffort')) {
    next.reasoningEffort = reasoningEffort ?? undefined
  }
  return next
}

export function prepareAutomationMcpPatch(
  current: Pick<AutomationDetail, 'agentId' | 'dayMode'>,
  patch: AutomationEditPatch,
  clearFields?: AutomationMcpClearField[]
): AutomationEditPatch {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('定时任务修改参数无效')
  }
  const patchKeys = Object.keys(patch)
  if (patchKeys.some(key => !MCP_AUTOMATION_PATCH_KEYS.has(key))) {
    throw new Error('定时任务修改包含不支持的字段')
  }
  const normalizedClear: AutomationMcpClearField[] = []
  if (clearFields !== undefined) {
    if (!Array.isArray(clearFields) || clearFields.length === 0) {
      throw new Error('clearFields 必须为非空字段列表')
    }
    const seen = new Set<string>()
    for (const field of clearFields) {
      if ((field !== 'model' && field !== 'reasoningEffort') || seen.has(field)) {
        throw new Error('clearFields 包含无效或重复字段')
      }
      if (Object.prototype.hasOwnProperty.call(patch, field)) {
        throw new Error(`不能同时设置和清除 ${field}`)
      }
      seen.add(field)
      normalizedClear.push(field)
    }
  }
  if (patchKeys.length === 0 && normalizedClear.length === 0) {
    throw new Error('请至少提供一个要修改的字段')
  }

  const next: AutomationEditPatch = { ...patch }
  for (const field of normalizedClear) {
    next[field] = null
  }
  if (next.agentId !== undefined && next.agentId !== current.agentId) {
    if (!Object.prototype.hasOwnProperty.call(patch, 'model')) next.model = null
    if (!Object.prototype.hasOwnProperty.call(patch, 'reasoningEffort')) next.reasoningEffort = null
  }
  if (
    typeof next.schedule === 'string' &&
    parseScheduleExpression(next.schedule).freq === 'once' &&
    next.dayMode === undefined &&
    current.dayMode &&
    current.dayMode !== 'all'
  ) {
    next.dayMode = 'all'
  }
  return next
}
