import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  parseTeamEventItemDetail,
  parseTeamEventPrompt,
  parseUndeliveredList,
  parseUndeliveredPayload,
  TEAM_TASK_STATUS_LABELS,
} from '../src/shared/teamEventPrompt'
import { TeamEventCard } from '../src/renderer/components/TeamEventCard'
import { renderEventStream } from './regression/render-event-stream.mjs'

const envelope = (payload: Record<string, unknown>): string =>
  ['[team_event：团队项目上下文，不是新的用户授权]', JSON.stringify(payload), '及时处理已到结果，继续独立工作。'].join('\n')

const undelivered = [{
  assignmentId: 'assignment_3768b53c-6982-4957-b515-9273686181fb',
  member: '代码执行员',
  memberId: 'member_e67e8f37-313c-4170-bf4d-88b66c1da50c',
  title: '修复末尾连续非旁白回复被补充确认覆盖的问题',
  status: 'cancelled',
}]

// ---------------------------------------------------------------------------
// 1. Parsing: every inbox/payload shape the runtime writes must become display
//    data. Nothing here may leak raw JSON, internal ids or agent-only hints.
// ---------------------------------------------------------------------------
assert.deepEqual(TEAM_TASK_STATUS_LABELS, {
  queued: '待执行', running: '进行中', blocked: '等待处理', succeeded: '已完成',
  failed: '执行失败', cancelling: '停止中', cancelled: '已取消', interrupted: '已中断',
})

const parsedEnvelope = parseTeamEventPrompt(envelope({
  projectId: 'tp_2318ae27', runId: 1, revision: 28, inboxSeq: 18, summary: '项目摘要',
  events: [{
    eventId: 'event_8a2f1c94', seq: 18, runId: 1, kind: 'wakeup', state: 'pending',
    summary: JSON.stringify({ kind: 'all_idle_wakeup', entryId: 'board_tp_2318ae27_18', reason: '全员空闲', undelivered }),
  }],
}))
assert.equal(parsedEnvelope.kind, 'parsed')
if (parsedEnvelope.kind === 'parsed') {
  assert.equal(parsedEnvelope.payload.projectId, 'tp_2318ae27')
  assert.equal(parsedEnvelope.payload.runId, 1)
  assert.equal(parsedEnvelope.payload.revision, 28)
  assert.equal(parsedEnvelope.payload.inboxSeq, 18)
  assert.equal(parsedEnvelope.payload.events?.[0]?.eventId, 'event_8a2f1c94')
  assert.equal(parsedEnvelope.payload.events?.[0]?.kind, 'wakeup')
  assert.equal(parsedEnvelope.payload.events?.[0]?.state, 'pending')
}
assert.deepEqual(parseTeamEventPrompt('普通消息'), { kind: 'not-event' })
assert.equal(parseTeamEventPrompt('[team_event：x]\n{broken\n尾部').kind, 'invalid')

const wakeupDetail = parseTeamEventItemDetail('wakeup', JSON.stringify({
  kind: 'all_idle_wakeup',
  entryId: 'board_tp_2318ae27-e9ba-4877-9724-a617ffeb54d0_18',
  reason: '全员空闲且链路尚未交付，请检查进展并继续推进（可用 board 读取二级详情）',
  undelivered,
}))
assert.deepEqual(wakeupDetail, {
  kind: 'all_idle_wakeup',
  entryId: 'board_tp_2318ae27-e9ba-4877-9724-a617ffeb54d0_18',
  reason: '全员空闲且链路尚未交付，请检查进展并继续推进',
  note: '有 1 项任务未交付，已唤醒 Leader 继续推进',
  undelivered: [{
    assignmentId: 'assignment_3768b53c-6982-4957-b515-9273686181fb',
    member: '代码执行员',
    memberId: 'member_e67e8f37-313c-4170-bf4d-88b66c1da50c',
    title: '修复末尾连续非旁白回复被补充确认覆盖的问题',
    status: 'cancelled',
  }],
}, '全员空闲唤醒收拢重复文案并剥离内部 board 提示')

const customIdle = parseTeamEventItemDetail('wakeup', JSON.stringify({
  kind: 'all_idle_wakeup', reason: '链路停在等待用户确认（可用 board 读取二级详情）', undelivered: [],
}))
assert.deepEqual(customIdle, {
  kind: 'all_idle_wakeup',
  reason: '链路停在等待用户确认',
  note: '链路停在等待用户确认',
  undelivered: [],
}, '自定义唤醒原因原样保留')

const questionDetail = parseTeamEventItemDetail('question', JSON.stringify({
  kind: 'member_question', entryId: 'board_tp_2318ae27_19', questionId: 'question_7f3a',
  member: '代码执行员', memberId: 'member_e67e8f37', assignmentId: 'assignment_3768b53c',
  attempt: 2, title: '旧配置缺省互派上限时是否默认回退为 2 轮？',
}))
assert.deepEqual(questionDetail, {
  kind: 'member_question', entryId: 'board_tp_2318ae27_19', questionId: 'question_7f3a',
  member: '代码执行员', memberId: 'member_e67e8f37', assignmentId: 'assignment_3768b53c',
  attempt: 2, title: '旧配置缺省互派上限时是否默认回退为 2 轮？',
})

const relayDetail = parseTeamEventItemDetail('blocked', JSON.stringify({
  kind: 'relay_limit_hit', entryId: 'board_tp_2318ae27_20', member: '代码审查员',
  fromMemberId: 'member_beta', toMemberId: 'member_alpha', toMember: '代码执行员',
  limit: 2, requestedRound: 3, title: '再返工修复审查问题',
}))
assert.deepEqual(relayDetail, {
  kind: 'relay_limit_hit', entryId: 'board_tp_2318ae27_20', member: '代码审查员',
  fromMemberId: 'member_beta', toMemberId: 'member_alpha', toMember: '代码执行员',
  limit: 2, requestedRound: 3, title: '再返工修复审查问题',
})

