import assert from 'node:assert/strict'
import DOMPurify from 'dompurify'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EventStream, MessageAvatarContext } from '../src/renderer/components/EventStream.tsx'
import { TeamSessionProvider } from '../src/renderer/components/TeamSessionExtras.tsx'
import { isTurnReplyExecutionBoundary, isNewTurnReplyExecutionBoundary, turnExecutionEventKey, dedupeTrailingReplies, joinReplyTexts, resolveTurnFinalReplyText } from '../src/shared/turnReplies.ts'
import { Orchestrator } from '../src/main/orchestrator.ts'
import { QuickReplyService } from '../src/main/quickReplyService.ts'
import { taskTitleHistory } from '../src/main/taskTitleContext.ts'
import { TaskTitleIntegration } from '../src/main/taskTitleIntegration.ts'
import type { Session, UAEvent } from '../src/shared/types.ts'
import { renderEventStream } from './regression/render-event-stream.mjs'

// DOMPurify needs a browser DOM; these fixtures assert EventStream's grouping and
// disclosure markup, so keep Markdown's sanitizer boundary inert.
;(DOMPurify as unknown as { sanitize: (html: string) => string }).sanitize = html => html

const event = (
  sessionId: string,
  seq: number,
  type: UAEvent['type'],
  payload: Record<string, unknown> = {},
  state?: UAEvent['state'],
): UAEvent => ({ sessionId, seq, ts: 1_000 + seq * 100, type, ...(state ? { state } : {}), payload })

const render = (events: UAEvent[], sessionId = events[0]?.sessionId || 'trailing', status = 'idle'): string =>
  renderToStaticMarkup(createElement(EventStream, { sessionId, status, events }))

const count = (markup: string, pattern: RegExp): number => (markup.match(pattern) || []).length

// ---------------------------------------------------------------- 1. shared pure helpers
const boundary = (type: UAEvent['type'], payload: Record<string, unknown> = {}): boolean =>
  isTurnReplyExecutionBoundary({ type, payload })
assert.equal(boundary('command_exec'), true)
assert.equal(boundary('file_change'), true)
assert.equal(boundary('subagent'), true)
assert.equal(boundary('approval_request'), true)
assert.equal(boundary('tool_call', { name: 'read_file' }), true)
assert.equal(boundary('tool_call', { name: 'image_generation' }), false, 'generated images are output, not execution work')
assert.equal(boundary('user_message'), true)
assert.equal(boundary('goal_message'), true)
assert.equal(boundary('system_notice', { kind: 'team_wakeup' }), true)
assert.equal(boundary('system_notice', { kind: 'team_delivery_notice' }), true)
assert.equal(boundary('system_notice', { kind: 'context' }), false)
assert.equal(boundary('system_notice', { kind: 'usage' }), false)
assert.equal(boundary('reasoning'), false)
assert.equal(boundary('diff_update'), false)
assert.equal(boundary('hook'), false)
assert.equal(boundary('queue_status'), false)
assert.equal(boundary('agent_message'), false)

assert.deepEqual(dedupeTrailingReplies(['', '  ', '最终结论'], text => text), ['最终结论'], 'blank replies never render')
assert.deepEqual(dedupeTrailingReplies(['完成', '完成'], text => text), ['完成'], 'identical retry frames collapse')
assert.deepEqual(dedupeTrailingReplies(['⚠ interrupted', '⚠ interrupted\n\n⚠ API error'], text => text),
  ['⚠ interrupted\n\n⚠ API error'], 'a later frame that extends an earlier one replaces it')
assert.deepEqual(dedupeTrailingReplies(['结论', '结论如下：继续实施'], text => text), ['结论', '结论如下：继续实施'],
  'a plain word prefix without a newline is not a duplicate frame')

assert.equal(joinReplyTexts([]), '')
assert.equal(joinReplyTexts(['\n\n单条回复保持原样\n']), '\n\n单条回复保持原样\n', 'a single reply keeps its existing formatting')
assert.equal(joinReplyTexts(['主报告\n', '\n\n补充确认']), '主报告\n\n补充确认', 'two replies are trimmed and joined without extra blank lines')
assert.equal(joinReplyTexts(['⚠ interrupted', '⚠ interrupted\n\n⚠ API error']), '⚠ interrupted\n\n⚠ API error', 'join also dedupes prefixes')

const s1 = 'trailing-pure'
const replyEvents: UAEvent[] = [
  event(s1, 1, 'user_message', { text: '实现末尾回复合并' }),
  event(s1, 2, 'turn_started', { turnId: 't' }),
  event(s1, 3, 'agent_message', { id: 'a', text: '主报告' }, 'success'),
  event(s1, 4, 'reasoning', { id: 'think', text: '整理补充说明' }),
  event(s1, 5, 'agent_message', { id: 'b', text: '\n\n补充确认：保持范围。' }, 'success'),
  event(s1, 6, 'turn_completed', { turnId: 't' }, 'success'),
]
assert.equal(resolveTurnFinalReplyText(replyEvents), '主报告\n\n补充确认：保持范围。',
  'consecutive trailing replies without execution work merge in chronological order')
assert.equal(resolveTurnFinalReplyText(replyEvents, { afterSeq: 3 }), '\n\n补充确认：保持范围。',
  'afterSeq excludes earlier replies')
assert.equal(resolveTurnFinalReplyText(replyEvents, { beforeSeq: 5 }), '主报告', 'beforeSeq excludes later replies')
assert.equal(resolveTurnFinalReplyText(replyEvents, { isIgnored: ev => ev.payload?.id === 'b' }), '主报告',
  'ignored replies never become the final text')
const toolGap: UAEvent[] = [
  ...replyEvents.slice(0, 3),
  event(s1, 4, 'tool_call', { id: 'tool', name: 'read_file' }, 'success'),
  event(s1, 5, 'agent_message', { id: 'b', text: '最终结论' }, 'success'),
  event(s1, 6, 'turn_completed', { turnId: 't' }, 'success'),
]
assert.equal(resolveTurnFinalReplyText(toolGap), '最终结论', 'a real execution boundary ends the reply group')
assert.equal(resolveTurnFinalReplyText([
  event(s1, 1, 'agent_message', { id: 'a', phase: 'final_answer', text: '明确最终答复' }, 'success'),
  event(s1, 2, 'agent_message', { id: 'b', text: '后续补充' }, 'success'),
]), '明确最终答复', 'an explicit final_answer wins inside one group')
assert.equal(resolveTurnFinalReplyText([
  event(s1, 1, 'agent_message', { id: 'a', phase: 'commentary', text: '过程旁白' }, 'success'),
  event(s1, 2, 'agent_message', { id: 'b', text: '最终答复' }, 'success'),
  event(s1, 3, 'agent_message', { id: 'c', phase: 'commentary', text: '尾部旁白' }, 'success'),
]), '尾部旁白', 'an explicit trailing commentary remains the latest message, matching prior behavior')
assert.equal(resolveTurnFinalReplyText([
  event(s1, 1, 'agent_message', { id: 'a', text: '正式答复' }, 'success'),
  event(s1, 2, 'agent_message', { id: 'late', text: '迟到补充', postCompletion: true }, 'success'),
]), '正式答复', 'post-completion supplements do not replace the turn final reply')

// ---------------------------------------------------------------- 1b. P1-1: execution identity and late terminal snapshots
assert.equal(turnExecutionEventKey({ type: 'tool_call', payload: { id: 'bg-1', name: 'background_scan' } }), 'exec:bg-1')
assert.equal(turnExecutionEventKey({ type: 'tool_call', payload: { id: 7, name: 'background_scan' } }), 'exec:7', 'numeric ids are valid')
assert.equal(turnExecutionEventKey({ type: 'command_exec', payload: { id: 'bg-1' } }), 'exec:bg-1',
  'an ACP tool_call_update projected as command_exec keeps the same execution identity')
