import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Orchestrator } from '../src/main/orchestrator'
import { SessionStore } from '../src/main/sessionStore'
import { ProjectStore } from '../src/main/projectStore'
import { TeamStore } from '../src/main/teamStore'
import { TeamService } from '../src/main/teamService'
import { AppServerRunner } from '../src/main/appServerAdapter'
import { GrokACPRunner } from '../src/main/grokACPRunner'
import type { AgentDef, UAEvent } from '../src/shared/types'
import { DEFAULT_TEAM_LIMITS, DEFAULT_TEAM_RULES } from '../src/shared/teamTypes'
import { ANTIGRAVITY_PERMISSION_MODES } from '../src/shared/antigravity'

const TEAM_DECLINE = '团队模式下请勿使用原生提问弹窗，请直接把问题写在回复中结束本轮，由 Leader 解答后再继续。'
const agent: AgentDef = {
  id: 'codex', name: 'Codex', bin: 'codex', adapter: 'codex', icon: '', builtin: true, installed: true, models: [],
  capabilities: { modelSelect: true, reasoningEffort: true, streaming: true, steer: true, permissionModes: [{ id: 'full-access', label: 'Full access' }] }
}
const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(r => setImmediate(r)) }

// A. Real Orchestrator.respondToRequest validation: an answer without an explicit
// decline action is rejected before reaching the adapter (the original P1 bug),
// while the team decline action reaches the adapter and releases the session.
{
  const root = mkdtempSync(join(tmpdir(), 'team-decline-orchestrator-'))
  try {
    const spaces = new ProjectStore(root)
    mkdirSync(join(root, 'workspace'), { recursive: true })
    const space = spaces.create({ name: 'Test', primaryDirectory: join(root, 'workspace'), additionalDirectories: [] })
    const orchestrator = new Orchestrator(() => agent, new SessionStore(join(root, 'sessions.json')), join(root, 'artifacts'), join(root, 'logs'), (config, validate) => spaces.resolveSessionConfig(config, validate))
    const created = (orchestrator as any).createSessionRecord({ agentId: 'codex', projectId: space.id, workdir: join(root, 'workspace'), permissionMode: 'full-access' }, 'member question')
    const session = created.session
    const calls: Array<{ requestId: string; answer: unknown }> = []
    ;(orchestrator as any).streamers.set(session.id, {
      // Real adapters emit their resolved approval event; retainAnsweredRequest
      // then merges it with the pending request, exactly as in production.
      respond: (requestId: string, answer: unknown) => {
        calls.push({ requestId, answer })
        ;(orchestrator as any).record(session.id, { type: 'approval_request', state: 'success', payload: { requestId, resolved: true, submittedAnswer: answer } })
        return { handled: true, hasPendingRequests: false }
      },
      hasPendingRequests: () => false
    })
    const questions = { questions: [{ id: 'scope', question: 'Which scope?' }] }
    const record = (requestId: string) => (orchestrator as any).record(session.id, { type: 'approval_request', state: 'pending', payload: { requestId, kind: 'question', method: 'item/tool/requestUserInput', params: questions } })
    const status = (value: string) => (orchestrator as any).setStatus(orchestrator.getSessionById(session.id), value)

    record('req-empty-answers')
    status('awaiting-approval')
    await assert.rejects(async () => orchestrator.respondToRequest(session.id, 'req-empty-answers', { answers: {} }), /请完整填写/, 'an empty answers map cannot pass the real required-field validation')
    assert.equal(calls.length, 0, 'the provider is never touched before validation passes')
    assert.equal(orchestrator.getSessionById(session.id)!.status, 'awaiting-approval')

    record('req-decline')
    status('awaiting-approval')
    const result = await orchestrator.respondToRequest(session.id, 'req-decline', { action: 'decline', message: TEAM_DECLINE })
    assert.equal(result?.handled, true, 'the decline action passes validation and reaches the adapter')
    assert.deepEqual(calls, [{ requestId: 'req-decline', answer: { action: 'decline', message: TEAM_DECLINE } }])
    assert.equal(orchestrator.getSessionById(session.id)!.status, 'running', 'declining releases the member from awaiting-approval')
    const answered = (await orchestrator.getEvents(session.id)).findLast(event => event.payload.requestId === 'req-decline')!
    assert.equal(answered.state, 'success')
    assert.deepEqual(answered.payload.submittedAnswer, { action: 'decline', message: TEAM_DECLINE })
  } finally { rmSync(root, { recursive: true, force: true }) }
}