const deliverDetail = parseTeamEventItemDetail('result', JSON.stringify({
  kind: 'member_deliver', entryId: 'board_tp_2318ae27_21', member: '代码审查员',
  memberId: 'member_205ca3f5', assignmentId: 'assignment_3768b53c', attempt: 1,
  status: 'succeeded', title: '完成代码独立审查与回归核验，未发现 P0/P1 阻断问题',
  artifactRefs: ['artifact_9a1', 'artifact_9a2'],
}))
assert.deepEqual(deliverDetail, {
  kind: 'member_deliver', entryId: 'board_tp_2318ae27_21', member: '代码审查员',
  memberId: 'member_205ca3f5', assignmentId: 'assignment_3768b53c', attempt: 1,
  status: 'succeeded', title: '完成代码独立审查与回归核验，未发现 P0/P1 阻断问题',
  artifactRefs: ['artifact_9a1', 'artifact_9a2'],
})

const recoveryDetail = parseTeamEventItemDetail('recovery',
  '项目已恢复。以下成员任务曾中断：assignment_3768b53c（代码执行员：修复末尾连续非旁白回复被补充确认覆盖的问题）；assignment_9f2a1c（代码审查员：独立审查补充确认与历史回合投影改动）。如需续做请使用 uniagent_team(action="dispatch", resumeOf=...)。')
assert.deepEqual(recoveryDetail, {
  kind: 'recovery',
  interrupted: [
    { assignmentId: 'assignment_3768b53c', member: '代码执行员', title: '修复末尾连续非旁白回复被补充确认覆盖的问题' },
    { assignmentId: 'assignment_9f2a1c', member: '代码审查员', title: '独立审查补充确认与历史回合投影改动' },
  ],
  note: '已从中断状态恢复，以下 2 项任务曾中断，由 Leader 决定是否续做',
}, '项目恢复提取中断任务并剥离 assignmentId 前缀与工具调用提示')

assert.deepEqual(parseTeamEventItemDetail('recovery', '项目已从失败状态恢复，请继续处理未完成的工作。'), {
  kind: 'recovery', interrupted: [], note: '项目已从失败状态恢复，请继续处理未完成的工作。',
}, '普通恢复文本原样保留')

const interactionDetail = parseTeamEventItemDetail('interaction',
  '角色 member_e67e8f37-313c-4170-bf4d-88b66c1da50c 的异步提问已由 Leader 回答。')
assert.deepEqual(interactionDetail, {
  kind: 'interaction', memberId: 'member_e67e8f37-313c-4170-bf4d-88b66c1da50c', note: '异步提问已由 Leader 回答。',
}, 'interaction 暴露 memberId 供展示层替换为角色名')

const unknownJson = parseTeamEventItemDetail('progress', JSON.stringify({
  kind: 'member_presence_update', entryId: 'board_tp_2318ae27_22',
  assignmentId: 'assignment_5c2d9e', payload: { busy: true },
}))
assert.equal(unknownJson.kind, 'unknown_json')
if (unknownJson.kind === 'unknown_json') {
  assert.equal(unknownJson.note, '收到未识别的结构化更新，完整字段已收拢至技术详情')
  assert.ok(unknownJson.raw.includes('member_presence_update'))
  assert.ok(unknownJson.raw.includes('\n  '), '技术详情保留格式化后的 JSON 原文')
}
const unknownArray = parseTeamEventItemDetail('progress', JSON.stringify([{ assignmentId: 'assignment_1' }]))
assert.equal(unknownArray.kind, 'unknown_json')
if (unknownArray.kind === 'unknown_json') assert.equal(unknownArray.note, '收到未识别的结构化更新，完整字段已收拢至技术详情')

const entryIdOnly = parseTeamEventItemDetail('progress', JSON.stringify({
  kind: 'mystery_update', title: 'board_tp_2318ae27-e9ba-4877-9724-a617ffeb54d0_18',
  entryId: 'board_tp_2318ae27-e9ba-4877-9724-a617ffeb54d0_18',
}))
assert.equal(entryIdOnly.kind, 'unknown_json')
if (entryIdOnly.kind === 'unknown_json') {
  assert.equal(entryIdOnly.note, '收到未识别的结构化更新，完整字段已收拢至技术详情', '只有内部编号时退回安全兜底')
}

const safeUnknown = parseTeamEventItemDetail('progress', JSON.stringify({
  kind: 'mystery_update', entryId: 'board_tp_1_9', assignmentId: 'assignment_9ff',
  title: '同步已完成（可用 board 读取二级详情）',
}))
assert.equal(safeUnknown.kind, 'unknown_json')
if (safeUnknown.kind === 'unknown_json') assert.equal(safeUnknown.note, '同步已完成')

assert.deepEqual(parseTeamEventItemDetail('wakeup', JSON.stringify([{ assignmentId: 'assignment_1' }])), {
  kind: 'all_idle_wakeup', note: '全员空闲，等待 Leader 继续推进', undelivered: [],
}, '唤醒类型收到非对象 JSON 时只用安全兜底，不把 JSON 当正文')

const recoveryJson = parseTeamEventItemDetail('recovery', JSON.stringify({ kind: 'mystery_recovery', title: '恢复结构未知' }))
assert.equal(recoveryJson.kind, 'unknown_json', '恢复类型收到结构化 JSON 时仍走未知结构兜底')
if (recoveryJson.kind === 'unknown_json') assert.equal(recoveryJson.note, '恢复结构未知')