assert.equal(turnExecutionEventKey({ type: 'file_change', payload: { callId: '  file-1  ' } }), 'exec:file-1', 'callId is a fallback identity')
assert.equal(turnExecutionEventKey({ type: 'tool_call', payload: { id: 'img', name: 'image_generation' } }), undefined,
  'generated images are not execution work')
assert.equal(turnExecutionEventKey({ type: 'tool_call', payload: { id: '   ', name: 'read_file' } }), undefined, 'blank ids have no identity')
assert.equal(turnExecutionEventKey({ type: 'agent_message', payload: { id: 'm' } }), undefined)

const seenExecutions = new Set<string>()
const scanCall = (id: string): Pick<UAEvent, 'type' | 'payload'> => ({ type: 'tool_call', payload: { id, name: 'background_scan' } })
assert.equal(isNewTurnReplyExecutionBoundary(scanCall('bg-1'), seenExecutions), true)
assert.equal(isNewTurnReplyExecutionBoundary(scanCall('bg-1'), seenExecutions), false, 'the same execution id is not a new boundary')
assert.equal(isNewTurnReplyExecutionBoundary({ type: 'command_exec', payload: { id: 'bg-1' } }, seenExecutions), false,
  'a projection upgrade with the same id is still a late update')
assert.equal(isNewTurnReplyExecutionBoundary(scanCall('bg-2'), seenExecutions), true, 'a new id is a new boundary')
assert.equal(isNewTurnReplyExecutionBoundary(scanCall('bg-2'), seenExecutions), false)
assert.equal(isNewTurnReplyExecutionBoundary(scanCall(''), seenExecutions), true, 'id-less executions stay boundaries')
assert.equal(isNewTurnReplyExecutionBoundary({ type: 'agent_message', payload: { id: 'bg-1' } }, seenExecutions), false,
  'non-boundary events never mutate the seen set')
assert.equal(isNewTurnReplyExecutionBoundary({ type: 'user_message', payload: { text: '继续' } }, seenExecutions), true)

const lateToolEvents: UAEvent[] = [
  event(s1, 1, 'user_message', { text: '开始' }),
  event(s1, 2, 'turn_started', { turnId: 't' }),
  event(s1, 3, 'tool_call', { id: 'bg-1', name: 'background_scan' }, 'running'),
  event(s1, 4, 'agent_message', { id: 'main', text: '主报告' }, 'success'),
  event(s1, 5, 'tool_call', { id: 'bg-1', name: 'background_scan' }, 'success'),
  event(s1, 6, 'agent_message', { id: 'supplement', text: '\n\n补充确认' }, 'success'),
  event(s1, 7, 'turn_completed', { turnId: 't' }, 'success'),
]
assert.equal(resolveTurnFinalReplyText(lateToolEvents), '主报告\n\n补充确认',
  'a late success for the same background tool does not split the trailing reply group')
assert.equal(resolveTurnFinalReplyText(lateToolEvents.map(row => row.seq === 5
  ? event(s1, 5, 'command_exec', { id: 'bg-1', command: 'wait' }, 'success') : row)), '主报告\n\n补充确认',
  'the same id projected as command_exec is still a late update')
const lateToolNewId = lateToolEvents.map(row => row.seq === 5
  ? event(s1, 5, 'tool_call', { id: 'new-2', name: 'read_file' }, 'success') : row)
assert.equal(resolveTurnFinalReplyText(lateToolNewId), '\n\n补充确认',
  'a genuinely new execution still ends the reply group')
const crossAppendLateUpdate: UAEvent[] = [
  event(s1, 1, 'user_message', { text: '开始' }),
  event(s1, 2, 'turn_started', { turnId: 't' }),
  event(s1, 3, 'tool_call', { id: 'bg-1', name: 'background_scan' }, 'running'),
  event(s1, 4, 'user_message', { text: '追加要求', appendedToTurn: true }),
  event(s1, 5, 'agent_message', { id: 'main', text: '主报告' }, 'success'),
  event(s1, 6, 'command_exec', { id: 'bg-1', command: 'wait' }, 'success'),
  event(s1, 7, 'agent_message', { id: 'supplement', text: '\n\n补充确认' }, 'success'),
  event(s1, 8, 'turn_completed', { turnId: 't' }, 'success'),
]
assert.equal(resolveTurnFinalReplyText(crossAppendLateUpdate), '主报告\n\n补充确认',
  'a background tool completion across a user_append does not clear the main reply')


// ---------------------------------------------------------------- 2. renderer: A-class screenshot reproduction
const longMainReport = '## 主报告关键结论\n\n' +
  '已将末尾连续的非旁白回复合并为正文多段渲染，工具调用间隔仍然只取最后一段。'.repeat(8)
const supplement = '\n\n补充确认：以上改动只影响非旁白连续回复，工具间隔仍只取最后一段。'
const aSession = 'trailing-a'
const aMainSeq = 8
const aEvents: UAEvent[] = [
  event(aSession, 1, 'user_message', { text: '看下这里的补充确认，被当成final msg了' }),
  event(aSession, 2, 'turn_started', { turnId: 't-a' }),
  event(aSession, 3, 'tool_call', { id: 'a-read', turnId: 't-a', name: 'read_file' }, 'success'),
  event(aSession, 4, 'agent_message', { id: 'a-narration', turnId: 't-a', phase: 'commentary', text: '先读取当前实现确认结构' }, 'success'),
  event(aSession, 5, 'user_message', { id: 'a-append', turnId: 't-a', appendedToTurn: true, text: '继续，补上确认说明' }),
  event(aSession, 6, 'command_exec', { id: 'a-cmd', turnId: 't-a', command: 'rg resolveTurnFinalReplyText src' }, 'success'),
  event(aSession, 7, 'tool_call', { id: 'a-edit', turnId: 't-a', name: 'edit' }, 'success'),
  event(aSession, aMainSeq, 'agent_message', { id: 'a-main', turnId: 't-a', text: longMainReport }, 'success'),
  event(aSession, 9, 'reasoning', { id: 'a-think', turnId: 't-a', text: '整理补充说明并确认已在正文覆盖' }),
  event(aSession, 10, 'agent_message', { id: 'a-supplement', turnId: 't-a', text: supplement }, 'success'),
  event(aSession, 11, 'system_notice', { kind: 'info', text: 'Antigravity 本轮执行已结束' }, 'success'),
  event(aSession, 12, 'turn_completed', { turnId: 't-a' }, 'success'),
]
const aView = await renderEventStream(aEvents, 'idle', aSession, {
  setup: `
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async text => { window.__copiedText = text } } });
    window.__eventStreamProps = { onOpenReader: event => { window.__readerSeq = event.seq } };
  `,
  inspect: `(async () => {
    const tick = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));
    await tick(150);
    const response = document.querySelector('.turn-response');
    const fold = response.querySelector('.processed-fold');
    const foldInitiallyClosed = !!fold && fold.classList.contains('closed');
    if (foldInitiallyClosed) { fold.querySelector('.processed-head').click(); await tick(300); }
    fold?.querySelectorAll('.process-step-meta[aria-expanded="false"]').forEach(node => node.click());
    await tick(300);
    const replyNodes = [...response.children].filter(node => node.classList.contains('agent-msg'));
    const actionBars = response.querySelectorAll('.card.agent-msg .message-actions.agent');
    const foldBody = response.querySelector('.processed-body')?.textContent || '';
    const lastReply = replyNodes.at(-1);
    lastReply?.querySelector('.message-action.copy')?.click();
    await tick(80);
    lastReply?.querySelector('.message-action[aria-label="沉浸阅读"]')?.click();
    return {
      replyTexts: replyNodes.map(node => node.textContent),
      replySeqs: replyNodes.map(node => node.getAttribute('data-seq')),
      actionBars: actionBars.length,
      foldPresent: !!fold,
      foldInitiallyClosed,
      foldBody,
      processMarkdownInFold: [...response.querySelectorAll('.processed-body .process-step-markdown')].map(node => node.textContent).join('\\n'),
      copied: window.__copiedText,
      readerSeq: window.__readerSeq,
    };
  })()`,
})
assert.equal(aView.replySeqs.length, 2, 'the main report and the addendum render as two body replies')
assert.ok(aView.replySeqs[0] === String(aMainSeq) && aView.replySeqs[1] === '10', 'body replies keep chronological order')
assert.ok(aView.replyTexts[0].includes('主报告关键结论'), 'the main report stays in the body')
assert.ok(aView.replyTexts[1].includes('补充确认：以上改动只影响非旁白连续回复'), 'the addendum stays in the body')
assert.equal(aView.actionBars, 1, 'the merged reply group exposes exactly one action bar')
assert.equal(aView.foldPresent, true)
assert.equal(aView.foldInitiallyClosed, true, 'the completed turn keeps its execution folded by default')
assert.ok(aView.foldBody.includes('整理补充说明'), 'reasoning between the two replies stays inside 已处理: ' + JSON.stringify(aView))
assert.ok(aView.foldBody.includes('Antigravity 本轮执行已结束'), 'the trailing provider confirmation stays inside 已处理')
assert.ok(!aView.foldBody.includes('主报告关键结论'), 'the main report is not folded into 已处理')
assert.ok(!aView.foldBody.includes('补充确认：以上改动'), 'the addendum is not folded into 已处理')
assert.ok(!aView.processMarkdownInFold.includes('主报告关键结论') && !aView.processMarkdownInFold.includes('补充确认：以上改动'),
  'no duplicated markdown step for the body replies')
