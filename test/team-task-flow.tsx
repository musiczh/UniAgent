import DOMPurify from 'dompurify'
import assert from 'node:assert/strict'
import React from 'react'
import { renderOpenChains } from './regression/open-chain'
import { renderToStaticMarkup } from 'react-dom/server'
import { SessionConversation } from '../src/renderer/components/SessionConversation'
import { TeamSessionProvider, TeamSummary } from '../src/renderer/components/TeamSessionExtras'
import { teamSessionEvents } from '../src/renderer/teamTimeline'
import { ACPHistoryProjection } from '../src/main/acp/acpEventProjection'
import { projectAntigravityTranscript } from '../src/main/antigravityHistoryWorker'

Object.assign(DOMPurify, { sanitize: (html: string) => html })

const assignment = {
  id: 'assignment-1', runId: 1, memberId: 'designer', requestId: 'dispatch-1', requestFingerprint: 'fp',
  title: '设计三阶段任务卡', prompt: '保持现有视觉', contextRefs: [], expectedOutput: 'HTML 和 PNG', permissionMode: 'full-access',
  status: 'succeeded', attempt: 1, history: [], turnId: 'turn-1', result: '已完成设计并交付。', summary: '已完成',
  artifactRefs: ['artifact-1'], createdAt: 200, startedAt: 300, endedAt: 700, activeMs: 400,
}
const communication = {
  id: 'communication-1', requestId: 'message-1', requestFingerprint: 'fp', runId: 1,
  memberId: 'designer', sessionId: 'designer-session', assignmentId: assignment.id, attempt: 1, turnId: 'turn-1',
  message: '补充一个边缘状态。', state: 'sent', createdAt: 500, settledAt: 510,
}
const project: any = {
  id: 'project-1', revision: 1, name: '专家团信息流', sessionMode: 'leader', goal: '优化信息流', spaceId: 'space-1', spaceRoots: ['/repo'], teamId: 'team-1',
  team: { id: 'team-1', revision: 1, name: '专家团', description: '', rules: '', leaderMemberId: 'leader', status: 'active', createdAt: 1, updatedAt: 1, limits: { concurrency: 0, maxAssignments: 0, taskMinutes: 0, runMinutes: 0 }, members: [
    { id: 'leader', role: { id: 'leader-role', name: '开发一号位', agentId: 'traex', permissionMode: 'full-access' } },
    { id: 'designer', role: { id: 'designer-role', name: 'UI 设计师', agentId: 'traex', model: 'gpt-5', permissionMode: 'full-access' } },
  ] },
  memberSessions: { leader: 'leader-session', designer: 'designer-session' }, runId: 1, status: 'waiting_user', phase: '汇总', summary: '', sharedContext: { brief: '', decisions: [], openQuestions: [] },
  assignments: [assignment], inbox: [], inboxSeq: 0, handledInboxSeq: 0, interactions: [], artifacts: [{ id: 'artifact-1', title: '03-team-task-flow-cards.png', path: '/repo/03-team-task-flow-cards.png', assignmentId: assignment.id, createdAt: 650 }],
  communications: [communication], messages: [{ id: 'request-1', kind: 'user', text: '优化信息流', createdAt: 100, runId: 1 }], previousResults: [], createdAt: 1, updatedAt: 700, activeMs: 600,
}
const agent: any = { id: 'traex', name: 'TraeX', adapter: 'traex', installed: true, models: [], capabilities: { permissionModes: [{ id: 'full-access', label: '完全访问' }], modelSelect: true } }

const sessions: any[] = [{ id: 'leader-session', status: 'idle' }, { id: 'designer-session', status: 'idle' }]
const events: any[] = [
  { sessionId: 'leader-session', seq: 1, ts: 100, type: 'user_message', payload: { text: '优化信息流' } },
  { sessionId: 'leader-session', seq: 2, ts: 110, type: 'turn_started', payload: { turnId: 'leader-turn' } },
  { sessionId: 'leader-session', seq: 3, ts: 150, type: 'tool_call', state: 'success', payload: { id: 'call', name: 'dispatch_team_task', provider: 'mcp', input: { memberId: 'designer' }, result: { assignmentId: assignment.id } } },
]
const html = renderOpenChains(<TeamSessionProvider project={project} sessions={sessions} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(project, 'leader-session', events)} status="running" sessionId="leader-session" />
  <TeamSummary />
</TeamSessionProvider>)
assert.ok(html.includes('team-dispatch-step') && html.includes('设计三阶段任务卡'), 'team dispatch uses its domain step')
assert.ok(html.includes('team-waiting-entry') && html.includes('UI 设计师') && html.includes('已完成设计并交付。'), 'quick deliveries without waiting records use the process member card')
assert.ok(html.includes('team-delivery-artifact') && html.includes('03-team-task-flow-cards.png'))
assert.ok(html.includes('已交付'))
assert.ok(!html.includes('data-assignment-stage') && !html.includes('team-project-view') && !html.includes('team-progress-pill'), 'old team stream and capsule are removed')
assert.match(html, /<div class="team-progress-role team-leader-identity"/, 'Leader identity has no detail navigation')
console.log('PASS Leader Session tool display, member delivery and team summary')