assert.deepEqual(parseTeamEventItemDetail('progress', '版本核对完成（可用 board 读取二级详情）'), {
  kind: 'plain', text: '版本核对完成',
}, '传统纯文本事件保留，仅剥离内部提示')
assert.deepEqual(parseTeamEventItemDetail('result', '[Android] 检查打包 已取消'), {
  kind: 'plain', text: '[Android] 检查打包 已取消',
})

assert.deepEqual(parseUndeliveredList(undelivered), [{
  assignmentId: 'assignment_3768b53c-6982-4957-b515-9273686181fb',
  member: '代码执行员',
  memberId: 'member_e67e8f37-313c-4170-bf4d-88b66c1da50c',
  title: '修复末尾连续非旁白回复被补充确认覆盖的问题',
  status: 'cancelled',
}])
assert.deepEqual(parseUndeliveredList(JSON.stringify([
  { assignmentId: 'assignment_1', member: '代码审查员', title: '追加返工', status: 'failed', relayRound: 1 },
])), [{ assignmentId: 'assignment_1', member: '代码审查员', title: '追加返工', status: 'failed', relayRound: 1 }],
'看板二级详情里的 JSON 数组字符串同样可解析')
assert.deepEqual(parseUndeliveredList('{"assignmentId":"assignment_1"}'), [], '非数组 JSON 不解析')
assert.deepEqual(parseUndeliveredList('[{"assignmentId":"assignment_1"}'), [], '截断 JSON 不解析')
assert.deepEqual(parseUndeliveredList([{ assignmentId: 'assignment_1' }, null, 'x']), [], '缺少标题的项目被丢弃')
console.log('PASS team event prompt: every inbox shape becomes display data without raw JSON or internal hints')

// ---------------------------------------------------------------------------
// 2. Static markup: single-line header, no right-hand stacks, quiet bodies and
//    the technical detail still holding the troubleshooting fields.
// ---------------------------------------------------------------------------
const singleHtml = renderToStaticMarkup(<TeamEventCard parsed={{
  kind: 'parsed',
  payload: {
    projectId: 'tp_2318ae27-e9ba-4877-9724-a617ffeb54d0', runId: 1, revision: 28, inboxSeq: 18,
    events: [{
      eventId: 'event_8a2f1c94', seq: 18, runId: 1, kind: 'wakeup', state: 'pending',
      summary: JSON.stringify({
        kind: 'all_idle_wakeup',
        entryId: 'board_tp_2318ae27-e9ba-4877-9724-a617ffeb54d0_18',
        reason: '全员空闲且链路尚未交付，请检查进展并继续推进（可用 board 读取二级详情）',
        undelivered,
      }),
    }],
  },
}} />)
assert.ok(singleHtml.includes('团队动态') && singleHtml.includes('全员空闲唤醒'), '单条事件头部压平为「团队动态 · 事件名」')
assert.ok(singleHtml.includes('有 1 项任务未交付，已唤醒 Leader 继续推进'), '未交付任务说明被收拢')
assert.ok(singleHtml.includes('代码执行员') && singleHtml.includes('已取消'), '任务行保留成员、标题与唯一状态点')
assert.ok(!singleHtml.includes('1 条事件'), '头部不再堆叠事件数量')
assert.ok(!singleHtml.includes('待处理'), '不再显示内部待处理状态')
assert.ok(!singleHtml.includes('1 项未交付'), '不再堆叠右侧未交付数量')
assert.ok(!singleHtml.includes('（可用 board 读取二级详情）'), '主视图剥离内部 board 提示')
const singleMain = singleHtml.slice(0, singleHtml.indexOf('技术详情'))
assert.ok(!singleMain.includes('第 1 轮'), '折叠区标题右侧不再显示轮次')
assert.ok(singleHtml.includes('技术详情') && singleHtml.includes('事件轮次') && singleHtml.includes('第 1 轮 · 修订第 28 版'))
assert.ok(singleHtml.includes('项目编号') && singleHtml.includes('收件序号'))
assert.ok(singleHtml.includes('面板条目') && singleHtml.includes('board_tp_2318ae27-e9ba-4877-9724-a617ffeb54d0_18'))
assert.ok(singleHtml.includes('事件编号') && singleHtml.includes('event_8a2f1c94') && singleHtml.includes('（序号 18）'))
assert.ok(singleHtml.includes('派单编号') && singleHtml.includes('assignment_3768b53c-6982-4957-b515-9273686181fb'))