// B. Real Codex/TraeX/Qoder app-server adapter path: request_user_input has no
// cancel verb, so the decline is answered with the documented empty answers map
// and the pending entry is cleared.
{
  const runner = new AppServerRunner('codex-decline', { n: 0 }, agent as any, { agentId: 'codex', workdir: '/tmp' })
  const raw = runner as any
  const responses: Array<{ id: unknown; value: unknown }> = []
  raw.transport = { respond: (id: unknown, value: unknown) => { responses.push({ id, value }) } }
  raw.connectionGeneration = 7
  raw.pendingRequests.set('req_q', { rpcId: 42, method: 'item/tool/requestUserInput', kind: 'question', transport: raw.transport, connectionGeneration: 7 })
  const result = runner.respond('req_q', { action: 'decline', message: TEAM_DECLINE })
  assert.deepEqual(result, { handled: true, hasPendingRequests: false })
  assert.deepEqual(responses, [{ id: 42, value: { answers: {} } }], 'codex receives a valid empty answers map instead of an unknown decline verb')
  assert.equal(raw.pendingRequests.size, 0)
  raw.pendingRequests.set('req_elicit', { rpcId: 43, method: 'mcpServer/elicitation/request', kind: 'elicitation', transport: raw.transport, connectionGeneration: 7 })
  runner.respond('req_elicit', { action: 'decline', message: TEAM_DECLINE })
  assert.deepEqual(responses[1], { id: 43, value: { action: 'decline' } }, 'elicitation keeps the MCP decline shape without leaking the message field')
}

// C. Real ACP adapter path (Antigravity/Grok): questions cancel through the
// provider outcome channel instead of failing Grok question validation.
{
  const acp = new GrokACPRunner('acp-decline', { n: 0 }, {
    id: 'antigravity', name: 'Antigravity', bin: 'agy', adapter: 'antigravity', installed: true, models: [],
    capabilities: { protocol: 'acp', startupSystemPrompt: true, steer: true, permissionModes: ANTIGRAVITY_PERMISSION_MODES }
  } as any, { agentId: 'antigravity', workdir: '/tmp' })
  const raw = acp as any
  raw.running = true; raw.activeTurn = 1
  const replies: Array<{ id: unknown; value: unknown }> = []
  const connection = { respond: (id: unknown, value: unknown) => { replies.push({ id, value }) } }
  raw.connection = connection
  const timer = setTimeout(() => {}, 1000)
  timer.unref?.()
  raw.pending.set('question', { rpcId: 9, connection, turn: 1, kind: 'question', fields: [{ id: 'q', prompt: 'Ask?', type: 'text', options: [], allowOther: true, secret: false, required: true }], timer, optionIds: new Set() })
  const result = acp.respondResult('question', { action: 'decline', message: TEAM_DECLINE })
  assert.equal(result.handled, true, 'ACP question decline is handled instead of failing field validation')
  assert.deepEqual(replies, [{ id: 9, value: { outcome: 'cancelled' } }])
  assert.equal(raw.pending.size, 0)
}

