import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import React from 'react'
import { AppSettingsStore } from '../src/main/appSettingsStore'
import { Orchestrator } from '../src/main/orchestrator'
import { SessionStore } from '../src/main/sessionStore'
import { appNotificationBody, SessionAttentionBadge, shouldShowAppNotification } from '../src/main/appNotifications'
import { useSessionAttention } from '../src/renderer/hooks'
import type { Session, UAEvent } from '../src/shared/types'
import type { SessionAttentionSnapshot } from '../src/shared/sessionAttention'
import type { GoalState } from '../src/shared/nativeCapabilities'

const session = (id = 'session-1', patch: Partial<Session> = {}): Session => ({
  id, title: id, status: 'idle', createdAt: 1,
  config: { agentId: 'codex', workdir: '/repo' }, ...patch
})
const attentionEvent = (type: UAEvent['type'], state: UAEvent['state'], patch: Partial<UAEvent> = {}): UAEvent => ({
  sessionId: 'session-1', seq: 1, ts: 1, type, state, payload: {}, ...patch
})

function badgeFixture(onChange?: (snapshot: SessionAttentionSnapshot) => void) {
  let focused = false
  let text = ''
  const updates: string[] = []
  const badge = new SessionAttentionBadge(value => { text = value; updates.push(value) }, () => focused, onChange)
  return { badge, updates, text: () => text, focus: (value: boolean) => { focused = value } }
}

test('Dock badge counts questions, approvals, completion and failures once per session', () => {
  for (const event of [
    attentionEvent('approval_request', 'pending', { payload: { kind: 'question' } }),
    attentionEvent('approval_request', 'pending', { payload: { kind: 'elicitation' } }),
    attentionEvent('approval_request', 'pending', { payload: { kind: 'command' } }),
    attentionEvent('agent_message', 'running', { payload: { id: 'async-q1', delivery: 'async', questions: [{ id: 'q1', question: '继续吗？' }] } }),
    attentionEvent('turn_completed', 'success'),
    attentionEvent('turn_completed', 'failed'),
    attentionEvent('turn_completed', 'cancelled'),
    attentionEvent('error', 'failed')
  ]) {
    const f = badgeFixture()
    f.badge.handleEvent(event, session())
    assert.equal(f.text(), '1', `${event.type}/${event.state} requires attention`)
    f.badge.handleEvent({ ...event, seq: 2 }, session())
    f.badge.handleStatus(session(), 'error')
    assert.deepEqual(f.updates, ['1'], 'multiple reminders in one session still count once')
    f.badge.handleEvent({ ...event, sessionId: 'session-2' }, session('session-2'))
    assert.equal(f.text(), '2')
  }
})

test('accepted answers clear their question without changing execution or approval state', () => {
  const f = badgeFixture()
  const owner = session('session-1', { status: 'awaiting-approval' })
  const event = attentionEvent('approval_request', 'pending', { payload: { kind: 'question', requestId: 'q1' } })
  const before = structuredClone({ owner, event })
  f.badge.handleEvent(event, owner)
  f.badge.handleEvent(attentionEvent('turn_started', 'running'), owner)
  f.badge.handleEvent({ ...event, state: 'success' }, owner)
  assert.equal(f.text(), '1', 'an unconfirmed provider update does not clear the question')
  f.badge.handleEvent({ ...event, state: 'success', payload: { ...event.payload, submittedAnswer: {} } }, owner)
  assert.equal(f.text(), '', 'a confirmed answer clears attention from any entry point')
  f.focus(true)
  f.badge.setVisibleSession(owner.id)
  assert.equal(f.text(), '', 'zero unread sessions removes the badge instead of displaying 0')
  f.badge.setVisibleSession(owner.id)
  assert.deepEqual(f.updates, ['1', ''], 'reading twice cannot decrement below zero')
  assert.deepEqual({ owner, event }, before)
  f.badge.setVisibleSession(null)
  f.badge.handleEvent(event, owner)
  assert.equal(f.text(), '', 'replaying the same pending request cannot make a read session unread')
  f.badge.handleEvent({ ...event, seq: 2, payload: { ...event.payload, requestId: 'q2' } }, owner)
  assert.equal(f.text(), '1', 'a new question after reading becomes unread again')
})

