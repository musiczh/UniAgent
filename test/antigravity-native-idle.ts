import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { ACPRunner } from '../src/main/acp/acpRunner.ts'
import type { AgentDef, UAEvent } from '../src/shared/types.ts'

const root = await mkdtemp(join(tmpdir(), 'ua-agy-native-idle-'))
process.env.HOME = root
process.env.UNIAGENT_USER_DATA = join(root, 'ua')
const bin = join(root, 'agy')
await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${resolve('test/fixtures/fake-antigravity.cjs')}" "$@"\n`, {mode:0o700})
const wait = async (condition: () => boolean | Promise<boolean>) => {
  const until = Date.now() + 8000
  while (!await condition()) {
    assert.ok(Date.now() < until, 'native idle fixture timeout')
    await delay(10)
  }
}
const agent = {id:'antigravity',name:'Antigravity',adapter:'antigravity',bin,models:[],capabilities:{}} as unknown as AgentDef
const config = {agentId:agent.id,workdir:root,permissionMode:'ask'}
const finalText = 'WAIT_AFTER_A_FINAL_HOOK_CONTINUED'
let foreignRequests = 0, cases = 0
// An unrelated local service must never receive a conversation ID, even when
// the owned endpoint redirects there.
const foreign = createServer((_req,res) => { foreignRequests++; res.end('{}') })
await new Promise<void>(done => foreign.listen(0,'127.0.0.1',done))
const redirect = `http://127.0.0.1:${(foreign.address() as any).port}/`
async function fixture(name: string, run: (value: {
  runner: ACPRunner; events: UAEvent[]; done: any[]; frames: () => Promise<any[]>
}) => Promise<void>, scenario: Record<string,unknown> = {}) {
  const wire = join(root,`${name}.jsonl`)
  const runner = new ACPRunner('native-'+name,{n:0},agent,config,undefined,
    {...process.env,FAKE_AGY_LOG:wire,FAKE_AGY_SCENARIO:JSON.stringify({nativeIdle:true,...scenario}),FAKE_AGY_REDIRECT:redirect})
  const events: UAEvent[] = [], done: any[] = []
  runner.on('event',event => events.push(event))
  runner.on('done',value => done.push({...value,eventCount:events.length}))
  const frames = async () => (await readFile(wire,'utf8')).trim().split('\n').map(line => JSON.parse(line))
  let checkClosed: (() => Promise<unknown>) | undefined
  try {
    let openingTurn: Promise<void> | undefined
    if (scenario.promptOnContract) runner.once('contract',() => { openingTurn = runner.startTurn('audit:native-text-only') })
    await runner.probeSession(false)
    await openingTurn
    const client = (runner as any).antigravityIdle
    assert.ok(client,'owned native endpoint must be discovered')
    const waitOnClient = client.wait.bind(client)
    checkClosed = () => waitOnClient(AbortSignal.timeout(500))
    await run({runner,events,done,frames})
    cases++
  } finally {
    await runner.disposeAndWait()
    if (checkClosed) assert.equal(await checkClosed(),'unavailable','closed connections cannot query stale ports')
  }
}
try {
  await fixture('opening',async ({events,done}) => {
    await wait(() => done.length === 1)
    assert.ok(events.some(event => event.payload.output === 'OPENING_DONE'))
    assert.ok(events.slice(0,done[0].eventCount).some(event => event.state === 'success' && event.payload.text === 'OPENING_REPLY'),
      'native discovery must not discard fresh updates after session opening')
  },{nativeOpening:true})
  await fixture('ready-race',async ({events,done}) => {
    await wait(() => done.length >= 1)
    assert.ok(events.slice(0,done[0].eventCount).some(event => event.state === 'success' && event.payload.text === finalText),
      'a turn started during initialization must wait for native endpoint discovery')
    assert.equal(done.length,1)
  },{promptOnContract:true})
  await fixture('explicit-idle',async ({runner,done}) => {
    await runner.startTurn('simple reply')
    await wait(() => done.length === 1)
    assert.equal(done[0].failed,false)
  },{explicitIdle:true})
  for (const background of [false,true]) await fixture('recover-'+background,async ({runner,events,done,frames}) => {
    await runner.startTurn(background ? 'audit:native-chain' : 'simple reply')
    await wait(() => events.some(event => event.payload.backgroundUnconfirmed && event.payload.kind === 'warning'))
    assert.equal(done.length,0,'a failed idle query cannot complete the turn')
    await wait(() => done.length === 1)
    assert.equal(runner.isRunning(),false)
    assert.equal(done[0].failed,false)
    assert.equal(done[0].interrupted,false)
    assert.equal(events.filter(event => event.payload.backgroundUnconfirmed && event.payload.kind === 'warning').length,1,
      'repeated failures update one notice without flooding the conversation')
    if (background) assert.ok(events.slice(0,done[0].eventCount).some(event =>
      event.type === 'agent_message' && event.state === 'success' && event.payload.text === finalText),
    'messages arriving after a failed query must precede recovered completion')
    const queries = (await frames()).filter(frame => frame.nativeIdleRequest?.inactivityTimeoutSeconds === 30)
    assert.ok(queries.length >= 3,'retry after transient errors even when ACP has no more events')
  },{nativeFailures:2})
  await fixture('recover-process-inspection',async ({runner,done}) => {
    const connection = (runner as any).connection
    const serviceProcesses = connection.serviceProcesses.bind(connection)
    let inspections = 0
    connection.serviceProcesses = () => ++inspections === 1 ? Promise.resolve([]) : serviceProcesses()
    await runner.startTurn('simple reply')
    await wait(() => done.length === 1)
    assert.ok(inspections >= 3,'revalidate endpoint ownership before and after the recovered query')
    assert.equal(done[0].failed,false)
  })
  await fixture('cancel-retry',async ({runner,events,done,frames}) => {
    await runner.startTurn('audit:native-http-error')
    await wait(() => events.some(event => event.payload.backgroundUnconfirmed && event.payload.kind === 'warning'))
    const queryCount = (await frames()).filter(frame => frame.nativeIdleRequest).length
    runner.interrupt()
    await wait(() => done.length === 1)
    await delay(1200)
    assert.equal((await frames()).filter(frame => frame.nativeIdleRequest).length,queryCount,'cancellation stops scheduled retries')
    assert.equal(done[0].interrupted,true)
    assert.equal(events.some(event => event.type === 'turn_completed' && event.state === 'success'),false)
  })
  for (const scenario of ['chain','timeout','text-only']) await fixture(scenario,async ({runner,events,done,frames}) => {
    await runner.startTurn('audit:native-'+scenario)
    await wait(() => events.some(event => event.payload.text === 'WAIT_AFTER_A'))
    assert.equal(done.length,0,'a transient zero background count must not end the turn')
    await wait(() => done.length === 1)
    assert.equal(runner.isRunning(),false)
    assert.equal(done[0].failed,false)
    assert.equal(done[0].interrupted,false)
    assert.ok(events.slice(0,done[0].eventCount).some(event => event.type === 'agent_message' && event.state === 'success' && event.payload.text === finalText),
      'final output must be projected before completion')
    if (scenario !== 'text-only') assert.deepEqual(events.filter(event => event.type === 'command_exec' && event.state === 'success').map(event => event.payload.output),['A_DONE','B_DONE'])
    const queries = (await frames()).filter(frame => frame.nativeIdleRequest)
    assert.ok(queries.length >= (scenario === 'timeout' ? 3 : 2))
    for (const frame of queries) {
      assert.equal(frame.path,'/exa.language_server_pb.LanguageServerService/WaitForConversationFullyIdle')
      assert.equal(frame.protocol,'1'); assert.equal(frame.contentType,'application/json')
      assert.deepEqual(frame.nativeIdleRequest,{conversationId:'agy-fixture-session',inactivityTimeoutSeconds:frame.nativeIdleRequest.inactivityTimeoutSeconds,
        stabilizationDurationSeconds:1,returnOnExecutorError:true})
      assert.ok([1,30].includes(frame.nativeIdleRequest.inactivityTimeoutSeconds))
    }
    // Reuse the same connection without reusing a previous turn's completion.
    await runner.startTurn('audit:native-chain')
    await wait(() => done.length === 2)
    assert.equal(events.filter(event => event.type === 'turn_completed').length,2)
  })
  await fixture('approval',async ({runner,events,done,frames}) => {
    await runner.startTurn('audit:native-approval')
    await wait(async () => (await frames()).filter(frame => frame.nativeIdleRequest?.inactivityTimeoutSeconds === 30).length >= 2)
    assert.equal(done.length,0,'native idle cannot retire a pending approval')
    const approval = events.find(event => event.type === 'approval_request' && event.state === 'pending')!
    assert.ok(approval)
    assert.equal(runner.respondResult(approval.payload.requestId,{outcome:{outcome:'selected',optionId:'allow'}}).handled,true)
    await wait(() => done.length === 1)
    assert.ok(events.slice(0,done[0].eventCount).some(event => event.state === 'success' && event.payload.text === 'APPROVAL_DONE'))
  })
  for (const scenario of ['invalid','http-error','oversized','redirect','unknown-field','empty','incomplete']) await fixture(scenario,async ({runner,events,done,frames}) => {
    await runner.startTurn('audit:native-'+scenario)
    await wait(() => events.some(event => event.payload.text === finalText))
    if (scenario === 'incomplete') await wait(async () => (await frames()).filter(frame => frame.nativeIdleRequest?.inactivityTimeoutSeconds === 30).length >= 3)
    else await wait(() => events.some(event => event.payload.backgroundUnconfirmed && event.payload.kind === 'warning'))
    assert.equal(done.length,0,'unconfirmed completion must remain conservative')
    assert.equal(runner.isRunning(),true)
    runner.interrupt()
    await wait(() => done.length === 1)
    assert.equal(done[0].interrupted,true)
  })
  for (const scenario of ['cancel','disconnect']) await fixture(scenario,async ({runner,events,done,frames}) => {
    await runner.startTurn('audit:native-'+scenario)
    if (scenario === 'cancel') {
      await wait(async () => (await frames()).some(frame => frame.nativeIdleRequest?.inactivityTimeoutSeconds === 30))
      runner.interrupt()
    }
    await wait(() => done.length === 1)
    assert.equal(done[0].interrupted,scenario === 'cancel')
    assert.equal(done[0].failed,scenario === 'disconnect')
    assert.equal(runner.isRunning(),false)
    assert.equal(events.some(event => event.type === 'turn_completed' && event.state === 'success'),false)
  })
  await fixture('stale',async ({runner,done}) => {
    let resolveOld!: (value: string) => void, requested = false
    const internal = runner as any
    const oldClient = internal.antigravityIdle, waitForIdle = oldClient.wait
    oldClient.wait = () => { requested = true; return new Promise(resolve => { resolveOld = resolve }) }
    await runner.startTurn('audit:native-cancel')
    await wait(() => requested)
    runner.interrupt()
    await wait(() => done.length === 1)
    const next = runner.startTurn('hold')
    await wait(() => !!internal.promptTurnId)
    resolveOld('idle')
    await delay(100)
    assert.equal(done.length,1,'old idle cannot finish the replacement connection')
    assert.equal(runner.isRunning(),true)
    // Restore the actual client method before fixture teardown checks its
    // closed-connection behavior.
    oldClient.wait = waitForIdle
    runner.interrupt()
    await wait(() => done.length === 2)
    await next
    assert.ok(done.every(value => value.interrupted))
  })
  for (const reason of ['refusal','max_tokens','max_turn_requests','cancelled']) await fixture(reason,async ({runner,done,frames}) => {
    await runner.startTurn('audit:'+reason)
    await wait(() => done.length === 1)
    assert.equal(done[0].failed,reason !== 'cancelled')
    assert.equal(done[0].interrupted,reason === 'cancelled')
    assert.equal((await frames()).some(frame => frame.nativeIdleRequest?.inactivityTimeoutSeconds === 30),false)
  })
  assert.equal(foreignRequests,0,'never query unrelated services or follow redirects')
} finally { await new Promise<void>((done,reject) => foreign.close(error => error ? reject(error) : done())) }
console.log(`Antigravity native idle: ${cases} completion, failure, cancellation, ownership and projection scenarios passed`)
