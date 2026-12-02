import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ALL_EFFORTS, PERMISSION_MODE_IDS, type AutomationDetail, type AutomationEditPatch, type NativeAutomationInput, type Session, type SessionStatus } from '../shared/types'
import { matchesAutomationDay, nextScheduleRuns, parseScheduleExpression, type AutomationDayMode } from '../shared/automationSchedule'
import { atomicWrite } from './projectStore'
import { resolveUserDataHome } from './userData'
import { automationTaskScope, mergeAutomationPatch } from '../shared/automationOwnership'
import { defaultPermissionForAgent } from '../shared/agentChoices'
import { migrateStoredPermissionDefaults } from './permissionDefaults'

interface AutomationRuntime {
  run: (task: AutomationDetail, isCurrent: () => boolean) => Promise<Session | null>
  getSession: (id: string) => Session | undefined
  getError: (id: string) => Promise<string | undefined>
  changed: () => void
  onError: (error: unknown) => void
}

const BUSY = new Set<AutomationDetail['lastRunStatus']>(['running', 'awaiting-approval'])

function validateInput(input: NativeAutomationInput): NativeAutomationInput {
  if (!input || !['name', 'prompt', 'schedule', 'agentId'].every(key =>
    typeof input[key as keyof NativeAutomationInput] === 'string' && String(input[key as keyof NativeAutomationInput]).trim()) ||
    (input.model !== undefined && typeof input.model !== 'string') ||
    (input.reasoningEffort !== undefined && !ALL_EFFORTS.includes(input.reasoningEffort)) ||
    (input.dayMode !== undefined && !['all', 'workday', 'non-workday'].includes(input.dayMode))) {
    throw new Error('原生定时任务配置无效')
  }
  const permissionMode = input.permissionMode ?? defaultPermissionForAgent(input.agentId)
  if (!PERMISSION_MODE_IDS.includes(permissionMode)) throw new Error('权限模式无效')
  const taskScope = automationTaskScope(input)
  const schedule = parseScheduleExpression(input.schedule)
  if (!schedule.ok) throw new Error('请选择有效的执行计划')
  if (schedule.freq === 'once' && input.dayMode && input.dayMode !== 'all') throw new Error('一次性任务不支持工作日筛选')
  return {
    name: input.name.trim(), prompt: input.prompt.trim(), schedule: input.schedule,
    agentId: input.agentId, taskScope, projectId: taskScope.kind === 'space' ? taskScope.projectId : undefined, permissionMode,
    model: input.model || undefined, reasoningEffort: input.reasoningEffort, dayMode: input.dayMode ?? 'all'
  }
}

function nextRun(schedule: string, now = Date.now(), dayMode: AutomationDayMode = 'all'): number | undefined {
  const parsed = parseScheduleExpression(schedule)
  const next = nextScheduleRuns(parsed, 1, new Date(now), dayMode)[0]
  if (!next && dayMode === 'all' && parsed.freq !== 'once') throw new Error('无法计算下一次执行时间')
  return next?.getTime()
}

function requiredNextRun(input: NativeAutomationInput, now = Date.now()): number {
  const next = nextRun(input.schedule, now, input.dayMode)
  if (!next && parseScheduleExpression(input.schedule).freq === 'once') throw new Error('执行时间已过，请选择未来的日期和时间')
  if (!next) throw new Error('已确认的中国大陆调休日历内没有后续执行日期，请更新年历或更改执行计划')
  return next
}

function isConsumedOnce(task: AutomationDetail): boolean {
  return parseScheduleExpression(task.schedule ?? '').freq === 'once' && task.nextRunAt === undefined && task.lastRunAt !== undefined
}

export class NativeAutomations {
  private readonly file: string
  private items: AutomationDetail[] = []
  private loaded = false
  private timer: ReturnType<typeof setInterval> | undefined
  private started = false
  private pending = new Map<string, object>()