test('answering one of several questions preserves other questions and new main/side results', () => {
  const f = badgeFixture(), owner = session()
  const question = (requestId: string, seq: number) => attentionEvent('approval_request', 'pending', {
    seq, payload: { kind: 'question', requestId }
  })
  const first = question('q1', 1), second = question('q2', 2)
  const answer = (event: UAEvent) => ({ ...event, state: 'success' as const, payload: { ...event.payload, submittedAnswer: {} } })
  f.badge.handleEvent(first, owner)
  f.badge.handleEvent(second, owner)
  f.badge.handleEvent(answer(second), owner)
  assert.equal(f.text(), '1', 'answering the newest question cannot hide another pending question')
  f.badge.handleEvent(answer(first), owner)
  assert.equal(f.text(), '', 'answering every question clears the session')
  f.badge.handleEvent(first, owner)
  assert.equal(f.text(), '', 'late pending snapshots cannot revive answered questions')
  f.badge.handleEvent(attentionEvent('turn_completed', 'success', { seq: 3 }), owner)
  f.badge.handleEvent(attentionEvent('turn_completed', 'success', { seq: 4 }), owner, 'side')
  f.badge.handleEvent(answer(first), owner)
  assert.equal(f.text(), '1', 'replayed answers preserve new results')
  f.badge.handleEvent(attentionEvent('user_message', 'success', { seq: 5, payload: { text: '继续', source: 'feishu' } }), owner)
  assert.equal(f.text(), '1', 'main input preserves an unread side result')
  f.badge.handleEvent(attentionEvent('user_message', 'success', { seq: 6, payload: { text: '继续', source: 'app' } }), owner, 'side')
  assert.equal(f.text(), '', 'accepted side input clears its own result')
})

test('foreground session is read while background and hidden-page sessions remain unread', () => {
  const f = badgeFixture()
  const event = attentionEvent('turn_completed', 'success')
  f.focus(true)
  f.badge.setVisibleSession('session-1')
  f.badge.handleEvent(event, session())
  assert.equal(f.text(), '', 'a new event in the foreground session is already read')
  f.badge.handleEvent({ ...event, sessionId: 'session-2' }, session('session-2'))
  assert.equal(f.text(), '1', 'other sessions remain unread even while the app is focused')
  f.badge.readVisibleSession()
  assert.equal(f.text(), '1', 'focusing the app does not clear other sessions')
  f.focus(false)
  f.badge.handleEvent({ ...event, seq: 2 }, session())
  assert.equal(f.text(), '2', 'a selected session is unread when the app is unfocused or minimized')
  f.badge.setVisibleSession('session-1')
  assert.equal(f.text(), '2', 'background navigation cannot read a session')
  f.focus(true)
  f.badge.readVisibleSession()
  assert.equal(f.text(), '1', 'returning to the visible session clears only that session')
  f.badge.setVisibleSession(null)
  f.badge.handleEvent({ ...event, seq: 3 }, session())
  assert.equal(f.text(), '2', 'settings, startup, a closed window and new-task pages display no session')
  f.badge.readVisibleSession()
  assert.equal(f.text(), '2')
  f.badge.setVisibleSession('session-2')
  assert.equal(f.text(), '1')
})

test('only main-frame document navigation stops reading the visible session', () => {
  const f = badgeFixture()
  f.focus(true)
  f.badge.setVisibleSession('session-1')
  f.badge.handleNavigation(false, false)
  f.badge.handleEvent(attentionEvent('turn_completed', 'success'), session())
  assert.equal(f.text(), '', 'loading an HTML preview iframe keeps the session visible')
  f.badge.handleNavigation(true, true)
  f.badge.handleEvent(attentionEvent('turn_completed', 'success', { seq: 2 }), session())
  assert.equal(f.text(), '', 'same-document navigation keeps the session visible')
  f.badge.handleNavigation(true, false)
  f.badge.handleEvent(attentionEvent('turn_completed', 'success', { seq: 3 }), session())
  assert.equal(f.text(), '1', 'reloading the document no longer counts as reading the session')
})