const multiHtml = renderToStaticMarkup(<TeamEventCard parsed={{
  kind: 'parsed',
  payload: {
    projectId: 'tp_2318ae27', runId: 5, revision: 31, summary: '本轮派单已完成两段流转',
    events: [
      { eventId: 'event_q1', seq: 19, kind: 'question', state: 'delivered', summary: JSON.stringify({ kind: 'member_question', member: '代码执行员', questionId: 'question_7f3a', title: '旧配置缺省互派上限时是否默认回退为 2 轮？' }) },
      { eventId: 'event_d1', seq: 20, kind: 'result', assignmentId: 'assignment_3768b53c', attempt: 1, state: 'consumed', summary: JSON.stringify({ kind: 'member_deliver', member: '代码审查员', status: 'succeeded', title: '完成代码独立审查与回归核验，未发现 P0/P1 阻断问题', artifactRefs: ['artifact_9a1', 'artifact_9a2'] }) },
      { eventId: 'event_x1', seq: 21, kind: 'progress', state: 'pending', summary: JSON.stringify({ kind: 'member_presence_update', entryId: 'board_tp_2318ae27_23', assignmentId: 'assignment_5c2d9e' }) },
    ],
  },
}} />)
assert.ok(multiHtml.includes('团队动态') && multiHtml.includes('3 条'), '多条事件头部只显示条数')
assert.ok(!multiHtml.includes('条事件'), '不再使用旧的「N 条事件」表达')
assert.ok(multiHtml.includes('成员提问') && multiHtml.includes('成员交付') && multiHtml.includes('状态同步'), '各事件项展示自己的子标题')
assert.ok(multiHtml.includes('旧配置缺省互派上限时是否默认回退为 2 轮？'), '提问以引文块展示')
assert.ok(multiHtml.includes('2 份交付产物') && multiHtml.includes('已完成'), '交付元信息左对齐收拢')
const multiMain = multiHtml.slice(0, multiHtml.indexOf('技术详情'))
assert.ok(!multiMain.includes('member_presence_update') && !multiMain.includes('&quot;') && !multiMain.includes('{'), '未知 JSON 主视图不输出原始字段或裸 JSON')
assert.ok(multiHtml.includes('收到未识别的结构化更新，完整字段已收拢至技术详情'), '未知 JSON 使用安全兜底文案')
assert.ok(multiHtml.includes('项目摘要') && multiHtml.includes('本轮派单已完成两段流转'))
assert.ok(multiHtml.includes('事件 1') && multiHtml.includes('事件 2') && multiHtml.includes('事件 3'), '多条事件的技术详情按事件分组')
assert.ok(multiHtml.includes('提问编号') && multiHtml.includes('question_7f3a'))
assert.ok(multiHtml.includes('原始数据') && multiHtml.includes('member_presence_update'), '未知结构的 JSON 原文留在技术详情')
console.log('PASS static markup: flat single header, quiet multi rows and technical details keep the troubleshooting fields')

const recoveryHtml = renderToStaticMarkup(<TeamEventCard parsed={{
  kind: 'parsed',
  payload: { runId: 2, revision: 4, events: [{ eventId: 'event_r1', seq: 22, kind: 'recovery', state: 'pending', summary: '项目已恢复。以下成员任务曾中断：assignment_3768b53c（代码执行员：修复末尾连续非旁白回复被补充确认覆盖的问题）。如需续做请使用 uniagent_team(action="dispatch", resumeOf=...)。' }] },
}} />)
assert.ok(recoveryHtml.includes('项目恢复') && recoveryHtml.includes('以下 1 项任务曾中断'), '恢复说明精简')
assert.ok(recoveryHtml.includes('已中断'), '中断任务行保留唯一状态点')
const recoveryMain = recoveryHtml.slice(0, recoveryHtml.indexOf('技术详情'))
assert.ok(!recoveryMain.includes('assignment_') && !recoveryMain.includes('uniagent_team('), '主视图不泄漏内部派单编号与工具调用')
console.log('PASS recovery: interrupted tasks are structured and internal dispatch ids stay in 技术详情')

// ---------------------------------------------------------------------------
// 3. Real DOM: the exact screenshot payload, single/multi layouts, borders,
//    icon sizing, member-name fallback and the expanded 技术详情.
// ---------------------------------------------------------------------------
const screenshotEnvelope = envelope({
  projectId: 'tp_2318ae27-e9ba-4877-9724-a617ffeb54d0', runId: 1, revision: 28, inboxSeq: 18,
  events: [{
    eventId: 'event_8a2f1c94', seq: 18, runId: 1, kind: 'wakeup', state: 'pending',
    summary: JSON.stringify({
      kind: 'all_idle_wakeup',
      entryId: 'board_tp_2318ae27-e9ba-4877-9724-a617ffeb54d0_18',
      reason: '全员空闲且链路尚未交付，请检查进展并继续推进（可用 board 读取二级详情）',
      undelivered,
    }),
  }],
})
const multiEnvelope = envelope({
  projectId: 'tp_2318ae27', runId: 5, revision: 31, summary: '本轮派单已完成两段流转',
  events: [
    { eventId: 'event_q1', seq: 19, kind: 'question', state: 'delivered', summary: JSON.stringify({ kind: 'member_question', member: '代码执行员', questionId: 'question_7f3a', entryId: 'board_tp_2318ae27_19', title: '旧配置缺省互派上限时是否默认回退为 2 轮？' }) },
    { eventId: 'event_d1', seq: 20, kind: 'result', assignmentId: 'assignment_3768b53c', attempt: 1, state: 'consumed', summary: JSON.stringify({ kind: 'member_deliver', member: '代码审查员', status: 'succeeded', title: '完成代码独立审查与回归核验，未发现 P0/P1 阻断问题', artifactRefs: ['artifact_9a1', 'artifact_9a2'] }) },
    { eventId: 'event_x1', seq: 21, kind: 'progress', state: 'pending', summary: JSON.stringify({ kind: 'member_presence_update', entryId: 'board_tp_2318ae27_23', assignmentId: 'assignment_5c2d9e' }) },
  ],
})
const interactionEnvelope = envelope({
  runId: 1, revision: 29,
  events: [{ eventId: 'event_i1', seq: 22, kind: 'interaction', state: 'consumed', summary: '角色 member_e67e8f37-313c-4170-bf4d-88b66c1da50c 的原生提问/授权已由用户处理，原操作按实际结果继续。' }],
})
const sessionId = 'team-event-card'
const notice = (seq: number, id: string, text: string) => ({
  sessionId, seq, ts: seq * 1000, type: 'system_notice' as const, state: 'success' as const,
  payload: { id, kind: 'team_event', text },
})
const events = [
  { sessionId, seq: 0, ts: 500, type: 'user_message' as const, state: 'success' as const, payload: { text: '继续推进团队项目' } },
  { sessionId, seq: 1, ts: 900, type: 'turn_started' as const, state: 'success' as const, payload: {} },
  notice(2, 'team-event-screenshot', screenshotEnvelope),
  notice(3, 'team-event-multi', multiEnvelope),
  notice(4, 'team-event-interaction', interactionEnvelope),
  { sessionId, seq: 5, ts: 6000, type: 'turn_completed' as const, state: 'success' as const, payload: {} },
]

