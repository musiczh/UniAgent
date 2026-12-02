import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  recomputeTeamMetricsAt,
  recomputeTeamProjectMetrics,
  windowTeamMetrics,
  type TeamExecutionMetrics,
  type TeamMetricsProjectSource,
  type TeamRoundSeed
} from '../src/shared/teamMetrics'
import { TeamService } from '../src/main/teamService'
import { TeamStore } from '../src/main/teamStore'
import { ProjectStore } from '../src/main/projectStore'
import { Orchestrator } from '../src/main/orchestrator'
import { SessionStore } from '../src/main/sessionStore'
import { teamRuntime } from '../src/main/teamRuntime'
import { DEFAULT_TEAM_LIMITS, DEFAULT_TEAM_RULES } from '../src/shared/teamTypes'
import type { AgentDef, UAEvent } from '../src/shared/types'
import { ANTIGRAVITY_PERMISSION_MODES } from '../src/shared/antigravity'

const NOW = 1_795_608_000_000
const GOAL = '1. 看下这个模型明显是deepseek 4.1flash模型，但是为什么没有匹配到? 这里无法计算价格'

function projectSource(overrides: Partial<TeamMetricsProjectSource> = {}): TeamMetricsProjectSource {
  return {
    id: 'tp_rounds_test',
    name: '排查并完善团队看板模型计价与悬浮详情',
    goal: GOAL,
    teamId: 'team_1',
    status: 'running',
    team: {
      id: 'team_1',
      name: '通用agent团队',
      leaderMemberId: 'leader',
      members: [
        { id: 'leader', role: { name: '北美大豆包', agentId: 'antigravity', model: 'gemini-4-neon' } },
        { id: 'executor', role: { name: '代码执行员', agentId: 'codex', model: 'gpt-5.3-codex' } }
      ]
    },
    memberSessions: { leader: 's-leader', executor: 's-executor' },
    ...overrides
  }
}