test('archiving a real session clears its unread badge after persistence', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'uniagent-session-badge-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new SessionStore(join(directory, 'sessions.json'))
  store.saveOrThrow([session()])
  const orchestrator = new Orchestrator(() => undefined, store, join(directory, 'artifacts'))
  orchestrator.loadPersisted()
  const f = badgeFixture()
  orchestrator.on('sessionArchived', id => f.badge.archiveSession(id))
  const completed = attentionEvent('turn_completed', 'success')
  f.badge.handleEvent(completed, orchestrator.getSessionById('session-1'))
  assert.equal(f.text(), '1')
  orchestrator.setArchived('session-1', true)
  assert.equal(store.load()[0].archived, true)
  assert.equal(f.text(), '', 'an archived session cannot leave an unreachable unread count')
  orchestrator.setArchived('session-1', false)
  f.badge.handleEvent(completed, orchestrator.getSessionById('session-1'))
  assert.equal(f.text(), '', 'restoring an archived session cannot unread its previous completion')
})

test('side events share the session count and keep separate event identities', () => {
  const f = badgeFixture()
  const event = attentionEvent('turn_completed', 'success')
  f.badge.handleEvent(event, session())
  f.badge.handleEvent(event, session(), 'side')
  assert.equal(f.text(), '1')
  f.focus(true)
  f.badge.setVisibleSession('session-1')
  f.badge.setVisibleSession(null)
  f.badge.handleEvent(event, session())
  f.badge.handleEvent(event, session(), 'side')
  assert.equal(f.text(), '', 'replayed main and side events remain read')
  f.badge.handleEvent({ ...event, seq: 2 }, session(), 'side')
  assert.equal(f.text(), '1', 'a new side reply marks its owning session unread')
})

test('async question snapshots stay read until a different question arrives', () => {
  const f = badgeFixture()
  const event = attentionEvent('agent_message', 'running', { payload: {
    id: 'async-q1', delivery: 'async', questions: [{ id: 'q1', question: '继续吗？' }]
  } })
  f.badge.handleEvent(event, session())
  assert.equal(f.text(), '1')
  f.focus(true)
  f.badge.setVisibleSession('session-1')
  f.badge.handleEvent(attentionEvent('turn_completed', 'success'), session())
  f.badge.setVisibleSession(null)
  f.badge.handleEvent({ ...event, seq: 3, state: 'success' }, session())
  assert.equal(f.text(), '', 'a streamed update of the read question is not a new question')
  f.badge.handleEvent({ ...event, seq: 4, payload: { ...event.payload, id: 'async-q2' } }, session())
  assert.equal(f.text(), '1', 'a new async question becomes unread')
})

test('terminal status changes cover failures without events and interrupted sessions', () => {
  for (const status of ['idle', 'completed', 'cancelled', 'interrupted', 'error'] as const) {
    const f = badgeFixture()
    const owner = session()
    f.badge.handleStatus(owner, 'running')
    f.badge.handleStatus(owner, status)
    assert.equal(f.text(), '1', `running -> ${status} requires attention`)
    f.focus(true)
    f.badge.setVisibleSession(owner.id)
    f.badge.setVisibleSession(null)
    f.badge.handleStatus(owner, status)
    assert.equal(f.text(), '', 'a repeated terminal status cannot unread a read session')
  }
  const f = badgeFixture()
  f.badge.handleStatus(session(), 'idle')
  assert.equal(f.text(), '', 'loading an idle session is not a new completion')
  f.badge.handleStatus(session(), 'error')
  assert.equal(f.text(), '1', 'an error status alone is sufficient')
})

