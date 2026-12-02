import assert from 'node:assert/strict'
import { configureAssistantContextRuntime } from '../src/main/assistant/context'
import { bindTeamRuntime, teamRuntime } from '../src/main/teamRuntime'
import { memberContext, teamInstructions } from '../src/main/teamContext'
import { sessionInstructions } from '../src/main/sessionInstructions'
import { UNIAGENT_SESSION_PREFIX, buildUniAgentSessionInstructions } from '../src/main/handoff'
import { setRequirementsEnabled } from '../src/main/requirementRuntime'
import { formatTeamAssignmentPrompt, parseTeamAssignmentPrompt, TEAM_ASSIGNMENT_FOOTER } from '../src/shared/teamAssignmentPrompt'
import { DEFAULT_TEAM_LIMITS, DEFAULT_TEAM_RULES, type TeamProject } from '../src/shared/teamTypes'
import type { SessionConfig } from '../src/shared/types'

configureAssistantContextRuntime(() => undefined, () => {})

const project: TeamProject = {
  id: 'tp_prompt', revision: 3, name: 'Prompt team', goal: 'Ship the refactor', spaceId: 'space', spaceRoots: ['/repo'], teamId: 'team',
  team: {
    id: 'team', revision: 1, name: 'Team', description: '', rules: DEFAULT_TEAM_RULES, leaderMemberId: 'leader',
    members: [
      { id: 'leader', role: { id: 'role_leader', name: 'Leader', agentId: 'codex', permissionMode: 'full-access' } },
      { id: 'worker', role: { id: 'role_worker', name: 'Worker', agentId: 'codex', permissionMode: 'full-access' } },
    ],
    limits: { ...DEFAULT_TEAM_LIMITS }, status: 'active', createdAt: 1, updatedAt: 1,
  },
  memberSessions: { leader: 's-leader', worker: 's-worker' }, runId: 1, status: 'running', phase: '执行', summary: '',
  sharedContext: { brief: 'Ship the refactor', decisions: [], openQuestions: [] },
  assignments: [], inbox: [], inboxSeq: 0, handledInboxSeq: 0, interactions: [], artifacts: [], messages: [], previousResults: [],
  createdAt: 1, updatedAt: 2, activeMs: 0,
}
const config = (extra: Partial<SessionConfig> = {}): SessionConfig => ({ agentId: 'codex', workdir: '/repo', projectId: 'space', ...extra })

// 1. The global prefix is the same short sentence everywhere and the roster stays name-only.
const roster = buildUniAgentSessionInstructions({ agents: [{ id: 'codex', name: 'Codex' }], roles: [{ executable: true, role: { id: 'kitty', name: 'kitty', agentId: 'codex' } }] })
assert.equal(roster, `${UNIAGENT_SESSION_PREFIX}\n\nUniAgent MCP 可使用对象：\n角色：["kitty"]\nAgent：["Codex"]`)
assert.ok(!roster.includes('你通过 UniAgent 服务用户'), 'the old opener is gone')
assert.ok(!roster.includes('当前正在uniagent app中对话'), 'the app-only opener is gone')

// 2. Ordinary sessions keep the roster and both channel delivery notes.
const ordinary = sessionInstructions(config(), 'ordinary-session')
assert.ok(ordinary.startsWith(UNIAGENT_SESSION_PREFIX), 'ordinary sessions use the shared opener')
assert.ok(ordinary.includes('UniAgent MCP 可使用对象：'), 'ordinary sessions keep the roster after the shared prefix')
assert.ok(ordinary.includes('微信通道下，用 send_to_weixin'), 'ordinary sessions still document WeChat delivery')

// 3. Team sessions only keep the shared prefix; members get no channel note and no Leader tooling.
bindTeamRuntime('s-leader', true, teamInstructions(project, 'leader'))
bindTeamRuntime('s-worker', false, teamInstructions(project, 'worker'))
const leader = sessionInstructions(config(), 's-leader')
const worker = sessionInstructions(config(), 's-worker')
for (const [name, prompt] of [['leader', leader], ['member', worker]] as const) {
  assert.ok(prompt.startsWith(UNIAGENT_SESSION_PREFIX), name + ' starts with the shared prefix')
  assert.ok(!prompt.includes('你通过 UniAgent 服务用户'), name + ' has no legacy opener')
  assert.ok(!prompt.includes('UniAgent MCP 可使用对象：'), name + ' does not receive the global role/Agent roster')
  assert.ok(!prompt.includes('send_to_weixin') && !prompt.includes('微信通道'), name + ' never mentions WeChat')
  assert.ok(!prompt.includes('send_team_message') && !prompt.includes('answer_member_question') && !prompt.includes('update_team_project') && !prompt.includes('review_team_task') && !prompt.includes('report_team_task'), name + ' has no removed tool names')
  assert.ok(!prompt.includes('不创建子 Agent') && !prompt.includes('不创建原生子 Agent'), name + ' may use native subagents')
}
assert.ok(leader.includes('send_to_feishu'), 'the Leader keeps the concise Feishu delivery note')
assert.ok(!worker.includes('send_to_feishu') && !worker.includes('飞书'), 'members get no channel delivery note at all')
assert.ok(leader.includes('你是 Leader') && leader.includes('uniagent_team'))
// The Leader must not lock a chain to its first-hop member: the tool default is
// an unrestricted chain and the constraint only exists to pin the final member.
assert.match(leader, /expectedDelivererMemberId/, 'the Leader prompt documents the deliverer lock')
assert.match(leader, /省略该字段（勿传空字符串）/, 'omitting the field leaves the chain unrestricted and forbids empty strings')
assert.match(leader, /整条互派链路/, 'the lock is scoped to the whole relay chain, not one hop')
assert.match(leader, /会拦截其它成员 deliver/, 'the Leader is told the lock rejects other deliverers')
assert.match(leader, /切勿填首棒成员/, 'the Leader is told never to pin the first-hop member')
assert.match(leader, /resumeOf 续做时省略会沿用原值/, 'the Leader is told resumeOf inherits the existing lock unless overridden')
assert.ok(worker.includes('你是组员') && worker.includes('subagent'))
assert.ok(!worker.includes('你是 Leader'))
assert.ok(teamRuntime('s-leader')!.instructions.includes('"projectId":"tp_prompt"'), 'identity and config JSON remain in the team prompt')
assert.ok(teamRuntime('s-leader')!.instructions.includes('"goal":"Ship the refactor"'))