function makeExecution(overrides: Partial<TeamExecutionMetrics> & Pick<TeamExecutionMetrics, 'id' | 'roundIndex' | 'startedAt'>): TeamExecutionMetrics {
  return {
    runId: 1,
    memberId: 'leader',
    sessionId: 's-leader',
    kind: 'leader_turn',
    status: 'succeeded',
    agentId: 'antigravity',
    modelId: 'gemini-4-neon',
    intervals: [{ start: overrides.startedAt, ...(overrides.endedAt === undefined ? {} : { end: overrides.endedAt }) }],
    activeMs: 0,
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

// 1. Persisted dirty snapshot with 0-exec prematurely closed round + spurious ensureRound fallback collapses back to 2 rounds.
{
  const rounds: TeamRoundSeed[] = [
    { roundIndex: 1, runId: 1, promptPreview: GOAL, startedAt: NOW, endedAt: NOW + 94_000, status: 'failed', waitingUserMs: 0 },
    { roundIndex: 2, runId: 1, promptPreview: '继续', startedAt: NOW + 200_000, endedAt: NOW + 200_173, status: 'failed', waitingUserMs: 0 },
    { roundIndex: 3, runId: 1, promptPreview: GOAL, startedAt: NOW + 204_440, status: 'running', waitingUserMs: 1_500 }
  ]
  const executions: TeamExecutionMetrics[] = [
    makeExecution({
      id: 'leader:s-leader:0:2',
      roundIndex: 1,
      startedAt: NOW,
      endedAt: NOW + 94_000,
      status: 'failed',
      usageSamples: {
        u1: {
          sampleKey: 'u1',
          inputTokens: 420_400,
          outputTokens: 5_300,
          cachedInputTokens: 262_400,
          totalTokens: 425_700,
          modelId: 'gemini-4-neon',
          costUsd: 0.5933,
          costSource: 'estimated',
          ts: NOW + 94_000
        }
      }
    }),
    makeExecution({
      id: 'leader:s-leader:0:80',
      roundIndex: 3,
      startedAt: NOW + 204_440,
      status: 'running',
      intervals: [{ start: NOW + 204_440 }]
    }),
    makeExecution({
      id: 'asgn_1:1',
      roundIndex: 3,
      memberId: 'executor',
      sessionId: 's-executor',
      kind: 'assignment',
      assignmentId: 'asgn_1',
      attempt: 1,
      startedAt: NOW + 210_000,
      endedAt: NOW + 220_000,
      status: 'succeeded',
      agentId: 'codex',
      modelId: 'gpt-5.3-codex',
      intervals: [{ start: NOW + 210_000, end: NOW + 220_000 }],
      usageSamples: {
        u2: {
          sampleKey: 'u2',
          inputTokens: 1_000,
          outputTokens: 500,
          cachedInputTokens: 0,
          totalTokens: 1_500,
          modelId: 'gpt-5.3-codex',
          costUsd: 0.01,
          costSource: 'estimated',
          ts: NOW + 220_000
        }
      }
    })
  ]

  const metrics = recomputeTeamProjectMetrics({
    project: projectSource(),
    rounds,
    executions,
    now: NOW + 230_000
  })
  assert.equal(metrics.summary.roundCount, 2, 'spurious fallback round should fold into the empty continuation round')
  assert.deepEqual(metrics.rounds.map(r => r.roundIndex), [1, 2])
  assert.deepEqual(metrics.rounds.map(r => r.promptPreview), [GOAL, '继续'])
  assert.equal(metrics.rounds[0].executionCount, 1)
  assert.equal(metrics.rounds[1].executionCount, 2)
  assert.equal(metrics.rounds[1].assignmentCount, 1)
  assert.equal(metrics.rounds[1].endedAt, undefined, 'folding an active fallback round clears premature endedAt')
  assert.equal(metrics.rounds[1].status, 'running')
  assert.equal(metrics.rounds[1].waitingUserMs, 1_500)
  assert.equal(metrics.rounds[1].totalTokens, 1_500)
  assert.ok(metrics.executions.every(e => e.roundIndex === 1 || e.roundIndex === 2))

  // Renderer tick helper (without project.goal) also self-heals a legacy 3-round snapshot.
  const withoutGoal = recomputeTeamMetricsAt({
    ...metrics,
    rounds: rounds.map((r, idx) => ({
      ...metrics.rounds[Math.min(idx, metrics.rounds.length - 1)],
      roundIndex: r.roundIndex,
      runId: r.runId,
      promptPreview: r.promptPreview,
      startedAt: r.startedAt,
      endedAt: r.endedAt,
      status: r.status || 'running',
      waitingUserMs: r.waitingUserMs || 0
    })),
    executions
  }, NOW + 235_000)
  assert.equal(withoutGoal.summary.roundCount, 2)
  assert.deepEqual(withoutGoal.rounds.map(r => r.promptPreview), [GOAL, '继续'])
  assert.equal(withoutGoal.rounds[1].executionCount, 2)
}

// 2. Subsequent genuine rounds after a merged spurious round renumber contiguously.
{
  const metrics = recomputeTeamProjectMetrics({
    project: projectSource(),
    rounds: [
      { roundIndex: 1, runId: 1, promptPreview: GOAL, startedAt: NOW, endedAt: NOW + 10_000, status: 'failed' },
      { roundIndex: 2, runId: 1, promptPreview: '继续', startedAt: NOW + 20_000, endedAt: NOW + 20_100, status: 'failed' },
      { roundIndex: 3, runId: 1, promptPreview: GOAL, startedAt: NOW + 24_000, endedAt: NOW + 40_000, status: 'completed' },
      { roundIndex: 4, runId: 2, promptPreview: '再补个单测', startedAt: NOW + 50_000, endedAt: NOW + 60_000, status: 'completed' }
    ],
    executions: [
      makeExecution({ id: 'e1', roundIndex: 1, startedAt: NOW, endedAt: NOW + 10_000, status: 'failed' }),
      makeExecution({ id: 'e2', roundIndex: 3, startedAt: NOW + 24_000, endedAt: NOW + 40_000, status: 'succeeded' }),
      makeExecution({ id: 'e3', roundIndex: 4, startedAt: NOW + 51_000, endedAt: NOW + 60_000, status: 'succeeded' })
    ],
    now: NOW + 60_000
  })
  assert.deepEqual(metrics.rounds.map(r => [r.roundIndex, r.promptPreview, r.executionCount]), [
    [1, GOAL, 1],
    [2, '继续', 1],
    [3, '再补个单测', 1]
  ])
  assert.equal(metrics.executions.find(e => e.id === 'e3')?.roundIndex, 3)
}

// 3. No false positives on interrupted/rewind rounds, distinct user prompts, new runs, or windowed slices.
{
  const interrupted = recomputeTeamProjectMetrics({
    project: projectSource(),
    rounds: [
      { roundIndex: 1, runId: 1, promptPreview: '被回退的空轮次', startedAt: NOW, endedAt: NOW + 1_000, status: 'interrupted' },
      { roundIndex: 2, runId: 1, promptPreview: GOAL, startedAt: NOW + 5_000, endedAt: NOW + 10_000, status: 'completed' }
    ],
    executions: [
      makeExecution({ id: 'e-int', roundIndex: 2, startedAt: NOW + 5_000, endedAt: NOW + 10_000 })
    ],
    now: NOW + 10_000
  })
  assert.equal(interrupted.summary.roundCount, 2, 'interrupted empty round must not be merged')

  const distinctPrompt = recomputeTeamProjectMetrics({
    project: projectSource(),
    rounds: [
      { roundIndex: 1, runId: 1, promptPreview: GOAL, startedAt: NOW, endedAt: NOW + 1_000, status: 'failed' },
      { roundIndex: 2, runId: 1, promptPreview: '空轮', startedAt: NOW + 2_000, endedAt: NOW + 2_100, status: 'failed' },
      { roundIndex: 3, runId: 1, promptPreview: '新的独立问题', startedAt: NOW + 3_000, endedAt: NOW + 8_000, status: 'completed' }
    ],
    executions: [
      makeExecution({ id: 'e-d1', roundIndex: 1, startedAt: NOW, endedAt: NOW + 1_000 }),
      makeExecution({ id: 'e-d3', roundIndex: 3, startedAt: NOW + 3_000, endedAt: NOW + 8_000 })
    ],
    now: NOW + 8_000
  })
  assert.equal(distinctPrompt.summary.roundCount, 3, 'round with distinct user prompt must not be merged')

  const newRun = recomputeTeamProjectMetrics({
    project: projectSource(),
    rounds: [
      { roundIndex: 1, runId: 1, promptPreview: '空轮', startedAt: NOW, endedAt: NOW + 1_000, status: 'completed' },
      { roundIndex: 2, runId: 2, promptPreview: GOAL, startedAt: NOW + 5_000, endedAt: NOW + 10_000, status: 'completed' }
    ],
    executions: [
      makeExecution({ id: 'e-run2', roundIndex: 2, runId: 2, startedAt: NOW + 5_000, endedAt: NOW + 10_000 })
    ],
    now: NOW + 10_000
  })
  assert.equal(newRun.summary.roundCount, 2, 'round from a newer runId must not be merged')

  const priorUserMessage = recomputeTeamProjectMetrics({
    project: projectSource(),
    rounds: [
      { roundIndex: 1, runId: 1, promptPreview: '空轮', startedAt: NOW, endedAt: NOW + 1_000, status: 'failed' },
      { roundIndex: 2, runId: 1, promptPreview: GOAL, startedAt: NOW + 4_000, endedAt: NOW + 10_000, status: 'completed' }
    ],
    executions: [
      makeExecution({ id: 'e-later', roundIndex: 2, startedAt: NOW + 5_000, endedAt: NOW + 10_000 })
    ],
    now: NOW + 10_000
  })
  assert.equal(priorUserMessage.summary.roundCount, 2, 'round whose startedAt precedes execution start came from user_message and must not be merged')

  const windowed = windowTeamMetrics(distinctPrompt, NOW + 2_500, NOW + 8_000)
  assert.deepEqual(windowed.rounds.map(r => r.roundIndex), [3], 'windowed rounds without merges keep original roundIndex')
}

// 4. End-to-end TeamService + TeamMetricsStore: transient Chinese steer-not-ready error does not fail project or fabricate a 3rd round.
const flush = async () => {
  for (let i = 0; i < 16; i++) await new Promise<void>(resolve => setImmediate(resolve))
}

async function verifyTransientSteerRecovery(steerErrorMessage: string) {
  const root = mkdtempSync(join(tmpdir(), 'team-rounds-'))
  let service: TeamService | undefined
  try {
    const workspace = join(root, 'workspace')
    mkdirSync(workspace)
    const spaces = new ProjectStore(root)
    const space = spaces.create({ name: 'Test', primaryDirectory: workspace, additionalDirectories: [] })
    const antigravity: AgentDef = {
      id: 'antigravity',
      name: 'Antigravity',
      bin: 'agy',
      adapter: 'antigravity',
      installed: true,
      models: [],
      capabilities: { protocol: 'acp', startupSystemPrompt: true, steer: true, permissionModes: ANTIGRAVITY_PERMISSION_MODES }
    }
    const codex: AgentDef = {
      id: 'codex',
      name: 'Codex',
      bin: 'codex',
      adapter: 'codex',
      icon: '',
      builtin: true,
      installed: true,
      models: [],
      capabilities: {
        modelSelect: true,
        reasoningEffort: true,
        streaming: true,
        steer: true,
        permissionModes: [{ id: 'full-access', label: 'Full access' }]
      }
    }
    const agents = [antigravity, codex]
    const orchestrator = new Orchestrator(
      id => agents.find(candidate => candidate.id === id),
      new SessionStore(join(root, 'sessions.json')),
      join(root, 'artifacts'),
      join(root, 'logs'),
      (cfg, validate) => spaces.resolveSessionConfig(cfg, validate)
    )
    const record = (sid: string, event: Omit<UAEvent, 'sessionId' | 'seq' | 'ts'>) => (orchestrator as any).record(sid, event)
    const setStatus = (sid: string, value: string) => (orchestrator as any).setStatus(orchestrator.getSessionById(sid), value)

    let turnCounter = 0
    let deferTurnStart = false
    let steerAttempts = 0

    orchestrator.sendTeamMessage = async (sid: string, prompt: string, attachments?: any[]) => {
      turnCounter += 1
      setStatus(sid, 'running')
      record(sid, { type: 'user_message', payload: { text: prompt, attachments } })
      if (!deferTurnStart) {
        record(sid, { type: 'turn_started', payload: { turnId: `turn-${turnCounter}` } })
      }
    }
    orchestrator.sendMessage = async (sid: string, prompt: string, attachments?: any[]) => {
      if (!teamRuntime(sid)?.leader) return Orchestrator.prototype.sendMessage.call(orchestrator, sid, prompt, attachments)
      teamRuntime(sid)?.beforeUserTurn?.()
      await orchestrator.sendTeamMessage(sid, prompt, attachments)
    }
    orchestrator.steerTeamMessage = async () => {
      steerAttempts += 1
      throw new Error(steerErrorMessage)
    }
    orchestrator.interrupt = (sid: string) => { setStatus(sid, 'idle') }

    const store = new TeamStore(root)
    service = new TeamService(orchestrator, spaces, () => agents, store)
    const notices: string[] = []
    service.on('errorNotice', text => notices.push(text))

    const team = service.saveTeam({
      name: 'Team',
      description: '',
      rules: DEFAULT_TEAM_RULES,
      leaderMemberId: 'leader',
      members: [
        { id: 'leader', role: { id: 'role_leader', name: 'Leader', agentId: 'antigravity', permissionMode: ANTIGRAVITY_PERMISSION_MODES[0].id } },
        { id: 'worker', role: { id: 'role_worker', name: 'Worker', agentId: 'codex', permissionMode: 'full-access' } }
      ],
      limits: { ...DEFAULT_TEAM_LIMITS },
      status: 'active'
    })

    const created = await service.create({ teamId: team.id, spaceId: space.id, prompt: GOAL })
    await flush()
    const leaderSid = created.memberSessions.leader

    // Round 1 fails (e.g. quota reached).
    record(leaderSid, { type: 'error', payload: { message: 'Individual quota reached' } })
    record(leaderSid, { type: 'turn_completed', state: 'failed', payload: { turnId: 'turn-1' } })
    setStatus(leaderSid, 'idle')
    await flush()
    assert.equal(store.project(created.id).status, 'failed')

    // Round 2: user sends "继续", provider sets running before turn_started arrives while
    // an undelivered member result is waiting in inbox; deliver() tries steer and sees transient error.
    store.change(created.id, project => {
      project.inboxSeq += 1
      project.inbox.push({ eventId: 'ev-pending-result', seq: project.inboxSeq, runId: project.runId, kind: 'result', summary: 'Worker completed step 1', state: 'pending' })
    })
    deferTurnStart = true
    await service.send(created.id, '继续')
    await flush()

    assert.ok(steerAttempts >= 1, `expected deliver() to attempt steer (${steerErrorMessage})`)
    assert.equal(store.project(created.id).status, 'running', 'transient steer-not-ready error must not flip project to failed')
    assert.deepEqual(notices, [], 'transient steer-not-ready error must not emit an error banner')
    assert.ok(
      store.project(created.id).inbox.some(item => item.eventId === 'ev-pending-result' && item.state === 'pending'),
      'pending result inbox item stays pending for retry once turn is ready'
    )

    // Delayed turn_started + usage + completion arrive for Round 2.
    record(leaderSid, { type: 'turn_started', payload: { turnId: 'turn-2' } })
    record(leaderSid, {
      type: 'system_notice',
      payload: {
        kind: 'usage',
        id: 'u-turn-2',
        turnId: 'turn-2',
        usage: { inputTokens: 1_200, outputTokens: 300, cachedInputTokens: 200, cost: 0.02, modelId: 'gemini-4-neon' }
      }
    })
    record(leaderSid, { type: 'agent_message', state: 'success', payload: { text: '已继续处理', phase: 'final' } })
    record(leaderSid, { type: 'turn_completed', state: 'success', payload: { turnId: 'turn-2' } })
    setStatus(leaderSid, 'idle')
    await flush()

    const metrics = await service.getProjectMetrics(created.id)
    assert.equal(metrics.summary.roundCount, 2, `2 user messages must display as 2 rounds, got ${metrics.summary.roundCount}`)
    assert.deepEqual(metrics.rounds.map(r => r.promptPreview), [GOAL, '继续'])
    assert.equal(metrics.rounds[0].executionCount, 1)
    assert.equal(metrics.rounds[1].executionCount, 1)
    assert.equal(metrics.rounds[1].totalTokens, 1_500)
    assert.equal(metrics.rounds[1].costUsd, 0.02)
  } finally {
    await service?.close()
    rmSync(root, { recursive: true, force: true })
  }
}

await verifyTransientSteerRecovery('当前没有可插话的 Antigravity 回合')
await verifyTransientSteerRecovery('当前没有可插话的 MiniMax Code 回合')
await verifyTransientSteerRecovery('Claude 当前没有可插话的回合')
await verifyTransientSteerRecovery('MiniMax Code 未接受插话，已改由本地队列发送')

console.log('PASS team-metrics-rounds')