test('team member attention belongs to the Leader row the sidebar can show', () => {
  const f = badgeFixture()
  const owner = session('leader')
  const member = session('member')
  const approval = attentionEvent('approval_request', 'pending', { sessionId: 'member', payload: { kind: 'command', requestId: 'native-approve' } })
  f.badge.handleEvent(approval, owner)
  f.badge.handleEvent(approval, owner)
  assert.equal(f.text(), '1', 'a member permission approval counts once for its team row')
  f.focus(true)
  f.badge.setVisibleSession('leader')
  assert.equal(f.text(), '', 'reading the Leader row clears member attention')

  f.focus(false)
  f.badge.handleStatus(member, 'running', owner)
  f.badge.handleStatus(member, 'error', owner)
  assert.equal(f.text(), '1', 'a caller that records a member status still maps it to the team row')
  f.badge.handleEvent(attentionEvent('turn_completed', 'success', { sessionId: 'member', seq: 3 }), owner)
  assert.equal(f.text(), '1', 'events on the same team row stay deduplicated')
  f.badge.removeSession('leader')
  assert.equal(f.text(), '', 'archiving the team clears the row')
})

test('team member hand-offs never become user unread results while member approvals still do', () => {
  const f = badgeFixture()
  const leader = session('leader', { teamBinding: { teamProjectId: 'tp', memberId: 'lead', isLeader: true } })
  const member = session('member', { status: 'running', teamBinding: { teamProjectId: 'tp', memberId: 'm1' } })
  const memberEvent = (type: UAEvent['type'], state: UAEvent['state'], patch: Partial<UAEvent> = {}) =>
    attentionEvent(type, state, { sessionId: 'member', ...patch })
  f.badge.handleStatus(member, 'running', leader, 'main', { recordResult: false })
  member.status = 'idle'
  f.badge.handleStatus(member, 'idle', leader, 'main', { recordResult: false })
  f.badge.handleEvent(memberEvent('turn_completed', 'success', { seq: 2 }), leader, 'main', { recordResult: false })
  f.badge.handleEvent(memberEvent('error', 'failed', { seq: 3 }), leader, 'main', { recordResult: false })
  f.badge.handleSession(member, leader, 'idle', { recordResult: false })
  assert.equal(f.text(), '', 'member deliveries and failures only reach the Leader inbox')

  const approval = memberEvent('approval_request', 'pending', { seq: 4, payload: { kind: 'command', requestId: 'native-approve' } })
  f.badge.handleEvent(approval, leader, 'main', { recordResult: false })
  assert.equal(f.text(), '1', 'a real member permission approval still needs the user')
  f.badge.handleEvent({ ...approval, state: 'success', payload: { ...approval.payload, submittedAnswer: { action: 'accept' } } }, leader, 'main', { recordResult: false })
  assert.equal(f.text(), '', 'answering the member approval clears the same team row')
})

test('team waiting and cancelling states clear stale results instead of adding unread', () => {
  const f = badgeFixture()
  const leader = session('leader')
  f.badge.handleEvent(attentionEvent('turn_completed', 'success', { sessionId: 'member', seq: 1 }), leader)
  assert.equal(f.text(), '1', 'a member turn end recorded by an older build is a stale result')
  f.badge.handleStatus(leader, 'waiting_members')
  assert.equal(f.text(), '', 'waiting for members clears every main channel the team row owns')
  f.badge.handleStatus(leader, 'cancelling')
  assert.equal(f.text(), '', 'cancelling does not mark the team as finished')
  f.badge.handleEvent(attentionEvent('turn_completed', 'success', { sessionId: 'member', seq: 2 }), leader, 'main', { recordResult: false })
  assert.equal(f.text(), '', 'member deliveries while the team waits add no unread')
  f.badge.handleStatus(leader, 'completed')
  assert.equal(f.text(), '1', 'finishing the team marks exactly one unread result')
})