const mappingParsed = {
  kind: 'parsed',
  payload: { events: [{ kind: 'question', summary: JSON.stringify({ kind: 'member_question', memberId: 'member_e67e8f37', title: '缺少成员名时需要角色映射' }) }] },
}
const hiddenParsed = {
  kind: 'parsed',
  payload: { events: [
    { kind: 'result', assignmentId: 'assignment_1', summary: JSON.stringify({ kind: 'member_deliver', member: '代码审查员', status: 'succeeded', title: '隐藏交付内容' }) },
    { kind: 'question', summary: JSON.stringify({ kind: 'member_question', member: '代码执行员', title: '隐藏交付后仍保留的提问' }) },
  ] },
}

const setup = String.raw`
  import { TeamEventCard } from './src/renderer/components/TeamEventCard';
  import { TeamSessionContext } from './src/renderer/components/TeamSessionExtras';
  const fixtures = document.createElement('div'); fixtures.id = 'card-fixtures';
  document.body.append(fixtures);
  const teamProject = { id: 'tp_fixture', team: { leaderMemberId: 'leader', members: [
    { id: 'leader', role: { name: '北美大豆包' } },
    { id: 'member_e67e8f37', role: { name: '代码执行员' } }
  ] } };
  createRoot(fixtures).render(React.createElement(React.Fragment, null,
    React.createElement('div', { id: 'mapped-card' }, React.createElement(TeamSessionContext.Provider, {
      value: { project: teamProject, sessions: [], agents: [], onOpenMember() {}, openArtifact() {} }
    }, React.createElement(TeamEventCard, { parsed: ${JSON.stringify(mappingParsed)} }))),
    React.createElement('div', { id: 'hidden-card' }, React.createElement(TeamEventCard, { parsed: ${JSON.stringify(hiddenParsed)}, hideDeliveries: true }))
  ));
`

const inspected = await renderEventStream(events, 'completed', sessionId, {
  setup,
  inspect: String.raw`(async () => {
    const wait = (ms = 220) => new Promise(resolve => setTimeout(resolve, ms));
    document.documentElement.style.height = 'auto'; document.documentElement.style.overflow = 'visible';
    document.body.style.height = 'auto'; document.body.style.overflow = 'visible';
    document.querySelector('#root').style.cssText = 'height:auto;overflow:visible;width:720px';
    document.querySelector('#card-fixtures').style.cssText = 'width:720px;height:auto;overflow:visible;margin-top:16px';
    for (let pass = 0; pass < 4; pass++) {
      for (const node of document.querySelectorAll('.process-step-meta[aria-expanded=false]')) node.click();
      await wait();
    }
    await wait(400);
    const cards = [...document.querySelectorAll('#root .team-event-card')];
    const text = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
    const parts = node => [...node.childNodes].map(child => (child.textContent || '').trim()).filter(Boolean).join(' | ');
    const dlText = node => [...node.children].map(row => {
      const dt = row.children[0]; const dd = row.children[1];
      return dt && dd ? (dt.textContent || '').trim() + ' ' + (dd.textContent || '').trim() : (row.textContent || '').trim();
    }).join(' | ');
    const pick = marker => cards.find(card => (card.textContent || '').includes(marker));
    const snapshot = card => ({
      header: parts(card.querySelector('.team-event-head')),
      list: text(card.querySelector('.team-event-list')),
      summary: text(card.querySelector('.team-event-more > summary')),
      items: [...card.querySelectorAll('.team-event-item-head')].map(parts),
      main: text(card.querySelector('.team-event-head')) + ' ' + text(card.querySelector('.team-event-list')),
      borders: [getComputedStyle(card).borderTopWidth, getComputedStyle(card.querySelector('.team-event-item')).borderTopWidth],
      tooLarge: [...card.querySelectorAll('svg')].filter(node => node.getBoundingClientRect().width > parseFloat(getComputedStyle(node).fontSize) + 0.5).length,
      open: card.querySelector('details.team-event-more').open,
      factsVisible: card.querySelector('.team-event-facts').checkVisibility(),
    });
    const wakeup = pick('全员空闲唤醒');
    const multi = pick('3 条');
    const interaction = pick('原生提问/授权已由用户处理');
    const before = { wakeup: snapshot(wakeup), multi: snapshot(multi), interaction: snapshot(interaction) };
    wakeup.querySelector('details.team-event-more > summary').click();
    multi.querySelector('details.team-event-more > summary').click();
    await wait(300);
    const after = {
      wakeup: { ...snapshot(wakeup), facts: dlText(wakeup.querySelector('.team-event-facts')), raw: text(wakeup.querySelector('.team-event-raw')) },
      multi: { ...snapshot(multi), facts: dlText(multi.querySelector('.team-event-facts')), raw: text(multi.querySelector('.team-event-raw')) }
    };
    const mapped = document.querySelector('#mapped-card .team-event-card');
    const hidden = document.querySelector('#hidden-card .team-event-card');
    return {
      cardCount: cards.length,
      before, after,
      mapped: { header: parts(mapped.querySelector('.team-event-head')), list: text(mapped.querySelector('.team-event-list')) },
      hidden: { header: parts(hidden.querySelector('.team-event-head')), items: hidden.querySelectorAll('.team-event-item').length, list: text(hidden.querySelector('.team-event-list')) },
      errors: window.__fixtureErrors,
    };
  })()`,
  screenshot: { path: process.cwd() + '/out/test/team-event-card.png', width: 900, height: 900 },
})

