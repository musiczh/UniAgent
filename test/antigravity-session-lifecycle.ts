import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ACPRunner, loadAntigravityACPEvents } from '../src/main/acp/acpRunner.ts'
import { isAntigravityQuotaNotice } from '../src/shared/antigravity.ts'
import type { AgentDef, UAEvent } from '../src/shared/types.ts'

const root = await mkdtemp(join(tmpdir(), 'ua-agy-lifecycle-'))
process.env.HOME = root
process.env.UNIAGENT_USER_DATA = join(root, 'ua')
const bin = join(root, 'agy'), log = join(root, 'wire.jsonl')
await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${resolve('test/fixtures/fake-antigravity.cjs')}" "$@"\n`, { mode: 0o700 })
const wait = async (predicate: () => boolean | Promise<boolean>) => {
  const until = Date.now() + 3000
  while (!await predicate()) {
    assert.ok(Date.now() < until, 'fixture event timeout')
    await new Promise(done => setTimeout(done, 10))
  }
}
const readFrames = async (file: string) => (await readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
const failures: unknown[] = []
for (const scenario of ['background', 'background-multi', 'late', 'background-permission', 'background-question', 'background-titled-question',
  'messages', 'typed-messages', 'resource', 'mode', 'refusal', 'refusal-tool', 'max_tokens', 'max_turn_requests',
  'cancelled', 'cancel-request', 'cancel-tool', 'dispose-tool', 'disconnect', 'missing-stop', 'invalid-stop', 'duplicate-request', 'optional-events']) {
  const agent = { id: 'antigravity', name: 'Antigravity', adapter: 'antigravity', bin, models: [], capabilities: {} } as unknown as AgentDef
  const runner = new ACPRunner(`lifecycle-${scenario}`, { n: 0 }, agent, { agentId: agent.id, workdir: root, permissionMode: 'ask' }, undefined,
    { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_SCENARIO: '{"legacyModes":true}' })
  const events: UAEvent[] = [], configs: any[] = [], done: any[] = []
  runner.on('event', event => events.push(event))
  runner.on('configChanged', config => configs.push(config))
  runner.on('done', value => done.push(value))
  try {
    await runner.probeSession(false)
    assert.ok(events.some(event => event.payload.usage?.contextTokens === 3), 'initial context update survives connection setup')
    const turn = runner.startTurn('audit:' + scenario)
    if (scenario === 'cancel-request') {
      await wait(() => events.some(event => event.type === 'approval_request' && event.payload.resolved))
      await wait(async () => (await readFrames(log)).some(frame => frame.id === 43 && frame.error?.code === -32800))
      runner.interrupt(); await turn
    } else if (['cancel-tool','dispose-tool'].includes(scenario)) {
      await turn
      assert.equal(done.length,0)
      if (scenario === 'dispose-tool') {
        runner.dispose()
        assert.equal(done.length,0,'disposal must wait for the owned process to exit before emitting done')
      } else runner.interrupt()
      await wait(() => done.length === 1)
      assert.equal(done[0].interrupted,true)
      assert.equal((runner as any).connection,null)
      if (scenario === 'cancel-tool') assert.ok(events.some(event => event.type === 'command_exec' && event.state === 'failed' && event.payload.output === 'cancelled output'))
      assert.equal(events.some(event => event.payload.text === 'late-after-cancel'),false)
    } else if (['disconnect','missing-stop','invalid-stop','duplicate-request'].includes(scenario)) {
      await turn
      await wait(() => done.length === 1)
      assert.equal(done[0].failed,true)
      assert.equal((runner as any).connection,null,'protocol failure retires the connection before host completion')
      assert.ok(events.some(event => event.type === 'error'))
      if (scenario === 'duplicate-request') assert.equal(events.filter(event => event.type === 'approval_request' && event.payload.resolved).length,1)
    } else {
      await turn
      if (scenario.startsWith('background') || scenario === 'late') {
        await wait(() => events.some(event => event.payload.usage?.contextTokens === 99))
        assert.equal(runner.isRunning(), true, 'background session stays active without a terminal signal')
        assert.equal(done.length, ['background','background-multi'].includes(scenario) ? 0 : 1, 'known background work must not finish the foreground task')
        if (scenario.includes('permission') || scenario.includes('question')) {
          const request = events.findLast(event => event.type === 'approval_request' && event.state === 'pending')!
          assert.ok(request, 'background interaction reaches the host')
          if (scenario.includes('question')) {
            const titled = scenario === 'background-titled-question'
            assert.throws(() => runner.respondResult(request.payload.requestId, { action: 'accept', content: titled ? {tags:['unknown']} : { count: '2' } }), /格式|类型/)
            assert.equal(runner.respondResult(request.payload.requestId, { action: 'accept', content: titled ? {tags:['a']} : { count: 2 } }).handled, true)
          } else assert.equal(runner.respondResult(request.payload.requestId, { outcome: { outcome: 'selected', optionId: 'allow' } }).handled, true)
        } else if (scenario === 'background-multi') {
          assert.ok(events.some(event => event.payload.text === 'WAITING_FIRST_WAKE_SECOND_WAKE'))
          assert.deepEqual(events.filter(event => event.type === 'command_exec' && event.state === 'success').map(event => event.payload.output),['SECOND','FIRST'])
        } else assert.ok(events.some(event => event.payload.text === 'BACKGROUND_DONE'))
        if (scenario === 'background') assert.ok(events.some(event => event.type === 'command_exec' && event.state === 'success' && event.payload.output === 'DONE'))
        const completedBeforeStop = done.length
        runner.interrupt()
        await wait(() => done.length > completedBeforeStop)
        assert.equal(runner.isRunning(), false)
        assert.equal(done.at(-1).interrupted, true)
        const frames = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
        assert.ok(frames.some(frame => frame.method === 'session/cancel'))
        assert.ok(frames.some(frame => frame.method === 'session/close'))
      } else if (scenario === 'messages') {
        assert.deepEqual(events.filter(event => event.type === 'agent_message' && event.state === 'success').map(event => event.payload.text), ['FIRST', 'SECOND_END'])
      } else if (scenario === 'typed-messages') {
        for (const type of ['user_message','reasoning','agent_message']) {
          const latest = new Map(events.filter(event => event.type === type).map(event => [event.payload.id,event.payload.text]))
          assert.deepEqual([...latest.values()],['A_END','B'])
        }
      } else if (scenario === 'optional-events') {
        assert.equal(events.filter(event => event.type === 'turn_completed').length,1)
        assert.ok(events.some(event => event.payload.text?.includes('future_completion')))
        assert.deepEqual(events.filter(event => event.type === 'plan_update').at(-1)?.payload.steps,[])
      } else if (scenario === 'resource') assert.ok(events.some(event => event.payload.text === 'RESOURCE_RESULT'))
      else if (scenario === 'mode') assert.equal(configs.at(-1)?.collaborationMode, 'plan')
      else {
        const complete = events.find(event => event.type === 'turn_completed')!
        assert.equal(complete.payload.stopReason, scenario === 'refusal-tool' ? 'refusal' : scenario)
        assert.equal(complete.state, scenario === 'cancelled' ? 'cancelled' : 'failed')
        assert.equal(done.at(-1).failed, scenario !== 'cancelled')
        if (scenario === 'refusal-tool') assert.equal((runner as any).connection,null,'early stop cannot leave background work owned by a completed task')
      }
    }
    if (!['disconnect','missing-stop','invalid-stop','duplicate-request'].includes(scenario)) assert.equal(events.some(event => event.type === 'error'),false,'valid protocol scenarios must not hide transport failures')
    console.log('PASS ' + scenario)
  } catch (error) { failures.push(error); console.error('FAIL ' + scenario, String(error)) }
  finally { await runner.disposeAndWait() }
}

// Unit checks for isAntigravityQuotaNotice
try {
  for (const text of [
    '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h7m11s.\n',
    '⚠️ Quota exceeded',
    '正文\n⚠ You have exhausted your capacity on this model.\n',
    '⚠ RESOURCE_EXHAUSTED (code 429)',
    '\n⚠ Your AI credits balance is too low to continue.\n',
    '\n⚠️ Your credit balance is too low\n',
    '⚠ Insufficient AI credits to continue.'
  ]) {
    assert.equal(isAntigravityQuotaNotice(text), true, `expected quota notice match: ${JSON.stringify(text)}`)
  }
  for (const text of [
    '说明 Individual quota reached 原因',
    '说明 Your AI credits balance is too low to continue. 原因',
    '⚠ Warning: file truncated',
    ''
  ]) {
    assert.equal(isAntigravityQuotaNotice(text), false, `unexpected quota notice match: ${JSON.stringify(text)}`)
  }
  console.log('PASS quota-notice-detection')
} catch (error) { failures.push(error); console.error('FAIL quota-notice-detection', String(error)) }

// A verified quota failure settles even when native idle times out. Older errors
// and other 429s retain the normal completion path.
for (const scenario of ['quota', 'native-quota', 'native-quota-timeout', 'native-quota-late', 'native-quota-stale', 'native-quota-rate-limit',
  'native-quota-credits', 'native-quota-credits-late']) {
  const nativeIdle = scenario.startsWith('native-')
  const credits = scenario.includes('credits')
  const failed = scenario === 'native-quota-timeout' || scenario === 'native-quota-late' || credits
  const wire = join(root, `wire-${scenario}.jsonl`)
  const agent = { id: 'antigravity', name: 'Antigravity', adapter: 'antigravity', bin, models: [], capabilities: {} } as unknown as AgentDef
  const runnerEnv = { ...process.env, FAKE_AGY_LOG: wire, FAKE_AGY_SCENARIO: JSON.stringify(nativeIdle ? { nativeIdle: true } : {}) }
  const runner = new ACPRunner(`lifecycle-${scenario}`, { n: 0 }, agent, { agentId: agent.id, workdir: root, permissionMode: 'ask' }, undefined, runnerEnv)
  const events: UAEvent[] = [], done: any[] = []
  runner.on('event', event => events.push(event))
  runner.on('done', value => done.push(value))
  try {
    await runner.startTurn(`audit:${scenario}`)
    await wait(() => done.length === 1)
    assert.equal(done[0].failed, failed)
    assert.equal(done[0].interrupted, false)
    assert.equal(runner.isRunning(), false)
    const completions = events.filter(event => event.type === 'turn_completed')
    assert.equal(completions.length, 1)
    assert.equal(completions[0].state, failed ? 'failed' : 'success')
    if (failed) {
      assert.equal(completions[0].payload.stopReason, 'quota_exhausted')
      const warning = credits ? 'Your AI credits balance is too low to continue.' : 'Resets in 3h40m6s'
      assert.ok(events.some(event => event.type === 'agent_message' && event.payload.text.includes(warning)))
      if (!credits) assert.equal(events.filter(event => event.type === 'command_exec' && event.payload.id === 'quota-tool').at(-1)?.state, 'failed')
    }
    assert.equal(events.some(event => event.type === 'error'), false)
    assert.equal((runner as any).connection, null, 'quota turn must retire live connection')
    await (runner as any).closing
    const afterQuota = await readFrames(wire)
    if (scenario.startsWith('native-quota-')) {
      assert.ok(afterQuota.some(frame => frame.nativeStepsRequest?.stepOffset === 346))
    }
    if (scenario === 'native-quota-late' || scenario === 'native-quota-credits-late') {
      assert.ok(afterQuota.some(frame => frame.nativeIdleRequest?.inactivityTimeoutSeconds === 30))
    }
    const firstPid = afterQuota.find(frame => typeof frame.pid === 'number')?.pid
    assert.ok(firstPid, 'initial worker PID recorded')
    assert.ok(afterQuota.some(frame => frame.method === 'session/close'), 'quota retire sends session/close')
    const replayed = await loadAntigravityACPEvents('agy-fixture-session', bin, root, runnerEnv)
    assert.equal(replayed.events.at(-1)?.type, 'turn_completed', 'released ownership allows read-only replay')
    const beforeResume = (await readFrames(wire)).length
    await runner.startTurn('simple')
    await wait(() => done.length === 2)
    const resumedFrames = (await readFrames(wire)).slice(beforeResume)
    const secondPid = resumedFrames.find(frame => typeof frame.pid === 'number')?.pid
    assert.ok(secondPid && secondPid !== firstPid, 'subsequent turn spawns a fresh worker')
    assert.ok(resumedFrames.some(frame => frame.method === 'session/resume' && frame.params.sessionId === done[0].nativeSessionId))
    assert.equal(events.filter(event => event.type === 'turn_completed').length, 2)
    console.log(`PASS ${scenario}`)
  } catch (error) { failures.push(error); console.error(`FAIL ${scenario}`, String(error)) }
  finally { await runner.disposeAndWait() }
}

// Non-quota / prose mentioning quota keeps connection warm and reuses the same PID
{
  const wire = join(root, 'wire-quota-prose.jsonl')
  const agent = { id: 'antigravity', name: 'Antigravity', adapter: 'antigravity', bin, models: [], capabilities: {} } as unknown as AgentDef
  const runnerEnv = { ...process.env, FAKE_AGY_LOG: wire, FAKE_AGY_SCENARIO: '{}' }
  const runner = new ACPRunner('lifecycle-quota-prose', { n: 0 }, agent, { agentId: agent.id, workdir: root, permissionMode: 'ask' }, undefined, runnerEnv)
  const done: any[] = []
  runner.on('done', value => done.push(value))
  try {
    await runner.startTurn('audit:quota-prose')
    await wait(() => done.length === 1)
    assert.ok((runner as any).connection, 'prose mentioning quota must keep connection alive')
    await runner.startTurn('simple')
    await wait(() => done.length === 2)
    const spawns = (await readFrames(wire)).filter(frame => typeof frame.pid === 'number')
    assert.equal(spawns.length, 1, 'non-quota turn reuses the same worker PID')
    console.log('PASS quota-prose-stays-warm')
  } catch (error) { failures.push(error); console.error('FAIL quota-prose-stays-warm', String(error)) }
  finally { await runner.disposeAndWait() }
}

// Idle TTL recycles idle worker after probeSession and resumes on next turn
{
  const wire = join(root, 'wire-idle-probe.jsonl')
  const agent = { id: 'antigravity', name: 'Antigravity', adapter: 'antigravity', bin, models: [], capabilities: {} } as unknown as AgentDef
  const runnerEnv = { ...process.env, FAKE_AGY_LOG: wire, FAKE_AGY_SCENARIO: '{}' }
  const runner = new ACPRunner('lifecycle-idle-probe', { n: 0 }, agent, { agentId: agent.id, workdir: root, permissionMode: 'ask' }, undefined, runnerEnv, { antigravityIdleRecycleMs: 120 })
  const events: UAEvent[] = [], done: any[] = []
  runner.on('event', event => events.push(event))
  runner.on('done', value => done.push(value))
  try {
    await runner.probeSession(false)
    const firstPid = (await readFrames(wire)).find(frame => typeof frame.pid === 'number')?.pid
    assert.ok(firstPid)
    await wait(() => (runner as any).connection === null)
    await (runner as any).closing
    assert.equal(done.length, 0, 'idle recycle must not emit done')
    assert.equal(events.some(event => event.type === 'error'), false, 'idle recycle must not emit error')
    assert.ok((await readFrames(wire)).some(frame => frame.method === 'session/close'))
    const replayed = await loadAntigravityACPEvents('agy-fixture-session', bin, root, runnerEnv)
    assert.equal(replayed.events.at(-1)?.type, 'turn_completed')
    const beforeResume = (await readFrames(wire)).length
    await runner.startTurn('simple')
    await wait(() => done.length === 1)
    const resumedFrames = (await readFrames(wire)).slice(beforeResume)
    const secondPid = resumedFrames.find(frame => typeof frame.pid === 'number')?.pid
    assert.ok(secondPid && secondPid !== firstPid)
    assert.ok(resumedFrames.some(frame => frame.method === 'session/resume'))
    console.log('PASS idle-ttl-probe-resume')
  } catch (error) { failures.push(error); console.error('FAIL idle-ttl-probe-resume', String(error)) }
  finally { await runner.disposeAndWait() }
}

// Active conversation & updateConfig keep connection warm and reset TTL deadline
{
  const wire = join(root, 'wire-idle-reset.jsonl')
  const agent = { id: 'antigravity', name: 'Antigravity', adapter: 'antigravity', bin, models: [], capabilities: {} } as unknown as AgentDef
  const runnerEnv = { ...process.env, FAKE_AGY_LOG: wire, FAKE_AGY_SCENARIO: '{}' }
  const runner = new ACPRunner('lifecycle-idle-reset', { n: 0 }, agent, { agentId: agent.id, workdir: root, permissionMode: 'ask' }, undefined, runnerEnv, { antigravityIdleRecycleMs: 180 })
  const done: any[] = []
  runner.on('done', value => done.push(value))
  try {
    await runner.probeSession(false)
    await delay(90)
    await runner.updateConfig({ agentId: agent.id, workdir: root, permissionMode: 'ask', model: 'argon' })
    await delay(90)
    assert.ok((runner as any).connection, 'updateConfig resets idle TTL deadline')
    await runner.startTurn('simple')
    await wait(() => done.length === 1)
    await delay(90)
    assert.ok((runner as any).connection, 'connection remains warm within idle TTL after turn')
    await runner.startTurn('simple2')
    await wait(() => done.length === 2)
    assert.equal((await readFrames(wire)).filter(frame => typeof frame.pid === 'number').length, 1, 'warm reuse keeps single worker PID')
    await wait(() => (runner as any).connection === null)
    console.log('PASS idle-ttl-reset-warm')
  } catch (error) { failures.push(error); console.error('FAIL idle-ttl-reset-warm', String(error)) }
  finally { await runner.disposeAndWait() }
}

// Passive notifications (usage_update / session_info_update) do not extend idle TTL
{
  const wire = join(root, 'wire-idle-ping.jsonl')
  const agent = { id: 'antigravity', name: 'Antigravity', adapter: 'antigravity', bin, models: [], capabilities: {} } as unknown as AgentDef
  const runnerEnv = { ...process.env, FAKE_AGY_LOG: wire, FAKE_AGY_SCENARIO: '{}' }
  const runner = new ACPRunner('lifecycle-idle-ping', { n: 0 }, agent, { agentId: agent.id, workdir: root, permissionMode: 'ask' }, undefined, runnerEnv, { antigravityIdleRecycleMs: 120 })
  const events: UAEvent[] = [], done: any[] = []
  runner.on('event', event => events.push(event))
  runner.on('done', value => done.push(value))
  try {
    await runner.startTurn('audit:idle-ping')
    await wait(() => done.length === 1)
    await wait(() => events.some(event => event.payload.usage?.contextTokens === 10))
    await wait(() => (runner as any).connection === null)
    await (runner as any).closing
    assert.ok((await readFrames(wire)).some(frame => frame.method === 'session/close'))
    console.log('PASS idle-ttl-passive-ping-recycles')
  } catch (error) { failures.push(error); console.error('FAIL idle-ttl-passive-ping-recycles', String(error)) }
  finally { await runner.disposeAndWait() }
}

// Active turn, background native idle, and pending permission are never recycled past TTL
for (const busyKind of ['hold', 'native-hold', 'permission'] as const) {
  const wire = join(root, `wire-busy-${busyKind}.jsonl`)
  const agent = { id: 'antigravity', name: 'Antigravity', adapter: 'antigravity', bin, models: [], capabilities: {} } as unknown as AgentDef
  const runnerEnv = { ...process.env, FAKE_AGY_LOG: wire, FAKE_AGY_SCENARIO: JSON.stringify(busyKind === 'native-hold' ? { nativeIdle: true } : {}) }
  const runner = new ACPRunner(`lifecycle-busy-${busyKind}`, { n: 0 }, agent, { agentId: agent.id, workdir: root, permissionMode: 'ask' }, undefined, runnerEnv, { antigravityIdleRecycleMs: 80 })
  const events: UAEvent[] = [], done: any[] = []
  runner.on('event', event => events.push(event))
  runner.on('done', value => done.push(value))
  try {
    const turn = runner.startTurn(busyKind === 'native-hold' ? 'audit:native-hold' : busyKind)
    if (busyKind === 'hold') await wait(() => events.some(event => event.type === 'agent_message'))
    else if (busyKind === 'native-hold') await wait(() => events.some(event => event.payload?.backgroundUnconfirmed === true))
    else await wait(() => events.some(event => event.type === 'approval_request' && event.state === 'pending'))
    await delay(180)
    assert.ok((runner as any).connection, `${busyKind} must stay connected past idle TTL`)
    assert.equal(runner.isRunning(), true)
    if (busyKind === 'permission') {
      const pending = events.findLast(event => event.type === 'approval_request' && event.state === 'pending')!
      runner.respondResult(pending.payload.requestId, { outcome: { outcome: 'selected', optionId: 'allow' } })
      await turn
      await wait(() => done.length === 1)
      await wait(() => (runner as any).connection === null)
    } else {
      runner.interrupt()
      await turn
      await wait(() => done.length === 1)
    }
    console.log(`PASS busy-not-recycled-${busyKind}`)
  } catch (error) { failures.push(error); console.error(`FAIL busy-not-recycled-${busyKind}`, String(error)) }
  finally { await runner.disposeAndWait() }
}
assert.equal(failures.length, 0, `${failures.length} Antigravity lifecycle regressions`)