test('queued input and automatic recovery hide intermediate results until they stop', () => {
  const queued = badgeFixture(), task = session('queued', { pendingQueue: [{ state: 'pending' }] as Session['pendingQueue'] })
  queued.badge.handleStatus(task, 'running')
  queued.badge.handleStatus(task, 'idle')
  queued.badge.handleEvent(attentionEvent('turn_completed', 'success', { sessionId: task.id }), task)
  assert.equal(queued.text(), '', 'a pending queue item keeps the task running')
  task.pendingQueue = []
  queued.badge.handleStatus(task, 'idle')
  assert.equal(queued.text(), '1', 'the task becomes unread once the queue drains')

  const recovering = badgeFixture()
  const recovery: NonNullable<Session['recovery']> = { chainId: 'c1', phase: 'waiting', attempts: 0, maxRetries: 2, reason: '重试等待中', matchedRuleIds: [] }
  const retried = session('retried', { recovery })
  recovering.badge.handleStatus(retried, 'running')
  recovering.badge.handleStatus(retried, 'idle')
  recovering.badge.handleEvent(attentionEvent('turn_completed', 'success', { sessionId: retried.id }), retried)
  assert.equal(recovering.text(), '', 'an automatic retry is not a finished task')
  retried.recovery = { ...recovery, phase: 'stopped' }
  recovering.badge.handleStatus(retried, 'idle')
  assert.equal(recovering.text(), '1', 'the task becomes unread only when recovery stops')
})

test('a queue that no longer auto-dispatches keeps its failure visible', () => {
  const head = (patch: Partial<NonNullable<Session['pendingQueue']>[number]> = {}): NonNullable<Session['pendingQueue']> =>
    [{ id: 'head', prompt: '继续', acceptedAt: 1, state: 'pending', attempts: 1, ...patch }]

  // A healthy queue still resumes by itself: the intermediate turn end is not a result.
  const auto = badgeFixture(), queued = session('auto', { pendingQueue: head() })
  auto.badge.handleStatus(queued, 'running')
  auto.badge.handleStatus(queued, 'completed')
  auto.badge.handleEvent(attentionEvent('turn_completed', 'success', { sessionId: queued.id }), queued)
  assert.equal(auto.text(), '', 'a dispatchable queue keeps the task running')

  // A failed dispatch preparation retains the pending head and needs the user.
  const dispatch = badgeFixture(), failed = session('blocked', { status: 'error', pendingQueue: head() })
  dispatch.badge.handleStatus(failed, 'running')
  dispatch.badge.handleStatus(failed, 'error')
  assert.equal(dispatch.text(), '1', 'a failure that left messages waiting is unread instead of looking busy')
  const replay = badgeFixture(), stillRunning = session('blocked-event', { status: 'running', pendingQueue: head() })
  replay.badge.handleStatus(stillRunning, 'running')
  replay.badge.handleEvent(attentionEvent('turn_completed', 'failed', { sessionId: stillRunning.id }), stillRunning)
  assert.equal(replay.text(), '1', 'a failed turn is never hidden by its retained queue')

  const blockedCases: Array<[string, Session, Session['status']]> = [
    ['an uncertain provider receipt', session('uncertain', { status: 'running', pendingQueue: head({ deliveryUncertain: true }) }), 'error'],
    ['an unconfirmed task input', session('unconfirmed', { status: 'running', pendingQueue: head(), taskRegistration: { inputId: 'head', delivery: 'unknown' } as Session['taskRegistration'] }), 'error'],
    ['a rejected ZCode delivery', session('zcode-failed', { status: 'running', config: { agentId: 'zcode', workdir: '/repo' }, pendingQueue: head(),
      zcodeState: { deliveries: [{ queueItemId: 'head', phase: 'failed' }] } as unknown as Session['zcodeState'] }), 'error'],
    ['a suspended ZCode session', session('zcode-suspended', { status: 'running', config: { agentId: 'zcode', workdir: '/repo' }, pendingQueue: head(),
      zcodeState: { deliveries: [], suspendedAfterStop: true } as unknown as Session['zcodeState'] }), 'idle']
  ]
  for (const [name, blocked, finalStatus] of blockedCases) {
    const fixture = badgeFixture()
    fixture.badge.handleStatus(blocked, 'running')
    fixture.badge.handleStatus({ ...blocked, status: finalStatus }, finalStatus)
    assert.equal(fixture.text(), '1', name + ' stays blocked on the user instead of auto-resuming')
  }
})

