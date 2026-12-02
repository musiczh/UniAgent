import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TeamMetricsStore, isTeamMetricsEvent } from '../src/main/teamMetricsStore'
import { TeamService } from '../src/main/teamService'
import { TeamStore } from '../src/main/teamStore'
import { ProjectStore } from '../src/main/projectStore'
import { Orchestrator } from '../src/main/orchestrator'
import { SessionStore } from '../src/main/sessionStore'
import { teamRuntime } from '../src/main/teamRuntime'
import { DEFAULT_TEAM_LIMITS, DEFAULT_TEAM_RULES, type TeamAssignment, type TeamProject } from '../src/shared/teamTypes'
import {
  formatCacheHitRate,
  formatTeamCost,
  formatTeamDuration,
  formatTeamTokens,
  mergeActiveIntervals,
  recomputeTeamProjectMetrics,
  selectMemberMetricsForScope,
  type TeamExecutionMetrics,
  type TeamProjectMetrics,
  type TeamRoundSeed,
  type TeamUsageSample
} from '../src/shared/teamMetrics'
import type { AgentDef, Session, UAEvent } from '../src/shared/types'

const NOW = 1_800_000_000_000
const root = mkdtempSync(join(tmpdir(), 'team-metrics-'))
const workspace = join(root, 'workspace')
mkdirSync(workspace)

const agent: AgentDef = {
  id: 'codex', name: 'Codex', bin: 'codex', adapter: 'codex', installed: true, models: [],
  capabilities: {
    modelSelect: true, reasoningEffort: true, streaming: true, steer: true,
    permissionModes: [{ id: 'read-only', label: 'Read only' }, { id: 'full-access', label: 'Full access' }]
  }
}

const pricingFile = {
  version: 1,
  models: {
    'gpt-priced': { input: 1, cachedInput: 0.1, output: 2, source: 'manual' as const },
    'qoder-unmetered': { input: 1, output: 2, source: 'manual' as const }
  }
}

function execution(overrides: Partial<TeamExecutionMetrics> & Pick<TeamExecutionMetrics, 'id' | 'memberId'>): TeamExecutionMetrics {
  return {
    id: overrides.id,
    roundIndex: 1,
    runId: 1,
    memberId: overrides.memberId,
    sessionId: 's-' + overrides.memberId,
    kind: 'leader_turn',
    status: 'succeeded',
    startedAt: 0,
    endedAt: 1000,
    intervals: [{ start: 0, end: 1000 }],
    activeMs: 1000,
    usageSamples: {},
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationInputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    costStatus: 'exact',
    unpricedModels: [],
    credits: 0,
    tokensUnavailableCount: 0,
    missingUsageCount: 0,
    incompleteUsageCount: 0,
    ...overrides
  }
}

function usage(overrides: Partial<TeamUsageSample> = {}): TeamUsageSample {
  return {
    sampleKey: 'sample', inputTokens: 0, outputTokens: 0, cachedInputTokens: 0,
    totalTokens: 0, ts: 0, tokensAvailable: true, ...overrides
  }
}

function projectSource(id = 'tp_metrics') {
  return {
    id,
    name: 'Metrics project',
    teamId: 'team_metrics',
    status: 'running',
    team: {
      id: 'team_metrics',
      name: 'Metrics Team',
      leaderMemberId: 'leader',
      members: [
        { id: 'leader', role: { name: '北美大豆包', agentId: 'codex', model: 'gpt-priced' } },
        { id: 'alpha', role: { name: '代码执行员', agentId: 'qoder', model: 'qoder-unmetered' } }
      ]
    },
    memberSessions: { leader: 's-leader', alpha: 's-alpha' }
  }
}

const merged = mergeActiveIntervals([{ start: 0, end: 100 }, { start: 50, end: 150 }, { start: 200, end: 250 }], 400)
assert.equal(merged.activeMs, 200)
assert.deepEqual(merged.intervals, [{ start: 0, end: 150 }, { start: 200, end: 250 }])
assert.equal(mergeActiveIntervals([{ start: 10, end: 20 }, { start: 20, end: 30 }]).activeMs, 20, 'touching intervals merge without double counting')

const roundSeed: TeamRoundSeed = { roundIndex: 1, runId: 1, promptPreview: 'Measure', startedAt: 0, endedAt: 2000, status: 'completed', waitingUserMs: 250 }
const recomputed = recomputeTeamProjectMetrics({
  project: projectSource(),
  rounds: [roundSeed],
  executions: [
    execution({ id: 'leader:1', memberId: 'leader', intervals: [{ start: 0, end: 1000 }], usageSamples: { a: usage({ sampleKey: 'a', inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, totalTokens: 120, costUsd: 0.1 }) } }),
    execution({ id: 'alpha:1', memberId: 'alpha', kind: 'assignment', intervals: [{ start: 500, end: 1500 }], usageSamples: { b: usage({ sampleKey: 'b', inputTokens: 50, outputTokens: 10, totalTokens: 60, costUsd: null, modelId: 'unknown-model' }) } })
  ],
  now: 2000
})
assert.equal(recomputed.summary.wallActiveMs, 1500, 'parallel member time is unioned once')
assert.equal(recomputed.summary.memberTotalMs, 2000)
assert.equal(recomputed.summary.parallelism, 2000 / 1500)
assert.equal(recomputed.summary.waitingUserMs, 250, 'waiting for a human remains separate from active work')
assert.equal(recomputed.summary.costStatus, 'partial')
assert.equal(recomputed.summary.cachedInputTokens, 40)
assert.equal(formatCacheHitRate(40, 100), '40%')
assert.equal(selectMemberMetricsForScope(recomputed, 1).find(member => member.memberId === 'alpha')!.totalTokens, 60)
assert.equal(formatTeamDuration(3_725_000), '1h 2m')
assert.equal(formatTeamTokens(3_420_000), '3.42M')
assert.equal(formatTeamCost(0.2, 'partial'), '~$0.2000')
assert.equal(formatTeamCost(0.2, 'unavailable'), '—')

const unavailable = recomputeTeamProjectMetrics({
  project: projectSource(),
  rounds: [roundSeed],
  executions: [execution({ id: 'leader:q', memberId: 'leader', usageSamples: { q: usage({ sampleKey: 'q', inputTokens: 20, outputTokens: 5, totalTokens: 25, costUsd: null, modelId: 'qoder' }) } })],
  now: 2000
})
assert.equal(unavailable.summary.costStatus, 'unavailable')
assert.deepEqual(unavailable.summary.unpricedModels, ['qoder'])

// A member that switches models must not inherit an older model's label: the
// label always describes the same execution as the exposed model id.
const switchedModels = recomputeTeamProjectMetrics({
  project: projectSource(),
  rounds: [roundSeed],
  executions: [
    execution({ id: 'leader:route', memberId: 'leader', startedAt: 0, endedAt: 500, modelId: '["p","trae-opaque"]', modelLabel: 'DeepSeek-V4.1-Flash Max' }),
    execution({ id: 'leader:plain', memberId: 'leader', startedAt: 600, endedAt: 900, modelId: 'gpt-6.2-sol' })
  ],
  now: 2000
})
const switchedLeader = switchedModels.members.find(member => member.memberId === 'leader')!
assert.equal(switchedLeader.modelId, 'gpt-6.2-sol')
assert.equal(switchedLeader.modelLabel, undefined, 'a newer plain id must not inherit an older model label')

class FakeOrchestrator {
  events = new Map<string, UAEvent[]>()
  sessions = new Map<string, Session>()
  async getEvents(sessionId: string): Promise<UAEvent[]> { return this.events.get(sessionId) || [] }
  getSessionById(sessionId: string): Session | undefined { return this.sessions.get(sessionId) }
}

function event(sessionId: string, seq: number, ts: number, type: UAEvent['type'], payload: Record<string, any> = {}, state?: UAEvent['state']): UAEvent {
  return { sessionId, seq, ts, type, payload, ...(state ? { state } : {}) }
}

function session(id: string, projectId: string, memberId: string, agentId = 'codex', model = 'gpt-priced', status: Session['status'] = 'running'): Session {
  return {
    id, title: id, status, createdAt: 0,
    config: { agentId, model, workdir: workspace },
    teamBinding: { teamProjectId: projectId, memberId }
  } as Session
}