assert.equal(aView.copied, `${longMainReport.trim()}\n\n${supplement.trim()}`, 'copy includes both complete replies')
assert.equal(aView.readerSeq, aMainSeq, 'immersive reading opens the longer main report')

const aAvatarMarkup = renderToStaticMarkup(createElement(MessageAvatarContext.Provider,
  { value: { agentId: 'antigravity', adapter: 'antigravity' } },
  createElement(EventStream, { sessionId: aSession, status: 'idle', events: aEvents })))
assert.equal(count(aAvatarMarkup, /aria-label="AI"/g), 1, 'multiple consecutive body replies render the avatar only once')

// ---------------------------------------------------------------- 3. renderer: B-class short wait broadcast + long answer
const formalConclusion = '## 正式结论\n\n' +
  '已完成协议核对、事件投影与主进程消费方的联调，正式结论将完整展示在正文区。'.repeat(30)
const bSession = 'trailing-b'
const bFormalSeq = 5
const bEvents: UAEvent[] = [
  event(bSession, 1, 'user_message', { text: '写一份完整报告' }),
  event(bSession, 2, 'turn_started', { turnId: 't-b' }),
  event(bSession, 3, 'agent_message', { id: 'b-wait', turnId: 't-b', text: '正在写入…' }, 'success'),
  event(bSession, 4, 'reasoning', { id: 'b-think', turnId: 't-b', text: '整理正式报告结构' }),
  event(bSession, bFormalSeq, 'agent_message', { id: 'b-formal', turnId: 't-b', text: formalConclusion }, 'success'),
  event(bSession, 6, 'turn_completed', { turnId: 't-b' }, 'success'),
]
const bMarkup = render(bEvents, bSession)
assert.match(bMarkup, /正在写入…/, 'the short wait broadcast is not hidden')
assert.match(bMarkup, /正式结论/, 'the long formal conclusion is not folded away')
assert.ok(bMarkup.indexOf('正在写入…') < bMarkup.indexOf('正式结论'), 'body replies keep chronological order')
assert.equal(count(bMarkup, /reply-supplements/), 0, 'both replies belong to the body, not the supplement disclosure')
const bView = await renderEventStream(bEvents, 'idle', bSession, {
  setup: `window.__eventStreamProps = { onOpenReader: event => { window.__readerSeq = event.seq } };`,
  inspect: `(async () => {
    const tick = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));
    await tick(150);
    const response = document.querySelector('.turn-response');
    const replies = [...response.children].filter(node => node.classList.contains('agent-msg'));
    replies.at(-1)?.querySelector('.message-action[aria-label="沉浸阅读"]')?.click();
    return { replyCount: replies.length, readerSeq: window.__readerSeq };
  })()`,
})
assert.equal(bView.replyCount, 2, 'both B-class replies are visible in the body')
assert.equal(bView.readerSeq, bFormalSeq, 'immersive reading opens the longer formal conclusion')

// ---------------------------------------------------------------- 4. renderer: normal middle broadcast stays folded
const normalSession = 'trailing-normal'
const normalEvents: UAEvent[] = [
  event(normalSession, 1, 'user_message', { text: '执行并总结' }),
  event(normalSession, 2, 'turn_started', { turnId: 't-n' }),
  event(normalSession, 3, 'agent_message', { id: 'n-narration', turnId: 't-n', phase: 'commentary', text: '先检查构建状态' }, 'success'),
  event(normalSession, 4, 'command_exec', { id: 'n-cmd', turnId: 't-n', command: 'pnpm run build' }, 'success'),
  event(normalSession, 5, 'agent_message', { id: 'n-final', turnId: 't-n', text: '构建通过，最终总结如下。' }, 'success'),
  event(normalSession, 6, 'turn_completed', { turnId: 't-n' }, 'success'),
]
const normalMarkup = render(normalEvents, normalSession)
assert.match(normalMarkup, /构建通过，最终总结如下。/, 'the final summary stays in the body')
assert.doesNotMatch(normalMarkup, /先检查构建状态/, 'a reply separated by new execution work stays folded')
assert.match(normalMarkup, /processed-fold/, 'the earlier broadcast still has a 已处理 fold')

// ---------------------------------------------------------------- 5. renderer: duplicate/prefix-covered retry warnings
const retrySession = 'trailing-retry'
const retryEvents: UAEvent[] = [
  event(retrySession, 1, 'user_message', { text: '继续执行' }),
  event(retrySession, 2, 'turn_started', { turnId: 't-r' }),
  event(retrySession, 3, 'agent_message', { id: 'warn-1', turnId: 't-r', text: '⚠ interrupted' }, 'success'),
  event(retrySession, 4, 'agent_message', { id: 'warn-2', turnId: 't-r', text: '⚠ interrupted\n\n⚠ API error' }, 'success'),
  event(retrySession, 5, 'turn_completed', { turnId: 't-r' }, 'success'),
]
const retryMarkup = render(retryEvents, retrySession)
assert.equal(count(retryMarkup, /⚠ API error/g), 1, 'the duplicate retry warning renders once')
assert.doesNotMatch(retryMarkup, /processed-fold/, 'the deduped repeated warning never leaks into 已处理')

// ---------------------------------------------------------------- 6. explicit final_answer and Team complete stay authoritative
const explicitSession = 'trailing-explicit'
const explicitMarkup = render([
  event(explicitSession, 1, 'user_message', { text: '输出最终答复' }),
  event(explicitSession, 2, 'turn_started', { turnId: 't-e' }),
  event(explicitSession, 3, 'agent_message', { id: 'e-main', turnId: 't-e', phase: 'final_answer', text: '显式最终答复' }, 'success'),
  event(explicitSession, 4, 'agent_message', { id: 'e-extra', turnId: 't-e', text: '后续补充说明' }, 'success'),
  event(explicitSession, 5, 'turn_completed', { turnId: 't-e' }, 'success'),
], explicitSession)
assert.match(explicitMarkup, /显式最终答复/, 'the explicit final_answer remains the body reply')
assert.match(explicitMarkup, /reply-supplements[^]*后续补充说明/, 'later replies remain collapsed supplements')