test('the final cancelled recovery is a result while its intermediate steps are not', () => {
  const f = badgeFixture()
  const recovery: NonNullable<Session['recovery']> = { chainId: 'c1', phase: 'waiting', attempts: 1, maxRetries: 2, reason: '等待重试', matchedRuleIds: [] }
  const recovering = session('recovering', { status: 'running', recovery })
  f.badge.handleStatus(recovering, 'running')
  f.badge.handleEvent(attentionEvent('turn_completed', 'failed', { sessionId: recovering.id }), recovering)
  f.badge.handleEvent(attentionEvent('error', 'failed', { sessionId: recovering.id, seq: 2 }), recovering)
  assert.equal(f.text(), '', 'intermediate recovery failures are not the user-visible result')
  f.badge.handleEvent(attentionEvent('turn_completed', 'cancelled', { sessionId: recovering.id, seq: 3, payload: { recoveryFinal: true } }), recovering)
  assert.equal(f.text(), '1', 'stopping the recovery chain surfaces the final failure')
})

test('a native autonomous goal only marks its final result', () => {
  const goal = (patch: Partial<GoalState> = {}): GoalState => ({
    objective: '持续优化任务结果', status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0,
    createdAt: 1, updatedAt: 1, continuation: 'native', autonomous: true, ...patch
  })
  const f = badgeFixture(), running = session('autonomous', { status: 'running', goal: goal() })
  f.badge.handleStatus(running, 'running')
  f.badge.handleEvent(attentionEvent('turn_completed', 'success', { sessionId: running.id, seq: 2 }), running)
  assert.equal(f.text(), '', 'an intermediate autonomous round is not a finished task')
  f.badge.handleStatus(running, 'running')
  assert.equal(f.text(), '', 'the provider keeps the same status between autonomous rounds')

  const final = badgeFixture(), finished = session('autonomous', { status: 'running', goal: goal() })
  final.badge.handleStatus(finished, 'running')
  finished.goal = goal({ status: 'complete', autonomous: false })
  finished.status = 'completed'
  final.badge.handleStatus(finished, 'completed')
  assert.equal(final.text(), '1', 'the finished autonomous task becomes unread')

  const stopped = badgeFixture(), aborted = session('aborted', { status: 'running', goal: goal() })
  stopped.badge.handleStatus(aborted, 'running')
  stopped.badge.handleEvent(attentionEvent('turn_completed', 'cancelled', { sessionId: aborted.id, seq: 2 }), aborted)
  assert.equal(stopped.text(), '1', 'cancelling an autonomous task is a real result')

  const interrupted = badgeFixture(), halted = session('halted', { status: 'running', goal: goal() })
  interrupted.badge.handleStatus(halted, 'running')
  halted.status = 'idle'
  interrupted.badge.handleStatus(halted, 'idle')
  assert.equal(interrupted.text(), '1', 'an explicit stop is unread even while the autonomous flag lingers')

  const paused = badgeFixture(), resting = session('paused', { status: 'running', goal: goal({ status: 'paused' }) })
  paused.badge.handleStatus(resting, 'running')
  paused.badge.handleEvent(attentionEvent('turn_completed', 'success', { sessionId: resting.id, seq: 2 }), resting)
  assert.equal(paused.text(), '1', 'a paused goal is no longer an autonomous continuation')
})

test('the snapshot keeps a side reply readable while the main branch is unread', () => {
  const f = badgeFixture(), owner = session('both')
  f.badge.handleEvent(attentionEvent('approval_request', 'pending', { payload: { kind: 'question', requestId: 'q1' } }), owner)
  f.badge.handleEvent(attentionEvent('turn_completed', 'success', { seq: 2 }), owner, 'side')
  const both = f.badge.snapshot()
  assert.equal(both.unreadBySession.both, 'main', 'a main question keeps the row marker')
  assert.deepEqual(both.sideUnreadBySession, { both: true }, 'the side reply stays available for a running card')

  const sideOnly = badgeFixture(), other = session('side-only')
  sideOnly.badge.handleEvent(attentionEvent('turn_completed', 'success', { sessionId: other.id }), other, 'side')
  assert.deepEqual(sideOnly.badge.snapshot(), { revision: 1, unreadBySession: { 'side-only': 'side' }, sideUnreadBySession: { 'side-only': true } })

  f.focus(true)
  f.badge.setVisibleSession('both')
  assert.deepEqual(f.badge.snapshot().sideUnreadBySession, {}, 'reading the row clears its side marker too')
})

