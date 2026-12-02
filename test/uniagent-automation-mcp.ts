import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mergeAutomationPatch, prepareAutomationMcpPatch } from '../src/shared/automationOwnership'
import type { NativeAutomationInput, PermissionMode, Session } from '../src/shared/types'

const root = await mkdtemp(join(tmpdir(), 'uniagent-automation-mcp-'))
const originalNow = Date.now
let now = new Date(2026, 9, 29, 8).getTime()
Date.now = () => now
process.env.UNIAGENT_USER_DATA = root
const handoff = await import('../src/main/handoff')
const { NativeAutomations } = await import('../src/main/nativeAutomations')
const file = join(root, 'native-automations.json')
let changes = 0
let requests = 0
const runs: NativeAutomationInput[] = []
const runtime = {
  run: async (task: NativeAutomationInput, isCurrent: () => boolean) => {
    assert.equal(isCurrent(), true)
    runs.push(task)
    return { id: 'scheduled-session', status: 'idle' } as Session
  },
  getSession: () => undefined,
  getError: async () => undefined,
  changed: () => { changes++ },
  onError: (error: unknown) => { throw error }
}
const automations = new NativeAutomations(runtime, file)
const server = handoff.ensureHandoffServer()
handoff.writeHandoffCatalog(
  [],
  [],
  [],
  [
    { id: 'project', name: '测试空间', primaryDirectory: root, additionalDirectories: [] } as any,
    { id: 'project-2', name: '备用空间', primaryDirectory: root, additionalDirectories: [] } as any
  ],
  [
    { id: 'requirement', name: '测试需求', projectId: 'project', status: 'active' } as any,
    { id: 'archived', name: '归档需求', projectId: 'project', status: 'archived' } as any
  ]
)
const agents: Record<string, {
  available: boolean
  defaultModel: string
  permissions: PermissionMode[]
  models: Record<string, string[]>
}> = {
  codex: {
    available: true,
    defaultModel: 'model-1',
    permissions: ['read-only', 'full-access'],
    models: { 'model-1': ['low', 'high'], 'model-2': ['medium'] }
  },
  claude: {
    available: true,
    defaultModel: 'claude-sonnet',
    permissions: ['read-only', 'full-access'],
    models: { 'claude-sonnet': ['low', 'medium'] }
  },
  offline: {
    available: false,
    defaultModel: 'offline-1',
    permissions: ['read-only', 'full-access'],
    models: { 'offline-1': ['low'] }
  }
}
const activeRequirements = new Set(['requirement'])
const validProjects = new Set(['project', 'project-2'])
function validateLikeMain(input: NativeAutomationInput): NativeAutomationInput {
  const agent = agents[input.agentId]
  if (!agent || !agent.available) throw new Error('所选 Agent 当前不可用')
  const permissionMode = input.permissionMode ?? 'full-access'
  if (!agent.permissions.includes(permissionMode)) throw new Error('所选 Agent 不支持该权限模式')
  if (input.model && !agent.models[input.model]) throw new Error('所选模型已不可用，请重新选择')
  const efforts = agent.models[input.model || agent.defaultModel] || []
  if (input.reasoningEffort && !efforts.includes(input.reasoningEffort)) throw new Error('所选模型不支持该推理强度')
  if (input.taskScope?.kind === 'requirement') {
    if (!activeRequirements.has(input.taskScope.requirementId)) throw new Error('所选需求不可用，请重新选择')
  } else {
    const projectId = input.taskScope?.kind === 'space' ? input.taskScope.projectId : input.projectId
    if (!projectId || !validProjects.has(projectId)) throw new Error('请选择有效的空间')
  }
  return input
}