const teamSession = 'trailing-team'
const teamProviderProps = {
  project: {
    id: 'team-trailing', runId: 1, status: 'waiting_user', archivedAt: undefined,
    assignments: [], interactions: [], artifacts: [], memberSessions: { leader: teamSession },
    team: { leaderMemberId: 'leader', members: [{ id: 'leader', role: { name: 'Leader' } }] },
  },
  sessions: [{ id: teamSession, status: 'idle' }],
  onOpenMember: () => {},
} as any
const renderTeam = (events: UAEvent[]): string => renderToStaticMarkup(createElement(
  TeamSessionProvider,
  teamProviderProps,
  createElement(EventStream, { sessionId: teamSession, status: 'idle', events }),
))

// Phase-less team leader (e.g. Antigravity): a short broadcast followed by update_steps before the
// main reply folds into 已处理 so only the real main reply renders in the body.
const teamBroadcastMarkup = renderTeam([
  event(teamSession, 1, 'user_message', { text: '完成团队任务' }),
  event(teamSession, 2, 'agent_message', { id: 'team-wip', phase: 'commentary', text: '正在收尾' }, 'success'),
  event(teamSession, 3, 'command_exec', { id: 'team-verify', command: 'git status' }, 'success'),
  event(teamSession, 4, 'tool_call', { id: 'team-complete', name: 'uniagent_team', input: { action: 'complete' } }, 'success'),
  event(teamSession, 5, 'agent_message', { id: 'team-broadcast', text: '已刷新产物并完成团队项目收口。' }, 'success'),
  event(teamSession, 6, 'tool_call', { id: 'team-steps', name: 'update_steps', input: { steps: [] } }, 'success'),
  event(teamSession, 7, 'agent_message', { id: 'team-main', text: '团队最终主报告' }, 'success'),
  event(teamSession, 8, 'turn_completed', { turnId: 'team-turn' }, 'success'),
])
assert.match(teamBroadcastMarkup, /团队最终主报告/, 'Team complete with update_steps keeps the real main reply in the body')
assert.doesNotMatch(teamBroadcastMarkup, /reply-supplements/, 'Team complete with update_steps must not collapse the real main reply into supplements')
assert.match(teamBroadcastMarkup, /processed-fold/, 'the completed team turn folds the progress broadcast and closing tools')

// Phase-less team leader: an autonomous wakeup after turn_completed stays collapsed in supplements.
const teamWakeupSuppMarkup = renderTeam([
  event(teamSession, 1, 'user_message', { text: '完成团队任务' }),
  event(teamSession, 2, 'tool_call', { id: 'team-complete', name: 'uniagent_team', input: { action: 'complete' } }, 'success'),
  event(teamSession, 3, 'agent_message', { id: 'team-main', text: '团队最终答复' }, 'success'),
  event(teamSession, 4, 'turn_completed', { turnId: 'team-turn-1' }, 'success'),
  event(teamSession, 5, 'turn_started', { turnId: 'team-turn-2' }),
  event(teamSession, 6, 'agent_message', { id: 'team-extra', text: '团队后续补充' }, 'success'),
  event(teamSession, 7, 'turn_completed', { turnId: 'team-turn-2' }, 'success'),
])
assert.match(teamWakeupSuppMarkup, /团队最终答复/, 'Team complete keeps the pre-completion main reply in the body')
assert.match(teamWakeupSuppMarkup, /reply-supplements[^]*团队后续补充/, 'autonomous wakeup after turn_completed stays in supplements')

// Explicit phase="final_answer" in a team session keeps later replies in supplements.
const teamExplicitMarkup = renderTeam([
  event(teamSession, 1, 'user_message', { text: '完成团队任务' }),
  event(teamSession, 2, 'tool_call', { id: 'team-complete', name: 'uniagent_team', input: { action: 'complete' } }, 'success'),
  event(teamSession, 3, 'agent_message', { id: 'team-final', phase: 'final_answer', text: '显式团队最终答复' }, 'success'),
  event(teamSession, 4, 'agent_message', { id: 'team-extra', text: '显式团队后续补充' }, 'success'),
  event(teamSession, 5, 'turn_completed', { turnId: 'team-turn' }, 'success'),
])
assert.match(teamExplicitMarkup, /显式团队最终答复/, 'explicit final_answer in Team complete stays in the body')
assert.match(teamExplicitMarkup, /reply-supplements[^]*显式团队后续补充/, 'explicit final_answer in Team complete keeps later replies as supplements')

// P1-2 (queue wait rebuild): retainCompletedQueueWait splits chains with queue_status and drops
// superseded queue snapshots; completionSegmentCount must stay aligned across both growth and shrink.
const queueSession = 'trailing-queue'
const queueSplitTwoRepliesMarkup = render([
  event(queueSession, 1, 'user_message', { text: '排队后输出两段' }),
  event(queueSession, 2, 'queue_status', { id: 'q-split-1', queue: { state: 'waiting', startedAt: 1200, waitedMs: 0, position: 2 } }, 'running'),
  event(queueSession, 3, 'queue_status', { id: 'q-split-1', queue: { state: 'ready', waitedMs: 300, acquired: true } }, 'success'),
  event(queueSession, 4, 'tool_call', { id: 'q-split-tool', name: 'read_file' }, 'success'),
  event(queueSession, 5, 'agent_message', { id: 'q-split-a', text: '排队后第一段正文' }, 'success'),
  event(queueSession, 6, 'agent_message', { id: 'q-split-b', text: '排队后第二段正文' }, 'success'),
  event(queueSession, 7, 'turn_completed', { turnId: 'q-split-turn' }, 'success'),
], queueSession)
assert.match(queueSplitTwoRepliesMarkup, /排队后第一段正文[\s\S]*排队后第二段正文/, 'queue split keeps both trailing replies in the body')
assert.doesNotMatch(queueSplitTwoRepliesMarkup, /reply-supplements/, 'queue split must not misclassify the second body reply as a supplement')

const queueSplitPostCompletionMarkup = render([
  event(queueSession, 1, 'user_message', { text: '排队后主回复与补充' }),
  event(queueSession, 2, 'queue_status', { id: 'q-split-2', queue: { state: 'waiting', startedAt: 1200, waitedMs: 0, position: 1 } }, 'running'),
  event(queueSession, 3, 'tool_call', { id: 'q-split-2-tool', name: 'read_file' }, 'success'),
  event(queueSession, 4, 'agent_message', { id: 'q-split-2-main', text: '排队后主报告正文' }, 'success'),
  event(queueSession, 5, 'turn_completed', { turnId: 'q-split-2-turn' }, 'success'),
  event(queueSession, 6, 'agent_message', { id: 'q-split-2-supp', text: '迟到的补充消息', postCompletion: true }, 'success'),
], queueSession)
assert.match(queueSplitPostCompletionMarkup, /排队后主报告正文[\s\S]*reply-supplements[\s\S]*迟到的补充消息/,
  'queue split keeps the pre-completion main report in the body and postCompletion in supplements')
assert.doesNotMatch(queueSplitPostCompletionMarkup.split('class="reply-supplements"')[0], /迟到的补充消息/,
  'postCompletion reply does not become the primary body reply after queue split')

const queueInferredSingleMarkup = render([
  event(queueSession, 1, 'user_message', { text: '排队后推断完成' }),
  event(queueSession, 2, 'queue_status', { id: 'q-inferred', queue: { state: 'waiting', startedAt: 1200, waitedMs: 0, position: 1 } }, 'running'),
  event(queueSession, 3, 'tool_call', { id: 'q-inferred-tool', name: 'read_file' }, 'success'),
  event(queueSession, 4, 'agent_message', { id: 'q-inferred-main', text: '推断完成的唯一正文' }, 'success'),
  event(queueSession, 5, 'turn_completed', { id: 'q-inferred-turn', inferred: true }, 'success'),
], queueSession)
assert.match(queueInferredSingleMarkup, /推断完成的唯一正文/, 'inferred completion after queue split keeps the main reply visible')
assert.doesNotMatch(queueInferredSingleMarkup, /turn-interrupted-body/, 'inferred completion after queue split is not misclassified as interrupted')