test('non-attention events and unavailable/tool sessions do not inflate the Dock badge', () => {
  const f = badgeFixture()
  for (const event of [
    attentionEvent('agent_message', 'running'), attentionEvent('reasoning', 'success'),
    attentionEvent('approval_request', 'success'), attentionEvent('approval_request', 'cancelled'),
    attentionEvent('turn_started', 'running'), attentionEvent('turn_completed', 'running'),
    attentionEvent('error', 'running'), attentionEvent('system_notice', undefined),
    attentionEvent('agent_message', 'success', { payload: { id: 'answered', delivery: 'async', questions: [{}], submittedAnswer: {} } })
  ]) f.badge.handleEvent(event, session())
  assert.equal(f.text(), '')
  const event = attentionEvent('turn_completed', 'success')
  f.badge.handleEvent(event, undefined)
  f.badge.handleEvent({ ...event, seq: 2 }, session('session-1', { archived: true }))
  f.badge.handleEvent({ ...event, seq: 3 }, session('session-1', { handoffId: 'mcp-task' }))
  assert.equal(f.text(), '')
  f.badge.handleEvent({ ...event, seq: 4 }, session('session-1', { handoffId: 'mcp-task', handoffUserContinued: true }))
  assert.equal(f.text(), '1', 'explicitly enabled tool sessions behave as ordinary sessions')
  f.badge.removeSession('missing')
  assert.equal(f.text(), '1')
  f.badge.removeSession('session-1')
  assert.equal(f.text(), '', 'deleting or archiving a session removes stale attention')
})

test('renderer reports the visible session and clears it when the session page is hidden', async () => {
  let sidebarUnread = true
  const f = badgeFixture(snapshot => { sidebarUnread = !!snapshot.unreadBySession['session-1'] })
  f.focus(true)
  f.badge.handleEvent(attentionEvent('approval_request', 'pending'), session())
  const dispatcher = (React as any).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher
  const previousDispatcher = dispatcher.current
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const effects: Array<() => void | (() => void)> = []
  const calls: Array<string | null> = []
  const browserWindow = new EventTarget()
  const browserDocument = Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => focused })
  let focused = true
  let cleanup: (() => void) | undefined
  try {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(browserWindow, { uniagent: {
      setBadgeVisibleSession: async (id: string | null) => { calls.push(id); f.badge.setVisibleSession(id) }
    } }) })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: browserDocument })
    dispatcher.current = { useEffect(effect: () => void | (() => void)) { effects.push(effect) }, useRef: (value: unknown) => ({ current: value }) }
    useSessionAttention('session-1')
    assert.equal(f.text(), '1', 'rendering alone does not read before the effect commits')
    cleanup = effects.pop()!() || undefined
    await Promise.resolve()
    assert.equal(f.text(), '', 'showing the session reads it through the preload bridge')
    assert.equal(sidebarUnread, false, 'showing the session clears the shared sidebar snapshot too')

    focused = false
    f.focus(false)
    f.badge.handleNavigation(true, false)
    f.badge.handleEvent(attentionEvent('turn_completed', 'success'), session())
    sidebarUnread = true
    browserWindow.dispatchEvent(new Event('focus'))
    assert.equal(f.text(), '1', 'a focus notification cannot read while the document is still unfocused')
    assert.equal(sidebarUnread, true)
    focused = true
    f.focus(true)
    browserWindow.dispatchEvent(new Event('focus'))
    await Promise.resolve()
    assert.equal(f.text(), '', 'returning to the same session resynchronizes its Dock read state')
    assert.equal(sidebarUnread, false, 'focus reads the same session in the sidebar')

    browserDocument.visibilityState = 'hidden'
    f.focus(false)
    f.badge.handleEvent(attentionEvent('turn_completed', 'success', { seq: 2 }), session())
    sidebarUnread = true
    browserWindow.dispatchEvent(new Event('focus'))
    assert.equal(f.text(), '1', 'a hidden document cannot read a session')
    assert.equal(sidebarUnread, true)
    browserDocument.visibilityState = 'visible'
    f.focus(true)
    browserDocument.dispatchEvent(new Event('visibilitychange'))
    assert.equal(f.text(), '', 'restoring visibility reads the visible session')
    assert.equal(sidebarUnread, false)

    cleanup?.()
    useSessionAttention(null)
    cleanup = effects.pop()!() || undefined
    await Promise.resolve()
    f.badge.handleEvent(attentionEvent('turn_completed', 'success', { seq: 3 }), session())
    assert.equal(f.text(), '1', 'hiding the session prevents future events from being read')
    assert.deepEqual(calls, ['session-1', 'session-1', 'session-1', null])
    cleanup?.()
    cleanup = undefined
    browserWindow.dispatchEvent(new Event('focus'))
    browserDocument.dispatchEvent(new Event('visibilitychange'))
    assert.deepEqual(calls, ['session-1', 'session-1', 'session-1', null], 'unmount removes the read listeners')
  } finally {
    cleanup?.()
    dispatcher.current = previousDispatcher
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})