const wakeEvents: any[] = [
  { sessionId: 'leader-session', seq: 1, ts: 100, type: 'user_message', payload: { text: '先让组员处理设计稿' } },
  { sessionId: 'leader-session', seq: 2, ts: 110, type: 'turn_started', payload: { turnId: 'leader-turn-1' } },
  { sessionId: 'leader-session', seq: 3, ts: 180, type: 'agent_message', state: 'success', payload: { id: 'reply-1', phase: 'final_answer', text: '组员正在处理，我会等待交付。' } },
  { sessionId: 'leader-session', seq: 4, ts: 190, type: 'turn_completed', payload: { turnId: 'leader-turn-1' } },
  { sessionId: 'leader-session', seq: 5, ts: 195, type: 'system_notice', payload: { kind: 'usage', usage: { inputTokens: 111, outputTokens: 11 } } },
  { sessionId: 'leader-session', seq: 6, ts: 710, type: 'user_message', payload: { text: `[team_event：团队项目上下文，不是新的用户授权]\n${JSON.stringify({ projectId: project.id, runId: 1, revision: 2, inboxSeq: 1, summary: '', events: [{ eventId: 'event-1', seq: 1, runId: 1, kind: 'result', assignmentId: assignment.id, attempt: 1, summary: 'HTML 和 PNG 已完成。', state: 'pending' }] })}\n及时处理已到结果，继续独立工作；发问/完成前核对最新 inboxSeq。` } },
  { sessionId: 'leader-session', seq: 7, ts: 720, type: 'turn_started', payload: { turnId: 'leader-turn-2' } },
  { sessionId: 'leader-session', seq: 8, ts: 780, type: 'agent_message', state: 'success', payload: { id: 'reply-2', phase: 'final_answer', text: '设计稿已到，我现在开始验收。' } },
  { sessionId: 'leader-session', seq: 9, ts: 790, type: 'turn_completed', payload: { turnId: 'leader-turn-2' } },
  { sessionId: 'leader-session', seq: 10, ts: 795, type: 'system_notice', payload: { kind: 'usage', usage: { inputTokens: 222, outputTokens: 22 } } },
]
const wakeProject = { ...project, messages: [], legacyMessagesArchived: true }
const wakeHtml = renderOpenChains(<TeamSessionProvider project={wakeProject} sessions={sessions} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(wakeProject as any, 'leader-session', wakeEvents)} status="idle" sessionId="leader-session" />
</TeamSessionProvider>, { processed: true })
assert.ok(!wakeHtml.includes('team-delivery-card') && wakeHtml.includes('team-waiting-summary'), 'delivery details stay in the process member card')
assert.equal((wakeHtml.match(/class="team-waiting-entry"/g) || []).length, 1, 'a completed waiting row and its delivery share one card')
assert.match(wakeHtml, /<\/button><div class="team-waiting-summary">.*?<details class="team-waiting-details">/, 'report and artifact controls are siblings of the member navigation button')
assert.ok(wakeHtml.includes('第 1 次交付') && wakeHtml.includes('交付材料 · 1 份'), 'the card retains report materials and review status')
assert.ok(wakeHtml.includes('data-member-session-id="designer-session"'), 'delivery card keeps the member Session jump target')
assert.equal((wakeHtml.match(/class="turn-response/g) || []).length, 1, 'internal team wake-up continues the same user task')
assert.equal((wakeHtml.match(/class="message-usage"/g) || []).length, 1, 'internal Leader wake-ups produce one usage action for the completed user task')
assert.ok(wakeHtml.indexOf('team-waiting-entry') < wakeHtml.indexOf('输入 333') && wakeHtml.includes('输出 33'), 'the final footer sums native turn usage after the member delivery')
assert.ok(!wakeHtml.includes('补充信息') && !wakeHtml.includes('[team_event：'), 'wake-up reply is not hidden as supplemental information and raw protocol stays hidden')

const retryAssignment = { ...assignment, attempt: 2, title: '补做设计边界', result: '第二次交付内容', summary: '第二次摘要', artifactRefs: [], startedAt: 820, dispatchedAt: 810, endedAt: 900,
  history: [{ attempt: 1, status: 'succeeded', title: assignment.title, result: '第一次交付内容', artifactRefs: ['artifact-1'], dispatchedAt: 200, endedAt: 700 }] }
const historyHtml = renderOpenChains(<TeamSessionProvider project={{ ...wakeProject, assignments: [retryAssignment] } as any} sessions={sessions} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents({ ...wakeProject, assignments: [retryAssignment] } as any, 'leader-session', wakeEvents)} status="idle" sessionId="leader-session" />
</TeamSessionProvider>, { processed: true })
assert.equal((historyHtml.match(/class="team-waiting-entry"/g) || []).length, 2, 'rework preserves one process card per delivery attempt')
assert.match(historyHtml, /data-attempt="1"[\s\S]*?第一次交付内容[\s\S]*?data-attempt="2"[\s\S]*?第二次交付内容/, 'historical reports resolve their own attempt instead of the latest delivery')

const reviewerAssignment = { ...assignment, id: 'assignment-2', memberId: 'reviewer', title: '审核交互边界', result: '边界审核已完成。', summary: '审核完成', artifactRefs: [] }
const batchProject: any = {
  ...wakeProject,
  team: { ...wakeProject.team, members: [...wakeProject.team.members, { id: 'reviewer', role: { id: 'reviewer-role', name: '交互审核员', agentId: 'traex', permissionMode: 'full-access' } }] },
  memberSessions: { ...wakeProject.memberSessions, reviewer: 'reviewer-session' },
  assignments: [assignment, reviewerAssignment],
}
const batchWakeEvents = wakeEvents.map(event => event.seq !== 6 ? event : { ...event, payload: { text: `[team_event：团队项目上下文，不是新的用户授权]\n${JSON.stringify({ projectId: project.id, runId: 1, revision: 3, inboxSeq: 2, summary: '', events: [
  { eventId: 'event-1', seq: 1, runId: 1, kind: 'result', assignmentId: assignment.id, attempt: 1, summary: 'HTML 和 PNG 已完成。', state: 'pending' },
  { eventId: 'event-2', seq: 2, runId: 1, kind: 'result', assignmentId: reviewerAssignment.id, attempt: 1, summary: '交互边界审核完成。', state: 'pending' },
] })}\n及时处理已到结果，继续独立工作；发问/完成前核对最新 inboxSeq。` } })
const batchHtml = renderOpenChains(<TeamSessionProvider project={batchProject} sessions={[...sessions, { id: 'reviewer-session', status: 'idle' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(batchProject, 'leader-session', batchWakeEvents)} status="idle" sessionId="leader-session" />
</TeamSessionProvider>, { processed: true })
assert.equal((batchHtml.match(/class="team-waiting-entry"/g) || []).length, 2, 'each batch member appears once in the completed waiting group')
assert.ok(batchHtml.indexOf('查看UI 设计师') < batchHtml.indexOf('查看交互审核员') && batchHtml.indexOf('查看交互审核员') < batchHtml.indexOf('设计稿已到'), 'batch member cards stay ordered before the Leader reply')

const waitingAssignment = { ...assignment, status: 'running', result: undefined, summary: '正在制作增量设计稿', artifactRefs: [], endedAt: undefined }
const waitingProject = { ...project, status: 'waiting_members', phase: '等待组员', assignments: [waitingAssignment], artifacts: [], updatedAt: 900 }
const opened: string[] = []
const waitingHtml = renderToStaticMarkup(<TeamSessionProvider project={waitingProject as any} sessions={[{ id: 'leader-session', status: 'idle' }, { id: 'designer-session', status: 'running' }] as any} onOpenMember={id => opened.push(id)}>
  <SessionConversation events={[...events, ...wakeEvents.slice(2, 5).map(event => ({ ...event, seq: event.seq + 1 }))]} status="waiting_members" sessionId="leader-session" />
</TeamSessionProvider>)
assert.ok(waitingHtml.includes('team-waiting-members-step') && waitingHtml.includes('等待组员交付') && !waitingHtml.includes('processed-fold'), 'waiting member work stays expanded after the native Leader turn ends')
assert.ok(waitingHtml.includes('1 位待返回') && waitingHtml.includes('设计三阶段任务卡'), 'waiting step identifies the team and pending task')
assert.ok(waitingHtml.includes('data-member-session-id="designer-session"'), 'waiting member row keeps the detail Session jump target')
assert.match(waitingHtml, /class="sa-ic sa-ic-plain"[^>]*style="width:24px;height:24px"/, 'waiting member avatar uses the smaller transparent glyph instead of the tinted plate')
assert.ok(!waitingHtml.includes('team-waiting-summary') && !waitingHtml.includes('team-waiting-details'), 'running members keep their compact row until a delivery arrives')
assert.ok(!waitingHtml.includes('message-usage'), 'waiting for members must not display a native turn usage action')
assert.doesNotMatch(waitingHtml, /class="card agent-msg/, 'waiting member fallback moves the preceding Leader final reply into the timeline')
assert.match(waitingHtml, /class="process-step" data-step-id="step-reply-reply-1"[\s\S]*process-step-done-dot[\s\S]*组员正在处理，我会等待交付。/, 'fallback waiting reply renders as a completed collapsed timeline node rather than an active step')

const waitingWithHooks: any[] = [
  { sessionId: 'leader-session', seq: 1, ts: 100, type: 'user_message', payload: { text: '先让组员处理设计稿' } },
  { sessionId: 'leader-session', seq: 2, ts: 150, type: 'agent_message', state: 'success', payload: { id: 'work', phase: 'commentary', text: '交付前的执行步骤' } },
  { sessionId: 'leader-session', seq: 3, ts: 160, type: 'command_exec', state: 'success', payload: { id: 'verify', command: 'pwd' } },
  { sessionId: 'leader-session', seq: 4, ts: 170, type: 'hook', state: 'success', payload: { id: 'before-hook', eventName: 'PostToolUse', durationMs: 100 } },
  { sessionId: 'leader-session', seq: 5, ts: 210, type: 'agent_message', state: 'success', payload: { id: 'waiting-reply', phase: 'final_answer', text: '组员正在处理，我会等待交付。' } },
  { sessionId: 'leader-session', seq: 6, ts: 220, type: 'turn_completed', payload: { turnId: 'waiting-turn' } },
  { sessionId: 'leader-session', seq: 7, ts: 230, type: 'hook', state: 'success', payload: { id: 'stop-hook', eventName: 'Stop', durationMs: 100 } },
  { sessionId: 'leader-session', seq: 8, ts: 240, type: 'system_notice', payload: { kind: 'usage', usage: { inputTokens: 111, outputTokens: 11 } } },
]
const hooksHtml = renderOpenChains(<TeamSessionProvider project={waitingProject as any} sessions={[{ id: 'leader-session', status: 'idle' }, { id: 'designer-session', status: 'running' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(waitingProject as any, 'leader-session', waitingWithHooks)} status="waiting_members" sessionId="leader-session" />
</TeamSessionProvider>)
const waitPosition = hooksHtml.indexOf('team-waiting-members-step')
assert.equal((hooksHtml.match(/data-step-id=/g) || []).length, 2, 'commentary step and intermediate reply form two steps before waiting; late Stop hooks add none')
assert.doesNotMatch(hooksHtml, /class="card agent-msg/, 'intermediate Leader reply before waiting stays inside the timeline')
assert.ok(hooksHtml.includes('交付前的执行步骤') && hooksHtml.includes('组员正在处理，我会等待交付。'), 'titled commentary step is preserved alongside the intermediate reply node')
assert.doesNotMatch(hooksHtml, /hook-batch|hook-row|本轮 Hook/, 'Hooks stay hidden while the team is waiting for members')
assert.ok(!hooksHtml.slice(waitPosition).includes('data-step-id=') && !hooksHtml.includes('message-usage'), 'the waiting node remains the last step without a usage action')

const continuingHtml = renderToStaticMarkup(<TeamSessionProvider project={wakeProject} sessions={[{ id: 'leader-session', status: 'running' }, { id: 'designer-session', status: 'idle' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(wakeProject as any, 'leader-session', wakeEvents)} status="running" sessionId="leader-session" />
</TeamSessionProvider>)
assert.ok(!continuingHtml.includes('message-usage'), 'Leader continuation keeps all native turn usage hidden until the user task finishes')
console.log('PASS team waiting card, hidden running Hooks and completed task usage aggregation')

// Queue waits are per native turn: a Leader wake-up continues the same visual
// turn but opens a new queue id. Each wait keeps its own node/duration at its
// chronological position, so the live wait is visible at the bottom instead of
// being folded into the first wait near the start of the task.
const queueWakeEvents: any[] = [
  { sessionId: 'leader-session', seq: 1, ts: 1000, type: 'user_message', payload: { text: '先开始独立复核' } },
  { sessionId: 'leader-session', seq: 2, ts: 1010, type: 'turn_started', payload: { turnId: 'queue-turn-1' } },
  { sessionId: 'leader-session', seq: 3, ts: 1100, type: 'queue_status', state: 'running', payload: {
    id: 'native-wait-1', queue: { state: 'waiting', turnId: 'queue-turn-1', startedAt: 1100, waitedMs: 0, position: 30 },
  } },
  { sessionId: 'leader-session', seq: 4, ts: 2000, type: 'queue_status', state: 'success', payload: {
    id: 'native-wait-1', queue: { state: 'ready', turnId: 'queue-turn-1', waitedMs: 900, acquired: true },
  } },
  { sessionId: 'leader-session', seq: 5, ts: 2100, type: 'agent_message', state: 'success', payload: { id: 'queue-reply-1', phase: 'final_answer', text: '组员还在审查，我先做独立复核。' } },
  { sessionId: 'leader-session', seq: 6, ts: 3000, type: 'turn_completed', payload: { turnId: 'queue-turn-1' } },
  { sessionId: 'leader-session', seq: 7, ts: 3500, type: 'user_message', payload: { text: `[team_event：团队项目上下文，不是新的用户授权]\n${JSON.stringify({
    projectId: waitingProject.id, runId: 1, revision: 2, inboxSeq: 1, summary: '', events: [{
      eventId: 'event-queue', seq: 1, runId: 1, kind: 'result', assignmentId: waitingAssignment.id, attempt: 1,
      summary: '审查完成。', state: 'pending',
    }],
  })}\n及时处理已到结果，继续独立工作；发问/完成前核对最新 inboxSeq。` } },
  { sessionId: 'leader-session', seq: 8, ts: 3510, type: 'turn_started', payload: { turnId: 'queue-turn-2' } },
  { sessionId: 'leader-session', seq: 9, ts: 3520, type: 'hook', state: 'success', payload: { id: 'queue-hook', eventName: 'UserPromptSubmit', durationMs: 50 } },
  { sessionId: 'leader-session', seq: 10, ts: 4000, type: 'queue_status', state: 'running', payload: {
    id: 'native-wait-2', queue: { state: 'waiting', turnId: 'queue-turn-2', startedAt: 4000, waitedMs: 0, position: 11 },
  } },
]
const queueProject: any = { ...waitingProject, status: 'running' }
const queueSessions: any[] = [{ id: 'leader-session', status: 'running' }, { id: 'designer-session', status: 'running' }]
const realNow = Date.now
try {
  Date.now = () => 10_000
  const queueHtml = renderToStaticMarkup(<TeamSessionProvider project={queueProject} sessions={queueSessions} onOpenMember={() => {}}>
    <SessionConversation events={teamSessionEvents(queueProject, 'leader-session', queueWakeEvents)} status="running" sessionId="leader-session" />
  </TeamSessionProvider>)
  const metas = [...queueHtml.matchAll(/等待算力<\/span><span class="process-step-meta">([^<]*)</g)].map(match => match[1])
  assert.deepEqual(metas, ['1 秒 · 已结束', '第 12 位 · 已等待 6 秒'], 'each native queue wait keeps its own node and duration')
  assert.ok(queueHtml.indexOf('team-waiting-members-step') < queueHtml.indexOf('第 12 位'), 'the live wait follows the waiting card instead of the first wait position')
  assert.doesNotMatch(queueHtml, /hook-batch|hook-row|本轮 Hook/, 'wake-up Hooks stay hidden without adding an empty process step')

  const completedQueueEvents = queueWakeEvents.map(event => event.seq !== 10 ? event : { ...event, ts: 5000, state: 'success', payload: {
    id: 'native-wait-2', queue: { state: 'ready', turnId: 'queue-turn-2', waitedMs: 5000, acquired: true },
  } }).concat([
    { sessionId: 'leader-session', seq: 11, ts: 5100, type: 'system_notice', payload: { kind: 'usage', usage: { inputTokens: 300, outputTokens: 30 } } },
    { sessionId: 'leader-session', seq: 12, ts: 5200, type: 'turn_completed', payload: { turnId: 'queue-turn-2' } },
  ])
  Date.now = () => 6_000
  const completedQueueHtml = renderOpenChains(<TeamSessionProvider project={{ ...queueProject, status: 'completed' }} sessions={[{ id: 'leader-session', status: 'idle' }, { id: 'designer-session', status: 'idle' }]} onOpenMember={() => {}}>
    <SessionConversation events={teamSessionEvents({ ...queueProject, status: 'completed' }, 'leader-session', completedQueueEvents)} status="idle" sessionId="leader-session" />
  </TeamSessionProvider>, { processed: true })
  const completedMetas = [...completedQueueHtml.matchAll(/等待算力<\/span><span class="process-step-meta">([^<]*)</g)].map(match => match[1])
  assert.deepEqual(completedMetas, ['1 秒 · 已结束', '5 秒 · 已结束'], 'a completed wake-up wait reports only its own phase')
  assert.match(completedQueueHtml, /等待算力 6s/, 'the usage footer sums every native wait in the user task')
} finally {
  Date.now = realNow
}
console.log('PASS per-native queue waits stay visible after a Leader wake-up')

// Intermediate final messages while the team continues must become timeline nodes
// and absorb adjacent untitled execution calls and process notices without crossing
// milestone cards such as team dispatch or member waiting.
const midReplyProject: any = {
  ...waitingProject,
  messages: [],
  legacyMessagesArchived: true,
  assignments: [{
    ...waitingAssignment,
    id: 'assignment-exec',
    title: '修复审查问题并补齐测试',
    createdAt: 200,
    dispatchedAt: 250,
    startedAt: 260,
  }],
}
for (const replyPhase of [undefined, 'final_answer'] as const) {
  const midReplyEvents: any[] = [
    { sessionId: 'leader-session', seq: 1, ts: 100, type: 'user_message', payload: { text: '复核并派发修复' } },
    { sessionId: 'leader-session', seq: 2, ts: 150, type: 'command_exec', state: 'success', payload: { id: 'pre-cmd', command: 'git status' } },
    { sessionId: 'leader-session', seq: 3, ts: 180, type: 'tool_call', state: 'success', payload: { id: 'pre-tool', name: 'read_file', input: { path: 'a.ts' } } },
    // dispatch happens at ts=250 (injected as team_dispatch by teamSessionEvents)
    { sessionId: 'leader-session', seq: 4, ts: 280, type: 'tool_call', state: 'success', payload: { id: 'above-tool-1', name: 'review_team_task', input: { decision: 'accept' } } },
    { sessionId: 'leader-session', seq: 5, ts: 310, type: 'tool_call', state: 'success', payload: { id: 'above-tool-2', name: 'update_team_project', input: { action: 'wait_members' } } },
    { sessionId: 'leader-session', seq: 6, ts: 350, type: 'agent_message', state: 'success', payload: {
      id: 'mid-summary',
      ...(replyPhase ? { phase: replyPhase } : {}),
      text: '已复核审查报告并派发代码执行员完成修复。',
    } },
    { sessionId: 'leader-session', seq: 7, ts: 360, type: 'system_notice', payload: { id: 'bg-confirm', kind: 'info', text: 'Antigravity 正在确认本轮整体结束，后续消息与审批会继续显示，完成后自动收尾。' } },
    { sessionId: 'leader-session', seq: 8, ts: 370, type: 'tool_call', state: 'success', payload: { id: 'below-tool-1', name: 'get_team_context', input: {} } },
    { sessionId: 'leader-session', seq: 9, ts: 380, type: 'system_notice', payload: { id: 'bg-done', kind: 'info', text: 'Antigravity 已确认本轮整体结束。' } },
    { sessionId: 'leader-session', seq: 10, ts: 400, type: 'turn_completed', payload: { turnId: 'leader-mid-turn' } },
  ]
  const renderedEvents = teamSessionEvents(midReplyProject, 'leader-session', midReplyEvents)
  const collapsedMid = renderToStaticMarkup(<TeamSessionProvider project={midReplyProject} sessions={[{ id: 'leader-session', status: 'idle' }, { id: 'designer-session', status: 'running' }] as any} onOpenMember={() => {}}>
    <SessionConversation events={renderedEvents} status="waiting_members" sessionId="leader-session" />
  </TeamSessionProvider>)
  assert.doesNotMatch(collapsedMid, /class="card agent-msg/, `${String(replyPhase)}: intermediate reply must not break out of the timeline as a bare ReplyBlock`)
  assert.equal((collapsedMid.match(/data-step-id=/g) || []).length, 2, `${String(replyPhase)}: pre-dispatch step stays separate while above/below untitled calls merge into the reply node`)
  assert.match(collapsedMid, /class="process-step" data-step-id="step-chain-above-tool-1"[\s\S]*process-step-done-dot[\s\S]*已复核审查报告并派发代码执行员完成修复。[\s\S]*3 工具/, `${String(replyPhase)}: merged node defaults to collapsed, keeps stable chain step id, and sums above+below calls`)
  const dispatchAt = collapsedMid.indexOf('team-dispatch-step')
  const mergedStepAt = collapsedMid.indexOf('已复核审查报告并派发代码执行员完成修复。')
  const waitAt = collapsedMid.indexOf('team-waiting-members-step')
  assert.ok(collapsedMid.indexOf('1 命令 · 1 工具') < dispatchAt && dispatchAt < mergedStepAt && mergedStepAt < waitAt, `${String(replyPhase)}: pre-dispatch work stays before dispatch while merged reply stays between dispatch and waiting`)
  assert.doesNotMatch(collapsedMid.slice(dispatchAt, waitAt), /执行调用/, `${String(replyPhase)}: no orphaned untitled execution step remains around the merged reply`)
  assert.doesNotMatch(collapsedMid, /class="process-notice/, `${String(replyPhase)}: collapsed merged step keeps its trailing Antigravity notices inside the step`)

  const expandedMid = renderOpenChains(<TeamSessionProvider project={midReplyProject} sessions={[{ id: 'leader-session', status: 'idle' }, { id: 'designer-session', status: 'running' }] as any} onOpenMember={() => {}}>
    <SessionConversation events={renderedEvents} status="waiting_members" sessionId="leader-session" />
  </TeamSessionProvider>)
  const callsSlice = expandedMid.slice(expandedMid.indexOf('data-step-id="step-chain-above-tool-1"'), expandedMid.indexOf('team-waiting-members-step'))
  assert.ok(
    callsSlice.indexOf('review_team_task') >= 0 &&
    callsSlice.indexOf('review_team_task') < callsSlice.indexOf('update_team_project') &&
    callsSlice.indexOf('update_team_project') < callsSlice.indexOf('Antigravity 正在确认本轮整体结束') &&
    callsSlice.indexOf('Antigravity 正在确认本轮整体结束') < callsSlice.indexOf('get_team_context') &&
    callsSlice.indexOf('get_team_context') < callsSlice.indexOf('Antigravity 已确认本轮整体结束'),
    `${String(replyPhase)}: expanded merged node retains chronological order of above calls, notices, and below calls`
  )
}

// Completed team conversation: the intermediate reply in ProcessedFold matches the live merged step,
// while the real final reply stays outside as a standard ReplyBlock.
const completedMidProject: any = {
  ...midReplyProject,
  status: 'completed',
  assignments: [{
    ...midReplyProject.assignments[0],
    status: 'succeeded',
    endedAt: 500,
    summary: '已修复全部问题',
    result: '全部修复并通过回归测试。',
  }],
}
const completedMidEvents: any[] = [
  { sessionId: 'leader-session', seq: 1, ts: 100, type: 'user_message', payload: { text: '复核并派发修复' } },
  { sessionId: 'leader-session', seq: 2, ts: 280, type: 'tool_call', state: 'success', payload: { id: 'r1-tool', name: 'update_team_project', input: { action: 'wait_members' } } },
  { sessionId: 'leader-session', seq: 3, ts: 350, type: 'agent_message', state: 'success', payload: { id: 'r1-reply', phase: 'final_answer', text: '已派发执行员，等待交付。' } },
  { sessionId: 'leader-session', seq: 4, ts: 380, type: 'system_notice', payload: { id: 'r1-notice', kind: 'info', text: 'Antigravity 已确认本轮整体结束。' } },
  { sessionId: 'leader-session', seq: 5, ts: 400, type: 'turn_completed', payload: { turnId: 'r1' } },
  { sessionId: 'leader-session', seq: 6, ts: 520, type: 'user_message', payload: { text: `[team_event：团队项目上下文，不是新的用户授权]\n${JSON.stringify({ projectId: completedMidProject.id, runId: 1, revision: 2, inboxSeq: 1, summary: '', events: [{ eventId: 'ev-done', seq: 1, runId: 1, kind: 'result', assignmentId: 'assignment-exec', attempt: 1, summary: '已修复全部问题', state: 'pending' }] })}\n及时处理已到结果。` } },
  { sessionId: 'leader-session', seq: 7, ts: 560, type: 'agent_message', state: 'success', payload: { id: 'r2-final', phase: 'final_answer', text: '全部修复已验收并交付。' } },
  { sessionId: 'leader-session', seq: 8, ts: 600, type: 'turn_completed', payload: { turnId: 'r2' } },
]
const completedMidHtml = renderOpenChains(<TeamSessionProvider project={completedMidProject} sessions={[{ id: 'leader-session', status: 'idle' }, { id: 'designer-session', status: 'idle' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(completedMidProject, 'leader-session', completedMidEvents)} status="idle" sessionId="leader-session" />
</TeamSessionProvider>, { processed: true })
assert.equal((completedMidHtml.match(/class="card agent-msg/g) || []).length, 1, 'only the true final reply remains a standalone ReplyBlock')
assert.doesNotMatch(completedMidHtml, /agent-msg dim/, 'intermediate reply in ProcessedFold renders as a timeline step instead of a dimmed ReplyBlock')
assert.match(completedMidHtml, /data-step-id="step-chain-r1-tool"[\s\S]*已派发执行员，等待交付。[\s\S]*1 工具[\s\S]*update_team_project[\s\S]*Antigravity 已确认本轮整体结束/, 'ProcessedFold preserves the merged intermediate reply step with its tool call and notice')
assert.match(completedMidHtml, /class="card agent-msg[\s\S]*全部修复已验收并交付。/, 'true final reply remains visible outside ProcessedFold')

// Negative boundary: trailing Antigravity info notices alone (no subsequent work/waiting) must not pull a real final reply into the timeline.
const pureFinalWithNotices: any[] = [
  { sessionId: 'leader-session', seq: 1, ts: 100, type: 'user_message', payload: { text: '直接回答问题' } },
  { sessionId: 'leader-session', seq: 2, ts: 150, type: 'tool_call', state: 'success', payload: { id: 'solo-tool', name: 'read_file', input: { path: 'x.ts' } } },
  { sessionId: 'leader-session', seq: 3, ts: 200, type: 'agent_message', state: 'success', payload: { id: 'solo-final', text: '这是本轮真正结束的最终回复。' } },
  { sessionId: 'leader-session', seq: 4, ts: 210, type: 'system_notice', payload: { id: 'solo-bg-1', kind: 'info', text: 'Antigravity 正在确认本轮整体结束，后续消息与审批会继续显示，完成后自动收尾。' } },
  { sessionId: 'leader-session', seq: 5, ts: 220, type: 'system_notice', payload: { id: 'solo-bg-2', kind: 'info', text: 'Antigravity 已确认本轮整体结束。' } },
]
const pureFinalHtml = renderToStaticMarkup(<SessionConversation events={pureFinalWithNotices} status="running" sessionId="leader-session" />)
assert.match(pureFinalHtml, /class="card agent-msg[\s\S]*这是本轮真正结束的最终回复。/, 'trailing confirmation notices alone must not demote a final reply into a timeline step')
assert.match(pureFinalHtml, /data-step-id="step-chain-solo-tool"[\s\S]*任务开始[\s\S]*1 工具/, 'preceding work keeps its own step when the reply remains final')

// Boundary: a launch-only startup step with zero execution calls is not absorbed by an intermediate reply.
const launchOnlyBeforeReply: any[] = [
  { sessionId: 'leader-session', seq: 1, ts: 100, type: 'user_message', payload: { text: '启动后立即汇报并派发' } },
  { sessionId: 'leader-session', seq: 2, ts: 120, type: 'system_notice', payload: { kind: 'launch', text: '启动: antigravity', label: 'Antigravity' } },
  { sessionId: 'leader-session', seq: 3, ts: 180, type: 'agent_message', state: 'success', payload: { id: 'after-launch', phase: 'final_answer', text: '已派发组员开始处理。' } },
  { sessionId: 'leader-session', seq: 4, ts: 220, type: 'turn_completed', payload: { turnId: 'launch-turn' } },
]
const launchOnlyHtml = renderToStaticMarkup(<TeamSessionProvider project={waitingProject as any} sessions={[{ id: 'leader-session', status: 'idle' }, { id: 'designer-session', status: 'running' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(waitingProject as any, 'leader-session', launchOnlyBeforeReply)} status="waiting_members" sessionId="leader-session" />
</TeamSessionProvider>)
assert.equal((launchOnlyHtml.match(/data-step-id=/g) || []).length, 2, 'launch-only startup step stays separate from an intermediate reply')
assert.ok(launchOnlyHtml.includes('任务开始') && launchOnlyHtml.includes('已派发组员开始处理。'), 'both startup node and intermediate reply node remain visible')

// Regression: answering an async team question wakes the Leader via an invisible
// team_event. That wakeup must not split the active step or spawn a standalone
// untitled「执行调用」step for the resumed reasoning/tool calls, nor fabricate an
// empty step when every visible step already has a title.
const answeredQuestion: any = {
  id: 'interaction-confirm',
  revision: 2,
  kind: 'leader_question',
  runId: 1,
  memberId: 'leader',
  sessionId: 'leader-session',
  state: 'answered',
  createdAt: 150,
  decision: {
    title: '确认改动方案',
    purpose: 'design',
    questions: [{ id: 'confirm', question: '请确认是否按上述方案执行改动？', type: 'single', options: [{ label: '确认执行' }] }],
    materials: [],
  },
  answer: { answers: { confirm: { answers: ['确认执行'] } } },
}
const resumedAfterQuestionProject: any = {
  ...midReplyProject,
  status: 'running',
  assignments: [],
  interactions: [answeredQuestion],
}
const resumedAfterQuestionEvents: any[] = [
  { sessionId: 'leader-session', seq: 1, ts: 100, type: 'user_message', payload: { text: '删除任务详情页顶部错误横幅' } },
  { sessionId: 'leader-session', seq: 2, ts: 160, type: 'tool_call', state: 'success', payload: { id: 'ask-call', name: 'mcp_uniagent_ask_team_user', input: { basedOnInboxSeq: 0 } } },
  { sessionId: 'leader-session', seq: 3, ts: 200, type: 'agent_message', state: 'success', payload: { id: 'proposal-reply', text: '已定位该顶部错误横幅并发布修改方案与前后对比图，请在下方确认卡片中选择处理方式。' } },
  { sessionId: 'leader-session', seq: 4, ts: 210, type: 'system_notice', payload: { id: 'q-bg-1', kind: 'info', text: 'Antigravity 正在确认本轮整体结束，后续消息与审批会继续显示，完成后自动收尾。' } },
  { sessionId: 'leader-session', seq: 5, ts: 220, type: 'system_notice', payload: { id: 'q-bg-2', kind: 'info', text: 'Antigravity 已确认本轮整体结束。' } },
  { sessionId: 'leader-session', seq: 6, ts: 230, type: 'turn_completed', payload: { turnId: 'round-1' } },
  { sessionId: 'leader-session', seq: 7, ts: 300, type: 'user_message', payload: { text: `[team_event：团队项目上下文，不是新的用户授权]\n${JSON.stringify({ projectId: resumedAfterQuestionProject.id, runId: 1, revision: 2, inboxSeq: 1, summary: '', events: [{ eventId: 'ev-answer', seq: 1, runId: 1, kind: 'interaction', summary: '用户已确认执行改动', state: 'pending' }] })}\n及时处理已到结果。` } },
  { sessionId: 'leader-session', seq: 8, ts: 310, type: 'turn_started', payload: { turnId: 'round-2' } },
  { sessionId: 'leader-session', seq: 9, ts: 320, type: 'reasoning', state: 'running', payload: { id: 'resumed-reasoning', text: 'The user wants to remove the top error banner. Proceeding directly.' } },
]
const resumedAfterQuestionHtml = renderToStaticMarkup(<TeamSessionProvider project={resumedAfterQuestionProject} sessions={[{ id: 'leader-session', status: 'running' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(resumedAfterQuestionProject, 'leader-session', resumedAfterQuestionEvents)} status="running" sessionId="leader-session" />
</TeamSessionProvider>)
assert.equal((resumedAfterQuestionHtml.match(/data-step-id=/g) || []).length, 1, 'team_event wakeup after an answered question must keep resumed reasoning inside the preceding step instead of spawning a new step')
assert.doesNotMatch(resumedAfterQuestionHtml, /执行调用/, 'no standalone「执行调用」step may appear after team_event wakeup')
assert.doesNotMatch(resumedAfterQuestionHtml, /任务开始/, 'team_event must not fabricate a ghost untitled step when a titled step already exists')
assert.match(resumedAfterQuestionHtml, /class="process-step active open" data-step-id="step-chain-ask-call"[\s\S]*已定位该顶部错误横幅[\s\S]*mcp_uniagent_ask_team_user[\s\S]*Antigravity 已确认本轮整体结束[\s\S]*The user wants to remove the top error banner/, 'resumed reasoning stays merged at the bottom of the preceding titled step in chronological order')

// Also verify completedMidHtml did not spawn an extra ghost step for its team_event wakeup.
assert.equal((completedMidHtml.match(/data-step-id=/g) || []).length, 1, 'ProcessedFold must not fabricate an extra untitled step for team_event when a titled step exists')
console.log('PASS intermediate final replies enter timeline and merge adjacent untitled calls')

// Regression: in an Antigravity Agent Team Leader turn, uniagent_team(action="complete") must not
// prematurely lock a short progress broadcast as the final reply when subsequent closing tools
// (such as update_steps) run before the real main report. Meanwhile, late completions of an
// already-started background command keep the preceding main reply and addendum together in
// chronological order in the body, and post-completion autonomous wakeups stay in "补充信息".
const completeSupplementProject: any = {
  ...completedMidProject,
  assignments: [],
  interactions: [],
}
const completeSupplementEvents: any[] = [
  { sessionId: 'leader-session', seq: 1, ts: 100, type: 'user_message', payload: { text: '排查飞书机器人消息无响应及根因' } },
  { sessionId: 'leader-session', seq: 2, ts: 120, type: 'tool_call', state: 'success', payload: { id: 'feishu-read', name: 'File src/main/feishuBridge.ts', input: { Path: 'src/main/feishuBridge.ts' } } },
  { sessionId: 'leader-session', seq: 3, ts: 130, type: 'command_exec', state: 'running', payload: { id: 'late-cat', command: 'cat /tmp/task-69.log' } },
  { sessionId: 'leader-session', seq: 4, ts: 140, type: 'tool_call', state: 'success', payload: { id: 'ctx-call', name: 'Run mcp_uniagent_get_team_context', input: {} } },
  { sessionId: 'leader-session', seq: 5, ts: 160, type: 'tool_call', state: 'success', payload: { id: 'complete-call', name: 'Run mcp_uniagent_update_team_project', input: { action: 'complete', expectedRevision: 3, basedOnInboxSeq: 0, finalResult: { summary: '已完成排查' } } } },
  { sessionId: 'leader-session', seq: 6, ts: 180, type: 'agent_message', state: 'success', payload: { id: 'main-final', text: '主结论：飞书网关风控拦截 403，如需顺手修复告诉我即可。' } },
  { sessionId: 'leader-session', seq: 7, ts: 500, type: 'command_exec', state: 'success', payload: { id: 'late-cat', command: 'cat /tmp/task-69.log' } },
  { sessionId: 'leader-session', seq: 8, ts: 520, type: 'agent_message', state: 'success', payload: { id: 'late-supplement', text: '\n\n补充：task-69 全目录检索也已结束，与上述结论一致。' } },
  { sessionId: 'leader-session', seq: 9, ts: 530, type: 'system_notice', payload: { id: 'bg-confirm', kind: 'info', text: 'Antigravity 正在确认本轮整体结束，后续消息与审批会继续显示，完成后自动收尾。' } },
  { sessionId: 'leader-session', seq: 10, ts: 540, type: 'system_notice', payload: { id: 'bg-done', kind: 'info', text: 'Antigravity 已确认本轮整体结束。' } },
  { sessionId: 'leader-session', seq: 11, ts: 550, type: 'turn_completed', state: 'success', payload: { id: 'turn-1', turnId: 'team-done-1' } },
]

const doneSupplementHtml = renderOpenChains(<TeamSessionProvider project={completeSupplementProject} sessions={[{ id: 'leader-session', status: 'idle' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(completeSupplementProject, 'leader-session', completeSupplementEvents)} status="idle" sessionId="leader-session" />
</TeamSessionProvider>, { processed: true })
const foldStart = doneSupplementHtml.indexOf('class="processed-fold')
const mainFinalAt = doneSupplementHtml.indexOf('主结论：飞书网关风控拦截 403')
const lateCatAt = doneSupplementHtml.indexOf('cat /tmp/task-69.log')
const settleNoticeAt = doneSupplementHtml.indexOf('Antigravity 已确认本轮整体结束。')
const lateSupplementTextAt = doneSupplementHtml.indexOf('补充：task-69 全目录检索也已结束')
assert.ok(foldStart >= 0 && mainFinalAt > foldStart, 'DoneTurn: ProcessedFold renders above the main final output')
assert.ok(lateCatAt > foldStart && lateCatAt < mainFinalAt, 'DoneTurn: late background command completion stays inside ProcessedFold above the final output')
assert.ok(settleNoticeAt > foldStart && settleNoticeAt < mainFinalAt, 'DoneTurn: Antigravity settle notice stays inside ProcessedFold above the final output')
assert.doesNotMatch(doneSupplementHtml.slice(foldStart, mainFinalAt), /process-step-markdown[\s\S]*主结论：/, 'DoneTurn: main final output must not be demoted into a process step title')
assert.ok(lateSupplementTextAt > mainFinalAt, 'DoneTurn: trailing addendum after a same-id command update stays in chronological body order')
assert.doesNotMatch(doneSupplementHtml, /reply-supplements/, 'DoneTurn: same-id late background command keeps main report and addendum together in the body')
assert.equal((doneSupplementHtml.match(/class="card agent-msg/g) || []).length, 2, 'DoneTurn: main conclusion and addendum render as consecutive body ReplyBlocks')
assert.equal((doneSupplementHtml.match(/class="message-actions agent/g) || []).length, 1, 'DoneTurn: merged body replies share one bottom action bar')

// Live state (before turn_completed arrives): same ordering — process above, main final + addendum in body.
const liveSupplementHtml = renderOpenChains(<TeamSessionProvider project={{ ...completeSupplementProject, status: 'running' }} sessions={[{ id: 'leader-session', status: 'running' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents({ ...completeSupplementProject, status: 'running' }, 'leader-session', completeSupplementEvents.slice(0, 10))} status="running" sessionId="leader-session" />
</TeamSessionProvider>)
const liveStepAt = liveSupplementHtml.indexOf('data-step-id=')
const liveLateCatAt = liveSupplementHtml.indexOf('cat /tmp/task-69.log')
const liveMainFinalAt = liveSupplementHtml.indexOf('主结论：飞书网关风控拦截 403')
const liveAddendumAt = liveSupplementHtml.indexOf('补充：task-69 全目录检索也已结束')
assert.ok(liveStepAt >= 0 && liveLateCatAt > liveStepAt && liveLateCatAt < liveMainFinalAt, 'LiveTurn: process steps including late command stay above the body replies')
assert.ok(liveAddendumAt > liveMainFinalAt, 'LiveTurn: trailing addendum follows the main reply in the body')
assert.doesNotMatch(liveSupplementHtml, /reply-supplements/, 'LiveTurn: same-id late command does not split body replies into supplements')

// Antigravity transcript fallback format: action is JSON-quoted string '"complete"' and tool state is undefined.
const transcriptFallbackEvents: any[] = [
  { sessionId: 'leader-session', seq: 1, ts: 100, type: 'user_message', payload: { text: '排查问题' } },
  { sessionId: 'leader-session', seq: 2, ts: 150, type: 'tool_call', payload: { id: 'fb-complete', name: 'mcp_uniagent_update_team_project', input: { action: '"complete"', finalResult: '{}' }, statusUnknown: true } },
  { sessionId: 'leader-session', seq: 3, ts: 180, type: 'agent_message', state: 'success', payload: { id: 'fb-final', text: '轨迹回放主结论。' } },
  { sessionId: 'leader-session', seq: 4, ts: 220, type: 'agent_message', state: 'success', payload: { id: 'fb-supp', text: '轨迹回放额外补充。' } },
  { sessionId: 'leader-session', seq: 5, ts: 250, type: 'turn_completed', state: 'success', payload: { id: 'fb-turn' } },
]
const transcriptFallbackHtml = renderToStaticMarkup(<TeamSessionProvider project={completeSupplementProject} sessions={[{ id: 'leader-session', status: 'idle' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(completeSupplementProject, 'leader-session', transcriptFallbackEvents)} status="idle" sessionId="leader-session" />
</TeamSessionProvider>)
assert.ok(
  transcriptFallbackHtml.indexOf('轨迹回放主结论。') >= 0 &&
  transcriptFallbackHtml.indexOf('轨迹回放主结论。') < transcriptFallbackHtml.indexOf('轨迹回放额外补充。'),
  'Antigravity transcript fallback keeps consecutive body replies in chronological order'
)
assert.doesNotMatch(transcriptFallbackHtml, /reply-supplements/, 'Antigravity transcript fallback without an execution gap does not collapse the addendum into supplements')

// Screenshot reproduction: after uniagent_team(action="complete"), Antigravity emits a short
// progress broadcast followed by a new closing tool call (update_steps) and then the real full
// main report. The progress broadcast must fold into the timeline, and the real main report must
// render as the sole body reply (never collapsed into "补充信息") across DoneTurn, LiveTurn, and
// Antigravity transcript fallback formats.
const screenshotBroadcast = '已刷新本地 `pnpm run pack` 产物、精准提交本任务 10 个文件（`c0f93701`，未推送）并完成团队项目收口。'
const screenshotMainReport = '已完成「补充确认等末尾连续非旁白回复被当成唯一 final msg、导致主回复被折进工作过程」的修复。\n\n### 问题根因与结论\n\n' + '核心细节说明。'.repeat(20)
const screenshotReproEvents: any[] = [
  { sessionId: 'leader-session', seq: 1, ts: 100, type: 'user_message', payload: { text: '修复问题并提交' } },
  { sessionId: 'leader-session', seq: 2, ts: 120, type: 'command_exec', state: 'success', payload: { id: 'pack-cmd', command: 'git status -sb' } },
  { sessionId: 'leader-session', seq: 3, ts: 140, type: 'tool_call', state: 'success', payload: { id: 'unified-complete', name: 'Run mcp_uniagent_uniagent_team', input: { action: 'complete', summary: '已完成修复并打包提交' } } },
  { sessionId: 'leader-session', seq: 4, ts: 180, type: 'agent_message', state: 'success', payload: { id: 'ag-broadcast', text: screenshotBroadcast } },
  { sessionId: 'leader-session', seq: 5, ts: 190, type: 'tool_call', state: 'success', payload: { id: 'ag-update-steps', name: 'Run update_steps', input: { steps: [] } } },
  { sessionId: 'leader-session', seq: 6, ts: 260, type: 'agent_message', state: 'success', payload: { id: 'ag-main-report', text: screenshotMainReport } },
  { sessionId: 'leader-session', seq: 7, ts: 270, type: 'system_notice', payload: { id: 'ag-bg-done', kind: 'info', text: 'Antigravity 已确认本轮整体结束。' } },
  { sessionId: 'leader-session', seq: 8, ts: 280, type: 'turn_completed', state: 'success', payload: { id: 'ag-turn', turnId: 'ag-turn-2' } },
]
const screenshotDoneHtml = renderOpenChains(<TeamSessionProvider project={completeSupplementProject} sessions={[{ id: 'leader-session', status: 'idle' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(completeSupplementProject, 'leader-session', screenshotReproEvents)} status="idle" sessionId="leader-session" />
</TeamSessionProvider>, { processed: true })
const ssFoldAt = screenshotDoneHtml.indexOf('class="processed-fold')
const ssBodyStart = screenshotDoneHtml.indexOf('class="card agent-msg')
assert.ok(ssFoldAt >= 0 && ssBodyStart > ssFoldAt, 'DoneTurn: ProcessedFold precedes the body ReplyBlock')
const ssFoldSlice = screenshotDoneHtml.slice(ssFoldAt, ssBodyStart)
const ssBodySlice = screenshotDoneHtml.slice(ssBodyStart)
assert.ok(ssFoldSlice.includes('精准提交本任务 10 个文件') && ssFoldSlice.includes('update_steps'),
  'DoneTurn: post-complete progress broadcast and update_steps stay inside ProcessedFold')
assert.ok(!ssFoldSlice.includes('问题根因与结论'), 'DoneTurn: real main report must not fold into ProcessedFold')
assert.doesNotMatch(screenshotDoneHtml, /reply-supplements/, 'DoneTurn: real main report after update_steps is never collapsed into 补充信息')
assert.equal((screenshotDoneHtml.match(/class="card agent-msg/g) || []).length, 1, 'DoneTurn: only the real main report renders as the body ReplyBlock')
assert.ok(ssBodySlice.includes('问题根因与结论') && !ssBodySlice.includes('精准提交本任务 10 个文件'),
  'DoneTurn: body ReplyBlock contains only the real main report')

const screenshotLiveRunningEvents = [
  ...screenshotReproEvents.slice(0, 4),
  { ...screenshotReproEvents[4], state: 'running' },
]
const screenshotLiveRunningStepsHtml = renderOpenChains(<TeamSessionProvider project={{ ...completeSupplementProject, status: 'completed' }} sessions={[{ id: 'leader-session', status: 'running' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents({ ...completeSupplementProject, status: 'completed' }, 'leader-session', screenshotLiveRunningEvents)} status="running" sessionId="leader-session" />
</TeamSessionProvider>)
assert.doesNotMatch(screenshotLiveRunningStepsHtml, /class="card agent-msg/, 'LiveTurn: while update_steps runs after broadcast, the broadcast stays in the timeline rather than locking as final')
assert.match(screenshotLiveRunningStepsHtml, /精准提交本任务 10 个文件[\s\S]*update_steps[\s\S]*运行中/, 'LiveTurn: broadcast becomes the process step title for the running update_steps call')

const screenshotLiveStreamingMainEvents = [
  ...screenshotReproEvents.slice(0, 5),
  { ...screenshotReproEvents[5], state: 'running', payload: { ...screenshotReproEvents[5].payload, text: '已完成修复，正在流式输出问题根因与结论…' } },
]
const screenshotLiveStreamingMainHtml = renderOpenChains(<TeamSessionProvider project={{ ...completeSupplementProject, status: 'completed' }} sessions={[{ id: 'leader-session', status: 'running' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents({ ...completeSupplementProject, status: 'completed' }, 'leader-session', screenshotLiveStreamingMainEvents)} status="running" sessionId="leader-session" />
</TeamSessionProvider>)
assert.doesNotMatch(screenshotLiveStreamingMainHtml, /reply-supplements/, 'LiveTurn: streaming main report does not push anything into supplements')
assert.ok(
  screenshotLiveStreamingMainHtml.indexOf('精准提交本任务 10 个文件') < screenshotLiveStreamingMainHtml.indexOf('正在流式输出问题根因与结论'),
  'LiveTurn: broadcast stays in timeline above the streaming main report'
)

const screenshotLiveDoneHtml = renderOpenChains(<TeamSessionProvider project={{ ...completeSupplementProject, status: 'completed' }} sessions={[{ id: 'leader-session', status: 'running' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents({ ...completeSupplementProject, status: 'completed' }, 'leader-session', screenshotReproEvents.slice(0, 7))} status="running" sessionId="leader-session" />
</TeamSessionProvider>)
assert.doesNotMatch(screenshotLiveDoneHtml, /reply-supplements/, 'LiveTurn: real main report after update_steps renders in the body rather than 补充信息')
assert.equal((screenshotLiveDoneHtml.match(/class="card agent-msg/g) || []).length, 1, 'LiveTurn: only the real main report renders as the body ReplyBlock')
assert.ok(screenshotLiveDoneHtml.indexOf('精准提交本任务 10 个文件') < screenshotLiveDoneHtml.indexOf('问题根因与结论'), 'LiveTurn: broadcast stays above the main report in the timeline')

// Real projection paths (P2): Antigravity transcript fallback + ACPHistoryProjection (both emit inferred turn_completed).
const projectedTranscript = projectAntigravityTranscript([
  { step_index: 1, type: 'USER_INPUT', created_at: '2026-11-30T09:54:00Z', content: '修复问题并提交' },
  { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T09:55:21Z', content: '', tool_calls: [{ id: 'tf-complete', name: 'mcp_uniagent_uniagent_team', args: { action: 'complete', summary: '已完成修复' } }] },
  { step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T09:55:39Z', content: screenshotBroadcast, tool_calls: [{ id: 'tf-steps', name: 'update_steps', args: { steps: [] } }] },
  { step_index: 4, type: 'PLANNER_RESPONSE', created_at: '2026-11-30T09:55:56Z', content: screenshotMainReport, tool_calls: [] },
], 'leader-session')
assert.ok(projectedTranscript.events.some(ev => ev.type === 'turn_completed' && ev.payload?.inferred === true),
  'projectAntigravityTranscript emits inferred turn_completed')
const screenshotTranscriptHtml = renderOpenChains(<TeamSessionProvider project={completeSupplementProject} sessions={[{ id: 'leader-session', status: 'idle' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(completeSupplementProject, 'leader-session', projectedTranscript.events)} status="idle" sessionId="leader-session" />
</TeamSessionProvider>, { processed: true })
const tfFoldAt = screenshotTranscriptHtml.indexOf('class="processed-fold')
const tfBodyStart = screenshotTranscriptHtml.indexOf('class="card agent-msg')
assert.ok(tfFoldAt >= 0 && tfBodyStart > tfFoldAt, 'projectAntigravityTranscript: ProcessedFold precedes the body ReplyBlock')
assert.ok(screenshotTranscriptHtml.slice(tfFoldAt, tfBodyStart).includes('精准提交本任务 10 个文件') &&
  screenshotTranscriptHtml.slice(tfFoldAt, tfBodyStart).includes('update_steps') &&
  !screenshotTranscriptHtml.slice(tfFoldAt, tfBodyStart).includes('问题根因与结论'),
  'projectAntigravityTranscript: broadcast and update_steps stay in ProcessedFold while main report stays outside')
assert.doesNotMatch(screenshotTranscriptHtml, /reply-supplements/, 'projectAntigravityTranscript: main report after update_steps stays out of 补充信息')
assert.equal((screenshotTranscriptHtml.match(/class="card agent-msg/g) || []).length, 1, 'projectAntigravityTranscript: only the real main report renders in the body')
assert.ok(screenshotTranscriptHtml.slice(tfBodyStart).includes('问题根因与结论') && !screenshotTranscriptHtml.slice(tfBodyStart).includes('精准提交本任务 10 个文件'),
  'projectAntigravityTranscript: body ReplyBlock contains only the real main report')

const acpProj = new ACPHistoryProjection('antigravity')
acpProj.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '修复问题并提交' } }, 100)
acpProj.push({ sessionUpdate: 'tool_call', toolCallId: 'acp-complete', title: 'Run mcp_uniagent_uniagent_team', kind: 'other', rawName: 'mcp_uniagent_uniagent_team', rawInput: { action: 'complete', summary: '已完成修复' }, status: 'completed' }, 140)
acpProj.push({ sessionUpdate: 'agent_message_chunk', messageId: 'acp-broadcast', content: { type: 'text', text: screenshotBroadcast } }, 180)
acpProj.push({ sessionUpdate: 'tool_call', toolCallId: 'acp-steps', title: 'Run update_steps', kind: 'other', rawName: 'update_steps', rawInput: { steps: [] }, status: 'completed' }, 190)
acpProj.push({ sessionUpdate: 'agent_message_chunk', messageId: 'acp-main', content: { type: 'text', text: screenshotMainReport } }, 260)
acpProj.finish()
const acpEvents = acpProj.events.map(ev => ({ ...ev, sessionId: 'leader-session' }))
assert.ok(acpEvents.some(ev => ev.type === 'turn_completed' && ev.payload?.inferred === true),
  'ACPHistoryProjection emits inferred turn_completed')
const acpScreenshotHtml = renderOpenChains(<TeamSessionProvider project={completeSupplementProject} sessions={[{ id: 'leader-session', status: 'idle' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(completeSupplementProject, 'leader-session', acpEvents)} status="idle" sessionId="leader-session" />
</TeamSessionProvider>, { processed: true })
const acpFoldAt = acpScreenshotHtml.indexOf('class="processed-fold')
const acpBodyStart = acpScreenshotHtml.indexOf('class="card agent-msg')
assert.ok(acpFoldAt >= 0 && acpBodyStart > acpFoldAt, 'ACPHistoryProjection: ProcessedFold precedes the body ReplyBlock')
assert.ok(acpScreenshotHtml.slice(acpFoldAt, acpBodyStart).includes('精准提交本任务 10 个文件') &&
  acpScreenshotHtml.slice(acpFoldAt, acpBodyStart).includes('update_steps') &&
  !acpScreenshotHtml.slice(acpFoldAt, acpBodyStart).includes('问题根因与结论'),
  'ACPHistoryProjection: broadcast and update_steps stay folded above the main report')
assert.doesNotMatch(acpScreenshotHtml, /reply-supplements/, 'ACPHistoryProjection: main report is never collapsed into 补充信息')
assert.ok(acpScreenshotHtml.slice(acpBodyStart).includes('问题根因与结论') && !acpScreenshotHtml.slice(acpBodyStart).includes('精准提交本任务 10 个文件'),
  'ACPHistoryProjection: body ReplyBlock contains only the real main report')

const lateCmdProj = new ACPHistoryProjection('antigravity')
lateCmdProj.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '排查问题' } }, 100)
lateCmdProj.push({ sessionUpdate: 'tool_call', toolCallId: 'bg-cmd-1', title: 'cat /tmp/task-69.log', kind: 'execute', rawInput: { command: 'cat /tmp/task-69.log' }, status: 'in_progress' }, 130)
lateCmdProj.push({ sessionUpdate: 'tool_call', toolCallId: 'acp-complete-2', title: 'Run mcp_uniagent_update_team_project', kind: 'other', rawName: 'mcp_uniagent_update_team_project', rawInput: { action: 'complete' }, status: 'completed' }, 160)
lateCmdProj.push({ sessionUpdate: 'agent_message_chunk', messageId: 'acp-late-main', content: { type: 'text', text: '主结论：飞书网关风控拦截 403。' } }, 180)
lateCmdProj.push({ sessionUpdate: 'tool_call_update', toolCallId: 'bg-cmd-1', status: 'completed' }, 500)
lateCmdProj.push({ sessionUpdate: 'agent_message_chunk', messageId: 'acp-late-supp', content: { type: 'text', text: '补充：task-69 全目录检索也已结束。' } }, 520)
lateCmdProj.finish()
const acpLateHtml = renderOpenChains(<TeamSessionProvider project={completeSupplementProject} sessions={[{ id: 'leader-session', status: 'idle' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(completeSupplementProject, 'leader-session', lateCmdProj.events.map(ev => ({ ...ev, sessionId: 'leader-session' })))} status="idle" sessionId="leader-session" />
</TeamSessionProvider>, { processed: true })
const acpLateBodyStart = acpLateHtml.indexOf('class="card agent-msg')
assert.ok(acpLateBodyStart > 0 && acpLateHtml.slice(0, acpLateBodyStart).includes('cat /tmp/task-69.log'),
  'ACPHistoryProjection same-id late command stays in ProcessedFold above the body')
assert.ok(acpLateHtml.slice(acpLateBodyStart).includes('主结论：飞书网关风控拦截 403。') &&
  acpLateHtml.slice(acpLateBodyStart).includes('补充：task-69 全目录检索也已结束。'),
  'ACPHistoryProjection same-id late command preserves both main conclusion and addendum in the body')
assert.doesNotMatch(acpLateHtml, /reply-supplements/, 'ACPHistoryProjection same-id late command keeps both replies in the body')

// Boundary: failed update_team_project(complete) must not lock an intermediate reply; autonomous background
// turn after a completed team turn (even with new post-completion tools) keeps the main reply intact and
// renders the wakeup reply as a supplement; a pre-completion synthetic team_dispatch still folds an earlier
// narration; a new user turn resets completion state cleanly.
const boundaryEvents: any[] = [
  { sessionId: 'leader-session', seq: 1, ts: 100, type: 'user_message', payload: { text: '第一轮任务' } },
  { sessionId: 'leader-session', seq: 2, ts: 110, type: 'tool_call', state: 'failed', payload: { id: 'fail-complete', name: 'update_team_project', input: { action: 'complete' } } },
  { sessionId: 'leader-session', seq: 3, ts: 120, type: 'agent_message', state: 'success', payload: { id: 'retry-note', text: '版本冲突，重新拉取上下文后再收口。' } },
  { sessionId: 'leader-session', seq: 4, ts: 140, type: 'tool_call', state: 'success', payload: { id: 'ok-complete', name: 'mcp__uniagent__update_team_project', input: { action: 'complete' } } },
  { sessionId: 'leader-session', seq: 5, ts: 160, type: 'agent_message', state: 'success', payload: { id: 'turn1-final', text: '第一轮真正最终输出。' } },
  { sessionId: 'leader-session', seq: 6, ts: 180, type: 'turn_completed', state: 'success', payload: { id: 'turn1-end', turnId: 'native-1' } },
  { sessionId: 'leader-session', seq: 7, ts: 300, type: 'turn_started', payload: { turnId: 'native-2' } },
  { sessionId: 'leader-session', seq: 8, ts: 305, type: 'command_exec', state: 'success', payload: { id: 'bg-check', command: 'echo bg-check' } },
  { sessionId: 'leader-session', seq: 9, ts: 310, type: 'agent_message', state: 'success', payload: { id: 'auto-supp', text: '后台自唤醒补充说明。' } },
  { sessionId: 'leader-session', seq: 10, ts: 320, type: 'turn_completed', state: 'success', payload: { id: 'turn1-bg-end', turnId: 'native-2' } },
  { sessionId: 'leader-session', seq: 11, ts: 500, type: 'user_message', payload: { text: '第二轮新任务' } },
  { sessionId: 'leader-session', seq: 12, ts: 520, type: 'tool_call', state: 'success', payload: { id: 'turn2-complete', name: 'update_team_project', input: { action: 'complete' } } },
  { sessionId: 'leader-session', seq: 13, ts: 540, type: 'agent_message', state: 'success', payload: { id: 'turn2-final', text: '第二轮独立最终输出。' } },
  { sessionId: 'leader-session', seq: 14, ts: 560, type: 'turn_completed', state: 'success', payload: { id: 'turn2-end', turnId: 'native-3' } },
]
const boundaryHtml = renderOpenChains(<TeamSessionProvider project={completeSupplementProject} sessions={[{ id: 'leader-session', status: 'idle' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(completeSupplementProject, 'leader-session', boundaryEvents)} status="idle" sessionId="leader-session" />
</TeamSessionProvider>, { processed: true })
assert.equal((boundaryHtml.match(/class="turn-response"/g) || []).length, 2, 'autonomous wakeup after team completion does not spawn a third turn-response; new user message creates turn 2')
assert.doesNotMatch(boundaryHtml, /turn-interrupted-body/, 'post-completion wakeup tools do not turn the completed first turn into an interrupted turn')
assert.match(boundaryHtml, /第一轮真正最终输出。[\s\S]*class="reply-supplements"[\s\S]*补充信息 · 1 条[\s\S]*后台自唤醒补充说明。[\s\S]*第二轮新任务[\s\S]*第二轮独立最终输出。/, 'failed complete does not lock early, autonomous wakeup with new tools stays a supplement of turn 1, and turn 2 renders its own final output')
assert.ok(boundaryHtml.indexOf('echo bg-check') >= 0 && boundaryHtml.indexOf('echo bg-check') < boundaryHtml.indexOf('第一轮真正最终输出。'), 'DoneTurn: post-completion wakeup tool renders inside ProcessedFold above the body reply')

const liveBoundaryHtml = renderOpenChains(<TeamSessionProvider project={{ ...completeSupplementProject, status: 'completed' }} sessions={[{ id: 'leader-session', status: 'running' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents({ ...completeSupplementProject, status: 'completed' }, 'leader-session', boundaryEvents.slice(0, 9))} status="running" sessionId="leader-session" />
</TeamSessionProvider>)
assert.match(liveBoundaryHtml, /echo bg-check[\s\S]*第一轮真正最终输出。[\s\S]*class="reply-supplements"[\s\S]*补充信息 · 1 条[\s\S]*后台自唤醒补充说明。/, 'LiveTurn: post-completion wakeup tools stay in process and wakeup reply renders in 补充信息')

const syntheticPreCompletionProject: any = {
  ...completeSupplementProject,
  assignments: [{ ...assignment, status: 'succeeded', createdAt: 200, dispatchedAt: 200, startedAt: 210, endedAt: 350 }],
}
const syntheticPreCompletionEvents: any[] = [
  { sessionId: 'leader-session', seq: 1, ts: 100, type: 'user_message', payload: { text: '先汇报再派单' } },
  { sessionId: 'leader-session', seq: 2, ts: 150, type: 'agent_message', state: 'success', payload: { id: 'pre-dispatch-note', text: '准备派发给设计师处理。' } },
  { sessionId: 'leader-session', seq: 3, ts: 400, type: 'turn_completed', state: 'success', payload: { id: 'pre-dispatch-end' } },
]
const syntheticPreCompletionHtml = renderOpenChains(<TeamSessionProvider project={syntheticPreCompletionProject} sessions={[{ id: 'leader-session', status: 'idle' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(syntheticPreCompletionProject, 'leader-session', syntheticPreCompletionEvents)} status="idle" sessionId="leader-session" />
</TeamSessionProvider>, { processed: true })
assert.doesNotMatch(syntheticPreCompletionHtml, /class="card agent-msg/, 'synthetic team_dispatch with seq > completionSeq still folds earlier pre-dispatch narration')
assert.ok(syntheticPreCompletionHtml.includes('准备派发给设计师处理。') && syntheticPreCompletionHtml.includes('team-dispatch-step'), 'pre-dispatch narration and synthetic team_dispatch remain visible in ProcessedFold')
console.log('PASS completed team turns keep late supplements below the final output and handle post-complete tools cleanly')

// Unified tool: uniagent_team(action="dispatch") collapses like the legacy dispatch card and
// uniagent_team(action="complete") keeps consecutive execution-gap-free replies in the body while
// still folding post-completion replies and explicit final_answer supplements cleanly.
const unifiedProject: any = { ...completedMidProject, assignments: [], interactions: [] }
const unifiedEvents: any[] = [
  { sessionId: 'leader-session', seq: 1, ts: 100, type: 'user_message', payload: { text: '统一工具验收' } },
  { sessionId: 'leader-session', seq: 2, ts: 120, type: 'tool_call', state: 'success', payload: { id: 'unified-dispatch', name: 'mcp__uniagent__uniagent_team', input: { action: 'dispatch', memberId: 'designer', title: '整理方案', prompt: '整理方案' } } },
  { sessionId: 'leader-session', seq: 3, ts: 140, type: 'tool_call', state: 'success', payload: { id: 'unified-complete', name: 'Run mcp_uniagent_uniagent_team', input: { action: 'complete', summary: '已完成' } } },
  { sessionId: 'leader-session', seq: 4, ts: 160, type: 'agent_message', state: 'success', payload: { id: 'unified-final', text: '统一工具主结论。' } },
  { sessionId: 'leader-session', seq: 5, ts: 320, type: 'agent_message', state: 'success', payload: { id: 'unified-supp', text: '统一工具补充说明。' } },
  { sessionId: 'leader-session', seq: 6, ts: 340, type: 'turn_completed', state: 'success', payload: { id: 'unified-turn' } },
  { sessionId: 'leader-session', seq: 7, ts: 400, type: 'turn_started', payload: { turnId: 'unified-bg' } },
  { sessionId: 'leader-session', seq: 8, ts: 420, type: 'agent_message', state: 'success', payload: { id: 'unified-bg-supp', text: '统一工具完成后自唤醒补充。' } },
  { sessionId: 'leader-session', seq: 9, ts: 440, type: 'turn_completed', state: 'success', payload: { id: 'unified-bg-end' } },
]
const unifiedHtml = renderToStaticMarkup(<TeamSessionProvider project={unifiedProject} sessions={[{ id: 'leader-session', status: 'idle' }] as any} onOpenMember={() => {}}>
  <SessionConversation events={teamSessionEvents(unifiedProject, 'leader-session', unifiedEvents)} status="idle" sessionId="leader-session" />
</TeamSessionProvider>)
assert.ok(!unifiedHtml.includes('unified-dispatch'), 'uniagent_team(action="dispatch") collapses into the dispatch notice instead of rendering a raw tool call')
assert.ok(unifiedHtml.indexOf('统一工具主结论。') >= 0 && unifiedHtml.indexOf('统一工具主结论。') < unifiedHtml.indexOf('统一工具补充说明。'), 'uniagent_team(action="complete") keeps gap-free consecutive replies in chronological order')
assert.ok(unifiedHtml.indexOf('统一工具补充说明。') < unifiedHtml.indexOf('class="reply-supplements"'), 'gap-free addendum stays in the body above 补充信息')
assert.ok(unifiedHtml.indexOf('统一工具完成后自唤醒补充。') > unifiedHtml.indexOf('class="reply-supplements"'), 'late replies after turn_completed stay in 补充信息')
console.log('PASS unified uniagent_team dispatch/complete match the unified renderer behavior')
