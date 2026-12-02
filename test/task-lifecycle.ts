import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { TaskLifecycleStore } from '../src/main/taskLifecycleStore'
import { TaskLifecycleService } from '../src/main/taskLifecycleService'
import { awaitWithAbort, TaskActionCancellationTracker } from '../src/main/taskActionCancellation'
import { ARCHIVE_CANCELLED } from '../src/shared/worktreeArchive'
import { taskInputRevision, validateDelivery, type DeliveryReport, type TaskDecisionDisposition } from '../src/shared/taskLifecycle'
import { projectTaskDecisions } from '../src/shared/taskDecisions'
import { atomicWriteFile, SessionStoreWriteError } from '../src/main/sessionStore'
import type { Session } from '../src/shared/types'

const root = await mkdtemp(join(tmpdir(), 'task-lifecycle-'))
const directory = join(root, 'tasks')
const session: Session = { id: 's', title: '任务', createdAt: 1, status: 'completed', config: { agentId: 'codex', workdir: '/original' } }
let busy = false, pending = 0, reserved = false
const store = new TaskLifecycleStore(directory)
function serviceFor(target: Session, stateStore: TaskLifecycleStore) {
  return new TaskLifecycleService(stateStore, { session: id => id === target.id ? target : undefined, busy: () => busy, pending: () => pending,
    reserve: () => { if (reserved) throw Error('reserved'); reserved = true; return () => { reserved = false } },
    mirrorArchive: (_id, archived) => { target.archived = archived; return target }, publish: () => {} })
}
const service = serviceFor(session, store)
const report: DeliveryReport = { operationId: 'historical-report', resultVersion: 1, inputRevision: taskInputRevision(session), summary: '旧交付内容',
  deliverables: ['实现提交、说明'], verification: { passed: ['相关回归通过'], failed: [], unverified: ['完整发布回归'] }, source: 'agent', createdAt: 1 }