function teamProject(id = 'tp_metrics', overrides: Partial<TeamProject> = {}): TeamProject {
  return {
    id, revision: 1, name: 'Metrics project', goal: 'Measure team usage', spaceId: 'space', spaceRoots: [workspace],
    teamId: 'team_metrics', team: {
      id: 'team_metrics', revision: 1, name: 'Metrics Team', description: '', rules: DEFAULT_TEAM_RULES,
      leaderMemberId: 'leader', status: 'active', createdAt: 0, updatedAt: 0, limits: { ...DEFAULT_TEAM_LIMITS },
      members: [
        { id: 'leader', role: { id: 'role_leader', name: '北美大豆包', agentId: 'codex', model: 'gpt-priced', permissionMode: 'full-access' } },
        { id: 'alpha', role: { id: 'role_alpha', name: '代码执行员', agentId: 'qoder', model: 'qoder-unmetered', permissionMode: 'full-access' } }
      ]
    },
    memberSessions: { leader: 's-leader', alpha: 's-alpha' }, runId: 1, status: 'running', phase: '',
    summary: '', sharedContext: { brief: '', decisions: [], openQuestions: [] }, assignments: [], inbox: [],
    inboxSeq: 0, handledInboxSeq: 0, interactions: [], artifacts: [], messages: [], previousResults: [],
    createdAt: NOW - 60_000, updatedAt: NOW - 60_000, activeMs: 0, ...overrides
  }
}

function assignmentFor(id: string, memberId: string, startedAt: number, status: TeamAssignment['status'], turnId?: string): TeamAssignment {
  return {
    id, runId: 1, memberId, requestId: id, requestFingerprint: id, title: id, prompt: 'Work',
    contextRefs: [], expectedOutput: '', status, attempt: 1, history: [], summary: '', artifactRefs: [],
    createdAt: startedAt - 10, dispatchedAt: startedAt - 5, ...(status !== 'queued' ? { startedAt } : {}),
    ...(status === 'succeeded' || status === 'failed' || status === 'cancelled' ? { endedAt: startedAt + 100 } : {}),
    activeMs: 0, ...(turnId ? { turnId } : {})
  }
}

const fake = new FakeOrchestrator()
const metricsRoot = join(root, 'metrics-unit')
const metricsDir = join(metricsRoot, 'team-metrics')
const store = new TeamMetricsStore(fake, { root: metricsRoot, now: () => NOW, pricingFile })
const p = teamProject()
const leaderSession = session('s-leader', p.id, 'leader')
const memberSession = session('s-alpha', p.id, 'alpha', 'qoder', 'qoder-unmetered')
fake.sessions.set(leaderSession.id, leaderSession)
fake.sessions.set(memberSession.id, memberSession)

