import assert from 'node:assert/strict'
import test from 'node:test'
import { KeyedSerialQueue } from '../src/main/serialQueue.ts'
import { setProjectArchivedWithCascade } from '../src/main/projectArchiveTransaction.ts'
import { requirementProjectRejection } from '../src/main/requirementProjectGuard.ts'
import { assertHandoffTargetAvailable } from '../src/main/handoffTarget.ts'
import type { Project } from '../src/shared/types.ts'

test('project archive work for one project is serialized while other projects stay independent', async () => {
  const queue = new KeyedSerialQueue()
  const order: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })

  const first = queue.run('project-a', async () => {
    order.push('a:start')
    await gate
    order.push('a:end')
    return 'a'
  })
  const second = queue.run('project-a', async () => {
    order.push('a:second')
    return 'a2'
  })
  const other = queue.run('project-b', async () => {
    order.push('b')
    return 'b'
  })

  assert.equal(await other, 'b', 'unrelated projects are not blocked')
  await Promise.resolve()
  assert.deepEqual(order, ['a:start', 'b'], 'the same project waits for the in-flight operation')
  release()
  assert.equal(await first, 'a')
  assert.equal(await second, 'a2')
  assert.deepEqual(order, ['a:start', 'b', 'a:end', 'a:second'])

  await assert.rejects(queue.run('project-a', async () => { throw new Error('archive_failed') }), /archive_failed/)
  assert.equal(await queue.run('project-a', async () => 'recovered'), 'recovered', 'a failed operation never stalls the queue')
})

test('archive transaction commits the flag and cascade together and rolls back only write failures', async () => {
  const projects = new Map<string, Project>([
    ['active', { id: 'active', name: 'Active', primaryDirectory: '/tmp/active', additionalDirectories: [], createdAt: 1, updatedAt: 1 }],
    ['archived', { id: 'archived', name: 'Archived', primaryDirectory: '/tmp/archived', additionalDirectories: [], createdAt: 1, updatedAt: 1, archived: true }]
  ])
  const setArchived = (id: string, archived: boolean): Project => {
    const current = projects.get(id)!
    const next: Project = { ...current, updatedAt: current.updatedAt + 1 }
    if (archived) next.archived = true
    else delete next.archived
    projects.set(id, next)
    return next
  }
  const cascades: string[] = []
  const deps = {
    project: (id: string) => projects.get(id),
    setArchived,
    archiveRequirements: async (id: string) => { cascades.push(id); return [id + '-req'] }
  }

  const archivedResult = await setProjectArchivedWithCascade(deps, 'active', true)
  assert.equal(archivedResult.project.archived, true)
  assert.deepEqual(archivedResult.archivedRequirementIds, ['active-req'])
  assert.deepEqual(cascades, ['active'])
  assert.equal(projects.get('active')?.archived, true)

  const reconciled = await setProjectArchivedWithCascade(deps, 'archived', true)
  assert.equal(reconciled.project.archived, true)
  assert.deepEqual(cascades, ['active', 'archived'], 'archiving an already archived project re-runs the idempotent cascade')

  const restored = await setProjectArchivedWithCascade(deps, 'archived', false)
  assert.equal(restored.project.archived, undefined)
  assert.deepEqual(restored.archivedRequirementIds, [])
  assert.deepEqual(cascades, ['active', 'archived'], 'restoring never cascades requirements')

  setArchived('active', false)
  const failure = new Error('requirements_write_failed')
  const rollbackDeps = { ...deps, archiveRequirements: async () => { throw failure } }
  await assert.rejects(setProjectArchivedWithCascade(rollbackDeps, 'active', true), /requirements_write_failed/)
  assert.equal(projects.get('active')?.archived, undefined, 'a failed cascade restores the project flag it just set')

  setArchived('archived', true)
  await assert.rejects(setProjectArchivedWithCascade(rollbackDeps, 'archived', true), /requirements_write_failed/)
  assert.equal(projects.get('archived')?.archived, true, 'a previously archived project stays archived when reconciliation fails')

  setArchived('active', false)
  const postCommitFailure = Object.assign(new Error('lock_cleanup_failed'), { committed: true })
  const postCommitDeps = { ...deps, archiveRequirements: async () => { throw postCommitFailure } }
  await assert.rejects(setProjectArchivedWithCascade(postCommitDeps, 'active', true), /lock_cleanup_failed/)
  assert.equal(projects.get('active')?.archived, true, 'a post-commit cleanup error must not roll back the committed project flag')

  await assert.rejects(setProjectArchivedWithCascade(deps, 'missing', true), /project_not_found/)
})

