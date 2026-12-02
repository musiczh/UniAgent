import assert from 'node:assert/strict'
import { buildQuickReplyPrompt, parseQuickReplies } from '../src/shared/quickReplies'
import { QuickReplyService } from '../src/main/quickReplyService'
import type { Session, UAEvent } from '../src/shared/types'

const output = JSON.stringify({ replies: [{ label: '继续实施', text: '按已确认方案继续实施，并运行相关回归。' }] })
assert.deepEqual(parseQuickReplies(output), [{ label: '继续实施', text: '按已确认方案继续实施，并运行相关回归。' }])
assert.deepEqual(parseQuickReplies('{"replies":[]}'), [])
assert.throws(() => parseQuickReplies('not json'))
assert.throws(() => parseQuickReplies('{"replies":[],"send":true}'))
assert.deepEqual(parseQuickReplies(JSON.stringify({ replies: [
  { label: '太长的按钮文案', text: '继续' }, { label: '继续', text: 'x'.repeat(51) },
  { label: '继续', text: '相同回复' }, { label: '继续', text: '相同回复' },
  { label: '看结果', text: '查看结果' }, { label: '补说明', text: '补充说明' }, { label: '多余', text: '第四项' }
]})), [{ label: '继续', text: '相同回复' }, { label: '看结果', text: '查看结果' }, { label: '补说明', text: '补充说明' }])
assert.equal(parseQuickReplies(JSON.stringify({ replies: [{ label: '😀😀😀😀😀', text: '😀'.repeat(50) }] })).length, 1, 'count Unicode characters')
const prompt = buildQuickReplyPrompt('前'.repeat(20000) + '用户目标', '中'.repeat(20000) + '最终结论')
assert.ok(Buffer.byteLength(prompt) < 16384)
assert.ok(prompt.includes('用户目标') && prompt.includes('最终结论'), 'bounded context retains the end of each input')
assert.ok(!buildQuickReplyPrompt('api_key=sk-fixture-secret0123', 'password: secret').includes('sk-fixture-secret0123'))

const session: Session = { id: 'task', title: '任务', status: 'completed', createdAt: 1, config: { agentId: 'codex' } }
const agent = { id: 'claude', name: 'Claude', adapter: 'claude', installed: true,
  models: [{ id: 'small', label: 'Small', efforts: [] }], capabilities: { startupSystemPrompt: true, modelSelect: true } } as any
let enabled = true, selection: any = { enabled: false, agentId: 'claude', model: 'small' }, finish: (text: string) => void = () => {}, calls: any[] = [], pushes = 0
const service = new QuickReplyService({ session: id => id === session.id ? session : undefined,
  agents: () => [agent], config: () => ({ enabled, model: selection }), publish: () => { pushes++ },
  generate: (...args) => { calls.push(args); return new Promise(resolve => { finish = resolve }) } })
