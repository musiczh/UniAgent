import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { RouterDatabase } from '../src/main/router/database'
import { RouterController } from '../src/main/router/controller'
import { routerMcpServers } from '../src/main/router/mcp'
import { DEFAULT_ROUTER_CONFIG } from '../src/shared/router'
import { routerTargetVersion } from '../src/main/router/target'
import type { RouterStore } from '../src/main/router/store'
import type { AgentDef, Session, UAEvent } from '../src/shared/types'
import { readRouterTarget } from './fixtures/router-reading'

const root = await mkdtemp(join(tmpdir(), 'ua-router-team-')), db = new RouterDatabase(join(root, 'router.sqlite'))
const store = new Proxy({} as RouterStore, { get(_, key: string) { return async (...args: unknown[]) => (db[key as keyof RouterDatabase] as Function).apply(db, args) } })
let config = { ...DEFAULT_ROUTER_CONFIG, enabled: true }
const createdTeamTasks: Array<{ teamId: string; requestId: string; action: string }> = []
let newTasks = 0, accepted = 0, sends = 0, recoverTaskResult: Session | undefined
let teamAvailable = true, failTeamCreation: unknown
const agent = { id: 'deepseek', name: 'DeepSeek Harness', adapter: 'deepseek', installed: true, models: [{ id: config.model, label: 'Flash', efforts: ['max'] }], capabilities: { auxiliarySystemPrompt: true, protocol: 'web' } } as AgentDef
const target: Session = { id: 'task-images', title: '图片漏显', config: { agentId: 'codex', model: 'gpt', projectId: 'ua', workdir: root }, status: 'running', createdAt: 1 }
const leader: Session = { id: 'team-leader', title: '成功率二期 · 团队任务', config: { agentId: 'codex', model: 'gpt', projectId: 'ua', workdir: root }, status: 'idle', createdAt: 2 }
const sessions = new Map([[target.id, target], [leader.id, leader]])
const events = new Map<string, UAEvent[]>()
const acceptedInputs: unknown[][] = []
const orchestrator = {
  getSessionById: (id: string) => sessions.get(id), managedSessions: () => [...sessions.values()], getEvents: async (id: string) => events.get(id) || [],
  createRouterDraft: (value: Session['config'], id: string) => { if (!sessions.has(id)) sessions.set(id, { id, title: 'RouterAgent', config: value, status: 'draft', createdAt: 1 }); return sessions.get(id)! },
  updateSessionConfig: (id: string, patch: Partial<Session['config']>) => { Object.assign(sessions.get(id)!.config, patch); return sessions.get(id)! },
  sendMessage: async (id: string) => { sends++; sessions.get(id)!.status = 'running' },
  acceptRoutedInput: async (...args: unknown[]) => { acceptedInputs.push(args); accepted++; return { status: 'queued' as const } },
  appendSystemNotice: () => {}, interrupt: () => {}
}
const objects = async () => [{ id: 'ua', kind: 'space' as const, title: 'UniAgent', summary: '应用', projectId: 'ua', version: '1' },
  { id: target.id, kind: 'task' as const, title: target.title, summary: '修复历史图片漏显', projectId: 'ua', version: routerTargetVersion(target), busy: true, execution: target.config, lastBusinessUpdatedAt: Date.now(),
    sources: [{ ref: 'input:images', title: '原任务方案', text: '继续定位退出重启后历史图片漏显，保留原有图片存储方案。', at: 1 }] }]