const child = spawn(process.execPath, [server], {
  env: { ...process.env, UNIAGENT_HANDOFF_INBOX: handoff.handoffInboxDir(),
    UNIAGENT_HANDOFF_RESULTS: handoff.handoffResultsDir(), UNIAGENT_CATALOG: join(root, 'mcp', 'catalog.json') },
  stdio: ['pipe', 'pipe', 'pipe']
})
let sequence = 0
let buffer = ''
let stderr = ''
const pending = new Map<number, (message: any) => void>()
child.stderr.on('data', chunk => { stderr += chunk.toString() })
child.stdout.on('data', chunk => {
  buffer += chunk.toString()
  let end: number
  while ((end = buffer.indexOf('\n')) >= 0) {
    const message = JSON.parse(buffer.slice(0, end))
    buffer = buffer.slice(end + 1)
    pending.get(message.id)?.(message)
  }
})
function rpc(method: string, params: unknown): Promise<any> {
  const id = ++sequence
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC ${id} timed out: ${stderr}`)) }, 5000)
    pending.set(id, message => { clearTimeout(timer); pending.delete(id); resolve(message) })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
  })
}
const call = (args: unknown) => rpc('tools/call', { name: 'uniagent_automation', arguments: args })
const input = {
  action: 'create', name: ' 每日审查 ', prompt: ' 检查项目并汇报风险 ', schedule: 'RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=30',
  agentId: 'codex', projectId: 'project', permissionMode: 'read-only', model: 'model-1', reasoningEffort: 'high'
}
let stop: (() => void) | undefined
try {
  const tools = (await rpc('tools/list', {})).result.tools
  const tool = tools.find((item: any) => item.name === 'uniagent_automation')
  assert.ok(tool, 'MCP must advertise scheduled task management')
  assert.match(tool.inputSchema.properties.schedule.description, /ONCE:/, 'MCP clients must discover the one-off schedule format')
  assert.deepEqual(tool.inputSchema.properties.action.enum, ['list', 'get', 'create', 'update', 'delete'])
  assert.deepEqual(tool.inputSchema.required, ['action'])
  assert.equal(tool.inputSchema.additionalProperties, false)
  assert.equal(tool.inputSchema.anyOf, undefined)
  assert.equal(tool.inputSchema.properties.id.type, 'string')
  assert.equal(tool.inputSchema.properties.expectedUpdatedAt.type, 'string')
  assert.deepEqual(tool.inputSchema.properties.status.enum, ['active', 'paused'])
  assert.deepEqual(tool.inputSchema.properties.clearFields.items.enum, ['model', 'reasoningEffort'])
  assert.equal(tool.inputSchema.properties.taskScope.oneOf.length, 2)
  const directory = (await rpc('tools/call', { name: 'uniagent_query', arguments: { action: 'list', type: 'requirement' } })).result
  assert.deepEqual(JSON.parse(directory.content[0].text), { requirements: [{ id: 'requirement', name: '测试需求', projectId: 'project', status: 'active' }] })
  const detail = (await rpc('tools/call', { name: 'uniagent_query', arguments: { action: 'detail', type: 'requirement', id: 'requirement' } })).result
  assert.equal(JSON.parse(detail.content[0].text).item.projectId, 'project')
  stop = handoff.watchAutomationInbox({
    list: () => {
      requests++
      return automations.list()
    },
    get: id => {
      requests++
      return automations.get(id)
    },
    create: args => {
      requests++
      return automations.create(validateLikeMain(args))
    },
    update: ({ id, patch, expectedUpdatedAt, clearFields }) => {
      requests++
      const current = automations.get(id)
      if (!current) throw new Error('未找到指定的定时任务')
      if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) {
        throw new Error('定时任务已被修改，请先重新查询最新配置后再更新')
      }
      const effectivePatch = prepareAutomationMcpPatch(current, patch, clearFields)
      if (!(Object.keys(effectivePatch).length === 1 && effectivePatch.status === 'paused')) {
        validateLikeMain(mergeAutomationPatch(current as NativeAutomationInput, effectivePatch))
      }
      if (!automations.update(id, effectivePatch, expectedUpdatedAt)) {
        throw new Error('定时任务不存在或已删除')
      }
      const updated = automations.get(id)
      if (!updated) throw new Error('定时任务不存在或已删除')
      return updated
    },
    delete: ({ id, expectedUpdatedAt }) => {
      requests++
      const current = automations.get(id)
      if (!current) throw new Error('未找到指定的定时任务')
      if (!automations.delete(id, expectedUpdatedAt)) {
        throw new Error('定时任务不存在或已删除')
      }
      return current
    }
  })

  for (const invalid of [null, [], 'wrong', {}, { ...input, action: 'unknown' }, { ...input, action: 'delete' }, { ...input, extra: true },
    { ...input, id: 'uniagent:1' }, { ...input, status: 'paused' }, { ...input, expectedUpdatedAt: '1' },
    { ...input, clearFields: ['model'] },
    { ...input, name: ' ' }, { ...input, prompt: '' }, { ...input, schedule: 123 },
    { ...input, agentId: undefined }, { ...input, projectId: '' }, { ...input, permissionMode: 'root' },
    { ...input, model: 1 }, { ...input, reasoningEffort: 'extreme' }, { ...input, dayMode: 'weekdays' },
    { ...input, projectId: undefined }, { ...input, taskScope: null }, { ...input, taskScope: [] },
    { ...input, taskScope: { kind: 'requirement', requirementId: 'requirement' } },
    { ...input, projectId: undefined, taskScope: { kind: 'requirement', requirementId: '' } },
    { ...input, projectId: undefined, taskScope: { kind: 'requirement', requirementId: 'requirement', extra: true } },
    { action: 'list', id: 'uniagent:1' },
    { action: 'get' }, { action: 'get', id: ' ' }, { action: 'get', id: 'uniagent:1', extra: true },
    { action: 'delete' }, { action: 'delete', id: ' ' },
    { action: 'delete', id: 'uniagent:1', expectedUpdatedAt: ' ' },
    { action: 'delete', id: 'uniagent:1', name: 'extra' },
    { action: 'update' }, { action: 'update', id: ' ' }, { action: 'update', id: 'uniagent:1' },
    { action: 'update', id: 'uniagent:1', expectedUpdatedAt: '100' },
    { action: 'update', id: 'uniagent:1', expectedUpdatedAt: ' ', name: 'x' },
    { action: 'update', id: 'uniagent:1', status: 'completed' },
    { action: 'update', id: 'uniagent:1', extra: true },
    { action: 'update', id: 'uniagent:1', clearFields: [] },
    { action: 'update', id: 'uniagent:1', clearFields: ['name'] },
    { action: 'update', id: 'uniagent:1', clearFields: ['model', 'model'] },
    { action: 'update', id: 'uniagent:1', model: '', clearFields: ['model'] },
    { action: 'update', id: 'uniagent:1', projectId: 'project', taskScope: { kind: 'requirement', requirementId: 'requirement' } }]) {
    assert.equal((await call(invalid)).error?.code, -32602, JSON.stringify(invalid))
  }
  assert.equal(requests, 0, 'malformed arguments must never reach the main process')

  const emptyList = await call({ action: 'list' })
  assert.equal(emptyList.result.isError, undefined)
  assert.deepEqual(JSON.parse(emptyList.result.content[0].text), {
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    automations: []
  })
  const missingGet = await call({ action: 'get', id: 'uniagent:missing' })
  assert.equal(missingGet.result.isError, true)
  assert.match(missingGet.result.content[0].text, /未找到/)
  const missingDelete = await call({ action: 'delete', id: 'uniagent:missing' })
  assert.equal(missingDelete.result.isError, true)
  assert.match(missingDelete.result.content[0].text, /未找到/)
  for (const actionArgs of [
    { action: 'get', id: 'codex:native-1' },
    { action: 'update', id: 'codex:native-1', name: '不允许' },
    { action: 'delete', id: 'codex:native-1' }
  ]) {
    const nonNative = await call(actionArgs)
    assert.equal(nonNative.result.isError, true)
    assert.match(nonNative.result.content[0].text, /仅支持.*uniagent:/)
  }

  for (const schedule of ['not-a-schedule', '*/5 * * * *', '0 24 * * *', 'RRULE:FREQ=HOURLY']) {
    const response = await call({ ...input, schedule })
    assert.equal(response.result.isError, true)
    assert.match(response.result.content[0].text, /有效的执行计划/)
  }
  const unavailable = await call({ ...input, agentId: 'offline' })
  assert.equal(unavailable.result.isError, true)
  assert.match(unavailable.result.content[0].text, /Agent 当前不可用/)
  assert.equal(automations.list().length, 0, 'rejected creation must not persist a task')
  assert.equal(changes, 0)

  for (const taskScope of [{ kind: 'space', projectId: 'project' }, { kind: 'requirement', requirementId: 'requirement' }]) {
    const response = await call({ ...input, projectId: undefined, taskScope })
    assert.equal(response.result.isError, undefined)
    const created = JSON.parse(response.result.content[0].text)
    assert.deepEqual(created.taskScope, taskScope)
    assert.equal(created.projectId, taskScope.kind === 'space' ? 'project' : undefined)
    assert.deepEqual(automations.get(created.id)?.taskScope, taskScope)
    automations.delete(created.id)
  }
  changes = 0

  for (const schedule of ['ONCE:2026-10-28T09:00:00+08:00', 'ONCE:2026-02-30T09:00:00Z',
    'ONCE:2026-10-31T09:30:00']) {
    const response = await call({ ...input, schedule })
    assert.equal(response.result.isError, true, schedule)
  }
  const oneOffTime = new Date(Date.now() + 30 * 60_000)
  const onceResponse = await call({ ...input, schedule: `ONCE:${oneOffTime.toISOString()}` })
  const once = JSON.parse(onceResponse.result.content[0].text)
  assert.equal(once.nextRunAt, oneOffTime.getTime(), 'MCP must persist the exact one-off instant')
  assert.equal(once.nextRunAtIso, oneOffTime.toISOString())
  assert.equal(once.dayMode, 'all')
  assert.equal(automations.get(once.id)?.schedule, `ONCE:${oneOffTime.toISOString()}`)
  const filteredOnce = await call({ ...input, schedule: once.schedule, dayMode: 'workday' })
  assert.equal(filteredOnce.result.isError, true)
  assert.match(filteredOnce.result.content[0].text, /一次性.*筛选/)
  automations.delete(once.id)
  changes = 0

  for (const [schedule, dayMode] of [[input.schedule, 'workday'], ['30 9 * * 1-5', 'all'], ['0 15 10 1,15 * *', 'non-workday']]) {
    const response = await call({ ...input, schedule, dayMode })
    assert.equal(response.result.isError, undefined)
    const created = JSON.parse(response.result.content[0].text)
    assert.match(created.id, /^uniagent:/)
    assert.equal(created.source, 'uniagent')
    assert.equal(created.status, 'active')
    assert.equal(created.dayMode, dayMode)
    assert.equal(created.name, input.name.trim())
    assert.equal(created.prompt, input.prompt.trim())
    for (const key of ['schedule', 'agentId', 'projectId', 'permissionMode', 'model', 'reasoningEffort']) {
      assert.equal(created[key], key === 'schedule' ? schedule : input[key as keyof typeof input])
    }
    assert.ok(created.nextRunAt > Date.now())
    assert.equal(created.nextRunAtIso, new Date(created.nextRunAt).toISOString())
    assert.equal(created.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone)
    const date = new Date(created.nextRunAt)
    assert.equal(date.getHours(), schedule.startsWith('0 ') ? 10 : 9)
    assert.equal(date.getMinutes(), schedule.startsWith('0 ') ? 15 : 30)
    assert.deepEqual(automations.get(created.id), JSON.parse(await readFile(file, 'utf8')).find((row: any) => row.id === created.id))
  }
  const { model: _model, reasoningEffort: _effort, permissionMode: _permissionMode, ...defaultInput } = input
  const defaultResponse = await call(defaultInput)
  const defaultTask = JSON.parse(defaultResponse.result.content[0].text)
  assert.equal(defaultTask.dayMode, 'all')
  assert.equal(defaultTask.model, undefined)
  assert.equal(defaultTask.reasoningEffort, undefined)
  assert.equal(defaultTask.permissionMode, 'full-access', 'MCP creation without a permission uses the highest default')
  assert.equal(changes, 4, 'creation must notify the existing automation UI once per task')

  // List & Get after creation
  const populatedList = JSON.parse((await call({ action: 'list' })).result.content[0].text)
  assert.equal(populatedList.automations.length, 4)
  assert.equal(populatedList.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone)
  const primaryId = populatedList.automations[0].id
  const fetched = JSON.parse((await call({ action: 'get', id: primaryId })).result.content[0].text)
  assert.equal(fetched.id, primaryId)
  assert.equal(fetched.nextRunAtIso, new Date(fetched.nextRunAt).toISOString())

  // Partial update: name & prompt preserve other fields & nextRunAt
  changes = 0
  const renameRes = await call({
    action: 'update',
    id: primaryId,
    expectedUpdatedAt: fetched.updatedAt,
    name: '  每日深查  ',
    prompt: '  核对代码风险并总结  '
  })
  assert.equal(renameRes.result.isError, undefined)
  const renamed = JSON.parse(renameRes.result.content[0].text)
  assert.equal(renamed.name, '每日深查')
  assert.equal(renamed.prompt, '核对代码风险并总结')
  assert.equal(renamed.schedule, fetched.schedule)
  assert.equal(renamed.dayMode, fetched.dayMode)
  assert.equal(renamed.nextRunAt, fetched.nextRunAt)
  assert.equal(renamed.model, fetched.model)
  assert.equal(renamed.reasoningEffort, fetched.reasoningEffort)
  assert.notEqual(renamed.updatedAt, fetched.updatedAt)
  assert.equal(changes, 1)

  // Stale expectedUpdatedAt must reject without mutating disk or firing changed
  const diskBeforeStale = await readFile(file, 'utf8')
  const staleRes = await call({
    action: 'update',
    id: primaryId,
    expectedUpdatedAt: fetched.updatedAt,
    name: '过期并发更新'
  })
  assert.equal(staleRes.result.isError, true)
  assert.match(staleRes.result.content[0].text, /已被修改/)
  assert.equal(await readFile(file, 'utf8'), diskBeforeStale)
  assert.equal(changes, 1)

  // Schedule & dayMode updates recalculate nextRunAt
  const emptyCalendarCron = await call({
    action: 'update',
    id: primaryId,
    schedule: '15 10 * * 1-5',
    dayMode: 'non-workday'
  })
  assert.equal(emptyCalendarCron.result.isError, true)
  assert.match(emptyCalendarCron.result.content[0].text, /调休日历/)

  const cronUpdated = JSON.parse((await call({
    action: 'update',
    id: primaryId,
    schedule: '15 10 * * *',
    dayMode: 'non-workday'
  })).result.content[0].text)
  assert.equal(cronUpdated.schedule, '15 10 * * *')
  assert.equal(cronUpdated.dayMode, 'non-workday')
  assert.notEqual(cronUpdated.nextRunAt, renamed.nextRunAt)

  const dayModeAllUpdated = JSON.parse((await call({
    action: 'update',
    id: primaryId,
    dayMode: 'all'
  })).result.content[0].text)
  assert.equal(dayModeAllUpdated.dayMode, 'all')
  assert.notEqual(dayModeAllUpdated.nextRunAt, cronUpdated.nextRunAt)

  // Scope switching: space -> requirement -> space (taskScope) -> space (legacy projectId)
  const reqScoped = JSON.parse((await call({
    action: 'update',
    id: primaryId,
    taskScope: { kind: 'requirement', requirementId: 'requirement' }
  })).result.content[0].text)
  assert.deepEqual(reqScoped.taskScope, { kind: 'requirement', requirementId: 'requirement' })
  assert.equal(reqScoped.projectId, undefined)
  const spaceScoped = JSON.parse((await call({
    action: 'update',
    id: primaryId,
    taskScope: { kind: 'space', projectId: 'project-2' }
  })).result.content[0].text)
  assert.deepEqual(spaceScoped.taskScope, { kind: 'space', projectId: 'project-2' })
  assert.equal(spaceScoped.projectId, 'project-2')
  const legacyScoped = JSON.parse((await call({
    action: 'update',
    id: primaryId,
    projectId: 'project'
  })).result.content[0].text)
  assert.deepEqual(legacyScoped.taskScope, { kind: 'space', projectId: 'project' })
  assert.equal(legacyScoped.projectId, 'project')

  // Model, reasoningEffort, clearFields, empty model string, and agentId switches
  const modelUpdated = JSON.parse((await call({
    action: 'update',
    id: primaryId,
    model: 'model-2',
    reasoningEffort: 'medium'
  })).result.content[0].text)
  assert.equal(modelUpdated.model, 'model-2')
  assert.equal(modelUpdated.reasoningEffort, 'medium')

  const clearedBoth = JSON.parse((await call({
    action: 'update',
    id: primaryId,
    clearFields: ['model', 'reasoningEffort']
  })).result.content[0].text)
  assert.equal(clearedBoth.model, undefined)
  assert.equal(clearedBoth.reasoningEffort, undefined)

  const clearedByEmptyString = JSON.parse((await call({
    action: 'update',
    id: primaryId,
    model: 'model-1',
    reasoningEffort: 'low'
  })).result.content[0].text)
  assert.equal(clearedByEmptyString.model, 'model-1')
  const modelReset = JSON.parse((await call({
    action: 'update',
    id: primaryId,
    model: ''
  })).result.content[0].text)
  assert.equal(modelReset.model, undefined)
  assert.equal(modelReset.reasoningEffort, 'low')

  const switchedAgent = JSON.parse((await call({
    action: 'update',
    id: primaryId,
    agentId: 'claude',
    permissionMode: 'full-access'
  })).result.content[0].text)
  assert.equal(switchedAgent.agentId, 'claude')
  assert.equal(switchedAgent.permissionMode, 'full-access')
  assert.equal(switchedAgent.model, undefined, 'switching agent resets unspecified model')
  assert.equal(switchedAgent.reasoningEffort, undefined, 'switching agent resets unspecified reasoningEffort')

  const switchedBackExplicit = JSON.parse((await call({
    action: 'update',
    id: primaryId,
    agentId: 'codex',
    model: 'model-2',
    reasoningEffort: 'medium',
    permissionMode: 'read-only'
  })).result.content[0].text)
  assert.equal(switchedBackExplicit.agentId, 'codex')
  assert.equal(switchedBackExplicit.model, 'model-2')
  assert.equal(switchedBackExplicit.reasoningEffort, 'medium')
  assert.equal(switchedBackExplicit.permissionMode, 'read-only')

  const diskBeforeOfflineAgent = await readFile(file, 'utf8')
  const offlineAgentSwitch = await call({
    action: 'update',
    id: primaryId,
    agentId: 'offline'
  })
  assert.equal(offlineAgentSwitch.result.isError, true)
  assert.match(offlineAgentSwitch.result.content[0].text, /Agent 当前不可用/)
  assert.equal(await readFile(file, 'utf8'), diskBeforeOfflineAgent)

  // Periodic -> ONCE auto-resets dayMode to all, while explicit dayMode=workday is rejected
  const workdayPeriodic = JSON.parse((await call({
    ...input,
    name: '周期切一次性测试',
    dayMode: 'workday'
  })).result.content[0].text)
  const explicitInvalidOnce = await call({
    action: 'update',
    id: workdayPeriodic.id,
    schedule: `ONCE:${new Date(now + 45 * 60_000).toISOString()}`,
    dayMode: 'workday'
  })
  assert.equal(explicitInvalidOnce.result.isError, true)
  assert.match(explicitInvalidOnce.result.content[0].text, /一次性.*筛选/)
  const onceFutureMs = now + 45 * 60_000
  const autoResetOnce = JSON.parse((await call({
    action: 'update',
    id: workdayPeriodic.id,
    schedule: `ONCE:${new Date(onceFutureMs).toISOString()}`
  })).result.content[0].text)
  assert.equal(autoResetOnce.dayMode, 'all')
  assert.equal(autoResetOnce.nextRunAt, onceFutureMs)

  // Status transitions: pause, resume, pure pause while agent offline, expired paused one-off, completed one-off
  const pausedPeriodic = JSON.parse((await call({
    action: 'update',
    id: primaryId,
    status: 'paused'
  })).result.content[0].text)
  assert.equal(pausedPeriodic.status, 'paused')
  const resumedPeriodic = JSON.parse((await call({
    action: 'update',
    id: primaryId,
    status: 'active'
  })).result.content[0].text)
  assert.equal(resumedPeriodic.status, 'active')
  assert.ok(resumedPeriodic.nextRunAt! > now)

  // Pure pause succeeds even if the task's agent is currently offline
  agents.codex.available = false
  try {
    const offlinePaused = JSON.parse((await call({
      action: 'update',
      id: autoResetOnce.id,
      status: 'paused'
    })).result.content[0].text)
    assert.equal(offlinePaused.status, 'paused')
  } finally {
    agents.codex.available = true
  }

  // Advance past one-off scheduled time while paused -> resume alone fails, atomic schedule+status succeeds in 1 change
  now = onceFutureMs + 60_000
  const expiredResume = await call({
    action: 'update',
    id: autoResetOnce.id,
    status: 'active'
  })
  assert.equal(expiredResume.result.isError, true)
  assert.match(expiredResume.result.content[0].text, /未来|已过/)
  const changesBeforeRearm = changes
  const nextOnceMs = now + 60_000
  const atomicRearm = JSON.parse((await call({
    action: 'update',
    id: autoResetOnce.id,
    schedule: `ONCE:${new Date(nextOnceMs).toISOString()}`,
    status: 'active'
  })).result.content[0].text)
  assert.equal(atomicRearm.status, 'active')
  assert.equal(atomicRearm.nextRunAt, nextOnceMs)
  assert.equal(changes, changesBeforeRearm + 1)

  // Completed one-off: name edit keeps completed, status-only fails, future schedule rearms, schedule+paused keeps paused
  now = nextOnceMs
  automations.start()
  for (let i = 0; !automations.get(autoResetOnce.id)?.lastSessionId && i < 100; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  automations.handleStatus('scheduled-session', 'idle')
  automations.stop()
  runs.length = 0
  assert.equal(automations.get(autoResetOnce.id)?.status, 'completed')

  const completedRename = JSON.parse((await call({
    action: 'update',
    id: autoResetOnce.id,
    name: '已完成保留记录'
  })).result.content[0].text)
  assert.equal(completedRename.status, 'completed')
  assert.equal(completedRename.name, '已完成保留记录')

  const completedStatusOnly = await call({
    action: 'update',
    id: autoResetOnce.id,
    status: 'paused'
  })
  assert.equal(completedStatusOnly.result.isError, true)
  assert.match(completedStatusOnly.result.content[0].text, /一次性.*执行|重新.*时间/)

  const rearmMs1 = now + 120_000
  const completedRearmed = JSON.parse((await call({
    action: 'update',
    id: autoResetOnce.id,
    schedule: `ONCE:${new Date(rearmMs1).toISOString()}`
  })).result.content[0].text)
  assert.equal(completedRearmed.status, 'active')
  assert.equal(completedRearmed.nextRunAt, rearmMs1)

  now = rearmMs1
  automations.start()
  for (let i = 0; !automations.get(autoResetOnce.id)?.lastSessionId && i < 100; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  automations.handleStatus('scheduled-session', 'idle')
  automations.stop()
  runs.length = 0
  assert.equal(automations.get(autoResetOnce.id)?.status, 'completed')

  const rearmMs2 = now + 120_000
  const rearmedPaused = JSON.parse((await call({
    action: 'update',
    id: autoResetOnce.id,
    schedule: `ONCE:${new Date(rearmMs2).toISOString()}`,
    status: 'paused'
  })).result.content[0].text)
  assert.equal(rearmedPaused.status, 'paused')
  assert.equal(rearmedPaused.nextRunAt, rearmMs2)

  // Delete: stale expectedUpdatedAt rejection, offline-agent deletion, and completed one-off deletion
  const secondaryTask = populatedList.automations[1]
  const diskBeforeDeleteMismatch = await readFile(file, 'utf8')
  const changesBeforeDeleteMismatch = changes
  const staleDelete = await call({
    action: 'delete',
    id: secondaryTask.id,
    expectedUpdatedAt: '0'
  })
  assert.equal(staleDelete.result.isError, true)
  assert.match(staleDelete.result.content[0].text, /已被修改/)
  assert.equal(await readFile(file, 'utf8'), diskBeforeDeleteMismatch)
  assert.equal(changes, changesBeforeDeleteMismatch)

  agents.codex.available = false
  try {
    const deleteRes = await call({
      action: 'delete',
      id: secondaryTask.id,
      expectedUpdatedAt: secondaryTask.updatedAt
    })
    assert.equal(deleteRes.result.isError, undefined)
    const deletedPayload = JSON.parse(deleteRes.result.content[0].text)
    assert.equal(deletedPayload.deleted, true)
    assert.equal(deletedPayload.id, secondaryTask.id)
    assert.equal(deletedPayload.task.id, secondaryTask.id)
    assert.equal(deletedPayload.task.timezone, Intl.DateTimeFormat().resolvedOptions().timeZone)
    assert.equal(deletedPayload.task.nextRunAtIso, new Date(secondaryTask.nextRunAt).toISOString())
    assert.equal(changes, changesBeforeDeleteMismatch + 1)
    assert.equal(automations.get(secondaryTask.id), null)
    assert.equal(automations.list().some(item => item.id === secondaryTask.id), false)
    assert.equal(JSON.parse(await readFile(file, 'utf8')).some((row: any) => row.id === secondaryTask.id), false)
  } finally {
    agents.codex.available = true
  }
  const getAfterDelete = await call({ action: 'get', id: secondaryTask.id })
  assert.equal(getAfterDelete.result.isError, true)
  assert.match(getAfterDelete.result.content[0].text, /未找到/)
  const deleteAgain = await call({ action: 'delete', id: secondaryTask.id })
  assert.equal(deleteAgain.result.isError, true)
  assert.match(deleteAgain.result.content[0].text, /未找到/)

  // Re-activate & complete the one-off task, then delete it while status=completed
  await call({ action: 'update', id: autoResetOnce.id, status: 'active' })
  now = rearmMs2
  automations.start()
  for (let i = 0; !automations.get(autoResetOnce.id)?.lastSessionId && i < 100; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  automations.handleStatus('scheduled-session', 'idle')
  automations.stop()
  runs.length = 0
  assert.equal(automations.get(autoResetOnce.id)?.status, 'completed')
  const deleteCompleted = JSON.parse((await call({
    action: 'delete',
    id: autoResetOnce.id
  })).result.content[0].text)
  assert.equal(deleteCompleted.deleted, true)
  assert.equal(deleteCompleted.id, autoResetOnce.id)
  assert.equal(deleteCompleted.task.status, 'completed')
  assert.equal(automations.get(autoResetOnce.id), null)

  assert.deepEqual(await readdir(join(handoff.handoffResultsDir(), 'automations')), [], 'receipts must be consumed')
  assert.equal((await readdir(handoff.handoffInboxDir())).filter(name => name.endsWith('.json')).length, 0,
    'automation requests must not become immediate handoff tasks')

  const saved = JSON.parse(await readFile(file, 'utf8'))
  saved[0].nextRunAt = Date.now() - 1000
  await writeFile(file, JSON.stringify(saved))
  const restored = new NativeAutomations(runtime, file)
  try {
    restored.start()
    for (let i = 0; !restored.get(saved[0].id)?.lastSessionId && i < 100; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(runs.length, 1)
    assert.equal(runs[0].prompt, '核对代码风险并总结')
    assert.equal(runs[0].projectId, 'project')
    assert.equal(runs[0].permissionMode, 'read-only')
    assert.equal(runs[0].model, 'model-2')
    assert.equal(runs[0].reasoningEffort, 'medium')
    assert.equal(restored.get(saved[0].id)?.lastSessionId, 'scheduled-session')
    assert.equal(restored.get(saved[0].id)?.lastRunStatus, 'success')
  } finally { restored.stop() }
} finally {
  stop?.()
  child.kill()
  handoff.handoffTaskStore.close()
  Date.now = originalNow
  await rm(root, { recursive: true, force: true })
}
console.log('uniagent-automation-mcp: ok')
