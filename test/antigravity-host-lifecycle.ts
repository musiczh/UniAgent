import assert from 'node:assert/strict'
import DOMPurify from 'dompurify'
import { mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ACPRunner, loadAntigravityACPEvents } from '../src/main/acp/acpRunner.ts'
import { Orchestrator, buildDurableQueueItem } from '../src/main/orchestrator.ts'
import { SessionStore } from '../src/main/sessionStore.ts'
import { EventStream } from '../src/renderer/components/EventStream.tsx'
import { ANTIGRAVITY_PERMISSION_MODES } from '../src/shared/antigravity.ts'
import type { AgentDef, Session, UAEvent } from '../src/shared/types.ts'

Object.assign(DOMPurify, { sanitize: (html: string) => html })

const root = await mkdtemp(join(tmpdir(), 'ua-agy-host-'))
process.env.HOME = root
process.env.UNIAGENT_USER_DATA = join(root, 'ua')
const bin = join(root, 'agy'), wire = join(root, 'wire.jsonl')
await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${resolve('test/fixtures/fake-antigravity.cjs')}" "$@"\n`, {mode:0o700})
const env = {...process.env,FAKE_AGY_LOG:wire}
const frames = async () => (await readFile(wire,'utf8')).trim().split('\n').map(line => JSON.parse(line))
const wait = async (condition: () => boolean) => {
  const until = Date.now() + 5000
  while (!condition()) { assert.ok(Date.now() < until,'host fixture timeout'); await new Promise(done => setTimeout(done,10)) }
}
const agent = {id:'antigravity',name:'Antigravity',adapter:'antigravity',bin,models:[],capabilities:{}} as unknown as AgentDef
for (const scenario of ['background','late','background-permission','cancel-request']) {
  const session: Session = {id:scenario,title:'original',status:'running',createdAt:1,config:{agentId:agent.id,workdir:root,permissionMode:'ask'}}
  const store = new SessionStore(join(root,scenario+'.json'))
  const host = new Orchestrator(() => agent,store,join(root,'artifacts'))
  const internal = host as any, seq = {n:0}
  internal.sessions.set(session.id,session); internal.events.set(session.id,[]); internal.seqRefs.set(session.id,seq)
  const runner = new ACPRunner(session.id,seq,agent,session.config,undefined,env)
  internal.protocolRunners.set(session.id,runner); internal.bindProtocolRunner(session,runner)
  const statuses: string[] = []
  host.on('statusChange', ({status}) => statuses.push(status))
  let dispatches = 0
  internal.prepareUserMessageRun = () => { dispatches++; throw new Error('must not dispatch while background is active') }
  try {
    const turn = runner.startTurn('audit:'+scenario)
    if (scenario === 'cancel-request') {
      await wait(() => statuses.includes('awaiting-approval') && session.status === 'running')
      assert.equal((await host.getEvents(session.id)).filter(event => event.type === 'approval_request').at(-1)?.state,'cancelled')
    } else {
      if (scenario === 'background') internal.commitQueue(session,[buildDurableQueueItem('next input')])
      await turn
      await wait(() => internal.events.get(session.id).some((event:UAEvent) => event.payload.usage?.contextTokens === 99))
      assert.equal(session.status,scenario === 'background-permission' ? 'awaiting-approval' : 'running')
      if (scenario === 'background') {
        assert.equal(statuses.includes('idle'),false,'known background must not emit a terminal status or success notification')
        assert.equal(internal.events.get(session.id).some((event:UAEvent) => event.type === 'turn_completed'),false)
      } else internal.commitQueue(session,[buildDurableQueueItem('next input')])
      internal.dispatchPendingQueue(session)
      assert.equal(dispatches,0)
      assert.equal(store.load()[0].pendingQueue?.[0].prompt,'next input')
      const events = await host.getEvents(session.id)
      if (!scenario.includes('permission')) assert.ok(events.some(event => event.payload.text === 'BACKGROUND_DONE'))
      assert.ok(events.some(event => event.payload.sessionCost?.currency === 'credits'))
      await host.flushSessionLogs()
      const logged = (await readFile(internal.sessionLogs.filePath(session.id),'utf8')).trim().split('\n').map(line => JSON.parse(line))
      assert.ok(logged.some(row => row.kind === 'ua_event' && row.data.event?.payload.sessionCost?.currency === 'credits'))
      if (!scenario.includes('permission')) assert.ok(logged.some(row => row.data.event?.payload.text === 'BACKGROUND_DONE'),'background replies survive a log flush')
    }
    const before = (await frames()).length
    await assert.rejects(loadAntigravityACPEvents('agy-fixture-session',bin,root,env),/already_owned/)
    assert.equal((await frames()).length,before,'history must not start a second connection for an owned session')
    const old = (runner as any).connection
    old.emit('notification',{method:'session/update',params:{sessionId:'agy-fixture-session',update:{sessionUpdate:'session_info_update',title:'native title'}}})
    assert.equal(session.title,'native title')
    session.titleLocked = true
    old.emit('notification',{method:'session/update',params:{sessionId:'agy-fixture-session',update:{sessionUpdate:'session_info_update',title:'must not replace'}}})
    assert.equal(session.title,'native title')
    host.interrupt(session.id)
    assert.equal(session.status,'cancelling','the host waits for cancellation and owned process teardown')
    await wait(() => session.status === 'idle')
    await turn
    assert.equal(host.getQueue(session.id).length,0)
    const count = (await host.getEvents(session.id)).length
    old.emit('notification',{method:'session/update',params:{sessionId:'agy-fixture-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'stale'}}}})
    assert.equal((await host.getEvents(session.id)).length,count,'closed generations cannot reactivate the host')
  } finally { await runner.disposeAndWait(); host.disposeAll() }
}
for (const nativeFailures of [0,1]) {
  const session: Session = {id:'native-idle-'+nativeFailures,title:'native idle',status:'running',createdAt:1,config:{agentId:agent.id,workdir:root,permissionMode:'ask'}}
  const store = new SessionStore(join(root,session.id+'.json'))
  const host = new Orchestrator(() => agent,store,join(root,'artifacts'))
  const internal = host as any, seq = {n:0}
  internal.sessions.set(session.id,session); internal.events.set(session.id,[]); internal.seqRefs.set(session.id,seq)
  const runner = new ACPRunner(session.id,seq,agent,session.config,undefined,{...env,FAKE_AGY_SCENARIO:JSON.stringify({nativeIdle:true,nativeFailures})})
  internal.protocolRunners.set(session.id,runner); internal.bindProtocolRunner(session,runner)
  let dispatches = 0
  internal.prepareUserMessageRun = () => {
    dispatches++
    assert.equal(runner.isRunning(),false)
    assert.ok(internal.events.get(session.id).some((event:UAEvent) => event.type === 'agent_message' && event.state === 'success' && event.payload.text === 'WAIT_AFTER_A_FINAL_HOOK_CONTINUED'))
    return {agent,config:session.config,route:'protocol',input:{}}
  }
  try {
    await runner.probeSession(false)
    await runner.startTurn('audit:native-chain')
    internal.commitQueue(session,[buildDurableQueueItem('audit:native-text-only')])
    if (nativeFailures) {
      await wait(() => internal.events.get(session.id).some((event:UAEvent) => event.payload.backgroundUnconfirmed && event.payload.kind === 'warning'))
      assert.equal(dispatches,0,'a failed native query cannot release queued input')
    }
    await wait(() => internal.events.get(session.id).some((event:UAEvent) => event.payload.output === 'A_DONE'))
    internal.dispatchPendingQueue(session)
    assert.equal(dispatches,0,'tool count zero cannot advance the queue')
    assert.equal(session.status,'running')
    assert.equal(store.load()[0].pendingQueue?.[0].prompt,'audit:native-text-only')
    await wait(() => session.status === 'idle')
    assert.equal(dispatches,1,'native idle releases exactly one queued input')
    assert.equal(host.getQueue(session.id).length,0)
    const events = await host.getEvents(session.id)
    const completed = events.filter(event => event.type === 'turn_completed')
    assert.equal(completed.length,2)
    assert.ok(completed.every(event => event.state === 'success'))
    assert.ok(events.findIndex(event => event.type === 'agent_message' && event.state === 'success' && event.payload.text === 'WAIT_AFTER_A_FINAL_HOOK_CONTINUED') <
      events.findIndex(event => event.type === 'user_message' && event.payload.text === 'audit:native-text-only'))
    await host.flushSessionLogs()
    const logged = (await readFile(internal.sessionLogs.filePath(session.id),'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const finalIndex = logged.findIndex(row => row.data.event?.type === 'agent_message' && row.data.event.state === 'success' && row.data.event.payload.text === 'WAIT_AFTER_A_FINAL_HOOK_CONTINUED')
    assert.ok(finalIndex>=0 && finalIndex<logged.findIndex(row => row.kind === 'runner_done'),'final output is logged before host completion')
  } finally { await runner.disposeAndWait(); host.disposeAll() }
}
const recoveryStore = new SessionStore(join(root,'recovery.json'))
recoveryStore.save([{id:'recovery',title:'recovery',status:'running',createdAt:1,config:{agentId:'antigravity',workdir:root},
  pendingQueue:['pending','dispatching','steering'].map((state,index) => ({...buildDurableQueueItem(state),id:'restore-'+index,state:state as any}))}])
const recovered = recoveryStore.load()[0]
assert.deepEqual(recovered.pendingQueue?.map(item => [item.state,!!item.deliveryUncertain]),[['pending',false],['pending',true],['pending',true]])
const recoveredHost = new Orchestrator(() => agent,recoveryStore,join(root,'artifacts'))
const recoveredInternal = recoveredHost as any
recovered.pendingQueue = recovered.pendingQueue!.slice(1)
recoveredInternal.sessions.set(recovered.id,recovered)
recoveredInternal.commitQueue(recovered,recovered.pendingQueue)
let resumedDispatches = 0
recoveredInternal.prepareUserMessageRun = () => { resumedDispatches++; throw new Error('uncertain input cannot be replayed') }
recoveredInternal.dispatchPendingQueue(recovered)
await new Promise(done => setImmediate(done))
assert.equal(resumedDispatches,0)
recoveredHost.disposeAll()
const history = await loadAntigravityACPEvents('agy-fixture-session',bin,root,env)
assert.deepEqual(history.events.filter(event => event.type === 'agent_message').map(event => event.payload.text),['first','second'])
assert.equal(history.events.find(event => event.type === 'command_exec')?.payload.output,'history output')
assert.equal(history.events.find(event => event.type === 'command_exec')?.state,'success')
assert.equal(history.events.filter(event => event.payload.kind === 'context').length,1)
assert.equal(history.model,'gemini')
assert.equal(history.events.at(-1)?.type,'turn_completed')
assert.equal(history.events.at(-1)?.state,'success')
const historyMarkup = renderToStaticMarkup(createElement(EventStream,{sessionId:'agy-fixture-session',status:'idle',events:history.events}))
assert.match(historyMarkup,/processed-fold closed/,'replayed Antigravity ACP history collapses completed turns')

// Case A: foreground active-turn steer settles immediately without background notice or stuck queue
{
  const session: Session = { id: 'steer-foreground', title: 'steer foreground', status: 'running', createdAt: 1, config: { agentId: agent.id, workdir: root, permissionMode: 'ask' } }
  const store = new SessionStore(join(root, session.id + '.json'))
  const host = new Orchestrator(() => agent, store, join(root, 'artifacts'))
  const internal = host as any, seq = { n: 0 }
  internal.sessions.set(session.id, session); internal.events.set(session.id, []); internal.seqRefs.set(session.id, seq)
  const runner = new ACPRunner(session.id, seq, agent, session.config, undefined, { ...env, FAKE_AGY_SCENARIO: JSON.stringify({ nativeIdle: true }) })
  internal.protocolRunners.set(session.id, runner); internal.bindProtocolRunner(session, runner)
  try {
    await runner.probeSession(false)
    const turn = runner.startTurn('hold')
    await wait(() => (internal.events.get(session.id) || []).some((event: UAEvent) => event.type === 'agent_message' && event.payload.text === 'reply'))
    await host.sendMessage(session.id, 'hold-steer')
    assert.equal(session.status, 'queued')
    assert.equal(host.getQueue(session.id).length, 1)
    host.promoteQueueItem(session.id, host.getQueue(session.id)[0].id)
    await wait(() => host.getQueue(session.id).length === 0)
    assert.equal(runner.isRunning(), true)
    assert.equal(session.status, 'running')
    assert.equal((runner as any).promptTurnId, 1)
    const liveEvents = await host.getEvents(session.id)
    assert.ok(liveEvents.some(event => event.type === 'user_message' && event.payload.text === 'hold-steer' && event.payload.appendedToTurn === true))
    assert.equal(liveEvents.some(event => event.payload?.backgroundUnconfirmed), false)
    assert.equal(liveEvents.some(event => event.type === 'turn_completed'), false)

    await host.sendMessage(session.id, 'change')
    host.promoteQueueItem(session.id, host.getQueue(session.id)[0].id)
    await wait(() => session.status === 'idle')
    await turn
    assert.equal(host.getQueue(session.id).length, 0)
    const finalEvents = await host.getEvents(session.id)
    assert.equal(finalEvents.filter(event => event.type === 'turn_completed' && event.state === 'success').length, 1)
    assert.equal(finalEvents.findLast(event => event.payload.kind === 'usage')?.payload.usage.totalTokens, 105)
  } finally { await runner.disposeAndWait(); host.disposeAll() }
}

// Case B: background confirmation phase steer is accepted immediately and settles on native idle
{
  const session: Session = { id: 'steer-background', title: 'steer background', status: 'running', createdAt: 1, config: { agentId: agent.id, workdir: root, permissionMode: 'ask' } }
  const store = new SessionStore(join(root, session.id + '.json'))
  const host = new Orchestrator(() => agent, store, join(root, 'artifacts'))
  const internal = host as any, seq = { n: 0 }
  internal.sessions.set(session.id, session); internal.events.set(session.id, []); internal.seqRefs.set(session.id, seq)
  const runner = new ACPRunner(session.id, seq, agent, session.config, undefined, { ...env, FAKE_AGY_SCENARIO: JSON.stringify({ nativeIdle: true }) })
  internal.protocolRunners.set(session.id, runner); internal.bindProtocolRunner(session, runner)
  try {
    await runner.probeSession(false)
    await runner.startTurn('audit:native-hold')
    await wait(() => (internal.events.get(session.id) || []).some((event: UAEvent) => event.payload?.backgroundUnconfirmed === true))
    assert.equal(session.status, 'running')
    assert.equal((runner as any).promptTurnId, undefined)
    await host.sendMessage(session.id, 'hold-settle')
    assert.equal(session.status, 'queued')
    host.promoteQueueItem(session.id, host.getQueue(session.id)[0].id)
    await wait(() => host.getQueue(session.id).length === 0)
    assert.equal(session.status, 'running')
    assert.equal(runner.isRunning(), true)
    assert.equal((runner as any).promptTurnId, 1)
    const midEvents = await host.getEvents(session.id)
    assert.ok(midEvents.some(event => event.type === 'user_message' && event.payload.text === 'hold-settle' && event.payload.appendedToTurn === true))
    assert.equal(midEvents.some(event => event.type === 'turn_completed'), false)
    await wait(() => session.status === 'idle')
    const doneEvents = await host.getEvents(session.id)
    assert.equal(doneEvents.filter(event => event.type === 'turn_completed' && event.state === 'success').length, 1)
    assert.ok(doneEvents.some(event => event.payload?.backgroundUnconfirmed === false))
  } finally { await runner.disposeAndWait(); host.disposeAll() }
}

const hostAgent = { id: 'antigravity', name: 'Antigravity', adapter: 'antigravity', bin, models: [], capabilities: { protocol: 'acp', permissionModes: ANTIGRAVITY_PERMISSION_MODES } } as unknown as AgentDef

// Case C: quota failure preserves pending input and the next user turn resumes the conversation
{
  const hostWire = join(root, 'host-quota.jsonl')
  const readHostFrames = async () => (await readFile(hostWire, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const session: Session = { id: 'host-quota', title: 'host quota', status: 'idle', createdAt: 1, config: { agentId: hostAgent.id, workdir: root, permissionMode: 'ask' } }
  const store = new SessionStore(join(root, session.id + '.json'))
  const host = new Orchestrator(() => hostAgent, store, join(root, 'artifacts'))
  const internal = host as any, seq = { n: 0 }
  internal.sessions.set(session.id, session); internal.events.set(session.id, []); internal.seqRefs.set(session.id, seq)
  const runner = new ACPRunner(session.id, seq, hostAgent, session.config, undefined, { ...env, FAKE_AGY_LOG: hostWire, FAKE_AGY_SCENARIO: JSON.stringify({ nativeIdle: true }) })
  internal.protocolRunners.set(session.id, runner); internal.bindProtocolRunner(session, runner)
  try {
    await host.sendMessage(session.id, 'audit:native-quota-timeout')
    await host.sendMessage(session.id, 'queued input')
    await wait(() => session.status === 'error')
    assert.equal((runner as any).connection, null, 'host quota turn retires old worker')
    assert.equal(runner.isRunning(), false)
    assert.deepEqual(host.getQueue(session.id).map(item => item.prompt), ['queued input'])
    assert.deepEqual(store.load()[0].pendingQueue?.map(item => item.prompt), ['queued input'])
    const turn1Events = await host.getEvents(session.id)
    assert.deepEqual(turn1Events.filter(event => event.type === 'turn_completed').map(event => [event.state, event.payload.stopReason]),
      [['failed', 'quota_exhausted']])
    assert.ok(turn1Events.some(event => event.payload.backgroundUnconfirmed === false && event.payload.kind === 'warning'))
    await (runner as any).closing
    const beforeResume = await readHostFrames()
    const firstPid = beforeResume.find(frame => typeof frame.pid === 'number')?.pid
    assert.ok(firstPid)
    assert.ok(beforeResume.some(frame => frame.method === 'session/close'))
    assert.equal(beforeResume.filter(frame => frame.method === 'session/prompt').length, 1)
    const nativeSessionId = session.nativeSessionId

    await host.sendMessage(session.id, 'follow-up')
    await wait(() => session.status === 'idle' && (internal.events.get(session.id) || []).filter((event: UAEvent) => event.type === 'turn_completed').length === 3)
    const afterResume = (await readHostFrames()).slice(beforeResume.length)
    const secondPid = afterResume.find(frame => typeof frame.pid === 'number')?.pid
    assert.ok(secondPid && secondPid !== firstPid, 'follow-up turn spawns a fresh worker')
    assert.ok(afterResume.some(frame => frame.method === 'session/resume' && frame.params.sessionId === nativeSessionId))
    assert.equal(host.getQueue(session.id).length, 0)
    const events = await host.getEvents(session.id)
    assert.equal(events.some(event => event.type === 'error'), false, `unexpected Case C turn2 error: ${JSON.stringify(events.filter(e => e.type === 'error'))}`)
    assert.ok(events.some(event => event.type === 'agent_message' && event.state === 'success' && event.payload.text === 'reply'))
  } finally { await runner.disposeAndWait(); host.disposeAll() }
}

// Case D: host idle-TTL recycle keeps session idle without spurious status/error and transparently resumes
{
  const hostWire = join(root, 'host-idle-ttl.jsonl')
  const readHostFrames = async () => (await readFile(hostWire, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const session: Session = { id: 'host-idle-ttl', title: 'host idle ttl', status: 'idle', createdAt: 1, config: { agentId: hostAgent.id, workdir: root, permissionMode: 'ask' } }
  const store = new SessionStore(join(root, session.id + '.json'))
  const host = new Orchestrator(() => hostAgent, store, join(root, 'artifacts'))
  const internal = host as any, seq = { n: 0 }
  internal.sessions.set(session.id, session); internal.events.set(session.id, []); internal.seqRefs.set(session.id, seq)
  const runner = new ACPRunner(session.id, seq, hostAgent, session.config, undefined, { ...env, FAKE_AGY_LOG: hostWire, FAKE_AGY_SCENARIO: JSON.stringify({ nativeIdle: true }) }, { antigravityIdleRecycleMs: 120 })
  internal.protocolRunners.set(session.id, runner); internal.bindProtocolRunner(session, runner)
  const idlePhaseStatuses: string[] = []
  let watchStatuses = false
  host.on('statusChange', ({ sessionId, status }) => {
    if (watchStatuses && sessionId === session.id) idlePhaseStatuses.push(status)
  })
  try {
    await host.sendMessage(session.id, 'first-turn')
    await wait(() => session.status === 'idle' && (internal.events.get(session.id) || []).some((event: UAEvent) => event.type === 'turn_completed'))
    watchStatuses = true
    await wait(() => (runner as any).connection === null)
    await (runner as any).closing
    watchStatuses = false
    assert.equal(session.status, 'idle')
    assert.deepEqual(idlePhaseStatuses, [], 'idle recycle must not emit spurious status changes')
    const idleEvents = await host.getEvents(session.id)
    assert.equal(idleEvents.some(event => event.type === 'error'), false, `unexpected Case D turn1 error: ${JSON.stringify(idleEvents.filter(e => e.type === 'error'))}`)
    const beforeResume = await readHostFrames()
    const firstPid = beforeResume.find(frame => typeof frame.pid === 'number')?.pid
    assert.ok(firstPid)
    assert.ok(beforeResume.some(frame => frame.method === 'session/close'))

    await host.sendMessage(session.id, 'second-turn')
    await wait(() => session.status === 'idle' && (internal.events.get(session.id) || []).filter((event: UAEvent) => event.type === 'turn_completed').length === 2)
    const afterResume = (await readHostFrames()).slice(beforeResume.length)
    const secondPid = afterResume.find(frame => typeof frame.pid === 'number')?.pid
    assert.ok(secondPid && secondPid !== firstPid, 'follow-up turn after idle TTL spawns a fresh worker')
    assert.ok(afterResume.some(frame => frame.method === 'session/resume'), 'follow-up turn after idle TTL restores via session/resume')
    const events = await host.getEvents(session.id)
    assert.equal(events.filter(event => event.type === 'agent_message' && event.state === 'success' && event.payload.text === 'reply').length, 2)
    assert.equal(events.some(event => event.type === 'error'), false, `unexpected Case D turn2 error: ${JSON.stringify(events.filter(e => e.type === 'error'))}`)
  } finally { await runner.disposeAndWait(); host.disposeAll() }
}
console.log('Antigravity host: background persistence, native-idle queue release, cancellation, withdrawal, ownership and official history replay passed')