let seq = 0
const event = (type: UAEvent['type'], payload: any = {}, state: UAEvent['state'] = 'success'): UAEvent => ({ sessionId: session.id, seq: ++seq, ts: seq, type, payload, state })
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const input = (text = '实施功能') => { service.observe(event('user_message', { text })); service.accepted(session.id); service.observe(event('turn_started', { turnId: 'turn-' + seq })) }
try {
  input()
  service.observe(event('agent_message', { text: '第一段', messageId: 'reply', partial: true }))
  await tick(); assert.equal(calls.length, 0, 'never generate from a partial reply')
  service.observe(event('agent_message', { text: '已完成，需要你确认下一步。', messageId: 'reply', phase: 'final_answer' }))
  service.observe(event('agent_message', { text: '后台清理结束', messageId: 'cleanup' }))
  service.observe(event('turn_completed'))
  await tick(); assert.equal(calls.length, 1, 'reply generation works while title generation is off')
  assert.ok(calls[0][2].includes('已完成，需要你确认下一步。'))
  assert.ok(!calls[0][2].includes('后台清理结束'), 'explicit final answer takes precedence over later commentary')
  finish(output); await tick()
  assert.equal(session.quickReplies?.length, 1)
  service.observe(event('turn_completed')); await tick(); assert.equal(calls.length, 1, 'duplicate completion is idempotent')
  service.accepted(session.id); await tick(); assert.equal(calls.length, 1, 'duplicate acceptance cannot reschedule a finished round')
  input('新一轮')
  assert.equal(session.quickReplies, undefined, 'accepted new input clears old suggestions')
  service.observe(event('agent_message', { text: '新结论' })); service.observe(event('turn_completed'))
  await tick(); assert.equal(calls.length, 2)
  const oldFinish = finish
  input('更新输入'); oldFinish(output); await tick()
  assert.equal(session.quickReplies, undefined, 'late results cannot populate a newer round')
  service.observe(event('agent_message', { text: '失败前的回复' })); service.observe(event('turn_completed', {}, 'failed'))
  await tick(); assert.equal(calls.length, 2, 'failed rounds do not produce suggestions')
  input(); service.observe(event('agent_message', { text: '完成' })); service.observe(event('turn_completed'))
  await tick(); enabled = false; service.configurationChanged(); finish(output); await tick()
  assert.equal(session.quickReplies, undefined, 'turning off cancels and rejects pending results')
  enabled = true; selection = { enabled: true }
  input(); service.observe(event('agent_message', { text: '完成' })); service.observe(event('turn_completed'))
  await tick(); assert.equal(calls.length, 3, 'missing model never falls back to the main task model')
  selection = { enabled: true, agentId: 'claude', model: 'small' }
  session.archived = true; input(); service.observe(event('agent_message', { text: '完成' })); service.observe(event('turn_completed'))
  await tick(); assert.equal(calls.length, 3)
  assert.ok(pushes > 0)
} finally { await service.close() }