assert.equal(inspected.cardCount, 3, '三个团队事件各自渲染一张卡片')
assert.deepEqual(inspected.before.wakeup.header, '团队动态 | · | 全员空闲唤醒', '单条事件头部合并为单行，右侧无任何堆叠')
assert.deepEqual(inspected.before.wakeup.summary, '技术详情', '底部折叠区只显示技术详情')
assert.deepEqual(inspected.before.wakeup.items, [], '单条事件不再重复子标题')
assert.ok(inspected.before.wakeup.list.includes('有 1 项任务未交付，已唤醒 Leader 继续推进'))
assert.ok(inspected.before.wakeup.list.includes('代码执行员') && inspected.before.wakeup.list.includes('已取消'))
for (const forbidden of ['1 条事件', '待处理', '1 项未交付', '第 1 轮', '第 28 版', 'assignment_', 'board_', '（可用 board 读取二级详情）', '{', '}']) {
  assert.ok(!inspected.before.wakeup.main.includes(forbidden), `单条事件主视图不出现「${forbidden}」`)
}
assert.deepEqual(inspected.before.wakeup.borders, ['0px', '0px'], '卡片与事件项都没有上边框')
assert.equal(inspected.before.wakeup.tooLarge, 0, '卡片内图标不超过同排文字字号')
assert.equal(inspected.before.wakeup.open, false, '技术详情默认收起')
assert.equal(inspected.before.wakeup.factsVisible, false, '收起时排障字段不可见')
assert.ok(inspected.after.wakeup.open && inspected.after.wakeup.factsVisible, '展开后显示技术详情')
assert.match(inspected.after.wakeup.facts, /事件轮次 第 1 轮 · 修订第 28 版/)
assert.match(inspected.after.wakeup.facts, /项目编号 tp_2318ae27-e9ba-4877-9724-a617ffeb54d0/)
assert.match(inspected.after.wakeup.facts, /面板条目 board_tp_2318ae27-e9ba-4877-9724-a617ffeb54d0_18/)
assert.match(inspected.after.wakeup.facts, /事件编号 event_8a2f1c94（序号 18）/)
assert.match(inspected.after.wakeup.facts, /派单编号 assignment_3768b53c-6982-4957-b515-9273686181fb/)
assert.equal(inspected.after.wakeup.raw, '', '已知类型不额外附带 JSON 原文')

