import assert from 'node:assert/strict'
import { AppServerRunner } from '../src/main/appServerAdapter'
import { AppServerRpcClient } from '../src/main/appServerTransport'
import { Orchestrator } from '../src/main/orchestrator'
import { configureAssistantContextRuntime } from '../src/main/assistant/context'
const runner = new AppServerRunner('member', { n: 0 }, { id: 'codex', adapter: 'codex', capabilities: { permissionModes: [{ id: 'full-access', label: 'Full access' }] } } as any, { agentId: 'codex', workdir: '/tmp' })
const raw = runner as any
raw.threadId = 'thread'; raw.curTurnId = 'current'
let calls = 0, request: any, events: any[] = []
raw.transport = { request: async (method: string, params: any) => { calls++; request = { method, params }; return {} } }
runner.on('event', e => events.push(e))
await assert.rejects(runner.steerStrict('stale', undefined, undefined, 'old'), { message: 'team_stale_turn', deliveryState: 'failed' })
assert.equal(calls, 0)
raw.pendingRequests.set('native', {})
await assert.rejects(runner.steerStrict('not an answer', undefined, undefined, 'current'), { message: 'member_awaiting_response', deliveryState: 'failed' })
raw.pendingRequests.clear()
await runner.steerStrict('new scope', undefined, undefined, 'current')
assert.equal(calls, 1); assert.equal(request.method, 'turn/steer'); assert.equal(request.params.expectedTurnId, 'current')
raw.transport.request = async () => { throw new Error('timeout') }
await assert.rejects(runner.steerStrict('unknown', undefined, undefined, 'current'), /timeout/)
assert.ok(events.some(e => e.payload.text?.includes('结果未知')))
const client = new AppServerRpcClient({ bin: '', args: [], cwd: '/tmp', timeoutMs: 10 }) as any
client.child = { stdin: { write() {} } }
const rejected = client.request('turn/steer', {})
client.onMessage({ id: 1, error: { code: -1, message: 'wrong turn' } })
await assert.rejects(rejected, { deliveryState: 'failed' })
await assert.rejects(client.request('turn/steer', {}), (e: any) => e.message.includes('超时') && e.deliveryState !== 'failed')
// Team route cannot bypass a missing/nonrunning member or use an unrelated transport.
const fake = { sessions: new Map([['member', { teamBinding: { teamProjectId: 'tp' }, status: 'idle' }]]), streamers: new Map(), record() { throw new Error('must not record') } }
await assert.rejects(Orchestrator.prototype.steerTeamMessage.call(fake as any, 'member', 'scope'), { deliveryState: 'failed' })
// A steer-capable session marked running whose runner is not mounted yet (the
// asynchronous turn-preparation window) is a retryable "turn not running", not an
// unsupported Agent: otherwise a team delivery would fail the whole project.
const notMounted = {
  sessions: new Map([['member', { config: { agentId: 'codex' }, teamBinding: { teamProjectId: 'tp' }, status: 'running' }]]),
  getAgent: () => ({ name: 'Codex', adapter: 'codex', capabilities: { steer: true } }),
  runners: new Map(), streamers: new Map(), protocolRunners: new Map(),
  record() { throw new Error('must not record') }
}
await assert.rejects(Orchestrator.prototype.steerTeamMessage.call(notMounted as any, 'member', 'scope'), { message: 'team_turn_not_running', deliveryState: 'failed' })
let acpSteers = 0, acpNotices = 0
const acpTeam = {
  ...fake,
  sessions: new Map([['member', { config: { agentId: 'antigravity' }, teamBinding: { teamProjectId: 'tp' }, status: 'running' }]]),
  getAgent: () => ({ name: 'Antigravity', adapter: 'antigravity', capabilities: { protocol: 'acp', steer: true } }),
  runners: new Map(), protocolRunners: new Map([['member', { steer() { acpSteers++ } }]]),
  record() { acpNotices++ },
  recordTeamDeliveryReceipt() { /* receipt persistence is covered by team-service */ }
}
// Antigravity is no longer excluded: any steer-capable Agent accepts Leader steering.
await Orchestrator.prototype.steerTeamMessage.call(acpTeam as any, 'member', 'scope', undefined, { expectedTurnId: 'current', messageId: 'message', assignmentId: 'assignment', attempt: 1 })
assert.equal(acpSteers, 1, 'steer-capable ACP members no longer get a special Antigravity refusal')
assert.equal(acpNotices, 1)
await Orchestrator.prototype.steerTeamMessage.call(acpTeam as any, 'member', 'member result')
assert.equal(acpSteers, 2, 'ordinary team result notifications can still steer a running Antigravity Leader')
assert.equal(acpNotices, 2)
// A failure during assistant preparation happens before any provider request:
// it must be tagged `not-submitted` and reported as 被拒绝, never as 结果未知.
const hostSession: any = { id: 'pre-submit', config: { agentId: 'codex', workdir: '/tmp/live' }, status: 'running' }
configureAssistantContextRuntime(id => id === hostSession.id ? hostSession : undefined, () => {})
const preSubmit = new AppServerRunner('pre-submit', { n: 0 }, { id: 'codex', adapter: 'codex', capabilities: { permissionModes: [{ id: 'full-access', label: 'Full access' }] } } as any, { agentId: 'codex', workdir: '/tmp/mismatch' })
const preSubmitRaw = preSubmit as any
preSubmitRaw.threadId = 'thread'; preSubmitRaw.curTurnId = 'turn'
let preSubmitCalls = 0
preSubmitRaw.transport = { request: async () => { preSubmitCalls++; return {} } }
const preSubmitEvents: any[] = []
preSubmit.on('event', e => preSubmitEvents.push(e))
await assert.rejects(preSubmit.steerStrict('scope'), (e: any) =>
  e.deliveryState === 'not-submitted' && e.message === 'initialization_binding_changed')
assert.equal(preSubmitCalls, 0, 'a preparation failure never reaches the provider')
assert.ok(preSubmitEvents.some(e => e.type === 'system_notice' && String(e.payload.text).includes('被拒绝')))
assert.ok(!preSubmitEvents.some(e => String(e.payload.text).includes('结果未知')))
configureAssistantContextRuntime(() => undefined, () => {})
console.log('PASS strict expected-turn fence, pending native response, RPC refusal versus unknown, not-submitted preparation and team route protection')