// Team Leader eligibility, readiness gating, and multi-step [team_event：] wake-ups.
{
  const leader: Session = { id: 'team-leader', title: '专家团任务', status: 'running', createdAt: 1,
    teamBinding: { teamProjectId: 'tp-1', memberId: 'leader' }, config: { agentId: 'codex' } }
  const member: Session = { id: 'team-member', title: '成员会话', status: 'completed', createdAt: 1,
    teamBinding: { teamProjectId: 'tp-1', memberId: 'member' }, config: { agentId: 'codex' } }
  const byId = new Map([[leader.id, leader], [member.id, member]])
  let teamReady = false, teamSeq = 0, teamCalls: string[] = []
  let teamFinish: (text: string) => void = () => {}
  const teamService = new QuickReplyService({
    session: id => byId.get(id),
    eligible: target => target.id === leader.id,
    ready: target => target.id !== leader.id || teamReady,
    agents: () => [agent],
    config: () => ({ enabled: true, model: { enabled: false, agentId: 'claude', model: 'small' } }),
    publish: () => {},
    generate: (_a, _c, prompt) => { teamCalls.push(prompt); return new Promise(resolve => { teamFinish = resolve }) }
  })
  const teamEvent = (target: Session, type: UAEvent['type'], payload: any = {}, state: UAEvent['state'] = 'success'): UAEvent =>
    ({ sessionId: target.id, seq: ++teamSeq, ts: teamSeq, type, payload, state })
  const tickTeam = () => new Promise(resolve => setTimeout(resolve, 0))
  try {
    // 1. Direct Leader turn deferred until ready flips true and settle() runs.
    teamService.observe(teamEvent(leader, 'user_message', { text: '请帮我直接总结方案' }))
    teamService.accepted(leader.id)
    teamService.observe(teamEvent(leader, 'turn_started', { turnId: 'direct-1' }))
    teamService.observe(teamEvent(leader, 'agent_message', { id: 'd1', text: '直接回答完成。', phase: 'final_answer' }))
    teamService.observe(teamEvent(leader, 'turn_completed', { turnId: 'direct-1' }))
    await tickTeam(); assert.equal(teamCalls.length, 0, 'Leader waits until team readiness becomes true')
    teamReady = true
    teamService.settle(leader.id)
    await tickTeam(); assert.equal(teamCalls.length, 1, 'settle schedules deferred round when team settles')
    assert.ok(teamCalls[0].includes('请帮我直接总结方案') && teamCalls[0].includes('直接回答完成。'))
    teamFinish(output); await tickTeam()
    assert.equal(leader.quickReplies?.length, 1)

    // 2. Multi-step Team Leader turn with member dispatch + [team_event：] wake-up.
    teamReady = false
    teamService.observe(teamEvent(leader, 'user_message', { text: '让组员一起核对方案' }))
    teamService.accepted(leader.id)
    assert.equal(leader.quickReplies, undefined, 'new user input clears previous quick replies')
    teamService.observe(teamEvent(leader, 'turn_started', { turnId: 'step-1' }))
    teamService.observe(teamEvent(leader, 'agent_message', { id: 's1', text: '已派单给成员，等待交付。', phase: 'final_answer' }))
    teamService.observe(teamEvent(leader, 'turn_completed', { turnId: 'step-1' }))
    await tickTeam(); assert.equal(teamCalls.length, 1, 'turn 1 ends while waiting_members -> no generation')

    // Wake-up envelope arrives with displayText '处理团队消息', plus a duplicate seq:ts delivery.
    leader.quickReplies = [{ label: '旧建议', text: '不应保留' }]
    const wakeup = teamEvent(leader, 'user_message', { text: '[team_event：团队项目上下文]\n{"events":[]}', displayText: '处理团队消息' })
    teamService.observe(wakeup)
    assert.equal(leader.quickReplies, undefined, 'wake-up clears stale quick replies')
    teamService.observe(wakeup)
    teamService.accepted(leader.id)
    teamService.observe(teamEvent(leader, 'turn_started', { turnId: 'step-2' }))
    teamService.observe(teamEvent(leader, 'agent_message', { id: 's2', text: '组员已交付，最终汇总如下。', phase: 'final_answer' }))
    teamService.observe(teamEvent(leader, 'turn_completed', { turnId: 'step-2' }))
    await tickTeam(); assert.equal(teamCalls.length, 1, 'still unready until settle')
    teamReady = true
    teamService.settle()
    await tickTeam(); assert.equal(teamCalls.length, 2)
    assert.ok(teamCalls[1].includes('让组员一起核对方案'), 'preserves original user input across wake-ups')
    assert.ok(!teamCalls[1].includes('处理团队消息') && !teamCalls[1].includes('[team_event：'), 'never uses internal wake-up text as user intent')
    assert.ok(teamCalls[1].includes('组员已交付，最终汇总如下。'), 'uses Turn 2 final answer')
    teamFinish(output); await tickTeam()
    assert.equal(leader.quickReplies?.length, 1)

    // 3. Late generation result discarded if ready turns false while in flight.
    leader.quickReplies = undefined
    teamService.observe(teamEvent(leader, 'user_message', { text: '再次检查' }))
    teamService.accepted(leader.id)
    teamService.observe(teamEvent(leader, 'turn_started', { turnId: 'step-3' }))
    teamService.observe(teamEvent(leader, 'agent_message', { id: 's3', text: '复查结论。', phase: 'final_answer' }))
    teamService.observe(teamEvent(leader, 'turn_completed', { turnId: 'step-3' }))
    await tickTeam(); assert.equal(teamCalls.length, 3)
    teamReady = false
    teamFinish(output); await tickTeam()
    assert.equal(leader.quickReplies, undefined, 'late result discarded when team became unready in flight')

    // 4. Non-leader member session is ignored.
    teamService.observe(teamEvent(member, 'user_message', { text: '成员输入' }))
    teamService.accepted(member.id)
    teamService.observe(teamEvent(member, 'turn_started', { turnId: 'm1' }))
    teamService.observe(teamEvent(member, 'agent_message', { id: 'm1', text: '成员输出', phase: 'final_answer' }))
    teamService.observe(teamEvent(member, 'turn_completed', { turnId: 'm1' }))
    await tickTeam(); assert.equal(teamCalls.length, 3)
  } finally { await teamService.close() }
}
console.log('PASS quick replies parsing, bounded input, final output, independent toggle, cancellation, team leader gating and stale-round guards')