test('requirement edits are validated against their final project and status', () => {
  const archived = (id: string): boolean => id === 'archived'
  assert.equal(requirementProjectRejection({ current: { projectId: 'archived', status: 'archived' }, patch: { status: 'active' }, archived }), 'archived_project_status', 'restoring a requirement under an archived project is rejected')
  assert.equal(requirementProjectRejection({ current: { projectId: 'active', status: 'active' }, patch: { projectId: 'archived' }, archived }), 'archived_project_binding', 'rebinding to an archived project is rejected')
  assert.equal(requirementProjectRejection({ current: { projectId: 'archived', status: 'archived' }, patch: { name: '改名' }, archived }), undefined, 'renaming an archived requirement stays allowed')
  assert.equal(requirementProjectRejection({ current: { projectId: 'archived', status: 'active' }, patch: { status: 'archived' }, archived }), undefined, 'archiving it stays allowed')
  assert.equal(requirementProjectRejection({ current: { projectId: 'active', status: 'active' }, patch: { status: 'done' }, archived }), undefined)
  assert.equal(requirementProjectRejection({ current: { projectId: 'archived', status: 'active' }, patch: {}, archived }), 'archived_project_status', 'renaming-only edits still refuse an active state in an archived project')
  assert.equal(requirementProjectRejection({ current: { projectId: 'active', status: 'archived' }, patch: { projectId: 'archived', status: 'archived' }, archived }), 'archived_project_binding')
})

test('handoff targets reject archived projects and inherited requirements', () => {
  const lookup = {
    project: (id: string) => id === 'archived' ? { archived: true } : id === 'active' ? { archived: false } : undefined,
    requirement: (id: string) => id === 'archived-req' ? { status: 'archived' as const, projectId: 'active' }
      : id === 'active-req' ? { status: 'active' as const, projectId: 'active' }
      : id === 'orphan-active-req' ? { status: 'active' as const, projectId: 'archived' }
      : undefined
  }
  assert.doesNotThrow(() => assertHandoffTargetAvailable({ projectId: 'active', requirementId: 'active-req' }, lookup))
  assert.doesNotThrow(() => assertHandoffTargetAvailable({}, lookup), 'legacy requests without scope stay allowed')
  assert.throws(() => assertHandoffTargetAvailable({ projectId: 'archived' }, lookup), /所选项目已归档，请先恢复项目或重新选择/)
  assert.throws(() => assertHandoffTargetAvailable({ projectId: 'from-role', requirementId: 'archived-req' }, lookup), /所选需求已归档，请先恢复需求或重新选择/)
  // req.role fixed to an archived project is rejected even without a requirement.
  assert.throws(() => assertHandoffTargetAvailable({ projectId: 'archived', requirementId: 'active-req' }, lookup), /所选项目已归档/)
  // A fixed-role active project cannot smuggle an inherited archived requirement through.
  assert.throws(() => assertHandoffTargetAvailable({ projectId: 'active', requirementId: 'archived-req' }, lookup), /所选需求已归档/)
  // Inherited requirements whose owning project was just archived are rejected even
  // before the requirement cascade has caught up.
  assert.throws(() => assertHandoffTargetAvailable({ projectId: 'active', requirementId: 'orphan-active-req' }, lookup), /所选需求已归档/)
})

test('interleaved archive and restore calls for the same project never overlap their writes', async () => {
  const queue = new KeyedSerialQueue()
  const projects = new Map<string, Project>([
    ['p', { id: 'p', name: 'P', primaryDirectory: '/tmp/p', additionalDirectories: [], createdAt: 1, updatedAt: 1 }]
  ])
  const order: string[] = []
  let releaseCascade!: () => void
  const cascadeGate = new Promise<void>((resolve) => { releaseCascade = resolve })
  const deps = {
    project: (id: string) => projects.get(id),
    setArchived: (id: string, archived: boolean): Project => {
      const current = projects.get(id)!
      const next: Project = { ...current }
      if (archived) next.archived = true
      else delete next.archived
      projects.set(id, next)
      return next
    },
    archiveRequirements: async (): Promise<string[]> => {
      order.push('cascade:start')
      await cascadeGate
      order.push('cascade:end')
      return ['req']
    }
  }
  const archive = queue.run('p', async () => {
    order.push('archive:start')
    const result = await setProjectArchivedWithCascade(deps, 'p', true)
    order.push('archive:end')
    return result
  })
  const restore = queue.run('p', async () => {
    order.push('restore:start')
    const result = await setProjectArchivedWithCascade(deps, 'p', false)
    order.push('restore:end')
    return result
  })

  await Promise.resolve()
  await Promise.resolve()
  assert.deepEqual(order, ['archive:start', 'cascade:start'], 'restore waits for the archive cascade instead of racing it')
  releaseCascade()
  await archive
  await restore
  assert.deepEqual(order, ['archive:start', 'cascade:start', 'cascade:end', 'archive:end', 'restore:start', 'restore:end'])
  assert.equal(projects.get('p')?.archived, undefined, 'the last operation wins with a fully settled state')
})
