import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { resolveAutomationTaskConfig, resolveTaskCreationScope } from '../src/main/taskScope.ts'
import { RouterContextService } from '../src/main/router/context.ts'
import { RouterDatabase } from '../src/main/router/database.ts'
import { DEFAULT_ROUTER_CONFIG } from '../src/shared/router.ts'
import type { NativeAutomationInput, Project } from '../src/shared/types.ts'
import type { Requirement } from '../src/shared/requirementTypes.ts'

const now = Date.now()
const requirement = (id: string, projectId: string | undefined): Requirement => ({
  id, name: id, projectId, status: 'active', dir: '/tmp/requirements/' + id, docPath: '/tmp/requirements/' + id + '/context.md',
  createdAt: now, updatedAt: now
})
const activeProject: Project = { id: 'active', name: '进行中项目', primaryDirectory: '/tmp/active', additionalDirectories: [], createdAt: now, updatedAt: now }
const archivedProject: Project = { ...activeProject, id: 'archived', name: '已归档项目', primaryDirectory: '/tmp/archived', archived: true }

const requirementLookup = (id: string): Requirement | undefined => id === 'archived-owner' ? requirement(id, 'archived') : id === 'active-owner' ? requirement(id, 'active') : undefined
const projectExists = (id: string): boolean => projects.has(id)
const projects = new Map<string, Project>([[activeProject.id, activeProject], [archivedProject.id, archivedProject]])
const projectArchived = (id: string): boolean => projects.get(id)?.archived === true

test('task creation rejects archived projects while keeping existing sessions untouched', () => {
  const space = resolveTaskCreationScope({ agentId: 'codex', workdir: '', taskScope: { kind: 'space', projectId: 'active' } }, requirementLookup, projectExists, projectArchived)
  assert.equal(space.projectId, 'active')
  assert.throws(
    () => resolveTaskCreationScope({ agentId: 'codex', workdir: '', taskScope: { kind: 'space', projectId: 'archived' } }, requirementLookup, projectExists, projectArchived),
    /所选项目已归档，请先恢复项目或重新选择/
  )
  assert.throws(
    () => resolveTaskCreationScope({ agentId: 'codex', workdir: '', taskScope: { kind: 'space', projectId: 'missing' } }, requirementLookup, projectExists, projectArchived),
    /请选择有效的空间或需求/
  )
  assert.equal(
    resolveTaskCreationScope({ agentId: 'codex', workdir: '', taskScope: { kind: 'requirement', requirementId: 'active-owner' } }, requirementLookup, projectExists, projectArchived).projectId,
    'active'
  )
  assert.throws(
    () => resolveTaskCreationScope({ agentId: 'codex', workdir: '', taskScope: { kind: 'requirement', requirementId: 'archived-owner' } }, requirementLookup, projectExists, projectArchived),
    /需求主项目已归档，请先恢复项目或重新选择归属/
  )
  // Existing sessions never go through this resolver, so the archived predicate is
  // only applied at creation. Callers that omit it keep the legacy behavior.
  assert.equal(
    resolveTaskCreationScope({ agentId: 'codex', workdir: '', taskScope: { kind: 'space', projectId: 'archived' } }, requirementLookup, projectExists).projectId,
    'archived'
  )
})

test('scheduled tasks reject archived ownership for both projects and requirement owners', () => {
  const input = (taskScope: NativeAutomationInput['taskScope']): NativeAutomationInput => ({
    name: '定时任务', prompt: '运行', schedule: '每天 09:00', agentId: 'codex', taskScope
  })
  assert.throws(
    () => resolveAutomationTaskConfig(input({ kind: 'space', projectId: 'archived' }), requirementLookup, projectExists, true, projectArchived),
    /所选项目已归档/
  )
  assert.throws(
    () => resolveAutomationTaskConfig(input({ kind: 'requirement', requirementId: 'archived-owner' }), requirementLookup, projectExists, true, projectArchived),
    /需求主项目已归档/
  )
  assert.equal(
    resolveAutomationTaskConfig(input({ kind: 'space', projectId: 'active' }), requirementLookup, projectExists, true, projectArchived).projectId,
    'active'
  )
})

test('router indexes archived projects as read-only evidence and blocks new assignments there', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'uniagent-router-archive-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await Promise.all([mkdir(join(directory, 'active')), mkdir(join(directory, 'archived'))])
  const projectsInDirectory: Project[] = [
    { ...activeProject, primaryDirectory: join(directory, 'active') },
    { ...archivedProject, primaryDirectory: join(directory, 'archived') }
  ]
  const context = new RouterContextService({
    projects: () => projectsInDirectory,
    requirements: async () => [],
    overview: async () => { throw new Error('unused') },
    sessions: () => [],
    events: async () => [],
    seed: () => undefined
  }, () => now)
  const objects = await context.objects()
  assert.equal(objects.find((object) => object.id === 'active')?.archived, false)
  assert.equal(objects.find((object) => object.id === 'archived')?.archived, true, 'archived projects are still readable evidence')

  const db = new RouterDatabase(join(directory, 'router.sqlite'), undefined, () => now)
  await db.index(objects)
  const request = db.register({ requestId: randomUUID(), prompt: '归档项目里的任务' }, DEFAULT_ROUTER_CONFIG)
  await assert.rejects(
    db.taskBriefs(request.requestId, { kind: 'space', projectId: 'archived' }),
    /task_not_eligible/,
    'archived projects cannot be scanned for new assignments'
  )
  const page = await db.taskBriefs(request.requestId, { kind: 'space', projectId: 'active' })
  assert.equal(page.queryScope.membership, 'project_direct_tasks_only')
  const archivedDetail = await db.detail(request.requestId, 'archived')
  assert.equal(archivedDetail.item.archived, true, 'archived project material stays readable by explicit id')
})

test('handoff catalog hides archived projects and their requirements', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'uniagent-handoff-archive-'))
  const previousUserData = process.env.UNIAGENT_USER_DATA
  process.env.UNIAGENT_USER_DATA = join(directory, 'user-data')
  t.after(async () => {
    if (previousUserData === undefined) delete process.env.UNIAGENT_USER_DATA
    else process.env.UNIAGENT_USER_DATA = previousUserData
    await rm(directory, { recursive: true, force: true })
  })
  const handoff = await import('../src/main/handoff.ts')
  const agent = {
    id: 'codex', name: 'Codex', adapter: 'codex', icon: '', builtin: true, installed: true,
    capabilities: { modelSelect: false, reasoningEffort: false, permissionModes: [], streaming: false },
    models: []
  } as unknown as import('../src/shared/types.ts').AgentDef
  const requirements: Requirement[] = [
    { ...requirement('active-req', 'active'), status: 'active' },
    { ...requirement('archived-project-req', 'archived'), status: 'active' }
  ]

  handoff.writeHandoffCatalog([agent], [], [], [activeProject, archivedProject], requirements)
  const catalog = JSON.parse(await readFile(handoff.handoffCatalogPath(), 'utf8')) as {
    projects: Array<{ id: string }>
    requirements: Array<{ id: string }>
  }
  assert.deepEqual(catalog.projects.map((project) => project.id), ['active'], 'archived projects never reach new handoff tasks')
  assert.deepEqual(catalog.requirements.map((row) => row.id), ['active-req'], 'requirements owned by archived projects are hidden with them')
})