assert.deepEqual(inspected.before.multi.header, '团队动态 | · | 3 条', '多条事件头部只显示条数')
assert.deepEqual(inspected.before.multi.items, ['成员提问 | 代码执行员', '成员交付 | 代码审查员', '状态同步'], '各事件项展示自己的子标题与成员')
assert.ok(inspected.before.multi.list.includes('完成代码独立审查与回归核验，未发现 P0/P1 阻断问题'))
assert.ok(inspected.before.multi.list.includes('2 份交付产物') && inspected.before.multi.list.includes('已完成'))
for (const forbidden of ['待处理', '1 条事件', 'member_presence_update', 'board_tp_', 'assignment_5c2d9e', '{']) {
  assert.ok(!inspected.before.multi.main.includes(forbidden), `多条事件主视图不出现「${forbidden}」`)
}
assert.match(inspected.after.multi.facts, /事件 1 成员提问/)
assert.match(inspected.after.multi.facts, /提问编号 question_7f3a/)
assert.match(inspected.after.multi.facts, /原始数据 \{/)
assert.ok(inspected.after.multi.raw.includes('member_presence_update'), '未知结构的 JSON 原文留在技术详情')

assert.deepEqual(inspected.before.interaction.header, '团队动态 | · | 询问已处理')
assert.ok(inspected.before.interaction.main.includes('组员的原生提问/授权已由用户处理'), '无成员映射时用角色兜底')
assert.ok(!inspected.before.interaction.main.includes('member_e67e8f37'), '主视图不泄漏内部 memberId')

assert.equal(inspected.mapped.header, '团队动态 | · | 成员提问 | 代码执行员', '有团队上下文时把 memberId 映射为角色名')
assert.deepEqual(inspected.hidden.header, '团队动态 | · | 成员提问 | 代码执行员', '过滤交付事件后按剩余事件判定单条布局')
assert.equal(inspected.hidden.items, 1)
assert.ok(inspected.hidden.list.includes('隐藏交付后仍保留的提问'))
assert.ok(!inspected.hidden.list.includes('隐藏交付内容'))
assert.deepEqual(inspected.errors, [])
console.log('PASS team event card DOM: screenshot payload is readable, right side is empty, member mapping and 技术详情 verified')

console.log('team event card UI: structured display verified')

// ---------------------------------------------------------------------------
// 3b. Truncated persistence: the runtime cuts the wakeup board summary at 4000
//     chars and the inbox summary at 8000. Salvaged complete tasks must stay in
//     the UI; the corrupt tail must never become main content and no missing
//     task count may be inferred.
// ---------------------------------------------------------------------------
const manyUndelivered = Array.from({ length: 24 }, (_, index) => ({
  assignmentId: `assignment_${String(index).padStart(8, '0')}-1111-4222-8333-${String(index).padStart(12, '0')}`,
  member: index % 2 ? '代码审查员' : '代码执行员',
  memberId: `member_${index % 2 ? '205ca3f5' : 'e67e8f37'}-48f4-418f-915d-d32420bb157c`,
  title: `第 ${index + 1} 项任务：` + '修复末尾连续非旁白回复被补充确认覆盖的问题并补充回归测试'.repeat(6),
  status: ['cancelled', 'failed', 'succeeded'][index % 3],
}))
const manyUndeliveredJson = JSON.stringify(manyUndelivered)
const boardTruncatedSummary = manyUndeliveredJson.slice(0, 4000)
const inboxTruncatedSummary = JSON.stringify({
  kind: 'all_idle_wakeup',
  entryId: 'board_tp_2318ae27-e9ba-4877-9724-a617ffeb54d0_18',
  reason: '全员空闲且链路尚未交付，请检查进展并继续推进（可用 board 读取二级详情）',
  undelivered: manyUndelivered,
}).slice(0, 8000)
assert.ok(manyUndeliveredJson.length > 4000, '回归夹具必须真的触发看板 4000 字符截断')
assert.ok(inboxTruncatedSummary.length === 8000, '回归夹具必须真的触发会话摘要 8000 字符截断')

const boardTruncated = parseUndeliveredPayload(boardTruncatedSummary)
assert.equal(boardTruncated.truncated, true, '看板截断的 JSON 数组被识别为截断输入')
assert.ok(boardTruncated.tasks.length > 0 && boardTruncated.tasks.length < manyUndelivered.length, '尽量保留可安全解析的完整任务')
assert.ok(boardTruncated.tasks.every(task => !!task.title && !!task.assignmentId && !!task.status), '保留的任务字段完整')
assert.ok(boardTruncated.tasks.every(task => task.title.endsWith('回归测试')), '不会保留被截断的半个任务标题')
assert.equal(parseUndeliveredList(boardTruncatedSummary).length, boardTruncated.tasks.length, '旧接口返回同样的可解析任务')

const truncatedWakeup = parseTeamEventItemDetail('wakeup', inboxTruncatedSummary)
assert.equal(truncatedWakeup.kind, 'all_idle_wakeup', '截断的唤醒 JSON 仍按唤醒事件展示')
if (truncatedWakeup.kind === 'all_idle_wakeup') {
  assert.equal(truncatedWakeup.truncated, true)
  assert.equal(truncatedWakeup.entryId, 'board_tp_2318ae27-e9ba-4877-9724-a617ffeb54d0_18', '截断前已写入的面板编号仍可读取')
  assert.ok(truncatedWakeup.undelivered.length > 0 && truncatedWakeup.undelivered.length < manyUndelivered.length)
  assert.ok(!truncatedWakeup.note.includes('{') && !truncatedWakeup.note.includes('undelivered') && !truncatedWakeup.note.includes('assignment_'), '说明文案不得包含原始 JSON 或内部编号')
  assert.ok(!/[0-9]+ 项任务未交付/.test(truncatedWakeup.note), '不得推断未保存的任务数量')
}

assert.deepEqual(parseUndeliveredPayload('{"unexpected":true}'), { tasks: [], structured: true, truncated: false }, '合法但没有任务数组的结构化摘要标记为结构化、无任务')
assert.deepEqual(parseUndeliveredPayload('全员空闲：等待 Leader 推进'), { tasks: [], structured: false, truncated: false }, '普通文本历史摘要不当作结构化输入')

const truncatedUnknown = parseTeamEventItemDetail('progress', '{"kind":"mystery_update","entryId":"board_tp_1_9","payload":{"assignmentId":"assignment_5c2d",')
assert.equal(truncatedUnknown.kind, 'unknown_json')
if (truncatedUnknown.kind === 'unknown_json') {
  assert.equal(truncatedUnknown.note, '收到未完整保存的结构化更新，完整字段已收拢至技术详情')
  assert.ok(truncatedUnknown.raw.includes('mystery_update'), '截断原文只留在技术详情')
}

// DOM: the two truncated entry points must not print raw JSON either.
const truncatedEnvelope = envelope({
  projectId: 'tp_2318ae27-e9ba-4877-9724-a617ffeb54d0', runId: 1, revision: 28,
  events: [{ eventId: 'event_t1', seq: 18, runId: 1, kind: 'wakeup', state: 'pending', summary: inboxTruncatedSummary }],
})
const truncatedUnknownEnvelope = envelope({
  runId: 1, revision: 29,
  events: [{ eventId: 'event_t2', seq: 19, kind: 'progress', state: 'pending', summary: '{"kind":"mystery_update","entryId":"board_tp_1_9","payload":{"assignmentId":"assignment_5c2d",' }],
})
const truncatedView = await renderEventStream([
  { sessionId, seq: 200, ts: 500, type: 'user_message' as const, state: 'success' as const, payload: { text: '继续推进团队项目' } },
  { sessionId, seq: 201, ts: 900, type: 'turn_started' as const, state: 'success' as const, payload: {} },
  notice(202, 'team-event-truncated-wakeup', truncatedEnvelope),
  notice(203, 'team-event-truncated-unknown', truncatedUnknownEnvelope),
  { sessionId, seq: 204, ts: 6000, type: 'turn_completed' as const, state: 'success' as const, payload: {} },
], 'completed', sessionId + '-truncated', {
  inspect: String.raw`(async () => {
    const wait = (ms = 220) => new Promise(resolve => setTimeout(resolve, ms));
    document.documentElement.style.height = 'auto'; document.documentElement.style.overflow = 'visible';
    document.body.style.height = 'auto'; document.body.style.overflow = 'visible';
    document.querySelector('#root').style.cssText = 'height:auto;overflow:visible;width:720px';
    for (let pass = 0; pass < 4; pass++) {
      for (const node of document.querySelectorAll('.process-step-meta[aria-expanded=false]')) node.click();
      await wait();
    }
    await wait(300);
    const cards = [...document.querySelectorAll('#root .team-event-card')];
    const text = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();
    const pick = marker => cards.find(card => (card.textContent || '').includes(marker));
    const snapshot = card => ({
      header: [...card.querySelector('.team-event-head').childNodes].map(child => (child.textContent || '').trim()).filter(Boolean).join(' | '),
      main: text(card.querySelector('.team-event-head')) + ' ' + text(card.querySelector('.team-event-list')),
      rows: card.querySelectorAll('.te-task-row').length,
      hint: text(card.querySelector('.te-hint')),
      details: text(card.querySelector('.team-event-facts')),
    });
    const wakeup = pick('部分任务信息未完整保存');
    const unknown = pick('收到未完整保存的结构化更新');
    wakeup.querySelector('details.team-event-more > summary').click();
    unknown.querySelector('details.team-event-more > summary').click();
    await wait(220);
    return {
      wakeup: snapshot(wakeup),
      unknown: snapshot(unknown),
      wakeupDetails: text(wakeup.querySelector('.team-event-facts')),
      unknownRaw: text(unknown.querySelector('.team-event-raw')),
      errors: window.__fixtureErrors,
    };
  })()`,
  screenshot: { path: process.cwd() + '/out/test/team-event-card-truncated.png', width: 900, height: 720 },
})
assert.ok(truncatedView.wakeup.rows > 0 && truncatedView.wakeup.rows < 24, '卡片保留可安全解析的完整任务')
assert.equal(truncatedView.wakeup.hint, '部分任务信息未完整保存')
assert.ok(truncatedView.wakeup.main.includes('有未交付任务，已唤醒 Leader 继续推进'))
for (const forbidden of ['{', '}', '"undelivered"', 'assignment_', 'entryId']) {
  assert.ok(!truncatedView.wakeup.main.includes(forbidden), `截断唤醒主视图不出现「${forbidden}」`)
}
assert.ok(truncatedView.wakeupDetails.includes('面板条目') && truncatedView.wakeupDetails.includes('board_tp_2318ae27-e9ba-4877-9724-a617ffeb54d0_18'))
assert.ok(truncatedView.unknown.main.includes('收到未完整保存的结构化更新'))
for (const forbidden of ['{', 'mystery_update', 'assignment_5c2d']) {
  assert.ok(!truncatedView.unknown.main.includes(forbidden), `截断未知结构主视图不出现「${forbidden}」`)
}
assert.ok(truncatedView.unknownRaw.includes('mystery_update'), '截断原文保留在技术详情')
assert.deepEqual(truncatedView.errors, [])
console.log('PASS truncated payloads: salvaged tasks stay visible, corrupt tails never reach the main content')

// ---------------------------------------------------------------------------
// 4. Light theme (ui-paper): every colour comes from theme variables, so the
//    quiet card stays readable instead of inverting into white-on-white.
// ---------------------------------------------------------------------------
const paper = await renderEventStream([
  { sessionId, seq: 100, ts: 500, type: 'user_message' as const, state: 'success' as const, payload: { text: '继续推进团队项目' } },
  { sessionId, seq: 101, ts: 900, type: 'turn_started' as const, state: 'success' as const, payload: {} },
  notice(102, 'team-event-paper', screenshotEnvelope),
  { sessionId, seq: 103, ts: 6000, type: 'turn_completed' as const, state: 'success' as const, payload: {} },
], 'completed', sessionId + '-paper', {
  setup: `document.documentElement.setAttribute('data-color-theme', 'ui-paper');`,
  inspect: String.raw`(async () => {
    const wait = (ms = 220) => new Promise(resolve => setTimeout(resolve, ms));
    document.documentElement.style.height = 'auto'; document.documentElement.style.overflow = 'visible';
    document.body.style.height = 'auto'; document.body.style.overflow = 'visible';
    document.querySelector('#root').style.cssText = 'height:auto;overflow:visible;width:720px';
    for (let pass = 0; pass < 4; pass++) {
      for (const node of document.querySelectorAll('.process-step-meta[aria-expanded=false]')) node.click();
      await wait();
    }
    await wait(300);
    const card = document.querySelector('#root .team-event-card');
    const style = node => ({
      color: getComputedStyle(node).color,
      background: getComputedStyle(node).backgroundColor,
      borderLeft: getComputedStyle(node).borderLeftColor
    });
    return {
      header: getComputedStyle(card.querySelector('.team-event-head')).color,
      desc: style(card.querySelector('.te-desc')),
      list: style(card.querySelector('.te-task-list')),
      status: style(card.querySelector('.te-status')),
      errors: window.__fixtureErrors
    };
  })()`,
  screenshot: { path: process.cwd() + '/out/test/team-event-card-paper.png', width: 900, height: 620 },
})
assert.equal(paper.header, 'rgb(29, 29, 27)', '浅色主题实际生效（根节点主题切换后使用纸白主题的文字色）')
assert.equal(paper.desc.color, 'rgb(82, 82, 76)', '说明文案使用主题的次级文字色')
assert.equal(paper.status.color, 'rgb(102, 102, 95)', '状态点使用主题的弱文字色')
assert.match(paper.list.background, /^(?:rgba?|color)\(/, '任务列表背景来自主题变量而非写死颜色')
assert.ok(!/ \/ 0\)$/.test(paper.list.background) && paper.list.background !== 'rgba(0, 0, 0, 0)', '任务列表在浅色主题下仍有可见底色')
assert.deepEqual(paper.errors, [])
console.log('PASS light theme: colours follow the ui-paper variables instead of hard-coded dark values')
