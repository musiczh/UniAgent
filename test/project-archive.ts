import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_PROJECT_ID, ProjectStore } from '../src/main/projectStore.ts'
import { RequirementStore } from '../src/main/requirementStore.ts'
import { setRequirementsEnabled } from '../src/main/requirementRuntime.ts'
import { setProjectArchivedWithCascade } from '../src/main/projectArchiveTransaction.ts'

const temporaryHome = async (t: test.TestContext, prefix: string): Promise<string> => {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('projects archive, persist across restart and always restore to a clean shape', async (t) => {
  const home = await temporaryHome(t, 'uniagent-project-archive-')
  const primary = join(home, 'repo')
  await mkdir(primary)
  const store = new ProjectStore(home)
  const project = store.create({ name: 'Repo', primaryDirectory: primary, additionalDirectories: [] })

  const archived = store.setArchived(project.id, true)
  assert.equal(archived.archived, true)
  assert.equal(archived.id, project.id)
  assert.ok(archived.updatedAt >= project.updatedAt)
  assert.equal(store.get(project.id)?.archived, true)
  assert.deepEqual(store.get(project.id)?.additionalDirectories, [], 'archiving keeps the project metadata intact')
  assert.equal(store.get(DEFAULT_PROJECT_ID)?.archived, undefined)

  const persisted = JSON.parse(await readFile(join(home, 'projects.json'), 'utf8')) as Array<{ id: string; archived?: boolean }>
  assert.equal(persisted.find((row) => row.id === project.id)?.archived, true, 'archive flag is durable, not memory-only')

  const reopened = new ProjectStore(home)
  assert.equal(reopened.get(project.id)?.archived, true, 'restart deserializes the archived project')
  assert.equal(reopened.defaultProject().archived, undefined, 'the default project never deserializes as archived')

  const restored = reopened.setArchived(project.id, false)
  assert.equal('archived' in restored, false, 'restoring removes the flag instead of writing false')
  assert.equal(new ProjectStore(home).get(project.id)?.archived, undefined)

  assert.throws(() => reopened.setArchived(DEFAULT_PROJECT_ID, true), /default_project_cannot_archive/)
  assert.throws(() => reopened.setArchived('missing-project', true), /project_not_found/)
  assert.throws(() => reopened.setArchived('missing-project', false), /project_not_found/)
})

test('a tampered default project entry can never be archived', async (t) => {
  const home = await temporaryHome(t, 'uniagent-project-archive-default-')
  await writeFile(join(home, 'projects.json'), JSON.stringify([{
    id: DEFAULT_PROJECT_ID,
    name: '默认项目',
    primaryDirectory: home,
    additionalDirectories: [],
    createdAt: 1,
    updatedAt: 1,
    isDefault: true,
    archived: true
  }]))
  const store = new ProjectStore(home)
  assert.equal(store.defaultProject().archived, undefined)
  assert.equal(store.get(DEFAULT_PROJECT_ID)?.archived, undefined)
  const persisted = JSON.parse(await readFile(join(home, 'projects.json'), 'utf8')) as Array<{ archived?: boolean }>
  assert.equal(persisted[0].archived, undefined, 'the default project is rewritten without the flag')
})

test('archiving a project cascades only its active requirements and leaves sessions untouched', async (t) => {
  const home = await temporaryHome(t, 'uniagent-project-cascade-')
  const sessionsFile = join(home, 'sessions.json')
  const sessionsSnapshot = JSON.stringify([{ id: 'session-in-project', config: { agentId: 'codex', projectId: 'project-1' } }])
  await writeFile(sessionsFile, sessionsSnapshot)
  let changes = 0
  const store = new RequirementStore(home, () => { changes++ })
  const active = await store.create({ name: '进行中需求', projectId: 'project-1' })
  const done = await store.create({ name: '历史完成需求', projectId: 'project-1' })
  await store.update(done.id, { status: 'done' })
  const alreadyArchived = await store.create({ name: '已归档需求', projectId: 'project-1' })
  await store.update(alreadyArchived.id, { status: 'archived' })
  const otherProject = await store.create({ name: '其他项目需求', projectId: 'project-2' })
  const unbound = await store.create({ name: '未绑定需求' })
  changes = 0

  // The cascade must not depend on the requirements feature switch.
  setRequirementsEnabled(false)
  try {
    const archivedIds = await store.archiveByProject('project-1')
    assert.deepEqual([...archivedIds].sort(), [active.id, done.id].sort(), 'only active/legacy-done requirements are returned')
  } finally {
    setRequirementsEnabled(true)
  }
  assert.equal(changes, 1, 'one index write publishes one change')
  assert.equal(store.get(active.id)?.status, 'archived')
  assert.equal(store.get(done.id)?.status, 'archived', 'legacy done requirements are archived too')
  assert.equal(store.get(alreadyArchived.id)?.status, 'archived')
  assert.equal(store.get(otherProject.id)?.status, 'active', 'other projects are untouched')
  assert.equal(store.get(unbound.id)?.status, 'active')
  assert.ok((store.get(active.id)?.updatedAt || 0) >= active.updatedAt)

  const persisted = JSON.parse(await readFile(join(home, 'requirements.json'), 'utf8')) as Array<{ id: string; status: string }>
  assert.equal(persisted.find((row) => row.id === active.id)?.status, 'archived', 'cascade is written to requirements.json atomically')
  assert.equal(await readFile(sessionsFile, 'utf8'), sessionsSnapshot, 'archiving requirements never rewrites session state')

  const archivedAgain = await store.archiveByProject('project-1')
  assert.deepEqual(archivedAgain, [], 'an already archived project is a no-op')
  assert.deepEqual(await store.archiveByProject('unknown-project'), [], 'unknown projects archive nothing')
})

test('batch cascade is idempotent, cross-project and survives notification failures', async (t) => {
  const home = await temporaryHome(t, 'uniagent-project-archive-batch-')
  const store = new RequirementStore(home, () => {})
  const first = await store.create({ name: '项目一需求', projectId: 'project-1' })
  const second = await store.create({ name: '项目二需求', projectId: 'project-2' })
  const untouched = await store.create({ name: '活跃项目需求', projectId: 'active-project' })
  let notifications = 0
  // A publisher that throws must never reject the cascade after the index write.
  const noisy = new RequirementStore(home, () => { notifications++; throw new Error('notify_failed') })

  const archived = await noisy.archiveByProjects(['project-1', 'project-2'])
  assert.deepEqual([...archived].sort(), [first.id, second.id].sort())
  assert.equal(notifications, 1, 'the publisher ran once for the committed batch')
  assert.deepEqual(await noisy.archiveByProjects(['project-1', 'project-2']), [], 'reconciliation is idempotent')
  assert.equal(notifications, 1, 'a no-op batch publishes nothing')

  const restarted = new RequirementStore(home)
  assert.equal(restarted.get(first.id)?.status, 'archived')
  assert.equal(restarted.get(second.id)?.status, 'archived')
  assert.equal(restarted.get(untouched.id)?.status, 'active', 'other projects keep their state')
})

test('a half-archived project is healed by the next startup reconciliation', async (t) => {
  const home = await temporaryHome(t, 'uniagent-project-archive-heal-')
  const primary = join(home, 'repo')
  await mkdir(primary)
  // Simulate a crash between the projects.json write and the requirements write:
  // the project is archived but its requirement is still active.
  const projects = new ProjectStore(home)
  const project = projects.create({ name: 'Repo', primaryDirectory: primary, additionalDirectories: [] })
  projects.setArchived(project.id, true)
  const requirements = new RequirementStore(home)
  const stuck = await requirements.create({ name: '半归档需求', projectId: project.id })
  const other = await requirements.create({ name: '其他项目需求', projectId: 'other-project' })

  // "Restart": fresh stores read the durable state and reconcile archived projects.
  const restartedProjects = new ProjectStore(home)
  const restartedRequirements = new RequirementStore(home)
  const archivedProjectIds = restartedProjects.list().filter((row) => row.archived).map((row) => row.id)
  assert.deepEqual(archivedProjectIds, [project.id])
  assert.deepEqual(await restartedRequirements.archiveByProjects(archivedProjectIds), [stuck.id])
  assert.equal(new RequirementStore(home).get(stuck.id)?.status, 'archived', 'restart repairs the half archive')
  assert.equal(new RequirementStore(home).get(other.id)?.status, 'active')
})

test('legacy ownership migration archives requirements inferred into archived projects', async (t) => {
  const home = await temporaryHome(t, 'uniagent-project-archive-migration-')
  const store = new RequirementStore(home)
  const legacyArchived = await store.create({ name: '旧归档项目需求' })
  const legacyActive = await store.create({ name: '旧活跃项目需求' })
  assert.equal(legacyArchived.projectId, undefined)

  const sessions = [
    { id: 'archived-session', config: { agentId: 'codex', projectId: 'archived-project', requirementId: legacyArchived.id } },
    { id: 'active-session', config: { agentId: 'codex', projectId: 'active-project', requirementId: legacyActive.id } }
  ]
  await store.migrateProjectBindings(sessions, new Set(['archived-project', 'active-project']), new Set(['archived-project']))

  assert.equal(store.get(legacyArchived.id)?.projectId, 'archived-project')
  assert.equal(store.get(legacyArchived.id)?.status, 'archived', 'migration cannot leave an active requirement in an archived project')
  assert.equal(store.get(legacyActive.id)?.projectId, 'active-project')
  assert.equal(store.get(legacyActive.id)?.status, 'active')
  const persisted = JSON.parse(await readFile(join(home, 'requirements.json'), 'utf8')) as Array<{ id: string; status: string; ownershipVersion?: number }>
  assert.equal(persisted.find((row) => row.id === legacyArchived.id)?.status, 'archived')
  assert.equal(persisted.find((row) => row.id === legacyArchived.id)?.ownershipVersion, 1)
})

test('project archiving migrates legacy ownership first so unbound requirements are not skipped', async (t) => {
  const home = await temporaryHome(t, 'uniagent-project-archive-legacy-')
  const store = new RequirementStore(home)
  const legacy = await store.create({ name: '尚未绑定项目的旧需求' })
  assert.equal(legacy.projectId, undefined)
  assert.deepEqual(await store.archiveByProject('project-1'), [], 'an unbound legacy row cannot be cascaded before migration')
  assert.equal(store.get(legacy.id)?.status, 'active')

  // The archive handler runs this migration before starting its transaction.
  await store.migrateProjectBindings(
    [{ id: 'legacy-session', config: { agentId: 'codex', projectId: 'project-1', requirementId: legacy.id } }],
    new Set(['project-1']),
    new Set()
  )
  assert.equal(store.get(legacy.id)?.projectId, 'project-1')
  assert.deepEqual(await store.archiveByProject('project-1'), [legacy.id])
  assert.equal(store.get(legacy.id)?.status, 'archived')
})

test('a throwing publisher never rolls back the committed project archive transaction', async (t) => {
  const home = await temporaryHome(t, 'uniagent-project-archive-publisher-')
  const primary = join(home, 'repo')
  await mkdir(primary)
  const projectsStore = new ProjectStore(home)
  const project = projectsStore.create({ name: 'Repo', primaryDirectory: primary, additionalDirectories: [] })
  const setup = new RequirementStore(home)
  const requirement = await setup.create({ name: '随项目归档的需求', projectId: project.id })
  let publications = 0
  // Regression: the old handler treated a throwing publish step as a write failure
  // and restored the project flag while the requirement cascade had already landed.
  const noisy = new RequirementStore(home, () => { publications++; throw new Error('publish_failed') })
  const result = await setProjectArchivedWithCascade({
    project: (id) => projectsStore.get(id),
    setArchived: (id, archived) => projectsStore.setArchived(id, archived),
    archiveRequirements: (id) => noisy.archiveByProject(id)
  }, project.id, true)

  assert.equal(publications, 1, 'the publisher was attempted once')
  assert.equal(result.project.archived, true)
  assert.deepEqual(result.archivedRequirementIds, [requirement.id])
  assert.equal(new ProjectStore(home).get(project.id)?.archived, true, 'the project flag stays committed')
  assert.equal(new RequirementStore(home).get(requirement.id)?.status, 'archived', 'the cascade stays committed')
})

test('lazy archiveByProjects re-checks live project state inside the index lock', async (t) => {
  const home = await temporaryHome(t, 'uniagent-project-archive-reconcile-race-')
  const primary = join(home, 'repo')
  await mkdir(primary)
  const projectsStore = new ProjectStore(home)
  const project = projectsStore.create({ name: 'Repo', primaryDirectory: primary, additionalDirectories: [] })
  const store = new RequirementStore(home)
  const requirement = await store.create({ name: '活跃需求', projectId: project.id })

  // Simulate half-archived disk state on startup.
  projectsStore.setArchived(project.id, true)
  // Hold the index lock so reconciliation queues behind an in-flight index op.
  let releaseLock!: () => void
  const blocker = new Promise<void>((resolve) => { releaseLock = resolve })
  const holding = (store as unknown as { serial: (id: string, fn: () => Promise<void>) => Promise<void> }).serial('index', () => blocker)
  const reconcile = store.archiveByProjects(() => projectsStore.get(project.id)?.archived ? [project.id] : [])

  // Project is restored before reconciliation acquires the index lock.
  projectsStore.setArchived(project.id, false)
  releaseLock()
  await holding
  assert.deepEqual(await reconcile, [], 'reconciliation sees the live restored state and skips archiving')
  assert.equal(new RequirementStore(home).get(requirement.id)?.status, 'active')
})

test('in-lock requirement validation prevents concurrent restore from activating under an archived project', async (t) => {
  const home = await temporaryHome(t, 'uniagent-project-archive-update-race-')
  const primary = join(home, 'repo')
  await mkdir(primary)
  const projectsStore = new ProjectStore(home)
  const project = projectsStore.create({ name: 'Repo', primaryDirectory: primary, additionalDirectories: [] })
  const store = new RequirementStore(home)
  const requirement = await store.create({ name: '并发恢复测试', projectId: project.id })

  // Hold the index lock while a restore call queues behind it.
  let releaseLock!: () => void
  const blocker = new Promise<void>((resolve) => { releaseLock = resolve })
  const holding = (store as unknown as { serial: (id: string, fn: () => Promise<void>) => Promise<void> }).serial('index', () => blocker)

  const restoreAttempt = store.update(requirement.id, { status: 'active' }, undefined, (old) => {
    const nextProjectId = old.projectId
    if (nextProjectId && projectsStore.get(nextProjectId)?.archived) {
      throw new Error('所属项目已归档，请先恢复项目或将需求换绑到未归档项目后再恢复')
    }
  })

  // Before the queued update enters the index critical section, the project is archived.
  projectsStore.setArchived(project.id, true)
  const cascade = store.archiveByProjects(() => projectsStore.get(project.id)?.archived ? [project.id] : [])
  releaseLock()
  await holding

  await assert.rejects(restoreAttempt, /所属项目已归档/)
  await cascade
  assert.equal(new ProjectStore(home).get(project.id)?.archived, true)
  assert.equal(new RequirementStore(home).get(requirement.id)?.status, 'archived', 'the archived project never ends up with an active requirement')
})

test('project restore waits for an in-flight legacy ownership migration before mutating project state', async (t) => {
  const home = await temporaryHome(t, 'uniagent-project-archive-migration-restore-')
  const primary = join(home, 'repo')
  await mkdir(primary)
  const projectsStore = new ProjectStore(home)
  const project = projectsStore.create({ name: 'Repo', primaryDirectory: primary, additionalDirectories: [] })
  const store = new RequirementStore(home)
  const legacy = await store.create({ name: '旧需求' })
  projectsStore.setArchived(project.id, true)

  // Hold the index lock so the startup migration is genuinely in-flight when
  // a restore request arrives.
  let releaseLock!: () => void
  const blocker = new Promise<void>((resolve) => { releaseLock = resolve })
  const holding = (store as unknown as { serial: (id: string, fn: () => Promise<void>) => Promise<void> }).serial('index', () => blocker)

  const order: string[] = []
  const migration = store.migrateProjectBindings(
    [{ id: 's-1', config: { agentId: 'codex', projectId: project.id, requirementId: legacy.id } }],
    new Set([project.id]),
    () => new Set(projectsStore.list().filter((p) => p.archived).map((p) => p.id))
  ).then(() => { order.push('migration') })

  const restore = (async () => {
    await migration
    order.push('restore')
    return projectsStore.setArchived(project.id, false)
  })()

  releaseLock()
  await holding
  const restored = await restore

  assert.equal(restored.archived, undefined)
  assert.deepEqual(order, ['migration', 'restore'], 'migration settles before restore mutates project state')
  assert.equal(new RequirementStore(home).get(legacy.id)?.projectId, project.id)
  assert.equal(new RequirementStore(home).get(legacy.id)?.status, 'archived', 'migration ran against the pre-restore archived state, then restore completed cleanly')
})