  constructor(private readonly runtime: AutomationRuntime, fileOverride?: string) {
    this.file = fileOverride || join(resolveUserDataHome(), 'native-automations.json')
  }

  load(): void {
    if (this.loaded) return
    if (!existsSync(this.file)) { migrateStoredPermissionDefaults(this.file, [], () => {}); this.loaded = true; return }
    let rows: unknown
    try { rows = JSON.parse(readFileSync(this.file, 'utf8')) }
    catch { throw new Error('原生定时任务文件无法读取，请检查 native-automations.json') }
    if (!Array.isArray(rows)) throw new Error('原生定时任务文件格式无效')
    const ids = new Set<string>()
    let recovered = false
    const next = rows.map(raw => {
      if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id.startsWith('uniagent:') ||
          ids.has(raw.id) || !['active', 'paused', 'completed'].includes(raw.status) ||
          (raw.nextRunAt === undefined ? !['workday', 'non-workday'].includes(raw.dayMode) && !isConsumedOnce(raw) :
            !Number.isFinite(raw.nextRunAt) || raw.nextRunAt <= 0) ||
          typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string' ||
          (raw.lastRunAt !== undefined && !Number.isFinite(raw.lastRunAt)) ||
          (raw.lastSessionId !== undefined && typeof raw.lastSessionId !== 'string') ||
          (raw.lastRunStatus !== undefined && !['success', 'error', 'running', 'awaiting-approval', 'unknown'].includes(raw.lastRunStatus))) {
        throw new Error('原生定时任务文件包含无效配置')
      }
      ids.add(raw.id)
      const item: AutomationDetail = {
        ...validateInput(raw), id: raw.id, source: 'uniagent', status: raw.status,
        nextRunAt: raw.nextRunAt, createdAt: raw.createdAt, updatedAt: raw.updatedAt,
        lastRunAt: raw.lastRunAt, lastSessionId: raw.lastSessionId,
        lastRunStatus: raw.lastRunStatus, lastRunError: typeof raw.lastRunError === 'string' ? raw.lastRunError : undefined
      }
      const consumed = isConsumedOnce(item)
      if (item.status === 'completed' && !consumed) throw new Error('原生定时任务文件包含无效的结束状态')
      if (item.nextRunAt === undefined && !consumed) {
        item.nextRunAt = nextRun(item.schedule!, Date.now(), item.dayMode)
        if (item.nextRunAt !== undefined) recovered = true
      }
      if (BUSY.has(item.lastRunStatus)) {
        recovered = true
        item.lastRunStatus = 'error'
        item.lastRunError = 'UniAgent 已重启，上次执行被中断'
      }
      if (consumed && item.status !== 'completed') { item.status = 'completed'; recovered = true }
      return item
    })
    migrateStoredPermissionDefaults(this.file, rows, items => {
      for (const [index, item] of items.entries()) {
        item.permissionMode = defaultPermissionForAgent(item.agentId)
        next[index].permissionMode = item.permissionMode
      }
    })
    if (recovered) atomicWrite(this.file, JSON.stringify(next, null, 2))
    this.items = next
    this.loaded = true
  }

  list(): AutomationDetail[] { this.load(); return structuredClone(this.items) }
  get(id: string): AutomationDetail | null { this.load(); return structuredClone(this.items.find(item => item.id === id) ?? null) }

  private commit(next: AutomationDetail[]): void {
    atomicWrite(this.file, JSON.stringify(next, null, 2))
    this.items = next
    try { this.runtime.changed() } catch (error) { this.runtime.onError(error) }
  }

  create(input: NativeAutomationInput): AutomationDetail {
    this.load()
    const fields = validateInput(input)
    const now = Date.now()
    const item: AutomationDetail = {
      ...fields, id: `uniagent:${randomUUID()}`, source: 'uniagent', status: 'active',
      createdAt: String(now), updatedAt: String(now), nextRunAt: requiredNextRun(fields, now)
    }
    this.commit([...this.items, item])
    return structuredClone(item)
  }

  update(id: string, patch: AutomationEditPatch, expectedUpdatedAt?: string): boolean {
    this.load()
    const current = this.items.find(item => item.id === id)
    if (!current) return false
    if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) {
      throw new Error('定时任务已被修改，请先重新查询最新配置后再更新')
    }
    if (patch.status !== undefined && patch.status !== 'active' && patch.status !== 'paused') {
      throw new Error('计划状态无效')
    }
    const fields = validateInput(mergeAutomationPatch(current as NativeAutomationInput, patch))
    const now = Date.now()
    const changedPlan = fields.schedule !== current.schedule || fields.dayMode !== current.dayMode
    if (patch.status !== undefined && current.status === 'completed' && !changedPlan) {
      throw new Error('一次性任务已执行，请重新设置未来的执行时间')
    }
    const status = patch.status ?? (changedPlan && current.status === 'completed' ? 'active' : current.status)
    const needsNextRun = changedPlan || (patch.status === 'active' && current.status !== 'active')
    const nextRunAt = needsNextRun ? requiredNextRun(fields, now) : current.nextRunAt
    // Multiple edits can share one millisecond; pending work still needs a new revision.
    this.commit(this.items.map(item => item.id === id ? {
      ...item, ...fields, updatedAt: String(Math.max(now, (Number(current.updatedAt) || 0) + 1)),
      status, nextRunAt
    } : item))
    return true
  }

  setStatus(id: string, status: 'active' | 'paused'): boolean {
    this.load()
    if (status !== 'active' && status !== 'paused') throw new Error('计划状态无效')
    const current = this.items.find(item => item.id === id)
    if (!current) return false
    if (current.status === 'completed') throw new Error('一次性任务已执行，请重新设置未来的执行时间')
    if (current.status === status) return true
    this.commit(this.items.map(item => item.id === id ? {
      ...item, status, updatedAt: String(Math.max(Date.now(), (Number(current.updatedAt) || 0) + 1)),
      nextRunAt: status === 'active' ? requiredNextRun(item as NativeAutomationInput) : item.nextRunAt
    } : item))
    return true
  }

  delete(id: string, expectedUpdatedAt?: string): boolean {
    this.load()
    const current = this.items.find(item => item.id === id)
    if (!current) return false
    if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) {
      throw new Error('定时任务已被修改，请先重新查询最新配置后再删除')
    }
    this.commit(this.items.filter(item => item.id !== id))
    return true
  }

  async retry(target: AutomationDetail): Promise<AutomationDetail> {
    this.load()
    if (target?.source !== 'uniagent') throw new Error('仅支持重试 UniAgent 原生定时任务')
    if (!this.started) throw new Error('定时任务尚未就绪，请稍后重试')
    const current = this.items.find(item => item.id === target.id)
    if (!current) throw new Error('定时任务不存在或已删除')
    if (current.lastRunStatus !== 'error' || this.pending.has(current.id)) throw new Error('当前没有可重试的失败执行，或任务正在执行')
    if (!Number.isFinite(target.lastRunAt) || target.lastRunAt !== current.lastRunAt || target.updatedAt !== current.updatedAt) {
      throw new Error('任务配置或上次执行已变化，请刷新后重试')
    }
    const task: AutomationDetail = { ...current, lastRunAt: Math.max(Date.now(), current.lastRunAt! + 1),
      lastRunStatus: 'running', lastSessionId: undefined, lastRunError: undefined }
    this.commit(this.items.map(item => item.id === task.id ? task : item))
    const token = {}
    this.pending.set(task.id, token)
    await this.execute(structuredClone(task), token, true)
    const result = this.get(task.id)
    if (!result) throw new Error('定时任务不存在或已删除')
    return result
  }

  start(): void {
    if (this.started) return
    this.load()
    this.started = true
    this.timer = setInterval(() => this.tick(), 15_000)
    this.timer.unref?.()
    this.tick()
  }

  stop(): void {
    this.started = false
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.pending.clear()
  }

  private tick(): void {
    if (!this.started) return
    const now = Date.now()
    for (const item of [...this.items]) {
      if (item.status !== 'active' || !item.nextRunAt || item.nextRunAt > now) continue
      try {
        const occupied = BUSY.has(item.lastRunStatus) || this.pending.has(item.id)
        if (occupied && parseScheduleExpression(item.schedule!).freq === 'once') continue
        const canRun = matchesAutomationDay(new Date(now), item.dayMode) === true
        const next = { ...item, nextRunAt: nextRun(item.schedule!, now, item.dayMode) }
        if (!occupied && canRun) {
          next.lastRunAt = now
          next.lastRunStatus = 'running'
          next.lastSessionId = undefined
          next.lastRunError = undefined
        }
        // Persist the consumed occurrence before starting Agent so a restart cannot replay it.
        this.commit(this.items.map(row => row.id === item.id ? next : row))
        if (!occupied && canRun) {
          const token = {}
          this.pending.set(item.id, token)
          void this.execute(structuredClone(next), token)
        }
      } catch (error) { this.runtime.onError(error) }
    }
  }

  private async execute(task: AutomationDetail, token: object, manual = false): Promise<void> {
    let spawned = false
    const isCurrent = (): boolean => {
      const item = this.items.find(item => item.id === task.id)
      return !!item && this.started && this.pending.get(task.id) === token && item.updatedAt === task.updatedAt && item.lastRunAt === task.lastRunAt &&
        (manual ? item.status === task.status : item.status === 'active' && matchesAutomationDay(new Date(Date.now()), item.dayMode) === true)
    }
    try {
      const session = await this.runtime.run(task, isCurrent)
      if (!session) {
        this.finishPending(task, '执行开始前计划或执行日期已变化')
        return
      }
      spawned = true
      const current = this.items.find(item => item.id === task.id)
      if (!current || current.lastRunAt !== task.lastRunAt) return
      this.commit(this.items.map(item => item.id === task.id ? { ...item, lastSessionId: session.id } : item))
      const status = this.runtime.getSession(session.id)?.status ?? session.status
      this.handleStatus(session.id, status)
      if (status === 'error') this.handleStatus(session.id, status, await this.runtime.getError(session.id))
    } catch (error) {
      try { if (!spawned) this.finishPending(task, error instanceof Error ? error.message : String(error)) }
      catch (writeError) { this.runtime.onError(writeError) }
      this.runtime.onError(error)
    } finally {
      if (this.pending.get(task.id) === token) this.pending.delete(task.id)
    }
  }

  private finishPending(task: AutomationDetail, error: string): void {
    if (!this.items.some(item => item.id === task.id && item.lastRunAt === task.lastRunAt)) return
    this.commit(this.items.map(item => item.id === task.id ? { ...item,
      status: isConsumedOnce(item) ? 'completed' : item.status, lastRunStatus: 'error', lastRunError: error } : item))
  }

  handleStatus(sessionId: string, status: SessionStatus, error?: string): void {
    const current = this.items.find(item => item.lastSessionId === sessionId)
    if (!current) return
    if (!BUSY.has(current.lastRunStatus) && !(current.lastRunStatus === 'error' && status === 'error' && error)) return
    const succeeded = status === 'idle' || status === 'completed'
    const failed = ['error', 'cancelled', 'interrupted', 'archived'].includes(status)
    const lastRunStatus = succeeded ? 'success' : failed ? 'error' : status === 'awaiting-approval' ? 'awaiting-approval' : 'running'
    const lastRunError = failed ? error || current.lastRunError || (status === 'error' ? 'Agent 执行失败，请查看执行会话' : '执行已中断') : undefined
    if (current.lastRunStatus === lastRunStatus && current.lastRunError === lastRunError) return
    this.commit(this.items.map(item => item.id === current.id ? { ...item,
      status: (succeeded || failed) && isConsumedOnce(item) ? 'completed' : item.status, lastRunStatus, lastRunError } : item))
  }
}