test('notification mode defaults to unfocused and only accepts known modes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'uniagent-notifications-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const store = new AppSettingsStore(directory)

  assert.equal(store.get().notificationMode, 'unfocused')
  assert.equal(store.set({ notificationMode: 'always' }).notificationMode, 'always')

  await writeFile(join(directory, 'app-settings.json'), JSON.stringify({
    schemaVersion: 1,
    autoUpdateAgentsOnLaunch: false,
    autoCheckUpdate: true,
    notificationMode: 'sometimes'
  }))
  assert.equal(store.get().notificationMode, 'unfocused')
})

test('notification gate and event copy cover completion, failure, questions, and approvals', async () => {
  assert.equal(shouldShowAppNotification('off', false), false)
  assert.equal(shouldShowAppNotification('unfocused', true), false)
  assert.equal(shouldShowAppNotification('unfocused', false), true)
  assert.equal(shouldShowAppNotification('always', true), true)

  const event = (type: string, state: string, payload: Record<string, unknown> = {}) => ({
    sessionId: 'session-1', seq: 1, ts: 1, type, state, payload
  })
  assert.equal(appNotificationBody(event('turn_completed', 'success') as any), '任务已完成')
  assert.equal(appNotificationBody(event('turn_completed', 'failed') as any), '任务失败，点击查看详情')
  assert.equal(appNotificationBody(event('error', 'failed') as any), '任务失败，点击查看详情')
  assert.equal(appNotificationBody(event('turn_completed', 'cancelled') as any), null)
  assert.equal(appNotificationBody(event('approval_request', 'pending', { kind: 'question' }) as any), 'Agent 正在等待你的回答')
  assert.equal(appNotificationBody(event('approval_request', 'pending', { kind: 'elicitation' }) as any), 'Agent 正在等待你的回答')
  assert.equal(appNotificationBody(event('approval_request', 'pending', { kind: 'command' }) as any), 'Agent 正在等待你的批准')
  assert.equal(appNotificationBody(event('approval_request', 'success', { kind: 'command' }) as any), null)

  const failed = new Set<string>()
  assert.equal(appNotificationBody(event('error', 'failed') as any, failed), '任务失败，点击查看详情')
  assert.equal(appNotificationBody(event('turn_completed', 'success') as any, failed), null)
  assert.equal(appNotificationBody(event('turn_started', 'running') as any, failed), null)
  assert.equal(appNotificationBody(event('turn_completed', 'success') as any, failed), '任务已完成')
})