const pathFor = (id: string, dir = directory) => join(dir, createHash('sha256').update(id).digest('hex') + '.json')
const decision = (current: TaskLifecycleService, target = session, actionId = 'defer', disposition: TaskDecisionDisposition = 'standby') => {
  const snapshot = current.snapshot(target.id)
  return { actionId, expectedVersion: snapshot.record.version, inputRevision: snapshot.inputRevision, turnRevision: snapshot.turnRevision, disposition }
}
try {
  await store.hydrate([session])
  assert.equal(service.snapshot('s').record.phase, 'active', 'completed native turn is not business completion')
  assert.equal(service.snapshot('s').record.delivery, undefined)
  const historical = { ...store.current(session), version: 1, delivery: report, reports: [report],
    history: [{ id: report.operationId, ts: 1, title: '提交交付待验收', text: report.summary, resultVersion: 1 }] }
  await mkdir(directory, { recursive: true })
  await atomicWriteFile(pathFor(session.id), JSON.stringify(historical))
  await store.hydrate([session])
  assert.deepEqual(service.snapshot('s').record.delivery, report)
  assert.equal(session.taskState?.awaitingAcceptance, false, 'historical reports do not request acceptance')
  assert.deepEqual(projectTaskDecisions(session, []), [], 'historical reports create no invisible delivery decision')
  const { source: _source, createdAt: _createdAt, ...legacyInput } = report
  assert.throws(() => validateDelivery({ ...legacyInput, taskId: 'other' }), /材料无效/)
  assert.throws(() => validateDelivery({ ...legacyInput, deliverables: ['x'.repeat(4001)] }), /材料无效/)

  const input = decision(service)
  busy = true; await assert.rejects(service.decide('s', input), /仍在执行/); busy = false
  pending = 1; await assert.rejects(service.decide('s', input), /等待回答/); pending = 0
  await assert.rejects(service.decide('s', { ...input, expectedVersion: 0 }), /已变化/)
  const deferred = await service.decide('s', input)
  const duplicate = await service.decide('s', input)
  assert.equal(duplicate.record.version, deferred.record.version)
  await assert.rejects(service.decide('s', { ...input, disposition: 'archive' }), /身份冲突/)
  assert.equal(service.snapshot('s').record.phase, 'standby'); assert.equal(reserved, false)
  await assert.rejects(service.decide('s', decision(service, session, 'noop-standby', 'standby')), /已处于目标状态/)
  await service.decide('s', decision(service, session, 'to-verify-from-standby', 'verifying'))
  assert.equal(service.snapshot('s').record.phase, 'verifying')
  await assert.rejects(service.decide('s', decision(service, session, 'noop-verify', 'verifying')), /已处于目标状态/)
  await service.decide('s', decision(service, session, 'back-to-standby', 'standby'))
  assert.equal(service.snapshot('s').record.phase, 'standby')
  await service.decide('s', decision(service, session, 'to-verify-again', 'verifying'))
  assert.equal(service.snapshot('s').record.phase, 'verifying')
  assert.equal(session.id, 's'); assert.equal(session.config.workdir, '/original')
  assert.equal(service.snapshot('s').record.delivery, undefined)
  assert.deepEqual(service.snapshot('s').record.reports, [report], 'user decisions retain historical report data')

  const restored = { ...session, taskState: undefined, archived: false }
  const freshStore = new TaskLifecycleStore(directory); await freshStore.hydrate([restored])
  const fresh = serviceFor(restored, freshStore)
  assert.equal(fresh.snapshot('s').record.phase, 'verifying', 'verifying survives a new store instance')
  assert.deepEqual(fresh.snapshot('s').record.reports, [report])
  assert.equal(fresh.snapshot('s').record.history.length, 5)
  session.submittedUserMessages = [{ type: 'user_message', userOrdinal: 1, acceptedAt: 20, textHash: 'new-input' }]
  await service.inputAccepted('s')
  assert.equal(service.snapshot('s').record.phase, 'active')
  await service.decide('s', input)
  assert.equal(service.snapshot('s').record.phase, 'active', 'old idempotent decision cannot defer new work')
  await assert.rejects(service.decide('s', { ...input, actionId: 'stale' }), /已变化/)
  await service.decide('s', decision(service, session, 'verify-before-archive', 'verifying'))
  const archive = decision(service, session, 'finish', 'archive')
  await service.decide('s', archive); assert.equal(session.archived, true)
  await service.archive('s', false)
  assert.equal(service.snapshot('s').record.phase, 'verifying', 'restoring from archive restores verifying previousPhase')
  await service.decide('s', archive)
  assert.equal(session.archived, false, 'old decision cannot rearchive a restored task')
  busy = true; await assert.rejects(service.archive('s', true), /仍在执行/); busy = false
  assert.equal(session.archived, false); assert.equal(reserved, false)

  const legacy = { ...session, id: 'legacy', taskState: undefined }
  const legacyRecord = { ...historical, taskId: legacy.id, inputRevision: taskInputRevision(legacy) }
  await atomicWriteFile(pathFor(legacy.id), JSON.stringify(legacyRecord))
  const legacyStore = new TaskLifecycleStore(directory); await legacyStore.hydrate([legacy])
  const legacyService = serviceFor(legacy, legacyStore)
  await legacyService.archive(legacy.id, true)
  assert.equal(legacy.archived, true, 'hidden reports cannot block normal archive')
  assert.deepEqual(legacyService.snapshot(legacy.id).record.reports, [report])

  const brokenSession = { ...session, id: 'broken', taskState: undefined }
  const broken = serviceFor(brokenSession, new TaskLifecycleStore(join(root, 'broken'), async () => { throw Error('disk full') }))
  await assert.rejects(broken.decide('broken', decision(broken, brokenSession)), /disk full/)
  assert.equal(broken.snapshot('broken').record.version, 0); assert.equal(broken.snapshot('broken').record.phase, 'active')
  const uncertainSession = { ...session, id: 'uncertain', taskState: undefined }
  const uncertainStore = new TaskLifecycleStore(join(root, 'uncertain'), async (file, data) => {
    await atomicWriteFile(file, data)
    throw new SessionStoreWriteError('fsync uncertain', 'committed-durability-uncertain', new Error('fsync'))
  })
  const uncertain = serviceFor(uncertainSession, uncertainStore)
  const uncertainInput = decision(uncertain, uncertainSession)
  await assert.rejects(uncertain.decide('uncertain', uncertainInput), /fsync/)
  assert.equal(uncertain.snapshot('uncertain').record.phase, 'standby', 'rename commit reconciles the saved decision')
  await uncertain.decide('uncertain', uncertainInput)
  assert.equal(uncertain.snapshot('uncertain').record.version, 1)
  const bytes = await readFile(pathFor('uncertain', join(root, 'uncertain')), 'utf8')
  assert.equal(JSON.parse(bytes).taskId, 'uncertain')

  // Team Leader vs Team Member permissions & lifecycle transitions.
  const leaderSession: Session = { id: 'team-leader', title: '专家团主会话', createdAt: 1, status: 'idle',
    nativeSessionId: 'leader-native', teamBinding: { teamProjectId: 'tp-1', memberId: 'leader' }, config: { agentId: 'codex', workdir: '/original' } }
  const memberSession: Session = { id: 'team-member', title: '专家团成员', createdAt: 1, status: 'idle',
    nativeSessionId: 'member-native', teamBinding: { teamProjectId: 'tp-1', memberId: 'member' }, config: { agentId: 'codex', workdir: '/original' } }
  const teamSessions = new Map([[leaderSession.id, leaderSession], [memberSession.id, memberSession]])
  const teamDir = join(root, 'team-lifecycle')
  const teamStore = new TaskLifecycleStore(teamDir)
  await teamStore.hydrate([leaderSession, memberSession])
  const teamLifecycle = new TaskLifecycleService(teamStore, {
    session: id => teamSessions.get(id),
    isTeamLeader: id => id === leaderSession.id,
    busy: () => false,
    pending: () => 0,
    reserve: () => () => {},
    mirrorArchive: (id, archived) => { const target = teamSessions.get(id)!; target.archived = archived; return target },
    publish: () => {}
  })
  const memberInput = decision(teamLifecycle, memberSession, 'member-defer', 'standby')
  await assert.rejects(teamLifecycle.decide(memberSession.id, memberInput), /agent团队管理入口/)
  await assert.rejects(teamLifecycle.decide(memberSession.id, decision(teamLifecycle, memberSession, 'member-verify', 'verifying')), /agent团队管理入口/)
  await assert.rejects(teamLifecycle.archive(memberSession.id, true), /agent团队管理入口/)
  memberSession.submittedUserMessages = [{ type: 'user_message', userOrdinal: 1, acceptedAt: 1, textHash: 'm1' }]
  await teamLifecycle.inputAccepted(memberSession.id)
  await teamLifecycle.noteDecisions(memberSession.id, [{ id: 'd', version: '1', type: 'question', priority: 'high', blocking: true, title: '问题', status: 'open' }])
  assert.equal(memberSession.taskState?.decisionHint, undefined, 'member noteDecisions is ignored')

  const leaderStandby = decision(teamLifecycle, leaderSession, 'leader-defer', 'standby')
  await teamLifecycle.decide(leaderSession.id, leaderStandby)
  assert.equal(teamLifecycle.snapshot(leaderSession.id).record.phase, 'standby')
  await teamLifecycle.decide(leaderSession.id, decision(teamLifecycle, leaderSession, 'leader-verify', 'verifying'))
  assert.equal(teamLifecycle.snapshot(leaderSession.id).record.phase, 'verifying')
  const restoredLeader = { ...leaderSession, taskState: undefined }
  const restartedTeamStore = new TaskLifecycleStore(teamDir)
  await restartedTeamStore.hydrate([restoredLeader])
  assert.equal(restartedTeamStore.current(restoredLeader).phase, 'verifying', 'Team Leader verifying persists across restart')
  restoredLeader.submittedUserMessages = [{ type: 'user_message', userOrdinal: 1, acceptedAt: 9, textHash: 'restart-follow-up' }]
  const restartedFollowupStore = new TaskLifecycleStore(teamDir)
  await restartedFollowupStore.hydrate([restoredLeader])
  assert.equal(restartedFollowupStore.current(restoredLeader).phase, 'active', 'startup hydrate reconciles verifying with new accepted input')

  leaderSession.submittedUserMessages = [{ type: 'user_message', userOrdinal: 1, acceptedAt: 10, textHash: 'follow-up' }]
  await teamLifecycle.inputAccepted(leaderSession.id)
  assert.equal(teamLifecycle.snapshot(leaderSession.id).record.phase, 'active', 'Leader inputAccepted resets verifying/standby to active')
  await teamLifecycle.noteDecisions(leaderSession.id, [{ id: 'd2', version: '1', type: 'question', priority: 'high', blocking: true, title: '问题', status: 'open' }])
  assert.deepEqual(leaderSession.taskState?.decisionHint, { count: 1, priority: 'high' })
  await teamLifecycle.noteDecisions(leaderSession.id, [])
  assert.equal(leaderSession.taskState?.decisionHint, undefined)

  const leaderArchive = decision(teamLifecycle, leaderSession, 'leader-finish', 'archive')
  await teamLifecycle.decide(leaderSession.id, leaderArchive)
  assert.equal(leaderSession.archived, true)
  assert.equal(teamLifecycle.snapshot(leaderSession.id).record.phase, 'archived')
  await teamLifecycle.archive(leaderSession.id, false)
  assert.equal(leaderSession.archived, false)
  assert.equal(teamLifecycle.snapshot(leaderSession.id).record.phase, 'active')

  // Cancellation tracker, awaitWithAbort, and signal propagation into TaskLifecycleService.
  const tracker = new TaskActionCancellationTracker()
  const sender = new EventEmitter() as EventEmitter & { id: number }
  sender.id = 7
  assert.equal(tracker.begin(sender).signal, undefined, 'missing requestId remains compatible without signal')
  assert.throws(() => tracker.begin(sender, ''), /invalid_task_action_request/)
  assert.throws(() => tracker.begin(sender, 'x'.repeat(129)), /invalid_task_action_request/)

  const scope = tracker.begin(sender, 'req-cancel-live')
  let rejectShared!: (error: Error) => void
  const sharedPromise = new Promise<string>((_resolve, reject) => { rejectShared = reject })
  const raced = awaitWithAbort(sharedPromise, scope.signal)
  tracker.cancel(7, 'req-cancel-live')
  await assert.rejects(raced, new RegExp(ARCHIVE_CANCELLED))
  rejectShared(new Error('late failure after cancel'))
  scope.end()

  tracker.cancel(7, 'req-pre-cancelled')
  const preCancelled = tracker.begin(sender, 'req-pre-cancelled')
  assert.equal(preCancelled.signal?.aborted, true, 'cancellation arriving before IPC begin aborts immediately')
  preCancelled.end()

  const destroyScope = tracker.begin(sender, 'req-destroy')
  sender.emit('destroyed')
  assert.equal(destroyScope.signal?.aborted, true, 'destroyed sender aborts active action')
  destroyScope.end()

  const cancelSession: Session = { id: 'cancel-target', title: '可取消任务', createdAt: 1, status: 'completed', config: { agentId: 'codex', workdir: '/original' } }
  const cancelDir = join(root, 'cancel-lifecycle')
  const cancelStore = new TaskLifecycleStore(cancelDir)
  await cancelStore.hydrate([cancelSession])
  let releaseBeforeArchive!: () => void
  let abortBeforeCommit = false
  let activeController: AbortController | undefined
  const cancelService = new TaskLifecycleService(cancelStore, {
    session: id => id === cancelSession.id ? cancelSession : undefined,
    busy: () => false,
    pending: () => 0,
    reserve: () => () => {},
    mirrorArchive: (_id, archived) => { cancelSession.archived = archived; return cancelSession },
    publish: () => {},
    beforeArchive: async (_s, signal) => {
      if (signal?.aborted) throw new Error(ARCHIVE_CANCELLED)
      if (abortBeforeCommit) { activeController?.abort(); return undefined }
      return await new Promise((_resolve, reject) => {
        releaseBeforeArchive = () => reject(new Error(ARCHIVE_CANCELLED))
        signal?.addEventListener('abort', () => reject(new Error(ARCHIVE_CANCELLED)), { once: true })
      })
    }
  })
  const c1 = new AbortController()
  const pendingDecide = cancelService.decide(cancelSession.id, decision(cancelService, cancelSession, 'c-1', 'archive'), c1.signal)
  await new Promise(resolve => setTimeout(resolve, 10))
  c1.abort()
  await assert.rejects(pendingDecide, new RegExp(ARCHIVE_CANCELLED))
  assert.equal(cancelSession.archived, undefined)
  assert.equal(cancelService.snapshot(cancelSession.id).record.phase, 'active')

  abortBeforeCommit = true
  activeController = new AbortController()
  await assert.rejects(cancelService.decide(cancelSession.id, decision(cancelService, cancelSession, 'c-2', 'archive'), activeController.signal), new RegExp(ARCHIVE_CANCELLED))
  assert.equal(cancelSession.archived, undefined)
  assert.equal(cancelService.snapshot(cancelSession.id).record.phase, 'active')

  abortBeforeCommit = false
  const c3 = new AbortController()
  const pendingArchive = cancelService.archive(cancelSession.id, true, c3.signal)
  await new Promise(resolve => setTimeout(resolve, 10))
  c3.abort()
  await assert.rejects(pendingArchive, new RegExp(ARCHIVE_CANCELLED))
  assert.equal(cancelSession.archived, undefined)
  void releaseBeforeArchive
} finally { await rm(root, { recursive: true, force: true }) }
console.log('PASS historical reports remain readable without acceptance reminders or archive blocks; durable/idempotent user decisions, restart, continuation, busy guards, team leader gating, write reconciliation and archive cancellation')