// D. TeamService end-to-end: the auto-decline goes through the real Orchestrator
// validation chain, is idempotent per request, never records a user interaction,
// and leaves real permission approvals for the user.
{
  const root = mkdtempSync(join(tmpdir(), 'team-decline-service-'))
  try {
    const workspace = join(root, 'workspace'); mkdirSync(workspace)
    const spaces = new ProjectStore(root)
    const space = spaces.create({ name: 'Test', primaryDirectory: workspace, additionalDirectories: [] })
    const orchestrator = new Orchestrator(() => agent, new SessionStore(join(root, 'sessions.json')), join(root, 'artifacts'), join(root, 'logs'), (config, validate) => spaces.resolveSessionConfig(config, validate))
    const starts: string[] = []
    const record = (sid: string, event: Omit<UAEvent, 'sessionId' | 'seq' | 'ts'>) => (orchestrator as any).record(sid, event)
    const status = (sid: string, value: string) => (orchestrator as any).setStatus(orchestrator.getSessionById(sid), value)
    orchestrator.sendTeamMessage = async (sid: string, prompt: string) => {
      starts.push(sid); status(sid, 'running'); record(sid, { type: 'user_message', payload: { text: prompt } }); record(sid, { type: 'turn_started', payload: { turnId: 'turn-' + starts.length } })
    }
    orchestrator.sendMessage = async (sid: string, prompt: string) => {
      if (sid === leaderId) status(sid, 'running')
      record(sid, { type: 'user_message', payload: { text: prompt } })
    }
    orchestrator.interrupt = sid => status(sid, 'idle')
    const store = new TeamStore(root)
    const service = new TeamService(orchestrator, spaces, () => [agent], store)
    let leaderId = ''
    try {
      const team = service.saveTeam({
        name: 'Team', description: '', rules: DEFAULT_TEAM_RULES, leaderMemberId: 'leader',
        members: ['leader', 'alpha'].map(id => ({ id, role: { id: 'role_' + id, name: id, agentId: 'codex', permissionMode: 'full-access' as const } })),
        limits: { ...DEFAULT_TEAM_LIMITS }, status: 'active' as const
      })
      const project = await service.create({ teamId: team.id, spaceId: space.id, prompt: 'Handle questions' }); await flush()
      leaderId = project.memberSessions[project.team.leaderMemberId]
      const memberId = project.memberSessions.alpha
      const declines: Array<{ requestId: string; answer: unknown }> = []
      const declinedEvents: string[] = []
      ;(orchestrator as any).streamers.set(memberId, {
        respond: (requestId: string, answer: unknown) => {
          declines.push({ requestId, answer })
          declinedEvents.push(requestId)
          record(memberId, { type: 'approval_request', state: 'success', payload: { requestId, resolved: true, submittedAnswer: answer } })
          return { handled: true, hasPendingRequests: false }
        },
        hasPendingRequests: () => false
      })
      const question = (requestId: string) => ({
        type: 'approval_request' as const, state: 'pending' as const,
        payload: { requestId, kind: 'question' as const, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'scope', question: 'Which scope?' }] } }
      })
      status(memberId, 'awaiting-approval')
      record(memberId, question('native-q-1'))
      await flush()
      assert.deepEqual(declines, [{ requestId: 'native-q-1', answer: { action: 'decline', message: TEAM_DECLINE } }], 'the real orchestrator chain forwards the decline to the adapter')
      assert.equal(orchestrator.getSessionById(memberId)!.status, 'running', 'the member turn is released instead of hanging in awaiting-approval')
      assert.equal(store.project(project.id).interactions.length, 0, 'auto-declined member questions never become user interactions')
      assert.ok(!store.project(project.id).inbox.some(event => event.kind === 'interaction'))

      // A log refresh may re-publish the same pending request; it is declined once.
      status(memberId, 'awaiting-approval')
      record(memberId, question('native-q-1'))
      await flush()
      assert.equal(declines.length, 1, 'the same (sessionId, requestId) is only declined once')
      record(memberId, question('native-q-2'))
      await flush()
      assert.equal(declines.length, 2, 'a different request is still declined')

      // Real permission approvals keep going to the user.
      record(memberId, { type: 'approval_request', state: 'pending', payload: { requestId: 'member-approval', kind: 'command', params: { command: 'rm -rf dist' } } })
      await flush()
      const approval = store.project(project.id).interactions.find(interaction => interaction.requestId === 'member-approval')
      assert.equal(approval?.kind, 'native_approval')
      assert.equal(approval?.state, 'pending')
      assert.equal(declines.length, 2, 'permission approvals are never auto-declined')
    } finally { service.close() }
  } finally { rmSync(root, { recursive: true, force: true }) }
}

console.log('PASS member native-question decline: real validation chain, Codex/ACP adapter wiring, dedupe and native-approval passthrough')