const queueShrinkMarkup = render([
  event(queueSession, 1, 'user_message', { text: '丢弃旧排队快照' }),
  event(queueSession, 2, 'queue_status', { id: 'q-dup', queue: { state: 'waiting', startedAt: 1200, waitedMs: 0, position: 3 } }, 'running'),
  event(queueSession, 3, 'agent_message', { id: 'q-mid', phase: 'commentary', text: '等待中旁白' }, 'success'),
  event(queueSession, 4, 'queue_status', { id: 'q-dup', queue: { state: 'ready', waitedMs: 400, acquired: true } }, 'success'),
  event(queueSession, 5, 'agent_message', { id: 'q-final', text: '旧快照裁剪后的主报告' }, 'success'),
  event(queueSession, 6, 'turn_completed', { turnId: 'q-shrink-turn' }, 'success'),
  event(queueSession, 7, 'agent_message', { id: 'q-shrink-supp', text: '裁剪场景补充信息', postCompletion: true }, 'success'),
], queueSession)
assert.match(queueShrinkMarkup, /旧快照裁剪后的主报告[\s\S]*reply-supplements[\s\S]*裁剪场景补充信息/,
  'dropping an earlier duplicate queue segment keeps completionSegmentCount aligned at the true turn end')

// ---------------------------------------------------------------- 6b. P1-1 renderer: late background tool terminal update
const lateMainReport = '## 后台扫描主报告\n\n' + '后台扫描仍在执行，先给出当前结论。'.repeat(6)
const lateSupplement = '\n\n补充确认：扫描已完成，结论与主报告一致。'
const lateSession = 'trailing-late'
const lateMainSeq = 4
const lateEvents: UAEvent[] = [
  event(lateSession, 1, 'user_message', { text: '运行后台扫描并汇报' }),
  event(lateSession, 2, 'turn_started', { turnId: 't-late' }),
  event(lateSession, 3, 'tool_call', { id: 'bg-1', turnId: 't-late', name: 'background_scan' }, 'running'),
  event(lateSession, lateMainSeq, 'agent_message', { id: 'late-main', turnId: 't-late', text: lateMainReport }, 'success'),
  event(lateSession, 5, 'tool_call', { id: 'bg-1', turnId: 't-late', name: 'background_scan' }, 'success'),
  event(lateSession, 6, 'agent_message', { id: 'late-supplement', turnId: 't-late', text: lateSupplement }, 'success'),
  event(lateSession, 7, 'turn_completed', { turnId: 't-late' }, 'success'),
]
const lateView = await renderEventStream(lateEvents, 'idle', lateSession, {
  inspect: `(async () => {
    const tick = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));
    await tick(150);
    const response = document.querySelector('.turn-response');
    const fold = response.querySelector('.processed-fold');
    if (fold && fold.classList.contains('closed')) { fold.querySelector('.processed-head').click(); await tick(300); }
    fold?.querySelectorAll('.process-step-meta[aria-expanded="false"]').forEach(node => node.click());
    await tick(300);
    const replyNodes = [...response.children].filter(node => node.classList.contains('agent-msg'));
    const foldBody = response.querySelector('.processed-body')?.textContent || '';
    return {
      replyTexts: replyNodes.map(node => node.textContent),
      replySeqs: replyNodes.map(node => node.getAttribute('data-seq')),
      foldBody,
      foldBeforeReplies: !!fold && replyNodes.length > 0 &&
        [...response.children].indexOf(fold) < [...response.children].indexOf(replyNodes[0]),
      processStepTitles: [...response.querySelectorAll('.process-step-markdown')].map(node => node.textContent).join('\\n'),
    };
  })()`,
})
assert.equal(lateView.replySeqs.length, 2, 'a late same-id tool completion keeps both trailing body replies')
assert.ok(lateView.replyTexts[0].includes('后台扫描主报告'), 'the main report stays in the body')
assert.ok(lateView.replyTexts[1].includes('补充确认：扫描已完成'), 'the addendum stays in the body')
assert.ok(lateView.foldBody.includes('background_scan'), 'the late tool terminal update stays in 已处理')
assert.ok(!lateView.foldBody.includes('后台扫描主报告'), 'the late tool update does not drag the main report into 已处理')
assert.ok(!lateView.foldBody.includes('补充确认：扫描已完成'), 'the late tool update does not drag the addendum into 已处理')
assert.equal(lateView.foldBeforeReplies, true, 'the process timeline renders above the merged body replies')
assert.ok(!lateView.processStepTitles.includes('后台扫描主报告'), 'the main report is not demoted to a process step title')

// Only a late terminal update (no addendum): the main reply must not become an interrupted turn.
const lateOnlyMarkup = render([
  event(lateSession, 1, 'user_message', { text: '运行后台扫描并汇报' }),
  event(lateSession, 2, 'turn_started', { turnId: 't-late-only' }),
  event(lateSession, 3, 'tool_call', { id: 'bg-1', turnId: 't-late-only', name: 'background_scan' }, 'running'),
  event(lateSession, 4, 'agent_message', { id: 'late-only-main', turnId: 't-late-only', text: '后台扫描主报告结论' }, 'success'),
  event(lateSession, 5, 'tool_call', { id: 'bg-1', turnId: 't-late-only', name: 'background_scan' }, 'success'),
  event(lateSession, 6, 'turn_completed', { turnId: 't-late-only' }, 'success'),
], lateSession)
assert.match(lateOnlyMarkup, /后台扫描主报告结论/, 'a late tool terminal update keeps the main reply as the final output')
assert.doesNotMatch(lateOnlyMarkup, /turn-interrupted-body/, 'the turn is not mistaken for an interrupted turn')

// A genuinely new execution id still folds the earlier narration.
const newWorkMarkup = render([
  event(lateSession, 1, 'user_message', { text: '运行后台扫描并汇报' }),
  event(lateSession, 2, 'turn_started', { turnId: 't-new-work' }),
  event(lateSession, 3, 'tool_call', { id: 'bg-1', turnId: 't-new-work', name: 'background_scan' }, 'running'),
  event(lateSession, 4, 'agent_message', { id: 'new-work-main', turnId: 't-new-work', text: '后台扫描主报告结论' }, 'success'),
  event(lateSession, 5, 'tool_call', { id: 'bg-1', turnId: 't-new-work', name: 'background_scan' }, 'success'),
  event(lateSession, 6, 'tool_call', { id: 'new-2', turnId: 't-new-work', name: 'read_file' }, 'running'),
  event(lateSession, 7, 'agent_message', { id: 'new-work-supplement', turnId: 't-new-work', text: '补充确认：读取完成。' }, 'success'),
  event(lateSession, 8, 'turn_completed', { turnId: 't-new-work' }, 'success'),
], lateSession)
assert.match(newWorkMarkup, /补充确认：读取完成。/, 'the last reply after the new execution stays in the body')
assert.doesNotMatch(newWorkMarkup, /后台扫描主报告结论/, 'a genuinely new execution id still folds the earlier narration')
assert.match(newWorkMarkup, /processed-fold/, 'the folded narration keeps its 已处理 block')