// 4. Requirement-bound teams reuse the generic requirement instructions exactly once.
setRequirementsEnabled(true)
try {
  const requirementConfig = config({ requirementId: 'req-1' })
  const boundTeam = { ...project, requirementId: 'req-1' }
  bindTeamRuntime('s-leader', true, teamInstructions(boundTeam, 'leader'))
  const prompt = sessionInstructions(requirementConfig, 's-leader')
  assert.equal(prompt.split('关联需求时用 requirement_context').length - 1, 1, 'the generic requirement spec appears exactly once')
  assert.equal(prompt.split('本团队关联需求共享上下文').length - 1, 1, 'the team layer only adds its boundary sentence')
  assert.ok(prompt.includes('组员只同步当前派单内已核实事实'))
  const instructions = teamInstructions(boundTeam, 'worker')
  assert.ok(!instructions.includes('关联需求时用 requirement_context'))
  assert.equal(instructions.split('本团队关联需求共享上下文').length - 1, 1)
  assert.ok(!teamInstructions(project, 'worker').includes('本团队关联需求共享上下文'), 'unbound teams get no requirement boundary')
} finally { setRequirementsEnabled(false) }

// 5. The dispatch envelope only carries what the member prompt does not already have.
setRequirementsEnabled(true)
try {
  const text = formatTeamAssignmentPrompt({ assignmentId: 'assignment_1', attempt: 2, title: 'Review', goal: 'Read the diff and keep all context in this prompt', expectedOutput: 'Findings' })
  const parsed = parseTeamAssignmentPrompt(text)
  assert.equal(parsed.kind, 'parsed')
  assert.equal((parsed as any).footer, TEAM_ASSIGNMENT_FOOTER)
  assert.doesNotMatch(TEAM_ASSIGNMENT_FOOTER, /get_team_context|report_team_task/)
  const payload = JSON.parse(text.split('\n')[1])
  assert.deepEqual(Object.keys(payload).sort(), ['assignmentId', 'attempt', 'expectedOutput', 'goal', 'title'], 'the new envelope carries no contextRefs')
  assert.equal('contextRefs' in payload, false)
  assert.equal(payload.goal, 'Read the diff and keep all context in this prompt')
  assert.equal(payload.permissionMode, undefined)
  assert.equal(payload.sharedContext, undefined)
  const legacy = parseTeamAssignmentPrompt('[团队派单]\n' + JSON.stringify({ assignmentId: 'a', attempt: 1, title: 'Old', goal: 'G', permissionMode: 'read-only', contextRefs: ['artifact_old'], projectSummary: 'S', sharedContext: { brief: 'B', decisions: ['D'], openQuestions: [] }, revision: 4 }) + '\n旧页脚')
  assert.equal(legacy.kind, 'parsed')
  assert.equal((legacy as any).payload.permissionMode, 'read-only', 'historical envelopes still parse')
  assert.deepEqual((legacy as any).payload.contextRefs, ['artifact_old'], 'historical contextRefs stay readable for existing conversations')
  assert.equal((legacy as any).payload.sharedContext.brief, 'B')
} finally { setRequirementsEnabled(false) }

// 6. The context tool no longer exposes Leader-only sections or watermarks.
const leaderContext = memberContext(project, 'leader')
assert.deepEqual(Object.keys(leaderContext).sort(), ['artifacts', 'assignments', 'goal', 'inbox', 'memberId', 'members', 'name', 'nextCursor', 'phase', 'projectId', 'revision', 'runId', 'sharedContext', 'status', 'summary'].sort())
assert.throws(() => memberContext(project, 'leader', { sections: ['communications'] }), /invalid_sections/)
assert.throws(() => memberContext(project, 'leader', { sections: ['interactions'] }), /invalid_sections/)

console.log('PASS team prompts: shared prefix, no leaked roster/tooling, single requirement spec, slim envelope and pinned context sections')