const controller = new RouterController(store, {
  agents: () => [agent], config: () => config, saveConfig: next => { config = next }, orchestrator: orchestrator as any, objects,
  newTask: async () => { newTasks++; return target },
  newTeamTask: async (request, decision, teamId) => {
    createdTeamTasks.push({ teamId, requestId: request.requestId, action: decision.action })
    if (failTeamCreation) throw failTeamCreation
    return leader
  },
  team: teamId => teamId === 'team-active' ? { id: teamId, name: '成功流', available: teamAvailable, ...(teamAvailable ? {} : { reason: 'Leader Agent 当前不可用' }) } : undefined,
  recoverTask: async () => recoverTaskResult,
  changed: () => {}, error: () => {}
}, root)
async function waitFor(check: () => Promise<boolean>) { for (let i = 0; i < 150; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)) } throw Error('router_team_timeout') }
async function call(name: string, args: unknown) { const id = (await controller.snapshot()).sessionId!, server = routerMcpServers(id)![0], env = Object.fromEntries(server.env.map(row => [row.name, row.value])); return (await fetch(env.UNIAGENT_ROUTER_ENDPOINT, { method: 'POST', headers: { authorization: 'Bearer ' + env.UNIAGENT_ROUTER_TOKEN }, body: JSON.stringify({ name, arguments: args }) })).json() }
async function end() { const id = (await controller.snapshot()).sessionId!; sessions.get(id)!.status = 'idle'; await controller.event({ sessionId: id, seq: sends, ts: 1, type: 'turn_completed', state: 'success', payload: {} }) }
try {
  await controller.recover()
  await assert.rejects(controller.submit({ requestId: randomUUID(), prompt: '未知团队', team: { teamId: 'team-missing' } }), /不存在或已被删除/)
  teamAvailable = false
  await assert.rejects(controller.submit({ requestId: randomUUID(), prompt: '不可用团队', team: { teamId: 'team-active' } }), /Leader Agent 当前不可用/)
  teamAvailable = true

  const id = randomUUID()
  await controller.submit({ requestId: id, prompt: '排查 Android 模板商业化拦截', team: { teamId: 'team-active', workspaceSelection: { mode: 'worktree', baseRef: 'HEAD', requestId: randomUUID() } } })
  const stored = db.request(id)!
  assert.deepEqual(stored.team?.teamId, 'team-active', '团队执行方随请求持久化')
  assert.equal(stored.execution, undefined, '团队请求不携带单 Agent 执行配置')
  await waitFor(async () => db.request(id)?.state === 'routing')
  await waitFor(async () => sends === 1)
  const query = await readRouterTarget(call, id, { kind: 'space', projectId: 'ua' })
  const created = await call('router_assign_task', { requestId: id, version: query.value.version, action: 'create_task_in_space', projectId: 'ua', reason: '独立的新目标', ...query.assignment })
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.equal(created.value.state, 'bound')
  assert.equal(created.value.delivery, 'accepted', '团队创建完成即视为 Leader 已接收本轮输入')
  assert.equal(created.value.taskId, leader.id, '分配目标指向团队 Leader 会话')
  assert.deepEqual(createdTeamTasks, [{ teamId: 'team-active', requestId: id, action: 'create_task_in_space' }], '新建任务按团队创建')
  assert.equal(newTasks, 0, '团队请求不再创建单 Agent 任务')
  await end()

  const reuseId = randomUUID()
  await controller.submit({ requestId: reuseId, prompt: '继续修复历史图片漏显', team: { teamId: 'team-active' } })
  await waitFor(async () => db.request(reuseId)?.state === 'routing')
  const reuseQuery = await readRouterTarget(call, reuseId, { kind: 'space', projectId: 'ua' }, target.id)
  const reused = await call('router_assign_task', { requestId: reuseId, version: reuseQuery.value.version, action: 'reuse_task', taskId: target.id, reason: '同目标', ...reuseQuery.assignment, reuseAssessment: reuseQuery.assessment })
  assert.equal(reused.ok, true, JSON.stringify(reused))
  assert.equal(reused.value.state, 'bound')
  assert.equal(accepted, 1, '复用已有任务仍走原投递链路')
  assert.equal(createdTeamTasks.length, 1, '复用已有任务时不创建团队任务')
  await end()

  const failedId = randomUUID()
  failTeamCreation = new Error('团队环境准备失败')
  await controller.submit({ requestId: failedId, prompt: '团队创建失败', team: { teamId: 'team-active' } })
  await waitFor(async () => db.request(failedId)?.state === 'routing')
  const failedQuery = await readRouterTarget(call, failedId, { kind: 'space', projectId: 'ua' })
  recoverTaskResult = undefined
  const failed = await call('router_assign_task', { requestId: failedId, version: failedQuery.value.version, action: 'create_task_in_space', projectId: 'ua', reason: '独立的新目标', ...failedQuery.assignment })
  assert.equal(failed.ok, true, JSON.stringify(failed))
  assert.equal(failed.value.state, 'failed')
  assert.equal(failed.value.delivery, 'failed', '团队创建失败不进入 unknown 重发核对')
  assert.match(String(failed.value.error), /团队环境准备失败/)
  assert.equal(createdTeamTasks.length, 2, '失败后不会静默改投单 Agent 任务')
  failTeamCreation = undefined
  await end()

  // 上次退出时停在 committing：按创建回执核对团队任务，已创建则绑定，不重复创建。
  const committingId = randomUUID()
  const pending = db.register({ requestId: committingId, prompt: '退出前正在创建团队任务', team: { teamId: 'team-active' } }, config)
  db.update(committingId, pending.version, { state: 'committing', decision: { action: 'create_task_in_space', projectId: 'ua', reason: '中断前已确定归属' }, delivery: 'dispatching' })
  recoverTaskResult = leader
  const recovered = new RouterController(store, {
    agents: () => [agent], config: () => config, saveConfig: next => { config = next }, orchestrator: orchestrator as any, objects,
    newTask: async () => { newTasks++; return target }, newTeamTask: async () => { throw new Error('恢复时不得静默重建') },
    team: teamId => ({ id: teamId, name: '成功流', available: true }), recoverTask: async () => recoverTaskResult, changed: () => {}, error: () => {}
  }, root)
  try {
    await recovered.recover()
    const restored = db.request(committingId)!
    assert.equal(restored.state, 'bound')
    assert.equal(restored.delivery, 'accepted')
    assert.equal(restored.targetId, leader.id)
  } finally { await recovered.close() }
  console.log('Router team: persisted team executor, team task creation on new assignment, reuse keeps original task, explicit failures and restart reconciliation')
} finally { await controller.close() }