// ---------------------------------------------------------------- 6c. P1-2 renderer: LiveTurn keeps the trailing body group
const liveSession = 'trailing-live'
const liveMainSeq = 4
const liveEvents = (supplementState: UAEvent['state']): UAEvent[] => [
  event(liveSession, 1, 'user_message', { text: '后台扫描期间继续输出' }),
  event(liveSession, 2, 'turn_started', { turnId: 't-live' }),
  event(liveSession, 3, 'tool_call', { id: 'bg-1', turnId: 't-live', name: 'background_scan' }, 'running'),
  event(liveSession, liveMainSeq, 'agent_message', { id: 'live-main', turnId: 't-live', text: '主回复：后台扫描仍在进行，先给出当前结论。' }, 'success'),
  event(liveSession, 5, 'tool_call', { id: 'bg-1', turnId: 't-live', name: 'background_scan' }, 'success'),
  event(liveSession, 6, 'agent_message', { id: 'live-supplement', turnId: 't-live', text: supplementState === 'running' ? '补充确认：正在生成后续说明…' : '\n\n补充确认：扫描已完成。' }, supplementState,),
]
const liveView = await renderEventStream(liveEvents('success'), 'running', liveSession, {
  inspect: `(async () => {
    const tick = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));
    await tick(150);
    const response = document.querySelector('.turn-response');
    const replies = [...response.children].filter(node => node.classList.contains('agent-msg'));
    return {
      replyTexts: replies.map(node => node.textContent),
      replySeqs: replies.map(node => node.getAttribute('data-seq')),
      processStepTitles: [...response.querySelectorAll('.process-step-markdown')].map(node => node.textContent).join('\\n'),
      processStepCount: response.querySelectorAll('.process-step').length,
    };
  })()`,
})
assert.equal(liveView.replySeqs.length, 2, 'LiveTurn renders both stable trailing replies in the body')
assert.ok(liveView.replyTexts[0].includes('主回复：后台扫描仍在进行'), 'LiveTurn keeps the main reply out of the process step')
assert.ok(liveView.replyTexts[1].includes('补充确认：扫描已完成'), 'LiveTurn renders the addendum after the main reply')
assert.ok(!liveView.processStepTitles.includes('主回复：后台扫描仍在进行'), 'LiveTurn never demotes the main reply to a process step title')

const liveStreamingView = await renderEventStream(liveEvents('running'), 'running', liveSession, {
  inspect: `(async () => {
    const tick = (ms = 80) => new Promise(resolve => setTimeout(resolve, ms));
    await tick(150);
    const response = document.querySelector('.turn-response');
    const replies = [...response.children].filter(node => node.classList.contains('agent-msg'));
    return {
      replyTexts: replies.map(node => node.textContent),
      cursors: response.querySelectorAll('.card.agent-msg .stream-cursor').length,
      lastIsStreaming: replies.at(-1)?.classList.contains('streaming') || false,
      processStepTitles: [...response.querySelectorAll('.process-step-markdown')].map(node => node.textContent).join('\\n'),
    };
  })()`,
})
assert.equal(liveStreamingView.replyTexts.length, 2, 'a streaming addendum does not demote the stable main reply')
assert.ok(liveStreamingView.replyTexts[0].includes('主回复：后台扫描仍在进行'), 'the stable main reply stays in the body while the addendum streams')
assert.ok(liveStreamingView.replyTexts[1].includes('补充确认：正在生成'), 'the streaming addendum follows the main reply')
assert.equal(liveStreamingView.cursors, 1, 'the streaming addendum keeps its live cursor')
assert.equal(liveStreamingView.lastIsStreaming, true)
assert.ok(!liveStreamingView.processStepTitles.includes('主回复：后台扫描仍在进行'), 'the stable main reply is never a process step title')

const liveAvatarMarkup = renderToStaticMarkup(createElement(MessageAvatarContext.Provider,
  { value: { agentId: 'antigravity', adapter: 'antigravity' } },
  createElement(EventStream, { sessionId: liveSession, status: 'running', events: liveEvents('success') })))
assert.equal(count(liveAvatarMarkup, /aria-label="AI"/g), 1, 'consecutive live body replies render the avatar only once')

const userAppendMarkup = render([
  event(liveSession, 1, 'user_message', { text: '先给结论' }),
  event(liveSession, 2, 'turn_started', { turnId: 't-append' }),
  event(liveSession, 3, 'agent_message', { id: 'append-main', turnId: 't-append', text: '第一段结论' }, 'success'),
  event(liveSession, 4, 'user_message', { id: 'append-input', turnId: 't-append', appendedToTurn: true, text: '再补充一个要求' }),
], liveSession, 'running')
assert.match(userAppendMarkup, /再补充一个要求/, 'a running turn keeps the user append visible after a reply')


// ---------------------------------------------------------------- 7. main process consumers
const session: Session = { id: 'main', title: 'main', config: { agentId: 'codex' }, createdAt: 1, updatedAt: 1, status: 'idle' }
const history = (rows: UAEvent[]): Orchestrator => Object.assign(Object.create(Orchestrator.prototype), {
  sessions: new Map([[session.id, session]]),
  events: new Map([[session.id, rows]]),
}) as Orchestrator
const mainSession = session.id
const mainNoGap = [
  event(mainSession, 1, 'user_message', { text: '开始' }),
  event(mainSession, 2, 'turn_started', { turnId: 'm1' }),
  event(mainSession, 3, 'agent_message', { id: 'm-a', text: '主报告正文' }, 'success'),
  event(mainSession, 4, 'reasoning', { id: 'm-think', text: '整理补充' }),
  event(mainSession, 5, 'agent_message', { id: 'm-b', text: '\n\n补充确认：保持范围。' }, 'success'),
  event(mainSession, 6, 'turn_completed', { turnId: 'm1' }, 'success'),
]
const noGapHost = history(mainNoGap)
assert.equal(noGapHost.latestAgentMessageText(mainSession), '主报告正文\n\n补充确认：保持范围。',
  'latestAgentMessageText merges trailing replies without execution work')
assert.equal(noGapHost.currentTurnAgentMessageText(mainSession, 6), '主报告正文\n\n补充确认：保持范围。',
  'currentTurnAgentMessageText merges the same turn replies')
assert.equal(noGapHost.currentTurnAgentMessageText(mainSession, 4), '主报告正文', 'beforeSeq still bounds the current turn window')
const mainToolGap = mainNoGap.flatMap(row => row.seq === 4
  ? [event(mainSession, 4, 'tool_call', { id: 'm-tool', name: 'read_file' }, 'success')]
  : [row])
const toolGapHost = history(mainToolGap)
assert.equal(toolGapHost.latestAgentMessageText(mainSession), '\n\n补充确认：保持范围。', 'a tool boundary keeps only the last reply')
assert.equal(toolGapHost.currentTurnAgentMessageText(mainSession, 6), '\n\n补充确认：保持范围。')
assert.equal(history([
  event(mainSession, 1, 'agent_message', { id: 'old', text: '上一轮回复' }, 'success'),
  event(mainSession, 2, 'user_message', { text: '新一轮输入' }),
]).currentTurnAgentMessageText(mainSession, 10), '', 'a turn with no output must not inherit old replies')
assert.equal(history([
  event(mainSession, 1, 'user_message', { text: '开始' }),
  event(mainSession, 2, 'agent_message', { id: 'q', text: '⚠ interrupted' }, 'success'),
  event(mainSession, 3, 'agent_message', { id: 'q2', text: '⚠ interrupted\n\n⚠ API error' }, 'success'),
]).latestAgentMessageText(mainSession), '⚠ interrupted\n\n⚠ API error', 'duplicate retry warnings dedupe in the main process')
assert.equal(history([
  event(mainSession, 1, 'agent_message', { id: 'f', phase: 'final_answer', text: '明确最终答复' }, 'success'),
  event(mainSession, 2, 'agent_message', { id: 's', text: '后续补充' }, 'success'),
]).latestAgentMessageText(mainSession), '明确最终答复', 'an explicit final_answer stays authoritative')

// P1-1: the same background execution id keeps the merged main reply in every consumer.
const lateUpdateHost = history(lateToolEvents)
assert.equal(lateUpdateHost.latestAgentMessageText(mainSession), '主报告\n\n补充确认',
  'Orchestrator keeps the merged reply after a late same-id tool terminal update')
assert.equal(lateUpdateHost.currentTurnAgentMessageText(mainSession, 7), '主报告\n\n补充确认',
  'Orchestrator current-turn read keeps the merged reply after a late tool terminal update')
assert.equal(history(lateToolEvents.map(row => row.seq === 5
  ? event(s1, 5, 'command_exec', { id: 'bg-1', command: 'wait' }, 'success') : row)).latestAgentMessageText(mainSession),
  '主报告\n\n补充确认', 'Orchestrator ignores a same-id projection upgrade as a new boundary')