await store.ingestEvent(p, event('s-leader', 1, NOW, 'user_message', { text: 'First user task' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(p, event('s-leader', 2, NOW + 100, 'turn_started', { turnId: 't1' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(p, event('s-leader', 3, NOW + 200, 'system_notice', { kind: 'usage', id: 'usage-1', turnId: 't1', usage: { inputTokens: 100, outputTokens: 50, cachedInputTokens: 20, modelId: 'gpt-priced', cost: 0.01 } }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(p, event('s-leader', 4, NOW + 300, 'system_notice', { kind: 'usage', id: 'usage-1', turnId: 't1', usage: { inputTokens: 200, outputTokens: 80, cachedInputTokens: 40, modelId: 'gpt-priced', cost: 0.02 } }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(p, event('s-leader', 5, NOW + 400, 'user_message', { text: '[team_event：internal wakeup]' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(p, event('s-leader', 6, NOW + 500, 'turn_completed', { turnId: 't1' }, 'success'), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })

const assignment: TeamAssignment = {
  id: 'assignment_1', runId: 1, memberId: 'alpha', requestId: 'req-1', requestFingerprint: 'fp',
  title: 'Implement metrics', prompt: 'Work', contextRefs: [], expectedOutput: '', status: 'running', attempt: 1,
  history: [], summary: '', artifactRefs: [], createdAt: NOW + 600, dispatchedAt: NOW + 600,
  startedAt: NOW + 700, activeMs: 0, turnId: 'a1'
}
p.assignments.push(assignment)
await store.startAssignment(p, assignment)
await store.ingestEvent(p, event('s-alpha', 1, NOW + 700, 'turn_started', { turnId: 'a1' }), { memberId: 'alpha', leader: false, agentId: 'qoder', modelId: 'qoder-unmetered' })
await store.ingestEvent(p, event('s-alpha', 2, NOW + 800, 'system_notice', { kind: 'usage', id: 'qoder-1', turnId: 'a1', usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0, credits: 2.5, tokensAvailable: false, modelId: 'qoder-unmetered' } }), { memberId: 'alpha', leader: false, agentId: 'qoder', modelId: 'qoder-unmetered' })
await store.ingestEvent(p, event('s-alpha', 3, NOW + 1000, 'turn_completed', { turnId: 'a1' }, 'success'), { memberId: 'alpha', leader: false, agentId: 'qoder', modelId: 'qoder-unmetered' })
p.assignments[0] = { ...assignment, status: 'succeeded', endedAt: NOW + 1000 }
p.status = 'completed'; p.updatedAt = NOW + 1000
leaderSession.status = 'idle'; memberSession.status = 'idle'
await store.syncRuntime(p, [leaderSession, memberSession])

let current = await store.getProjectMetrics(p, { sessions: [leaderSession, memberSession] })
assert.equal(current.rounds.length, 1, 'internal team_event wakeups stay inside the current round')
assert.equal(current.executions.length, 2)
const leaderExecution = current.executions.find(item => item.memberId === 'leader')!
assert.equal(Object.keys(leaderExecution.usageSamples).length, 1, 'same usage id is an upserted cumulative snapshot')
assert.equal(leaderExecution.totalTokens, 280)
assert.equal(leaderExecution.costUsd, 0.02)
assert.equal(current.summary.credits, 2.5)
assert.equal(current.summary.tokensUnavailableCount, 1)
assert.equal(current.summary.costStatus, 'partial')
assert.deepEqual(current.summary.unpricedModels, ['qoder-unmetered'])

const fallbackProject = teamProject('tp_fallback', { memberSessions: { leader: 's-fallback', alpha: 's-fallback-alpha' } })
const fallbackSession = session('s-fallback', fallbackProject.id, 'leader')
fake.sessions.set(fallbackSession.id, fallbackSession)
await store.ingestEvent(fallbackProject, event('s-fallback', 1, NOW + 10, 'user_message', { text: 'Price fallback' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(fallbackProject, event('s-fallback', 2, NOW + 20, 'turn_started', { turnId: 'fallback-turn' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(fallbackProject, event('s-fallback', 3, NOW + 30, 'system_notice', { kind: 'usage', id: 'fallback-usage', turnId: 'fallback-turn', usage: { inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, modelId: 'gpt-priced' } }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(fallbackProject, event('s-fallback', 4, NOW + 40, 'turn_completed', { turnId: 'fallback-turn' }, 'success'), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
const pricedFallback = await store.getProjectMetrics(fallbackProject, { sessions: [fallbackSession] })
assert.ok(pricedFallback.summary.costUsd > 0, 'missing adapter cost falls back to the shared pricing catalog')
assert.equal(pricedFallback.summary.costStatus, 'exact')

const deepseekProject = teamProject('tp_deepseek', { memberSessions: { leader: 's-deepseek', alpha: 's-deepseek-alpha' } })
const deepseekSession = session('s-deepseek', deepseekProject.id, 'leader', 'deepseek', 'deepseek-flash')
fake.sessions.set(deepseekSession.id, deepseekSession)
await store.ingestEvent(deepseekProject, event('s-deepseek', 1, NOW + 50, 'user_message', { text: 'DeepSeek pricing' }), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: 'deepseek-flash' })
await store.ingestEvent(deepseekProject, event('s-deepseek', 2, NOW + 60, 'turn_started', { turnId: 'ds-turn' }), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: 'deepseek-flash' })
await store.ingestEvent(deepseekProject, event('s-deepseek', 3, NOW + 70, 'system_notice', { kind: 'usage', id: 'ds-usage', turnId: 'ds-turn', usage: { inputTokens: 1000, outputTokens: 500, cachedInputTokens: 200, modelId: 'deepseek-flash' } }), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: 'deepseek-flash' })
await store.ingestEvent(deepseekProject, event('s-deepseek', 4, NOW + 80, 'turn_completed', { turnId: 'ds-turn' }, 'success'), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: 'deepseek-flash' })
const deepseekFallback = await store.getProjectMetrics(deepseekProject, { sessions: [deepseekSession] })
assert.ok(deepseekFallback.summary.costUsd > 0, 'DeepSeek usage uses peak/off-peak deepseekCost fallback')
assert.equal(deepseekFallback.summary.costStatus, 'exact')

// A DeepSeek Harness selection is a provider route. The raw route stays the
// model id, but members must expose a readable label so the board never shows
// `deepseek · ["uniagent-…","trae-…"]`.
const routeModel = '["uniagent-src","trae-opaque"]'
const routeProject = teamProject('tp_route-label', { memberSessions: { leader: 's-route', alpha: 's-route-alpha' } })
const routeSession = session('s-route', routeProject.id, 'leader', 'deepseek', routeModel)
fake.sessions.set(routeSession.id, routeSession)
await store.ingestEvent(routeProject, event('s-route', 1, NOW + 4000, 'user_message', { text: 'Route label' }), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: routeModel })
await store.ingestEvent(routeProject, event('s-route', 2, NOW + 4001, 'turn_started', { turnId: 'route-turn' }), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: routeModel })
await store.ingestEvent(routeProject, event('s-route', 3, NOW + 4002, 'turn_completed', { turnId: 'route-turn' }, 'success'), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: routeModel })
const routeMetrics = await store.getProjectMetrics(routeProject, { sessions: [routeSession] })
const routeLeader = routeMetrics.members.find(member => member.isLeader)!
assert.equal(routeLeader.modelId, routeModel)
assert.equal(routeLeader.modelLabel, 'trae-opaque', 'member label unwraps the provider route')
assert.equal(routeMetrics.executions[0].modelLabel, 'trae-opaque', 'execution keeps a readable label next to the raw id')

// Wrapped third-party DeepSeek model (Codex + ferry) uses peak/off-peak pricing & never double-counts cache writes.
const wrappedDsModel = 'uniagent-model:third-party:ferry:ferry-deepseek-v4-1-flash-max'
const dsPeakTs = Date.parse('2026-11-25T09:24:44Z') // 17:24 Beijing Wednesday (peak)
const dsOffPeakTs = Date.parse('2026-11-25T11:42:01Z') // 19:42 Beijing Wednesday (off-peak)
const wrappedDsProject = teamProject('tp_wrapped-ds', { memberSessions: { leader: 's-wds-leader', alpha: 's-wds-alpha' } })
const wrappedDsLeader = session('s-wds-leader', wrappedDsProject.id, 'leader', 'codex', wrappedDsModel)
fake.sessions.set(wrappedDsLeader.id, wrappedDsLeader)
await store.ingestEvent(wrappedDsProject, event('s-wds-leader', 1, dsPeakTs - 10, 'user_message', { text: 'Peak turn' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: wrappedDsModel })
await store.ingestEvent(wrappedDsProject, event('s-wds-leader', 2, dsPeakTs - 5, 'turn_started', { turnId: 'wds-peak' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: wrappedDsModel })
await store.ingestEvent(wrappedDsProject, event('s-wds-leader', 3, dsPeakTs, 'system_notice', { kind: 'usage', id: 'wds-peak-u', turnId: 'wds-peak', usage: { inputTokens: 1_000_000, outputTokens: 100_000, cachedInputTokens: 500_000, cacheCreationInputTokens: 200_000, modelId: wrappedDsModel } }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: wrappedDsModel })
await store.ingestEvent(wrappedDsProject, event('s-wds-leader', 4, dsPeakTs + 5, 'turn_completed', { turnId: 'wds-peak' }, 'success'), { memberId: 'leader', leader: true, agentId: 'codex', modelId: wrappedDsModel })
await store.ingestEvent(wrappedDsProject, event('s-wds-leader', 5, dsOffPeakTs - 10, 'user_message', { text: 'Off-peak turn' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: wrappedDsModel })
await store.ingestEvent(wrappedDsProject, event('s-wds-leader', 6, dsOffPeakTs - 5, 'turn_started', { turnId: 'wds-off' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: wrappedDsModel })
await store.ingestEvent(wrappedDsProject, event('s-wds-leader', 7, dsOffPeakTs, 'system_notice', { kind: 'usage', id: 'wds-off-u', turnId: 'wds-off', usage: { inputTokens: 1_000_000, outputTokens: 100_000, cachedInputTokens: 500_000, cacheCreationInputTokens: 200_000, modelId: wrappedDsModel } }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: wrappedDsModel })
await store.ingestEvent(wrappedDsProject, event('s-wds-leader', 8, dsOffPeakTs + 5, 'turn_completed', { turnId: 'wds-off' }, 'success'), { memberId: 'leader', leader: true, agentId: 'codex', modelId: wrappedDsModel })
const wrappedDsMetrics = await store.getProjectMetrics(wrappedDsProject, { sessions: [wrappedDsLeader] })
const expectedPeak = (500_000 / 1e6) * 0.3 + (500_000 / 1e6) * 0.006 + (100_000 / 1e6) * 1.2
assert.equal(wrappedDsMetrics.summary.costStatus, 'exact')
assert.deepEqual(wrappedDsMetrics.summary.unpricedModels, [])
assert.ok(Math.abs(wrappedDsMetrics.rounds[0].costUsd - expectedPeak) < 1e-12, `wrapped DeepSeek peak cost: ${wrappedDsMetrics.rounds[0].costUsd}`)
assert.ok(Math.abs(wrappedDsMetrics.rounds[1].costUsd - expectedPeak * 0.5) < 1e-12, `wrapped DeepSeek off-peak cost: ${wrappedDsMetrics.rounds[1].costUsd}`)

// Non-peak DeepSeek models (e.g. deepseek-chat) still fall back to builtin catalog instead of staying unpriced.
const dsChatProject = teamProject('tp_ds-chat', { memberSessions: { leader: 's-dschat', alpha: 's-dschat-alpha' } })
const dsChatLeader = session('s-dschat', dsChatProject.id, 'leader', 'codex', 'deepseek-chat')
fake.sessions.set(dsChatLeader.id, dsChatLeader)
await store.ingestEvent(dsChatProject, event('s-dschat', 1, dsPeakTs, 'user_message', { text: 'Chat fallback' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'deepseek-chat' })
await store.ingestEvent(dsChatProject, event('s-dschat', 2, dsPeakTs + 1, 'turn_started', { turnId: 'dschat-turn' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'deepseek-chat' })
await store.ingestEvent(dsChatProject, event('s-dschat', 3, dsPeakTs + 2, 'system_notice', { kind: 'usage', id: 'dschat-u', turnId: 'dschat-turn', usage: { inputTokens: 1_000_000, outputTokens: 100_000, cachedInputTokens: 0, modelId: 'deepseek-chat' } }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'deepseek-chat' })
await store.ingestEvent(dsChatProject, event('s-dschat', 4, dsPeakTs + 3, 'turn_completed', { turnId: 'dschat-turn' }, 'success'), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'deepseek-chat' })
const dsChatMetrics = await store.getProjectMetrics(dsChatProject, { sessions: [dsChatLeader] })
assert.equal(dsChatMetrics.summary.costStatus, 'exact')
assert.ok(Math.abs(dsChatMetrics.summary.costUsd - (0.28 + 0.042)) < 1e-12)

// Persisted legacy metrics files with previously-unpriced wrapped DeepSeek samples self-heal on read and in overview.
const legacyProject = teamProject('tp_legacy-ds', {
  memberSessions: { leader: 's-legacy-leader', alpha: 's-legacy-alpha' },
  status: 'completed'
})
const legacyDiskMetrics = recomputeTeamProjectMetrics({
  project: legacyProject,
  rounds: [{ roundIndex: 1, runId: 1, promptPreview: 'Legacy DeepSeek', startedAt: dsOffPeakTs - 1000, endedAt: dsOffPeakTs, status: 'completed', waitingUserMs: 0 }],
  executions: [
    execution({
      id: 'legacy-alpha:1',
      memberId: 'alpha',
      kind: 'assignment',
      agentId: 'codex',
      modelId: wrappedDsModel,
      startedAt: dsOffPeakTs - 500,
      endedAt: dsOffPeakTs,
      intervals: [{ start: dsOffPeakTs - 500, end: dsOffPeakTs }],
      usageSamples: {
        s1: usage({
          sampleKey: 's1',
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cachedInputTokens: 500_000,
          totalTokens: 1_100_000,
          modelId: wrappedDsModel,
          costUsd: null,
          costUnknown: true,
          costSource: 'unknown',
          ts: dsOffPeakTs
        })
      }
    })
  ],
  now: dsOffPeakTs,
  updatedAt: dsOffPeakTs,
  lastActivityAt: dsOffPeakTs
})
mkdirSync(metricsDir, { recursive: true })
writeFileSync(join(metricsDir, legacyProject.id + '.json'), JSON.stringify(legacyDiskMetrics, null, 2))
const legacyProjectWithStaleSummary = { ...legacyProject, metricsSummary: legacyDiskMetrics.summary }
assert.equal(legacyProjectWithStaleSummary.metricsSummary.costStatus, 'unavailable')
const healingStore = new TeamMetricsStore(fake, { root: metricsRoot, now: () => NOW, pricingFile })
const healedOverview = await healingStore.getOverview([legacyProjectWithStaleSummary], { range: 'all' })
assert.equal(healedOverview.projects.length, 1)
assert.equal(healedOverview.projects[0].costStatus, 'exact', 'overview auto-reprices stale unpriced DeepSeek summaries')
assert.ok(Math.abs(healedOverview.projects[0].costUsd - expectedPeak * 0.5) < 1e-12)
assert.deepEqual(healedOverview.projects[0].unpricedModels, [])
const healedLegacy = await healingStore.getProjectMetrics(legacyProjectWithStaleSummary)
assert.equal(
  healedLegacy.members.find(member => member.memberId === 'alpha')?.modelLabel,
  'ferry-deepseek-v4-1-flash-max',
  'legacy raw model ids gain a readable label when metrics are read back'
)
assert.equal(healedLegacy.members.find(member => member.memberId === 'alpha')?.modelId, wrappedDsModel)
await healingStore.close()

const second = { ...p, runId: 2, status: 'running' as const, updatedAt: NOW + 2000 }
await store.ingestEvent(second, event('s-leader', 7, NOW + 2100, 'user_message', { text: 'Second user task' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(second, event('s-leader', 8, NOW + 2200, 'user_message', { text: '[team_event：still same round]' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
current = await store.getProjectMetrics(second, { sessions: [leaderSession, memberSession] })
assert.equal(current.rounds.length, 2)
assert.equal(current.rounds[1].promptPreview, 'Second user task')

const rewound = { ...second, runId: 3, status: 'interrupted' as const, updatedAt: NOW + 3000 }
await store.afterRewind(rewound)
await store.ingestEvent(rewound, event('s-leader', 9, NOW + 3100, 'user_message', { text: 'After rewind' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
current = await store.getProjectMetrics(rewound, { sessions: [leaderSession, memberSession] })
assert.equal(current.rounds.length, 3, 'rewind closes the old round before the next user input')
assert.equal(current.rounds[1].status, 'interrupted')

await store.flush()
assert.ok(existsSync(join(metricsDir, p.id + '.json')), 'detailed metrics persist asynchronously')
fake.events.clear()
const restarted = new TeamMetricsStore(fake, { root: metricsRoot, now: () => NOW, pricingFile })
const lazy = await restarted.getProjectMetrics(rewound, { sessions: [leaderSession, memberSession] })
assert.equal(lazy.rounds.length, 3, 'a restarted store lazily reads the project file')
const metricsFile = join(metricsDir, p.id + '.json')
const mtimeBeforeRead = statSync(metricsFile).mtimeMs
let readChanges = 0
restarted.on('changed', () => { readChanges += 1 })
await restarted.getProjectMetrics(rewound, { sessions: [leaderSession, memberSession] })
await new Promise<void>(resolve => setImmediate(resolve))
assert.equal(readChanges, 0, 'ordinary reads do not publish metric changes')
assert.equal(statSync(metricsFile).mtimeMs, mtimeBeforeRead, 'ordinary reads do not rewrite metrics files')

const oldBase = NOW - 8 * 24 * 60 * 60 * 1000
const oldProject = teamProject('tp_old', { goal: 'Historical task', createdAt: oldBase, updatedAt: oldBase })
oldProject.assignments = [{
  id: 'assignment_old', runId: 1, memberId: 'alpha', requestId: 'old', requestFingerprint: 'old',
  title: 'Historical work', prompt: 'Work', contextRefs: [], expectedOutput: '', status: 'succeeded', attempt: 1,
  history: [], summary: '', artifactRefs: [], createdAt: oldBase + 1_000, dispatchedAt: oldBase + 1_000,
  startedAt: oldBase + 2_000, endedAt: oldBase + 3_000, activeMs: 1000, turnId: 'old-a'
}]
fake.events.set('s-leader', [
  event('s-leader', 1, oldBase + 1_000, 'user_message', { text: 'Historical task' }),
  event('s-leader', 2, oldBase + 1_500, 'turn_started', { turnId: 'old-leader' }),
  event('s-leader', 3, oldBase + 1_600, 'system_notice', { kind: 'usage', id: 'old-usage', turnId: 'old-leader', usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 30, modelId: 'gpt-priced', cost: 0.05 } }),
  event('s-leader', 4, oldBase + 2_000, 'turn_completed', { turnId: 'old-leader' }, 'success')
])
fake.events.set('s-alpha', [
  event('s-alpha', 1, oldBase + 2_000, 'turn_started', { turnId: 'old-a' }),
  event('s-alpha', 2, oldBase + 2_500, 'system_notice', { kind: 'usage', id: 'old-member-usage', turnId: 'old-a', usage: { inputTokens: 50, outputTokens: 10, cachedInputTokens: 5, modelId: 'qoder-unmetered', cost: 0.03 } }),
  event('s-alpha', 3, oldBase + 3_000, 'turn_completed', { turnId: 'old-a' }, 'success')
])
const backfilled = await restarted.getProjectMetrics(oldProject, { forceRefresh: true, sessions: [leaderSession, memberSession] })
assert.equal(backfilled.backfilled, true)
assert.equal(backfilled.rounds.length, 1)
assert.equal(backfilled.executions.length, 2)
assert.equal(backfilled.summary.totalTokens, 180)
assert.equal(backfilled.summary.costUsd, 0.08)

const recentProject = { ...rewound, metricsSummary: current.summary }
const oldWithSummary = { ...oldProject, metricsSummary: { ...backfilled.summary, updatedAt: NOW - 8 * 24 * 60 * 60 * 1000 } }
const sevenDays = await restarted.getOverview([recentProject, oldWithSummary], { range: '7d' })
assert.equal(sevenDays.summary.projectCount, 1)
assert.equal(sevenDays.projects[0].projectId, recentProject.id)
const allTime = await restarted.getOverview([recentProject, oldWithSummary], { range: 'all' })
assert.equal(allTime.summary.projectCount, 2)

const queueProject = teamProject('tp_queue', { memberSessions: { leader: 's-queue-leader', alpha: 's-queue-alpha' } })
const queueLeader = session('s-queue-leader', queueProject.id, 'leader')
const queueMember = session('s-queue-alpha', queueProject.id, 'alpha', 'qoder', 'qoder-unmetered')
fake.sessions.set(queueLeader.id, queueLeader)
fake.sessions.set(queueMember.id, queueMember)
const queuedA = assignmentFor('queued-a', 'alpha', NOW + 100, 'running', 'queued-a-turn')
const queuedB = assignmentFor('queued-b', 'alpha', NOW + 200, 'queued')
queueProject.assignments = [queuedA, queuedB]
await store.startAssignment(queueProject, queuedA)
await store.startAssignment(queueProject, queuedB)
await store.ingestEvent(queueProject, event('s-queue-alpha', 1, NOW + 110, 'turn_started', { turnId: 'queued-a-turn' }), { memberId: 'alpha', leader: false, agentId: 'qoder', modelId: 'qoder-unmetered', assignmentId: 'queued-a', attempt: 1 })
await store.ingestEvent(queueProject, event('s-queue-alpha', 2, NOW + 120, 'system_notice', { kind: 'usage', id: 'queued-a-usage', turnId: 'queued-a-turn', usage: { inputTokens: 10, outputTokens: 1, cachedInputTokens: 0, modelId: 'qoder-unmetered', cost: 0.001 } }), { memberId: 'alpha', leader: false, agentId: 'qoder', modelId: 'qoder-unmetered', assignmentId: 'queued-a', attempt: 1 })
await store.ingestEvent(queueProject, event('s-queue-alpha', 3, NOW + 130, 'turn_completed', { turnId: 'queued-a-turn' }, 'success'), { memberId: 'alpha', leader: false, agentId: 'qoder', modelId: 'qoder-unmetered', assignmentId: 'queued-a', attempt: 1 })
queueProject.assignments[0] = { ...queuedA, status: 'succeeded', endedAt: NOW + 130 }
queueProject.status = 'waiting_members'; queueLeader.status = 'idle'; queueMember.status = 'idle'
await store.syncRuntime(queueProject, [queueLeader, queueMember], { [queueMember.id]: { confirmedAt: NOW + 130, status: 'idle' } })
const queuedMetrics = await store.getProjectMetrics(queueProject, { sessions: [queueLeader, queueMember] })
const executedA = queuedMetrics.executions.find(item => item.assignmentId === 'queued-a')!
const queuedBExecution = queuedMetrics.executions.find(item => item.assignmentId === 'queued-b')!
assert.equal(executedA.totalTokens, 11, 'the running attempt owns its exact usage')
assert.equal(queuedBExecution.totalTokens, 0, 'the queued attempt does not inherit usage')
assert.equal(queuedBExecution.activeMs, 0, 'a queued attempt has no active interval')
assert.equal(queuedBExecution.intervals.length, 0)
assert.ok(executedA.activeMs > 0)

const rewindProject = teamProject('tp_rewind_epoch', { memberSessions: { leader: 's-rewind-leader', alpha: 's-rewind-alpha' } })
const rewindLeader = session('s-rewind-leader', rewindProject.id, 'leader')
const rewindMember = session('s-rewind-alpha', rewindProject.id, 'alpha', 'qoder', 'qoder-unmetered')
fake.sessions.set(rewindLeader.id, rewindLeader)
fake.sessions.set(rewindMember.id, rewindMember)
await store.ingestEvent(rewindProject, event('s-rewind-leader', 1, NOW + 300, 'user_message', { text: 'Before rewind' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(rewindProject, event('s-rewind-leader', 2, NOW + 310, 'turn_started', { turnId: 'rewind-old' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(rewindProject, event('s-rewind-leader', 3, NOW + 320, 'system_notice', { kind: 'usage', id: 'rewind-old-usage', turnId: 'rewind-old', usage: { inputTokens: 100, outputTokens: 1, cachedInputTokens: 0, modelId: 'gpt-priced', cost: 0.01 } }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(rewindProject, event('s-rewind-leader', 4, NOW + 330, 'turn_completed', { turnId: 'rewind-old' }, 'success'), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.afterRewind(rewindProject, rewindLeader.id)
const rewindNext = { ...rewindProject, runId: 2, status: 'running' as const, updatedAt: NOW + 400 }
await store.ingestEvent(rewindNext, event('s-rewind-leader', 1, NOW + 410, 'user_message', { text: 'After rewind' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(rewindNext, event('s-rewind-leader', 2, NOW + 420, 'turn_started', { turnId: 'rewind-new' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(rewindNext, event('s-rewind-leader', 3, NOW + 430, 'system_notice', { kind: 'usage', id: 'rewind-new-usage', turnId: 'rewind-new', usage: { inputTokens: 50, outputTokens: 1, cachedInputTokens: 0, modelId: 'gpt-priced', cost: 0.02 } }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(rewindNext, event('s-rewind-leader', 4, NOW + 440, 'turn_completed', { turnId: 'rewind-new' }, 'success'), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
const rewoundMetrics = await store.getProjectMetrics(rewindNext, { sessions: [rewindLeader, rewindMember] })
assert.equal(rewoundMetrics.rounds.length, 2, 'rewind keeps the old round and accepts reused seq values as a new epoch')
assert.equal(rewoundMetrics.summary.totalTokens, 152, 'old and new rewind epochs both remain counted')
assert.equal(rewoundMetrics.executions.filter(execution => execution.kind === 'leader_turn').length, 2)

const emptyRewind = teamProject('tp_empty_rewind', { memberSessions: { leader: 's-empty-rewind', alpha: 's-empty-rewind-alpha' } })
const emptyLeader = session('s-empty-rewind', emptyRewind.id, 'leader')
const emptyMember = session('s-empty-rewind-alpha', emptyRewind.id, 'alpha', 'qoder', 'qoder-unmetered')
fake.sessions.set(emptyLeader.id, emptyLeader)
fake.sessions.set(emptyMember.id, emptyMember)
await store.afterRewind(emptyRewind, emptyLeader.id)
await store.ingestEvent({ ...emptyRewind, runId: 1 }, event('s-empty-rewind', 1, NOW + 500, 'user_message', { text: 'After empty rewind' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
const emptyRewindMetrics = await store.getProjectMetrics(emptyRewind, { sessions: [emptyLeader, emptyMember] })
assert.equal(emptyRewindMetrics.rounds.length, 1)

let releaseHistory!: () => void
const historyGate = new Promise<void>(resolve => { releaseHistory = resolve })
const refreshFake = new FakeOrchestrator()
const refreshProject = teamProject('tp_refresh', { memberSessions: { leader: 's-refresh-leader', alpha: 's-refresh-alpha' } })
const refreshLeader = session('s-refresh-leader', refreshProject.id, 'leader')
const refreshMember = session('s-refresh-alpha', refreshProject.id, 'alpha', 'qoder', 'qoder-unmetered')
refreshFake.sessions.set(refreshLeader.id, refreshLeader)
refreshFake.sessions.set(refreshMember.id, refreshMember)
refreshFake.getEvents = async () => { await historyGate; return [] }
const refreshStore = new TeamMetricsStore(refreshFake, { root: join(metricsRoot, 'refresh'), now: () => NOW, pricingFile })
await refreshStore.ingestEvent(refreshProject, event('s-refresh-leader', 1, NOW + 600, 'user_message', { text: 'Refresh safety' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await refreshStore.ingestEvent(refreshProject, event('s-refresh-leader', 2, NOW + 610, 'turn_started', { turnId: 'refresh-turn' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
const refreshPromise = refreshStore.getProjectMetrics(refreshProject, { forceRefresh: true })
await new Promise<void>(resolve => setImmediate(resolve))
const concurrentLive = refreshStore.ingestEvent(refreshProject, event('s-refresh-leader', 3, NOW + 620, 'system_notice', { kind: 'usage', id: 'refresh-live', turnId: 'refresh-turn', usage: { inputTokens: 7, outputTokens: 4, cachedInputTokens: 0, modelId: 'gpt-priced', cost: 0.001 } }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
releaseHistory()
await refreshPromise
await concurrentLive
const refreshMetrics = await refreshStore.getProjectMetrics(refreshProject, { sessions: [refreshLeader, refreshMember] })
assert.equal(refreshMetrics.summary.totalTokens, 11, 'refresh cannot overwrite a usage event queued during rebuild')
await refreshStore.close()

const historyProject = teamProject('tp_history_turns', { memberSessions: { leader: 's-history-leader', alpha: 's-history-alpha' }, runId: 9 })
const historyLeader = session('s-history-leader', historyProject.id, 'leader')
const historyMember = session('s-history-alpha', historyProject.id, 'alpha', 'qoder', 'qoder-unmetered')
fake.sessions.set(historyLeader.id, historyLeader)
fake.sessions.set(historyMember.id, historyMember)
historyProject.assignments = [
  assignmentFor('history-a', 'alpha', NOW + 1_100, 'succeeded'),
  assignmentFor('history-b', 'alpha', NOW + 1_400, 'succeeded')
]
historyProject.assignments[0].dispatchedAt = NOW + 1_050
historyProject.assignments[0].startedAt = NOW + 1_100
historyProject.assignments[0].endedAt = NOW + 1_200
historyProject.assignments[1].dispatchedAt = NOW + 1_350
historyProject.assignments[1].startedAt = NOW + 1_400
historyProject.assignments[1].endedAt = NOW + 1_500
fake.events.set(historyLeader.id, [
  event(historyLeader.id, 1, NOW + 1_000, 'user_message', { text: 'History round one' }),
  event(historyLeader.id, 2, NOW + 1_010, 'turn_started', { turnId: 'history-leader-1' }),
  event(historyLeader.id, 3, NOW + 1_020, 'turn_completed', { turnId: 'history-leader-1' }, 'success'),
  event(historyLeader.id, 4, NOW + 1_300, 'user_message', { text: 'History round two' }),
  event(historyLeader.id, 5, NOW + 1_310, 'turn_started', { turnId: 'history-leader-2' }),
  event(historyLeader.id, 6, NOW + 1_320, 'turn_completed', { turnId: 'history-leader-2' }, 'success')
])
fake.events.set(historyMember.id, [
  event(historyMember.id, 1, NOW + 1_100, 'turn_started', { turnId: 'history-member-1' }),
  event(historyMember.id, 2, NOW + 1_200, 'turn_completed', { turnId: 'history-member-1' }, 'success'),
  event(historyMember.id, 3, NOW + 1_400, 'turn_started', { turnId: 'history-member-2' }),
  event(historyMember.id, 4, NOW + 1_500, 'turn_completed', { turnId: 'history-member-2' }, 'success')
])
const historyMetrics = await restarted.getProjectMetrics(historyProject, { forceRefresh: true, sessions: [historyLeader, historyMember] })
assert.equal(historyMetrics.rounds.length, 2)
assert.equal(historyMetrics.rounds[0].executions.some(execution => execution.assignmentId === 'history-a'), true)
assert.equal(historyMetrics.rounds[1].executions.some(execution => execution.assignmentId === 'history-b'), true)
assert.equal(historyMetrics.rounds[0].executions.some(execution => execution.assignmentId === 'history-b'), false)

const recoveryRoot = join(metricsRoot, 'recovery')
let recoveryNow = NOW
const recoveryFake = new FakeOrchestrator()
const recoveryProject = teamProject('tp_recovery', { memberSessions: { leader: 's-recovery-leader', alpha: 's-recovery-alpha' } })
const recoveryLeader = session('s-recovery-leader', recoveryProject.id, 'leader')
const recoveryMember = session('s-recovery-alpha', recoveryProject.id, 'alpha', 'qoder', 'qoder-unmetered')
recoveryFake.sessions.set(recoveryLeader.id, recoveryLeader)
recoveryFake.sessions.set(recoveryMember.id, recoveryMember)
const recoveryStore = new TeamMetricsStore(recoveryFake, { root: recoveryRoot, now: () => recoveryNow, pricingFile })
await recoveryStore.ingestEvent(recoveryProject, event('s-recovery-leader', 1, NOW, 'user_message', { text: 'Crash recovery' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await recoveryStore.ingestEvent(recoveryProject, event('s-recovery-leader', 2, NOW + 1_000, 'turn_started', { turnId: 'recovery-turn' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
recoveryNow = NOW + 5_000
await recoveryStore.syncRuntime(recoveryProject, [recoveryLeader, recoveryMember], { [recoveryLeader.id]: { confirmedAt: recoveryNow, status: 'running' } })
await recoveryStore.flush()
recoveryNow = NOW + 10 * 24 * 60 * 60 * 1000
const recoveredStore = new TeamMetricsStore(recoveryFake, { root: recoveryRoot, now: () => recoveryNow, pricingFile })
await recoveredStore.recover(recoveryProject)
const recoveredMetrics = await recoveredStore.getProjectMetrics(recoveryProject, { sessions: [recoveryLeader, recoveryMember] })
assert.ok(recoveredMetrics.executions.find(execution => execution.turnId === 'recovery-turn')!.activeMs <= 5_000, 'recovery closes at the last confirmed timestamp, not offline time')
await recoveredStore.close()
await recoveryStore.close()

const nullCostProject = teamProject('tp_null_cost', { memberSessions: { leader: 's-null-cost', alpha: 's-null-cost-alpha' } })
const nullCostLeader = session('s-null-cost', nullCostProject.id, 'leader')
fake.sessions.set(nullCostLeader.id, nullCostLeader)
await store.ingestEvent(nullCostProject, event('s-null-cost', 1, NOW + 700, 'user_message', { text: 'Explicit null cost' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(nullCostProject, event('s-null-cost', 2, NOW + 710, 'turn_started', { turnId: 'null-cost-turn' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(nullCostProject, event('s-null-cost', 3, NOW + 720, 'system_notice', { kind: 'usage', id: 'null-cost-usage', turnId: 'null-cost-turn', usage: { inputTokens: 5000, outputTokens: 1000, cachedInputTokens: 0, modelId: 'gpt-priced', cost: null } }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(nullCostProject, event('s-null-cost', 4, NOW + 730, 'turn_completed', { turnId: 'null-cost-turn' }, 'success'), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
const nullCostMetrics = await store.getProjectMetrics(nullCostProject, { sessions: [nullCostLeader] })
const nullCostExecution = nullCostMetrics.executions.find(execution => execution.turnId === 'null-cost-turn')!
assert.equal(nullCostExecution.costStatus, 'unavailable')
assert.equal(nullCostExecution.usageSamples['null-cost-usage'].costUsd, null)
assert.equal(nullCostExecution.usageSamples['null-cost-usage'].costUnknown, true)

// The same old `cost: null` sample must be re-estimated when it comes from a
// history rebuild: a backfill, a force refresh and a restart read a persisted
// file with one policy. Live ingest above still respects the adapter's null.
const rebuildProject = teamProject('tp_history-reprice', {
  memberSessions: { leader: 's-history', alpha: 's-history-alpha' },
  createdAt: NOW - 10 * 60 * 1000, updatedAt: NOW - 9 * 60 * 1000, status: 'completed'
})
const rebuildLeader = session('s-history', rebuildProject.id, 'leader')
fake.sessions.set(rebuildLeader.id, rebuildLeader)
fake.events.set('s-history', [
  event('s-history', 1, NOW - 9 * 60 * 1000, 'user_message', { text: 'History reprice' }),
  event('s-history', 2, NOW - 9 * 60 * 1000 + 10, 'turn_started', { turnId: 'hist-turn' }),
  event('s-history', 3, NOW - 9 * 60 * 1000 + 20, 'system_notice', { kind: 'usage', id: 'hist-usage', turnId: 'hist-turn', usage: { inputTokens: 1000, outputTokens: 500, cachedInputTokens: 0, modelId: 'gpt-priced', cost: null } }),
  event('s-history', 4, NOW - 9 * 60 * 1000 + 30, 'turn_completed', { turnId: 'hist-turn' }, 'success')
])
const rebuildMetrics = await store.getProjectMetrics(rebuildProject, { sessions: [rebuildLeader] })
assert.equal(rebuildMetrics.backfilled, true)
assert.equal(rebuildMetrics.summary.costStatus, 'exact', 'history rebuild reprices an old unknown cost like a disk read')
assert.ok(rebuildMetrics.summary.costUsd > 0)

// A turn that switches to a plain model id must drop the previous route label.
const switchProject = teamProject('tp_model-switch', { memberSessions: { leader: 's-switch', alpha: 's-switch-alpha' } })
const switchRoute = '["uniagent-src","trae-opaque"]'
const switchLeader = session('s-switch', switchProject.id, 'leader', 'deepseek', switchRoute)
fake.sessions.set(switchLeader.id, switchLeader)
await store.ingestEvent(switchProject, event('s-switch', 1, NOW + 5000, 'user_message', { text: 'Switch model' }), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: switchRoute })
await store.ingestEvent(switchProject, event('s-switch', 2, NOW + 5001, 'turn_started', { turnId: 'switch-turn' }), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: switchRoute })
await store.ingestEvent(switchProject, event('s-switch', 3, NOW + 5002, 'system_notice', { kind: 'usage', id: 'switch-1', turnId: 'switch-turn', usage: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 0, modelId: switchRoute, cost: 0.01 } }), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: switchRoute })
await store.ingestEvent(switchProject, event('s-switch', 4, NOW + 5003, 'system_notice', { kind: 'usage', id: 'switch-2', turnId: 'switch-turn', usage: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 0, modelId: 'gpt-6.2-sol', cost: 0.02 } }), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: 'gpt-6.2-sol' })
await store.ingestEvent(switchProject, event('s-switch', 5, NOW + 5004, 'turn_completed', { turnId: 'switch-turn' }, 'success'), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: 'gpt-6.2-sol' })
const switchMetrics = await store.getProjectMetrics(switchProject, { sessions: [switchLeader] })
const switchExecution = switchMetrics.executions.find(execution => execution.turnId === 'switch-turn')!
assert.equal(switchExecution.modelId, 'gpt-6.2-sol')
assert.equal(switchExecution.modelLabel, undefined, 'a plain model id must not keep the previous route label')

// End-to-end: a native DeepSeek usage event for a third-party source route must
// become a readable member label and a priced turn in the board data.
const { projectDeepSeekNativeEvent } = await import('../src/main/deepseekEventProjection.ts')
const fixtureHome = join(root, 'fixture-user-data')
mkdirSync(join(fixtureHome, 'model-sources'), { recursive: true })
writeFileSync(join(fixtureHome, 'model-sources', 'settings.json'), JSON.stringify({
  version: 1,
  revision: 'rev-1',
  sources: [{
    id: 'src-trae', name: 'Trae', preset: 'trae', enabled: true, revision: 1, endpoints: [],
    models: [{
      id: 'trae-opaque',
      label: 'DeepSeek-V4.1-Flash Max',
      routes: [{ endpointId: 'openai-responses', upstreamModel: 'deepseek-v4.1-flash:deepseek-v4.1-flash__max' }]
    }]
  }],
  bindings: [], aliases: {}, port: 0, receipts: []
}))
const previousUserDataHome = process.env.UNIAGENT_USER_DATA
process.env.UNIAGENT_USER_DATA = fixtureHome
try {
  const nativeRoute = '["uniagent-src-trae","trae-opaque"]'
  const nativeEvents = projectDeepSeekNativeEvent({
    type: 'assistant/message', seq: 1, time: dsPeakTs,
    data: {
      turn: 1, step: 0,
      message: {
        id: 'native-1', role: 'assistant', content: [{ type: 'text', text: 'priced' }],
        source: { kind: 'model', provider: 'uniagent-src-trae', model: 'trae-opaque' }
      },
      stream: [], usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
    }
  }, { sessionId: 's-native' })
  const nativeUsageEvent = nativeEvents.find(value => value.payload.kind === 'usage')!
  assert.ok(nativeUsageEvent.payload.usage.cost != null, 'a third-party native route is priced at projection time')
  const nativeProject = teamProject('tp_native-source', { memberSessions: { leader: 's-native', alpha: 's-native-alpha' } })
  const nativeLeader = session('s-native', nativeProject.id, 'leader', 'deepseek', nativeRoute)
  fake.sessions.set(nativeLeader.id, nativeLeader)
  await store.ingestEvent(nativeProject, event('s-native', 1, dsPeakTs - 10, 'user_message', { text: 'Native route' }), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: nativeRoute })
  await store.ingestEvent(nativeProject, event('s-native', 2, dsPeakTs - 5, 'turn_started', { turnId: 'native-turn' }), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: nativeRoute })
  await store.ingestEvent(nativeProject, { ...nativeUsageEvent, sessionId: 's-native', seq: 3, payload: { ...nativeUsageEvent.payload, turnId: 'native-turn' } }, { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: nativeRoute })
  await store.ingestEvent(nativeProject, event('s-native', 4, dsPeakTs + 5, 'turn_completed', { turnId: 'native-turn' }, 'success'), { memberId: 'leader', leader: true, agentId: 'deepseek', modelId: nativeRoute })
  const nativeMetrics = await store.getProjectMetrics(nativeProject, { sessions: [nativeLeader] })
  const nativeMember = nativeMetrics.members.find(member => member.isLeader)!
  assert.equal(nativeMember.modelLabel, 'DeepSeek-V4.1-Flash Max', 'board label comes from the source metadata')
  assert.equal(nativeMetrics.summary.costStatus, 'exact')
  assert.ok(Math.abs(nativeMetrics.summary.costUsd - 0.3) < 1e-12, `native source cost: ${nativeMetrics.summary.costUsd}`)
} finally {
  if (previousUserDataHome === undefined) delete process.env.UNIAGENT_USER_DATA
  else process.env.UNIAGENT_USER_DATA = previousUserDataHome
}

const noUsageProject = teamProject('tp_no_usage', { memberSessions: { leader: 's-no-usage', alpha: 's-no-usage-alpha' } })
const noUsageLeader = session('s-no-usage', noUsageProject.id, 'leader')
fake.sessions.set(noUsageLeader.id, noUsageLeader)
await store.ingestEvent(noUsageProject, event('s-no-usage', 1, NOW + 800, 'user_message', { text: 'No usage' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(noUsageProject, event('s-no-usage', 2, NOW + 810, 'turn_started', { turnId: 'no-usage-turn' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(noUsageProject, event('s-no-usage', 3, NOW + 820, 'turn_completed', { turnId: 'no-usage-turn' }, 'success'), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
const noUsageMetrics = await store.getProjectMetrics(noUsageProject, { sessions: [noUsageLeader] })
assert.equal(noUsageMetrics.executions.find(execution => execution.turnId === 'no-usage-turn')!.missingUsageCount, 1)
assert.equal(noUsageMetrics.summary.costStatus, 'unavailable')

const warningProject = teamProject('tp_warning_usage', { memberSessions: { leader: 's-warning-usage', alpha: 's-warning-usage-alpha' } })
const warningLeader = session('s-warning-usage', warningProject.id, 'leader')
fake.sessions.set(warningLeader.id, warningLeader)
await store.ingestEvent(warningProject, event('s-warning-usage', 1, NOW + 900, 'user_message', { text: 'Incomplete usage' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(warningProject, event('s-warning-usage', 2, NOW + 910, 'turn_started', { turnId: 'warning-turn' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(warningProject, event('s-warning-usage', 3, NOW + 920, 'system_notice', { kind: 'warning', nativeUsage: { usageIsIncomplete: true, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, modelId: 'gpt-priced' } }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await store.ingestEvent(warningProject, event('s-warning-usage', 4, NOW + 930, 'turn_completed', { turnId: 'warning-turn' }, 'success'), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
const warningMetrics = await store.getProjectMetrics(warningProject, { sessions: [warningLeader] })
assert.ok(warningMetrics.executions.find(execution => execution.turnId === 'warning-turn')!.incompleteUsageCount > 0)
assert.equal(warningMetrics.summary.costStatus, 'unavailable')
assert.equal(isTeamMetricsEvent(event('s-warning-usage', 5, NOW + 940, 'agent_message', { text: 'delta' })), false, 'streaming deltas never enter metrics')

const windowProject = teamProject('tp_window', { memberSessions: { leader: 's-window-leader', alpha: 's-window-alpha' } })
const windowLeader = session('s-window-leader', windowProject.id, 'leader')
const windowMember = session('s-window-alpha', windowProject.id, 'alpha', 'qoder', 'qoder-unmetered')
fake.sessions.set(windowLeader.id, windowLeader)
fake.sessions.set(windowMember.id, windowMember)
fake.events.set(windowLeader.id, [
  event(windowLeader.id, 1, oldBase, 'user_message', { text: 'Old round' }),
  event(windowLeader.id, 2, oldBase + 10, 'turn_started', { turnId: 'window-old' }),
  event(windowLeader.id, 3, oldBase + 20, 'system_notice', { kind: 'usage', id: 'window-old-usage', turnId: 'window-old', usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, modelId: 'gpt-priced', cost: 0.01 } }),
  event(windowLeader.id, 4, oldBase + 30, 'turn_completed', { turnId: 'window-old' }, 'success'),
  event(windowLeader.id, 5, NOW - 24 * 60 * 60 * 1000, 'user_message', { text: 'Recent round' }),
  event(windowLeader.id, 6, NOW - 24 * 60 * 60 * 1000 + 10, 'turn_started', { turnId: 'window-recent' }),
  event(windowLeader.id, 7, NOW - 24 * 60 * 60 * 1000 + 20, 'system_notice', { kind: 'usage', id: 'window-recent-usage', turnId: 'window-recent', usage: { inputTokens: 50, outputTokens: 10, cachedInputTokens: 0, modelId: 'gpt-priced', cost: 0.02 } }),
  event(windowLeader.id, 8, NOW - 24 * 60 * 60 * 1000 + 30, 'turn_completed', { turnId: 'window-recent' }, 'success')
])
fake.events.set(windowMember.id, [])
await restarted.getProjectMetrics(windowProject, { forceRefresh: true, sessions: [windowLeader, windowMember] })
const windowOverview = await restarted.getOverview([windowProject], { range: '7d' })
assert.equal(windowOverview.projects.length, 1)
assert.equal(windowOverview.projects[0].totalTokens, 60, '7d overview clips out the older round')
await restarted.getProjectMetrics(oldProject, { forceRefresh: true, sessions: [leaderSession, memberSession] })
const sevenDaysAfterRead = await restarted.getOverview([recentProject, oldWithSummary], { range: '7d' })
assert.equal(sevenDaysAfterRead.summary.projectCount, 1, 'reading an old project does not move it into the recent window')

let releaseRace!: () => void
const raceGate = new Promise<void>(resolve => { releaseRace = resolve })
const raceFake = new FakeOrchestrator()
const raceProject = teamProject('tp_delete_race', { memberSessions: { leader: 's-race-leader', alpha: 's-race-alpha' } })
const raceLeader = session('s-race-leader', raceProject.id, 'leader')
const raceMember = session('s-race-alpha', raceProject.id, 'alpha', 'qoder', 'qoder-unmetered')
raceFake.sessions.set(raceLeader.id, raceLeader)
raceFake.sessions.set(raceMember.id, raceMember)
raceFake.getEvents = async () => { await raceGate; return [] }
const raceStore = new TeamMetricsStore(raceFake, { root: join(metricsRoot, 'race'), now: () => NOW, pricingFile })
await raceStore.ingestEvent(raceProject, event('s-race-leader', 1, NOW + 1_000, 'user_message', { text: 'Delete race' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await raceStore.ingestEvent(raceProject, event('s-race-leader', 2, NOW + 1_010, 'turn_started', { turnId: 'race-turn' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await raceStore.flush()
const raceRefresh = raceStore.getProjectMetrics(raceProject, { forceRefresh: true })
await new Promise<void>(resolve => setImmediate(resolve))
await raceStore.deleteProject(raceProject.id)
releaseRace()
await raceRefresh.catch(() => {})
assert.equal(existsSync(join(metricsRoot, 'race', 'team-metrics', raceProject.id + '.json')), false, 'delete wins over an in-flight refresh')
await raceStore.close()

const cleanupFake = new FakeOrchestrator()
const cleanupProject = teamProject('tp_cleanup_failure', { memberSessions: { leader: 's-cleanup', alpha: 's-cleanup-alpha' } })
const cleanupLeader = session('s-cleanup', cleanupProject.id, 'leader')
cleanupFake.sessions.set(cleanupLeader.id, cleanupLeader)
const cleanupStore = new TeamMetricsStore(cleanupFake, { root: join(metricsRoot, 'cleanup'), now: () => NOW, pricingFile })
await cleanupStore.ingestEvent(cleanupProject, event('s-cleanup', 1, NOW + 1_100, 'user_message', { text: 'Cleanup failure' }), { memberId: 'leader', leader: true, agentId: 'codex', modelId: 'gpt-priced' })
await cleanupStore.flush()
const cleanupFile = join(metricsRoot, 'cleanup', 'team-metrics', cleanupProject.id + '.json')
rmSync(cleanupFile, { force: true }); mkdirSync(cleanupFile)
let cleanupErrors = 0
cleanupStore.on('errorNotice', () => { cleanupErrors += 1 })
await cleanupStore.deleteProject(cleanupProject.id)
assert.equal(cleanupErrors, 1, 'metrics cleanup failures are reported without rejecting host deletion')
rmSync(cleanupFile, { recursive: true, force: true })
await cleanupStore.close()

await restarted.deleteProject(recentProject.id)
assert.equal(existsSync(join(metricsDir, recentProject.id + '.json')), false, 'deleting a project removes its metrics file')
await restarted.close()
await store.close()

async function serviceFixture() {
  const serviceRoot = join(root, 'service')
  mkdirSync(serviceRoot, { recursive: true })
  const spaces = new ProjectStore(serviceRoot)
  const space = spaces.create({ name: 'Service', primaryDirectory: workspace, additionalDirectories: [] })
  const orchestrator = new Orchestrator(id => id === 'codex' ? agent : undefined, new SessionStore(join(serviceRoot, 'sessions.json')), join(serviceRoot, 'artifacts'), join(serviceRoot, 'logs'), (config, validate) => spaces.resolveSessionConfig(config, validate))
  const starts: string[] = []
  const flush = async () => { for (let index = 0; index < 12; index += 1) await new Promise<void>(resolve => setImmediate(resolve)) }
  const record = (sid: string, value: Omit<UAEvent, 'sessionId' | 'seq' | 'ts'>) => (orchestrator as any).record(sid, value)
  const status = (sid: string, value: string) => (orchestrator as any).setStatus(orchestrator.getSessionById(sid), value)
  orchestrator.sendTeamMessage = async (sid: string, prompt: string, attachments?: any[]) => {
    starts.push(sid); status(sid, 'running')
    record(sid, { type: 'user_message', payload: { text: prompt, attachments } })
    record(sid, { type: 'turn_started', payload: { turnId: 'turn-' + starts.length } })
  }
  orchestrator.sendMessage = async (sid, prompt, attachments) => {
    if (!teamRuntime(sid)?.leader) return Orchestrator.prototype.sendMessage.call(orchestrator, sid, prompt, attachments)
    teamRuntime(sid)?.beforeUserTurn?.()
    await orchestrator.sendTeamMessage(sid, prompt, attachments)
  }
  orchestrator.steerTeamMessage = async () => {}
  orchestrator.respondToRequest = () => ({ handled: true, hasPendingRequests: false })
  orchestrator.interrupt = sid => { status(sid, 'idle') }
  const store = new TeamStore(serviceRoot)
  const metricsStore = new TeamMetricsStore(orchestrator, { root: serviceRoot, pricingFile })
  const service = new TeamService(orchestrator, spaces, () => [agent], store, undefined, metricsStore)
  const team = service.saveTeam({
    name: 'Service Team', description: '', rules: DEFAULT_TEAM_RULES, leaderMemberId: 'leader',
    members: ['leader', 'alpha'].map(id => ({ id, role: { id: 'role_' + id, name: id, agentId: 'codex', model: 'gpt-priced', permissionMode: 'full-access' as const } })),
    limits: { ...DEFAULT_TEAM_LIMITS }, status: 'active'
  })
  const project = await service.create({ teamId: team.id, spaceId: space.id, prompt: 'Realtime metrics' })
  await flush()
  const leaderId = project.memberSessions[project.team.leaderMemberId]
  const memberId = project.memberSessions.alpha
  const assignment = await service.handleTool(teamRuntime(leaderId)!.token, 'uniagent_team', {
    action: 'dispatch', requestId: 'service-req', memberId: 'alpha', title: 'Collect metrics', prompt: 'Work'
  }) as any
  await flush()
  const savedAssignment = store.project(project.id).assignments.find(item => item.id === assignment.assignmentId)!
  record(memberId, { type: 'system_notice', payload: { kind: 'usage', id: 'service-usage', turnId: savedAssignment.turnId, assignmentId: savedAssignment.id, attempt: savedAssignment.attempt, usage: { inputTokens: 30, outputTokens: 10, cachedInputTokens: 5, modelId: 'gpt-priced', cost: 0.04 } } })
  record(memberId, { type: 'agent_message', state: 'success', payload: { text: 'Done', phase: 'final' } })
  record(memberId, { type: 'turn_completed', state: 'success', payload: { turnId: savedAssignment.turnId } })
  status(memberId, 'idle')
  await flush()
  await service.flushMetrics()
  return { serviceRoot, spaces, space, orchestrator, store, service, project, leaderId, memberId, record, flush, close: () => { service.close(); rmSync(serviceRoot, { recursive: true, force: true }) } }
}

const live = await serviceFixture()
try {
  const metrics = await live.service.getProjectMetrics(live.project.id)
  assert.ok(metrics.rounds.length >= 1)
  assert.ok(metrics.executions.some(item => item.kind === 'assignment'))
  assert.ok(metrics.summary.totalTokens >= 40)
  const liveOverview = await live.service.getMetricsOverview({ range: 'all' })
  assert.ok(liveOverview.projects.some(item => item.projectId === live.project.id))
  let metricsChanges = 0
  live.service.metricsStore.on('changed', () => { metricsChanges += 1 })
  live.record(live.leaderId, { type: 'agent_message', state: 'running', payload: { id: 'stream-delta', text: 'streaming' } })
  await live.flush()
  assert.equal(metricsChanges, 0, 'high-frequency streaming deltas never enter the metrics queue')
  await live.service.flushMetrics()
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.ok(existsSync(join(live.serviceRoot, 'team-metrics', live.project.id + '.json')))
  assert.ok(live.store.project(live.project.id).metricsSummary, 'lightweight summary is persisted on the project')

  const restartedStore = new TeamStore(live.serviceRoot)
  const restartedService = new TeamService(live.orchestrator, live.spaces, () => [agent], restartedStore)
  const originalEvents = live.orchestrator.getEvents.bind(live.orchestrator)
  live.orchestrator.getEvents = async () => []
  const restored = await restartedService.getProjectMetrics(live.project.id)
  live.orchestrator.getEvents = originalEvents
  assert.ok(restored.executions.length > 0, 'restart reads detailed metrics lazily from disk')
  restartedService.stop(live.project.id)
  ;(restartedService as any).tick()
  await new Promise(resolve => setTimeout(resolve, 30))
  await restartedService.archive(live.project.id)
  await restartedService.deleteProject(live.project.id)
  assert.equal(existsSync(join(live.serviceRoot, 'team-metrics', live.project.id + '.json')), false)
  await restartedService.flushMetrics()
  restartedService.close()
} finally {
  await live.service.flushMetrics()
  live.close()
  rmSync(root, { recursive: true, force: true })
}

console.log('team metrics: aggregation, live collection, persistence, backfill, overview and cleanup passed')