assert.equal(history(crossAppendLateUpdate).latestAgentMessageText(mainSession), '主报告\n\n补充确认',
  'Orchestrator keeps the main reply across a user_append late tool update')
assert.equal(history(crossAppendLateUpdate).currentTurnAgentMessageText(mainSession, 8), '主报告\n\n补充确认',
  'Orchestrator current-turn read keeps the main reply across a user_append late tool update')
assert.equal(history(lateToolNewId).latestAgentMessageText(mainSession), '\n\n补充确认',
  'Orchestrator still cuts the reply group at a genuinely new execution id')


// QuickReplyService: suggestions are generated from the merged final answer.
const quickSession: Session = { id: 'quick', title: 'quick', status: 'completed', createdAt: 1, config: { agentId: 'codex' } }
const quickAgent = { id: 'claude', name: 'Claude', adapter: 'claude', installed: true,
  models: [{ id: 'small', label: 'Small', efforts: [] }], capabilities: { startupSystemPrompt: true, modelSelect: true } } as any
const prompts: string[] = []
const quickService = new QuickReplyService({
  session: id => id === quickSession.id ? quickSession : undefined,
  agents: () => [quickAgent],
  config: () => ({ enabled: true, model: { enabled: true, agentId: 'claude', model: 'small' } }),
  publish: () => {},
  generate: async (_agent, _config, prompt) => { prompts.push(prompt); return JSON.stringify({ replies: [] }) },
})
let quickSeq = 0
const quickEvent = (type: UAEvent['type'], payload: Record<string, unknown> = {}, state: UAEvent['state'] = 'success'): UAEvent =>
  ({ sessionId: quickSession.id, seq: ++quickSeq, ts: quickSeq, type, payload, state })
const quickTick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))
quickService.observe(quickEvent('user_message', { text: '实施修复' }))
quickService.accepted(quickSession.id)
quickService.observe(quickEvent('turn_started', { turnId: 'q1' }))
quickService.observe(quickEvent('agent_message', { id: 'q-main', text: '主报告正文' }))
quickService.observe(quickEvent('reasoning', { id: 'q-think', text: '整理补充' }))
quickService.observe(quickEvent('agent_message', { id: 'q-supplement', text: '\n\n补充确认：保持范围。' }))
quickService.observe(quickEvent('turn_completed', { turnId: 'q1' }))
await quickTick(); await quickTick()
assert.match(prompts.at(-1) || '', /主报告正文 补充确认：保持范围。/, 'quick replies see both merged trailing replies')
quickService.observe(quickEvent('user_message', { text: '再来一次' }))
quickService.accepted(quickSession.id)
quickService.observe(quickEvent('turn_started', { turnId: 'q2' }))
quickService.observe(quickEvent('agent_message', { id: 'q-narration', text: '正在执行' }))
quickService.observe(quickEvent('command_exec', { id: 'q-cmd', command: 'pnpm run test' }))
quickService.observe(quickEvent('agent_message', { id: 'q-final', text: '执行完成' }))
quickService.observe(quickEvent('turn_completed', { turnId: 'q2' }))
await quickTick(); await quickTick()
assert.match(prompts.at(-1) || '', /执行完成/, 'a tool boundary keeps the last reply for quick replies')
assert.ok(!(prompts.at(-1) || '').includes('正在执行'), 'the pre-tool narration never leaks into quick replies')
quickService.observe(quickEvent('user_message', { text: '显式最终答复' }))
quickService.accepted(quickSession.id)
quickService.observe(quickEvent('turn_started', { turnId: 'q3' }))
quickService.observe(quickEvent('agent_message', { id: 'q-explicit', phase: 'final_answer', text: '明确最终答复' }))
quickService.observe(quickEvent('agent_message', { id: 'q-after', text: '后续补述' }))
quickService.observe(quickEvent('turn_completed', { turnId: 'q3' }))
await quickTick(); await quickTick()
assert.match(prompts.at(-1) || '', /明确最终答复/, 'an explicit final_answer wins for quick replies')
assert.ok(!(prompts.at(-1) || '').includes('后续补述'), 'replies after an explicit final answer do not replace it')
// P1-1: a late terminal update for the same background tool keeps the merged main reply.
quickService.observe(quickEvent('user_message', { text: '后台扫描并汇报' }))
quickService.accepted(quickSession.id)
quickService.observe(quickEvent('turn_started', { turnId: 'q4' }))
quickService.observe(quickEvent('tool_call', { id: 'q-bg', name: 'background_scan' }, 'running'))
quickService.observe(quickEvent('agent_message', { id: 'q-bg-main', text: '主报告正文' }))
quickService.observe(quickEvent('command_exec', { id: 'q-bg', command: 'wait-for-scan' }))
quickService.observe(quickEvent('agent_message', { id: 'q-bg-supplement', text: '\n\n补充确认：扫描完成。' }))
quickService.observe(quickEvent('turn_completed', { turnId: 'q4' }))
await quickTick(); await quickTick()
assert.match(prompts.at(-1) || '', /主报告正文 补充确认：扫描完成。/, 'a same-id late tool update keeps the merged quick reply')
quickService.observe(quickEvent('user_message', { text: '新工具再执行' }))
quickService.accepted(quickSession.id)
quickService.observe(quickEvent('turn_started', { turnId: 'q5' }))
quickService.observe(quickEvent('agent_message', { id: 'q-new-narration', text: '前期播报' }))
quickService.observe(quickEvent('tool_call', { id: 'q-new', name: 'read_file' }))
quickService.observe(quickEvent('agent_message', { id: 'q-new-final', text: '工具执行完成' }))
quickService.observe(quickEvent('turn_completed', { turnId: 'q5' }))
await quickTick(); await quickTick()
assert.match(prompts.at(-1) || '', /工具执行完成/, 'a new execution id keeps the last reply for quick replies')
assert.ok(!(prompts.at(-1) || '').includes('前期播报'), 'a new execution id still drops the earlier narration')
// Across a user_append the started background execution completes first; the later
// reply group must still merge instead of being cleared by the terminal snapshot.
quickService.observe(quickEvent('user_message', { text: '追加前的消息' }))
quickService.accepted(quickSession.id)
quickService.observe(quickEvent('turn_started', { turnId: 'q6' }))
quickService.observe(quickEvent('tool_call', { id: 'q-bg-append', name: 'background_scan' }, 'running'))
quickService.observe(quickEvent('agent_message', { id: 'q-before-append', text: '追加前主报告' }))
quickService.observe(quickEvent('user_message', { text: '追加要求', appendedToTurn: true }))
quickService.accepted(quickSession.id)
quickService.observe(quickEvent('agent_message', { id: 'q-after-append', text: '追加后主报告' }))
quickService.observe(quickEvent('command_exec', { id: 'q-bg-append', command: 'wait' }))
quickService.observe(quickEvent('agent_message', { id: 'q-after-append-supplement', text: '\n\n追加后补充确认' }))
quickService.observe(quickEvent('turn_completed', { turnId: 'q6' }))
await quickTick(); await quickTick()
assert.match(prompts.at(-1) || '', /追加后主报告 追加后补充确认/,
  'a background tool completion across a user_append keeps the post-append merged quick reply')
await quickService.close()

// taskTitleHistory: merged finalResponse for tool-free trailing replies, last segment after tools.
const titleHistory = taskTitleHistory([
  event('title', 1, 'user_message', { text: '第一轮' }),
  event('title', 2, 'agent_message', { id: 'h-a', text: '第一轮主报告' }, 'success'),
  event('title', 3, 'reasoning', { id: 'h-think', text: '整理补充' }),
  event('title', 4, 'agent_message', { id: 'h-b', text: '\n\n第一轮补充确认' }, 'success'),
  event('title', 5, 'turn_completed', {}, 'success'),
  event('title', 6, 'user_message', { text: '第二轮' }),
  event('title', 7, 'agent_message', { id: 'h-c', text: '前期播报' }, 'success'),
  event('title', 8, 'command_exec', { id: 'h-tool', command: 'pnpm test' }, 'success'),
  event('title', 9, 'agent_message', { id: 'h-d', text: '第二轮结论' }, 'success'),
  event('title', 10, 'turn_completed', {}, 'success'),
], 'title')
assert.equal(titleHistory[0]?.finalResponse, '第一轮主报告\n\n第一轮补充确认', 'task title history merges tool-free trailing replies')
assert.equal(titleHistory[1]?.finalResponse, '第二轮结论', 'task title history only keeps the last segment after tools')
// P1-1: late same-id tool updates and cross-user_append updates keep the merged reply.
const titleLateHistory = taskTitleHistory([
  event('title-late', 1, 'user_message', { text: '第一轮' }),
  event('title-late', 2, 'turn_started', { turnId: 'h1' }),
  event('title-late', 3, 'tool_call', { id: 'bg-1', name: 'background_scan' }, 'running'),
  event('title-late', 4, 'agent_message', { id: 't-main', text: '主报告' }, 'success'),
  event('title-late', 5, 'command_exec', { id: 'bg-1', command: 'wait' }, 'success'),
  event('title-late', 6, 'agent_message', { id: 't-supplement', text: '\n\n补充确认' }, 'success'),
  event('title-late', 7, 'turn_completed', {}, 'success'),
], 'title-late')
assert.equal(titleLateHistory[0]?.finalResponse, '主报告\n\n补充确认', 'task title history ignores a same-id late tool update')
const titleAppendHistory = taskTitleHistory([
  event('title-append', 1, 'user_message', { text: '第一轮' }),
  event('title-append', 2, 'turn_started', { turnId: 'h2' }),
  event('title-append', 3, 'tool_call', { id: 'bg-2', name: 'background_scan' }, 'running'),
  event('title-append', 4, 'user_message', { text: '追加要求', appendedToTurn: true }),
  event('title-append', 5, 'agent_message', { id: 'a-main', text: '追加后主报告' }, 'success'),
  event('title-append', 6, 'command_exec', { id: 'bg-2', command: 'wait' }, 'success'),
  event('title-append', 7, 'agent_message', { id: 'a-supplement', text: '\n\n追加后补充确认' }, 'success'),
  event('title-append', 8, 'turn_completed', {}, 'success'),
], 'title-append')
assert.equal(titleAppendHistory.at(-1)?.finalResponse, '追加后主报告\n\n追加后补充确认',
  'task title history keeps the main reply across a user_append late tool update')
assert.equal(titleAppendHistory.length, 2, 'the appended user message keeps its existing turn entry')


// TaskTitleIntegration: previousResponse / completed use the merged trailing replies.
const integrationCalls: any[] = []
const integration = new TaskTitleIntegration({
  accepted: (...args: any[]) => integrationCalls.push(['accepted', ...args]),
  responded: (...args: any[]) => integrationCalls.push(['responded', ...args]),
  completed: (...args: any[]) => integrationCalls.push(['completed', ...args]),
  cancel: (...args: any[]) => integrationCalls.push(['cancel', ...args]),
}, id => id === session.id ? session : undefined)
let integrationSeq = 0
const integrationEvent = (type: UAEvent['type'], payload: Record<string, unknown> = {}, state?: UAEvent['state']): UAEvent =>
  ({ sessionId: session.id, seq: ++integrationSeq, ts: integrationSeq, type, ...(state ? { state } : {}), payload })
integration.observe(integrationEvent('user_message', { text: '第一轮' }))
integration.accepted(session.id)
integration.observe(integrationEvent('agent_message', { id: 'i-a', text: '第一轮主报告' }, 'success'))
integration.observe(integrationEvent('reasoning', { id: 'i-think' }))
integration.observe(integrationEvent('agent_message', { id: 'i-b', text: '\n\n第一轮补充确认' }, 'success'))
integration.observe(integrationEvent('turn_completed', { turnId: 'i1' }, 'success'))
const completedCalls = integrationCalls.filter(call => call[0] === 'completed')
assert.equal(completedCalls.length, 1)
assert.equal(completedCalls[0][2], '第一轮主报告\n\n第一轮补充确认', 'TaskTitleIntegration merges tool-free trailing replies')
integration.observe(integrationEvent('user_message', { text: '第二轮' }))
integration.accepted(session.id)
const acceptedCalls = integrationCalls.filter(call => call[0] === 'accepted')
assert.equal(acceptedCalls.at(-1)[3].previousAssistantResponse, '第一轮主报告\n\n第一轮补充确认',
  'TaskTitleIntegration passes the merged prior answer as previousResponse')
integration.observe(integrationEvent('agent_message', { id: 'i-c', text: '前期播报' }, 'success'))
integration.observe(integrationEvent('command_exec', { id: 'i-cmd' }, 'success'))
integration.observe(integrationEvent('agent_message', { id: 'i-d', text: '第二轮结论' }, 'success'))
integration.observe(integrationEvent('turn_completed', { turnId: 'i2' }, 'success'))
assert.equal(integrationCalls.filter(call => call[0] === 'completed').at(-1)[2], '第二轮结论',
  'TaskTitleIntegration only reports the last segment after tools')
integration.observe(integrationEvent('user_message', { text: '第三轮' }))
integration.accepted(session.id)
integration.observe(integrationEvent('agent_message', { id: 'i-e', phase: 'final_answer', text: '明确最终答复' }, 'success'))
integration.observe(integrationEvent('agent_message', { id: 'i-f', text: '后续补述' }, 'success'))
integration.observe(integrationEvent('turn_completed', { turnId: 'i3' }, 'success'))
assert.equal(integrationCalls.filter(call => call[0] === 'completed').at(-1)[2], '明确最终答复',
  'TaskTitleIntegration keeps an explicit final_answer authoritative')
// P1-1: late same-id tool updates and inherited execution ids across user_append.
integration.observe(integrationEvent('user_message', { text: '第四轮' }))
integration.accepted(session.id)
integration.observe(integrationEvent('turn_started', { turnId: 'i4' }))
integration.observe(integrationEvent('tool_call', { id: 'i-bg', name: 'background_scan' }, 'running'))
integration.observe(integrationEvent('agent_message', { id: 'i-g', text: '主报告' }, 'success'))
integration.observe(integrationEvent('command_exec', { id: 'i-bg', command: 'wait' }, 'success'))
integration.observe(integrationEvent('agent_message', { id: 'i-h', text: '\n\n补充确认' }, 'success'))
integration.observe(integrationEvent('turn_completed', { turnId: 'i4' }, 'success'))
assert.equal(integrationCalls.filter(call => call[0] === 'completed').at(-1)[2], '主报告\n\n补充确认',
  'TaskTitleIntegration ignores a same-id late tool update')
integration.observe(integrationEvent('user_message', { text: '第五轮' }))
integration.accepted(session.id)
integration.observe(integrationEvent('turn_started', { turnId: 'i5' }))
integration.observe(integrationEvent('tool_call', { id: 'i-bg2', name: 'background_scan' }, 'running'))
integration.observe(integrationEvent('user_message', { text: '追加要求', appendedToTurn: true }))
integration.accepted(session.id)
integration.observe(integrationEvent('agent_message', { id: 'i-i', text: '追加后主报告' }, 'success'))
integration.observe(integrationEvent('command_exec', { id: 'i-bg2', command: 'wait' }, 'success'))
integration.observe(integrationEvent('agent_message', { id: 'i-j', text: '\n\n追加后补充确认' }, 'success'))
integration.observe(integrationEvent('turn_completed', { turnId: 'i5' }, 'success'))
assert.equal(integrationCalls.filter(call => call[0] === 'completed').at(-1)[2], '追加后主报告\n\n追加后补充确认',
  'TaskTitleIntegration inherits seen executions across a user_append')


console.log('trailing replies final message: merged body replies, folded narration, main-process consumers and regressions passed')
