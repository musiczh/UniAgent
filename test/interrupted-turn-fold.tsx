import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import DOMPurify from 'dompurify'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EventStream, resolveTurnInterruption } from '../src/renderer/components/EventStream.tsx'
import { projectAntigravityTranscript } from '../src/main/antigravityHistoryWorker.ts'
import { Orchestrator } from '../src/main/orchestrator.ts'
import { AppServerRunner } from '../src/main/appServerAdapter.ts'
import { DeepSeekEventStore } from '../src/main/deepseekEventStore.ts'
import { SessionStore } from '../src/main/sessionStore.ts'
import { SessionLogStore } from '../src/main/sessionLogStore.ts'
import { hydrateSubmittedUserMessages, submittedTextHash } from '../src/main/submittedUserMessages.ts'
import type { AgentDef, Session, SubmittedUserMessage, UAEvent } from '../src/shared/types.ts'

Object.assign(DOMPurify, { sanitize: (html: string) => html })

const sessionId = 'interrupted-turn'
const event = (
  seq: number,
  type: UAEvent['type'],
  payload: Record<string, unknown> = {},
  state?: UAEvent['state']
): UAEvent => ({ sessionId, seq, ts: 1_000 + seq * 1_000, type, ...(state ? { state } : {}), payload })

const render = (events: UAEvent[], status?: string): string =>
  renderToStaticMarkup(createElement(EventStream, { sessionId, status, events }))
const count = (markup: string, pattern: RegExp): number => (markup.match(pattern) || []).length

// ---------------------------------------------------------------- 1. 用户主动中断
// 中断前的思考与命令完整保留在折叠条里，正文直接给出来源与原因。
const userInterrupted = [
  event(0, 'user_message', { text: '修复登录问题' }),
  event(1, 'reasoning', { id: 'think-1', text: '先定位登录流程' }),
  event(2, 'command_exec', { id: 'cmd-1', command: 'rg login' }, 'success'),
  event(3, 'turn_completed', { id: 'turn-1', interruption: { kind: 'user', reason: '用户主动中断' } }, 'cancelled'),
]
const userMarkup = render(userInterrupted, 'idle')
assert.equal(count(userMarkup, /processed-fold closed/g), 1, '用户中断回合默认折叠为已处理')
assert.equal(count(userMarkup, /processed-fold open/g), 0)
assert.match(userMarkup, /turn-interrupted-body kind-user/, '正文展示用户主动中断来源')
assert.match(userMarkup, /已中断 · 用户主动中断/)
assert.match(userMarkup, /本轮由用户主动中断，未生成最终回复。/)
assert.doesNotMatch(userMarkup, /reply-supplements/)

// 展开后仍可看到中断前的思考与工具调用（折叠条内容未丢失）。
const userResolved = resolveTurnInterruption(
  {
    user: userInterrupted[0],
    planMessage: null,
    events: userInterrupted,
    segments: [
      { kind: 'chain', id: 'chain-1', events: [userInterrupted[1], userInterrupted[2]] },
    ],
  },
  { isSettled: true, hasFinalReply: false }
)
assert.equal(userResolved?.kind, 'user')
assert.equal(userResolved?.partial, false)
assert.equal(
  resolveTurnInterruption({ user: userInterrupted[0], planMessage: null, events: userInterrupted, segments: [] }, { isSettled: false, hasFinalReply: false }),
  null,
  '运行中的回合不得被判定为中断'
)

// ---------------------------------------------------------------- 2. 执行错误
const errorInterrupted = [
  event(0, 'user_message', { text: '执行迁移' }),
  event(1, 'reasoning', { id: 'think-1', text: '检查迁移脚本' }),
  event(2, 'tool_call', { id: 'tool-1', name: 'edit' }, 'success'),
  event(3, 'error', { message: '迁移脚本语法错误', detail: 'SyntaxError: line 12' }, 'failed'),
  event(4, 'turn_completed', { id: 'turn-1', interruption: { kind: 'error', reason: '迁移脚本语法错误', detail: 'SyntaxError: line 12' } }, 'failed'),
]
const errorMarkup = render(errorInterrupted, 'idle')
assert.equal(count(errorMarkup, /processed-fold closed/g), 1, '报错回合不再强制展开过程')
assert.equal(count(errorMarkup, /processed-fold open/g), 0)
assert.match(errorMarkup, /turn-interrupted-body kind-error/)
assert.match(errorMarkup, /已中断 · 执行错误/)
assert.equal(count(errorMarkup, /迁移脚本语法错误/g), 1, '错误原因只在正文出现一次，不重复展示')
assert.match(errorMarkup, /SyntaxError: line 12/, '错误详情保留在可展开的技术详情里')

// 错误没有显式 interruption 时由终态错误事件推导。
assert.equal(
  resolveTurnInterruption(
    { user: errorInterrupted[0], planMessage: null, events: [errorInterrupted[0], errorInterrupted[3], errorInterrupted[4]], segments: [] },
    { isSettled: true, hasFinalReply: false }
  )?.kind,
  'error',
  'failed 完成状态 + 终态 error 事件推导为执行错误'
)

// 富交互错误（Kimi 登录失效 / 上下文上限）保留原有交互内容。
const authMarkup = render([
  event(0, 'user_message', { text: '继续' }),
  event(1, 'error', { message: 'Kimi Code 登录已失效', authLogin: true, authStatus: 'failed', loginUrl: 'https://kimi.example/login' }, 'failed'),
  event(2, 'turn_completed', { id: 'turn-1' }, 'failed'),
], 'idle')
assert.match(authMarkup, /turn-interrupted-body kind-error/)
assert.match(authMarkup, /Kimi Code 登录已失效/)
assert.match(authMarkup, /https:\/\/kimi\.example\/login/, '登录链接不会被中断原因替换')

const contextLimitMarkup = render([
  event(0, 'user_message', { text: '继续' }),
  event(1, 'error', { message: 'context_length_exceeded: please reduce the prompt' }, 'failed'),
  event(2, 'turn_completed', { id: 'turn-1' }, 'failed'),
], 'idle')
assert.match(contextLimitMarkup, /turn-interrupted-body kind-error/)
assert.match(contextLimitMarkup, /本次请求超过模型上下文上限/, '上下文上限保留原有技术详情卡片')

// ---------------------------------------------------------------- 3. 执行异常
for (const [stopReason, reason] of [
  ['quota_exhausted', '额度已耗尽，本轮执行被终止。'],
  ['max_tokens', '达到模型输出 token 上限，本轮回复未完成。'],
  ['max_turn_requests', '达到模型请求次数上限，本轮执行已停止。'],
  ['refusal', '模型拒绝继续执行本轮任务。'],
] as const) {
  const markup = render([
    event(0, 'user_message', { text: '继续' }),
    event(1, 'command_exec', { id: 'cmd-1', command: 'ls' }, 'success'),
    event(2, 'turn_completed', { id: 'turn-1', stopReason }, 'failed'),
  ], 'idle')
  assert.equal(count(markup, /processed-fold closed/g), 1, `${stopReason}: 异常中断回合默认折叠`)
  assert.match(markup, /turn-interrupted-body kind-exception/, `${stopReason}: 归类为执行异常`)
  assert.match(markup, /已中断 · 执行异常/)
  assert.ok(markup.includes(reason), `${stopReason}: 展示明确的中文异常原因`)
}

// ---------------------------------------------------------------- 4. 意外中断 / 历史恢复
// 复现用户截图：上一轮只有思考与工具调用、没有最终回复，用户随后发了「继续」。
const screenshotEvents = [
  event(0, 'user_message', { text: '实现登录页' }),
  event(1, 'reasoning', { id: 'think-1', text: '分析登录流程' }),
  event(2, 'command_exec', { id: 'cmd-1', command: 'rg login' }, 'success'),
  event(3, 'user_message', { text: '继续' }),
  event(4, 'reasoning', { id: 'think-2', text: '继续实现' }),
]
const screenshotMarkup = render(screenshotEvents, 'running')
assert.equal(count(screenshotMarkup, /processed-fold closed/g), 1, '被下一轮接替的中断回合默认折叠')
assert.equal(count(screenshotMarkup, /turn-interrupted-body kind-unexpected/g), 1, '上一轮正文说明意外中断')
assert.match(screenshotMarkup, /意外中断/)
assert.match(screenshotMarkup, /继续实现/, '运行中的下一轮继续保持展开')
assert.match(screenshotMarkup, /process-step/, '运行中的下一轮仍使用实时步骤时间线')
assert.doesNotMatch(screenshotMarkup, /processed-fold open/)

const resolvedUnexpected = resolveTurnInterruption(
  { user: screenshotEvents[0], planMessage: null, events: screenshotEvents.slice(0, 3), segments: [{ kind: 'chain', id: 'chain-1', events: [screenshotEvents[1], screenshotEvents[2]] }] },
  { isSettled: true, hasFinalReply: false }
)
assert.equal(resolvedUnexpected?.kind, 'unexpected')
assert.equal(resolvedUnexpected?.partial, false)

// 只有图片卡的正常回合不能被误判为中断。
const imageOnly = [
  event(0, 'user_message', { text: '生成一张图' }),
  event(1, 'tool_call', { id: 'img-1', name: 'image_generation', input: { prompt: 'logo' }, result: { path: '/tmp/a.png' } }, 'success'),
]
const imageMarkup = render(imageOnly, 'idle')
assert.doesNotMatch(imageMarkup, /turn-interrupted-body/, '纯生成图片的回合不是中断')

// ---------------------------------------------------------------- 5. 部分正文后中断
const partialMarkup = render([
  event(0, 'user_message', { text: '写一份说明' }),
  event(1, 'reasoning', { id: 'think-1', text: '组织内容' }),
  event(2, 'agent_message', { id: 'reply-1', text: '这是中断前已输出的部分正文。', phase: 'final_answer' }, 'success'),
  event(3, 'turn_completed', {
    id: 'turn-1',
    interruption: { kind: 'unexpected', reason: '应用意外退出或重启，本轮执行已中断' },
  }, 'cancelled'),
], 'idle')
assert.equal(count(partialMarkup, /processed-fold closed/g), 1)
assert.match(partialMarkup, /这是中断前已输出的部分正文。/, '部分正文保留在正文区域')
assert.match(partialMarkup, /turn-interrupted-body kind-unexpected is-partial/, '部分正文的中断原因带分割线样式')
assert.match(partialMarkup, /应用意外退出或重启，本轮执行已中断/)
assert.match(partialMarkup, /以上回复可能不完整。/)

// ---------------------------------------------------------------- 6. 中断前没有过程步骤
const bareMarkup = render([
  event(0, 'user_message', { text: '立刻停止' }),
  event(1, 'turn_completed', { id: 'turn-1', interruption: { kind: 'user' } }, 'cancelled'),
], 'idle')
assert.doesNotMatch(bareMarkup, /processed-fold/, '没有过程步骤时不渲染空折叠条')
assert.match(bareMarkup, /turn-interrupted-body kind-user/)
assert.match(bareMarkup, /本轮由用户主动中断，未生成最终回复。/)

// ---------------------------------------------------------------- 7. 活跃态与系统回合保护
const runningMarkup = render([
  event(0, 'user_message', { text: '执行任务' }),
  event(1, 'reasoning', { id: 'think-1', text: '正在执行' }),
  event(2, 'command_exec', { id: 'cmd-1', command: 'sleep 1' }, 'running'),
], 'running')
assert.doesNotMatch(runningMarkup, /turn-interrupted-body/, '运行中的回合不得被判定为中断')
assert.doesNotMatch(runningMarkup, /processed-fold/, '运行中的回合继续展开实时过程')

const waitingMarkup = render([
  event(0, 'user_message', { text: '派发任务' }),
  event(1, 'system_notice', { id: 'dispatch-1', kind: 'team_dispatch', memberName: '成员', taskTitle: '任务' }),
], 'waiting_members')
assert.doesNotMatch(waitingMarkup, /turn-interrupted-body/, '等待团队成员时不得被判定为中断')

const switchMarkup = render([
  event(0, 'user_message', { text: '先改模型' }),
  event(1, 'model_switch', { id: 'switch-1', fromModel: 'a', toModel: 'b' }, 'success'),
  event(2, 'turn_completed', { id: 'turn-1' }, 'success'),
], 'idle')
assert.doesNotMatch(switchMarkup, /turn-interrupted-body/, '纯模型切换回合不是中断')

const compactionMarkup = render([
  event(0, 'context_compaction', { id: 'compact-1', startedAt: 1_000, endedAt: 8_000 }, 'success'),
], 'idle')
assert.doesNotMatch(compactionMarkup, /turn-interrupted-body/, '独立压缩卡回合不是中断')
assert.doesNotMatch(compactionMarkup, /processed-fold/, '独立压缩卡保持原有展示')

const successMarkup = render([
  event(0, 'user_message', { text: '完成它' }),
  event(1, 'reasoning', { id: 'think-1', text: '执行中' }),
  event(2, 'command_exec', { id: 'cmd-1', command: 'git status' }, 'success'),
  event(3, 'agent_message', { id: 'reply-1', text: '已经全部完成。', phase: 'final_answer' }, 'success'),
  event(4, 'turn_completed', { id: 'turn-1' }, 'success'),
], 'idle')
assert.equal(count(successMarkup, /processed-fold closed/g), 1, '正常成功回合保持折叠')
assert.doesNotMatch(successMarkup, /turn-interrupted-body/, '正常成功回合没有中断原因')
assert.match(successMarkup, /已经全部完成。/)

// 叙述性回复后面还有工具调用时，该回复属于过程旁白，随过程一起折进「已处理」。
const narrationMarkup = render([
  event(0, 'user_message', { text: '检查一下' }),
  event(1, 'agent_message', { id: 'narration', text: '我先执行命令。' }, 'success'),
  event(2, 'command_exec', { id: 'cmd-1', command: 'pwd' }, 'success'),
  event(3, 'turn_completed', { id: 'turn-1' }, 'cancelled'),
], 'idle')
assert.equal(count(narrationMarkup, /processed-fold closed/g), 1)
assert.doesNotMatch(narrationMarkup, /我先执行命令。/, '旁白不当作最终回复显示在折叠外')

// 成功完成但没有文字最终回复（以工具调用收尾）不是中断。
const toolOnlySuccess = render([
  event(0, 'user_message', { text: '只跑个命令' }),
  event(1, 'command_exec', { id: 'cmd-1', command: 'pwd' }, 'success'),
  event(2, 'turn_completed', { id: 'turn-1' }, 'success'),
], 'idle')
assert.doesNotMatch(toolOnlySuccess, /turn-interrupted-body/, '成功完成但只有工具调用的回合不是中断')

// ---------------------------------------------------------------- 8. 主进程持久化与恢复
const directory = await mkdtemp(join(tmpdir(), 'ua-interrupted-turn-'))
try {
  const baseMessage = (overrides: Partial<SubmittedUserMessage> = {}): SubmittedUserMessage => ({
    type: 'user_message',
    userOrdinal: 0,
    textHash: submittedTextHash('执行任务'),
    acceptedAt: 1_700_000_000_000,
    ...overrides,
  })
  const storePath = join(directory, 'sessions.json')
  const store = new SessionStore(storePath)
  // sessions.json 是外部输入：模拟进程被杀时仍写着运行态的历史文件。
  const row = (id: string, status: string, message: SubmittedUserMessage): Record<string, unknown> => ({
    id, title: id, status, createdAt: 1, config: { agentId: 'codex', workdir: directory },
    submittedUserMessages: [message],
  })
  await writeFile(storePath, JSON.stringify([
    row('restored-running', 'running', baseMessage()),
    row('restored-cancelling', 'cancelling', baseMessage()),
    row('restored-completed', 'running', baseMessage({ completedAt: 1_700_000_005_000 })),
    row('restored-explicit', 'running', baseMessage({ interruption: { kind: 'error', reason: '迁移失败' } })),
    row('restored-invalid', 'running', baseMessage({ interruption: { kind: 'mystery', reason: 'x' } })),
    row('restored-invalid-idle', 'idle', baseMessage({ interruption: { kind: 'mystery', reason: 'x' } })),
  ], null, 2))
  const restored = store.load()
  const restoredOf = (id: string): Session =>
    restored.find(item => item.id === id) ?? assert.fail(`missing restored session ${id}`)
  const running = restoredOf('restored-running')
  assert.equal(running.status, 'idle', '重启后运行态回落为 idle')
  assert.deepEqual(running.submittedUserMessages?.[0].interruption,
    { kind: 'unexpected', reason: '应用意外退出或重启，本轮执行已中断' },
    '重启打断的回合记录为意外中断')
  assert.deepEqual(restoredOf('restored-cancelling').submittedUserMessages?.[0].interruption,
    { kind: 'user', reason: '用户主动中断' }, '中止中的回合记录为用户主动中断')
  assert.equal(restoredOf('restored-completed').submittedUserMessages?.[0].interruption, undefined,
    '已经完成的回合不补中断记录')
  assert.equal(restoredOf('restored-explicit').submittedUserMessages?.[0].interruption?.reason, '迁移失败',
    '已持久化的中断原因原样保留')
  assert.equal(restoredOf('restored-invalid').submittedUserMessages?.[0].interruption?.kind, 'unexpected',
    '非法中断类别被丢弃后按重启中断兜底')
  assert.equal(restoredOf('restored-invalid-idle').submittedUserMessages?.[0].interruption, undefined,
    '非法中断类别不会被静默保留')

  // 持久化的中断记录与截断
  store.save([{
    id: 'resaved', title: 'resaved', status: 'idle', createdAt: 1,
    config: { agentId: 'codex', workdir: directory },
    submittedUserMessages: [baseMessage({
      interruption: { kind: 'exception', reason: 'x'.repeat(3_000), detail: 'y'.repeat(9_000) },
    })],
  }])
  const resaved = store.load().find(item => item.id === 'resaved')
  assert.equal(resaved?.submittedUserMessages?.[0].interruption?.kind, 'exception')
  assert.equal(resaved?.submittedUserMessages?.[0].interruption?.reason?.length, 2_000, '超长原因被截断')
  assert.equal(resaved?.submittedUserMessages?.[0].interruption?.detail?.length, 8_000, '超长详情被截断')

  // hydrate：原生历史没有 turn_completed 时补一条带中断信息的完成事件。
  const nativeTurn = [
    { sessionId: 'native', seq: 0, ts: 1, type: 'user_message' as const, payload: { text: '执行任务' } },
    { sessionId: 'native', seq: 1, ts: 2, type: 'reasoning' as const, payload: { id: 'think', text: '思考' } },
    { sessionId: 'native', seq: 2, ts: 3, type: 'command_exec' as const, payload: { id: 'cmd', command: 'ls' } },
  ]
  const hydrated = hydrateSubmittedUserMessages(nativeTurn, [baseMessage({ interruption: { kind: 'user' } })])
  const synthetic = hydrated.filter(item => item.type === 'turn_completed')
  assert.equal(synthetic.length, 1, '缺少完成事件的中断回合补一条 turn_completed')
  assert.equal(synthetic[0].state, 'cancelled', '用户中断补为 cancelled')
  assert.deepEqual(synthetic[0].payload.interruption, { kind: 'user' })
  assert.deepEqual(hydrated.map(item => item.seq), hydrated.map((_, index) => index), '补事件后重新编号 seq')

  // hydrate：原生后端其实已经正常完成时不能用重启兜底覆盖成功回合。
  const completedTurn = [
    { sessionId: 'native', seq: 0, ts: 1, type: 'user_message' as const, payload: { text: '执行任务' } },
    { sessionId: 'native', seq: 1, ts: 2, type: 'command_exec' as const, payload: { id: 'cmd', command: 'ls' } },
    { sessionId: 'native', seq: 2, ts: 3, type: 'agent_message' as const, payload: { id: 'reply', text: '已经完成。', phase: 'final_answer' } },
    { sessionId: 'native', seq: 3, ts: 4, type: 'turn_completed' as const, state: 'success' as const, payload: { id: 'turn' } },
  ]
  const keptSuccess = hydrateSubmittedUserMessages(completedTurn, [baseMessage({ interruption: { kind: 'unexpected', reason: '应用意外退出或重启，本轮执行已中断' } })])
  const keptCompletion = keptSuccess.find(item => item.type === 'turn_completed')!
  assert.equal(keptCompletion.state, 'success', '原生已完成的回合保持成功')
  assert.equal(keptCompletion.payload.interruption, undefined, '成功回合不写入中断原因')
  assert.equal(keptCompletion.payload.inferred, undefined, '真实完成事件不带 inferred 标记')

  // 显式中断记录（user/error/exception 或带真实 completedAt）优先于真实 success + 末尾回复：
  // 用户停止后原生仍落成功终态的回合，不能被“末尾有正文”掩盖。
  const userOverSuccess = hydrateSubmittedUserMessages(completedTurn, [baseMessage({
    completedAt: 1_700_000_009_000,
    interruption: { kind: 'user', reason: '用户主动中断' },
  })])
  const userOverSuccessCompletion = userOverSuccess.find(item => item.type === 'turn_completed')!
  assert.equal(userOverSuccessCompletion.state, 'cancelled', '显式用户中断修正真实 success 为 cancelled')
  assert.deepEqual(userOverSuccessCompletion.payload.interruption, { kind: 'user', reason: '用户主动中断' },
    '显式用户中断不会被真实 success 丢弃')

  const errorOverSuccess = hydrateSubmittedUserMessages(completedTurn, [baseMessage({
    completedAt: 1_700_000_009_000,
    interruption: { kind: 'error', reason: '迁移失败', detail: 'exit 1' },
  })])
  const errorOverSuccessCompletion = errorOverSuccess.find(item => item.type === 'turn_completed')!
  assert.equal(errorOverSuccessCompletion.state, 'failed')
  assert.equal(errorOverSuccessCompletion.payload.interruption?.reason, '迁移失败')

  const exceptionOverSuccess = hydrateSubmittedUserMessages(completedTurn, [baseMessage({
    completedAt: 1_700_000_009_000,
    interruption: { kind: 'exception', reason: '额度已耗尽，本轮执行被终止。' },
  })])
  const exceptionOverSuccessCompletion = exceptionOverSuccess.find(item => item.type === 'turn_completed')!
  assert.equal(exceptionOverSuccessCompletion.state, 'failed')
  assert.equal(exceptionOverSuccessCompletion.payload.interruption?.kind, 'exception')

  // hydrate：原生伪造的 success（无最终回复）按中断类别修正为 failed / cancelled。
  const fakedSuccess = [
    { sessionId: 'native', seq: 0, ts: 1, type: 'user_message' as const, payload: { text: '执行任务' } },
    { sessionId: 'native', seq: 1, ts: 2, type: 'reasoning' as const, payload: { id: 'think', text: '思考' } },
    { sessionId: 'native', seq: 2, ts: 3, type: 'turn_completed' as const, state: 'success' as const, payload: { id: 'turn' } },
  ]
  const corrected = hydrateSubmittedUserMessages(fakedSuccess, [baseMessage({ interruption: { kind: 'error', reason: '迁移失败' } })])
  const correctedCompletion = corrected.find(item => item.type === 'turn_completed')!
  assert.equal(correctedCompletion.state, 'failed')
  assert.equal(correctedCompletion.payload.interruption.reason, '迁移失败')

  // SessionLogStore：从老诊断日志回溯中断类别、异常 stopReason 与终态错误。
  const logRoot = join(directory, 'logs')
  await mkdir(logRoot, { recursive: true })
  const logLine = (payload: UAEvent): string =>
    JSON.stringify({ ts: new Date(payload.ts).toISOString(), sessionId: 'log-session', kind: 'ua_event', data: { channel: 'main', event: { sessionId: 'log-session', ...payload } } })
  await writeFile(join(logRoot, 'log-session.jsonl'), [
    logLine({ seq: 0, ts: 1_000, type: 'user_message', payload: { text: '执行任务' } }),
    logLine({ seq: 1, ts: 2_000, type: 'reasoning', payload: { id: 'think', text: '思考' } }),
    logLine({ seq: 2, ts: 3_000, type: 'command_exec', payload: { id: 'cmd', command: 'ls' } }),
    logLine({ seq: 3, ts: 4_000, type: 'error', state: 'failed', payload: { message: '工具执行失败', detail: 'EACCES' } }),
    logLine({ seq: 4, ts: 5_000, type: 'turn_completed', state: 'failed', payload: { id: 'turn' } }),
    logLine({ seq: 5, ts: 6_000, type: 'user_message', payload: { text: '第二个任务' } }),
    logLine({ seq: 6, ts: 7_000, type: 'command_exec', payload: { id: 'cmd2', command: 'pwd' } }),
    logLine({ seq: 7, ts: 8_000, type: 'turn_completed', state: 'failed', payload: { id: 'turn2', stopReason: 'quota_exhausted' } }),
    logLine({ seq: 8, ts: 9_000, type: 'user_message', payload: { text: '第三个任务' } }),
    logLine({ seq: 9, ts: 10_000, type: 'command_exec', payload: { id: 'cmd3', command: 'ls' } }),
    logLine({
      seq: 10, ts: 11_000, type: 'turn_completed', state: 'cancelled',
      payload: { id: 'turn3', interruption: { kind: 'user', reason: '用户主动中断' } },
    }),
  ].join('\n'))
  const logStore = new SessionLogStore(logRoot)
  const timings = logStore.loadRecordedTurnTimings('log-session', submittedTextHash)
  assert.equal(timings.length, 3, '每轮一条时间线记录')
  assert.deepEqual(timings[0].lastError, { message: '工具执行失败', detail: 'EACCES' })
  assert.equal(timings[0].completionState, 'failed')
  assert.equal(timings[1].stopReason, 'quota_exhausted')
  assert.equal(timings[1].lastError, undefined)
  assert.deepEqual(timings[2].interruption, { kind: 'user', reason: '用户主动中断' })
  assert.equal(timings[2].completionState, 'cancelled')

  // 老日志里没有显式 interruption 时，按 stopReason / cancelled 状态回溯。
  const legacyTurn = [
    { sessionId: 'legacy', seq: 0, ts: 1, type: 'user_message' as const, payload: { text: '第二个任务' } },
    { sessionId: 'legacy', seq: 1, ts: 2, type: 'command_exec' as const, payload: { id: 'cmd', command: 'pwd' } },
    { sessionId: 'legacy', seq: 2, ts: 3, type: 'turn_completed' as const, state: 'failed' as const, payload: { id: 'turn' } },
  ]
  const legacy = hydrateSubmittedUserMessages(legacyTurn, [], { recordedTimings: [timings[1]] })
  assert.equal(legacy.find(item => item.type === 'turn_completed')?.payload.interruption?.kind, 'exception',
    '老日志的 quota_exhausted 还原为执行异常')

  const legacyErrorTurn = [
    { sessionId: 'legacy', seq: 0, ts: 1, type: 'user_message' as const, payload: { text: '执行任务' } },
    { sessionId: 'legacy', seq: 1, ts: 2, type: 'reasoning' as const, payload: { id: 'think', text: '思考' } },
    { sessionId: 'legacy', seq: 2, ts: 3, type: 'turn_completed' as const, state: 'failed' as const, payload: { id: 'turn' } },
  ]
  const legacyError = hydrateSubmittedUserMessages(legacyErrorTurn, [], { recordedTimings: [timings[0]] })
  const legacyErrorCompletion = legacyError.find(item => item.type === 'turn_completed')!
  assert.equal(legacyErrorCompletion.payload.interruption?.kind, 'error')
  assert.equal(legacyErrorCompletion.payload.interruption?.reason, '工具执行失败')
} finally {
  await rm(directory, { recursive: true, force: true })
}

// ---------------------------------------------------------------- 9. 主进程实时捕获
// 实时 turn_completed 直接带上中断类别，同时写入 SubmittedUserMessage；刷新前就能
// 准确展示来源。用户停止标记只对当前回合生效，新回合不再继承。
const liveDirectory = await mkdtemp(join(tmpdir(), 'ua-interrupted-live-'))
const liveAgent: AgentDef = {
  id: 'codex', name: 'Codex', adapter: 'codex', bin: '/usr/bin/true', builtin: true, icon: '', installed: true,
  models: [{ id: 'execution', label: 'Execution', efforts: [] }],
  capabilities: { streaming: true, modelSelect: true, reasoningEffort: false, permissionModes: [{ id: 'read-only', label: '只读', hint: '' }] },
}
const originalStartTurn = AppServerRunner.prototype.startTurn
const startedRunners: AppServerRunner[] = []
AppServerRunner.prototype.startTurn = async function () { startedRunners.push(this as AppServerRunner) }
const liveHosts: Orchestrator[] = []
const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 10))
async function until(test: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) { if (test()) return; await tick() }
  assert.fail('live turn did not start')
}
async function liveFixture(name: string): Promise<{
  host: Orchestrator
  session: Session
  runner: AppServerRunner
  emit: (event: UAEvent) => void
}> {
  const store = new SessionStore(join(liveDirectory, name, 'sessions.json'))
  const host = new Orchestrator(() => liveAgent, store, join(liveDirectory, name, 'artifacts'), join(liveDirectory, name, 'logs'))
  liveHosts.push(host)
  const emitted: UAEvent[] = []
  host.on('event', (event: UAEvent) => { if (event.type === 'turn_completed') emitted.push(event) })
  const session = host.createSession({ agentId: 'codex', model: 'execution', workdir: liveDirectory }, '执行任务')
  await until(() => startedRunners.length > 0 && host.getSessionById(session.id)?.status !== 'draft')
  const runner = startedRunners.at(-1)!
  const emit = (event: UAEvent): void => { runner.emit('event', { ...event, sessionId: session.id, seq: 500 + (event.seq ?? 0), ts: Date.now() }) }
  return { host, session, runner, emit }
}
try {
  {
    const { host, session, runner, emit } = await liveFixture('user-stop')
    host.interrupt(session.id)
    emit({ sessionId: session.id, seq: 0, ts: 1, type: 'reasoning', payload: { id: 'think', text: '执行中' } })
    emit({ sessionId: session.id, seq: 1, ts: 2, type: 'command_exec', payload: { id: 'cmd', command: 'ls' } })
    const completed: UAEvent = { sessionId: session.id, seq: 2, ts: 3, type: 'turn_completed', state: 'cancelled', payload: { id: 'turn-1' } }
    emit(completed)
    runner.emit('done', { nativeSessionId: 'native-fixture', interrupted: true })
    const entry = host.getSessionById(session.id)?.submittedUserMessages?.findLast(item => !item.appendedToTurn)
    assert.deepEqual(entry?.interruption, { kind: 'user', reason: '用户主动中断' }, '用户停止的回合持久化“用户主动中断”')
    const stored = new SessionStore(join(liveDirectory, 'user-stop', 'sessions.json')).load()
    assert.equal(stored.find(item => item.id === session.id)?.submittedUserMessages?.[0].interruption?.kind, 'user',
      '重启后仍能读到用户主动中断')
    assert.equal(entry?.completedAt !== undefined, true, '中断回合同样记录完成时间')
    // 新回合不再继承上一轮的用户停止标记。
    startedRunners.length = 0
    await host.sendMessage(session.id, '继续任务')
    await until(() => startedRunners.length > 0 && host.getSessionById(session.id)?.status === 'running')
    const nextRunner = startedRunners.at(-1)!
    nextRunner.emit('event', { sessionId: session.id, seq: 900, ts: Date.now(), type: 'turn_completed', state: 'cancelled', payload: { id: 'turn-2' } })
    const nextEntry = host.getSessionById(session.id)?.submittedUserMessages?.findLast(item => !item.appendedToTurn)
    assert.deepEqual(nextEntry?.interruption, { kind: 'unexpected', reason: '本轮在完成前意外中断，未生成最终回复。' },
      '新回合的原生取消归类为意外中断')
  }
  {
    // 实时事件本身携带 interruption，刷新前即可正确展示。
    const { host, session, emit } = await liveFixture('live-payload')
    const seen: UAEvent[] = []
    host.on('event', (event: UAEvent) => seen.push(event))
    emit({ sessionId: session.id, seq: 0, ts: 1, type: 'reasoning', payload: { id: 'think', text: '执行中' } })
    emit({ sessionId: session.id, seq: 1, ts: 2, type: 'error', state: 'failed', payload: { message: '迁移失败', detail: 'exit 1' } })
    emit({ sessionId: session.id, seq: 2, ts: 3, type: 'turn_completed', state: 'failed', payload: { id: 'turn-1' } })
    const completion = seen.findLast(event => event.type === 'turn_completed')
    assert.deepEqual(completion?.payload.interruption, { kind: 'error', reason: '迁移失败', detail: 'exit 1' },
      '实时 turn_completed 直接带上执行错误原因')
    const entry = host.getSessionById(session.id)?.submittedUserMessages?.findLast(item => !item.appendedToTurn)
    assert.deepEqual(entry?.interruption, { kind: 'error', reason: '迁移失败', detail: 'exit 1' })
  }
  {
    // 异常 stopReason 归为执行异常，优先于通用失败文案。
    const { host, session, emit } = await liveFixture('live-exception')
    emit({ sessionId: session.id, seq: 0, ts: 1, type: 'command_exec', payload: { id: 'cmd', command: 'ls' } })
    emit({ sessionId: session.id, seq: 1, ts: 2, type: 'turn_completed', state: 'failed', payload: { id: 'turn-1', stopReason: 'max_tokens' } })
    const entry = host.getSessionById(session.id)?.submittedUserMessages?.findLast(item => !item.appendedToTurn)
    assert.deepEqual(entry?.interruption, { kind: 'exception', reason: '达到模型输出 token 上限，本轮回复未完成。' })
  }
} finally {
  AppServerRunner.prototype.startTurn = originalStartTurn
  for (const host of liveHosts) await host.closeSessionLogs().catch(() => {})
  await rm(liveDirectory, { recursive: true, force: true })
}

// ---------------------------------------------------------------- 10. P1-1：历史投影推断的完成事件
// Antigravity/ACP 本地轨迹没有原生完成标记：按回合边界补出的 success 带 inferred，
// 渲染层不能把它当作“真实成功”，否则「思考+工具无回复 → 续聊继续」仍会展开旧回合。
const inferredTurns = projectAntigravityTranscript([
  { type: 'USER_INPUT', step_index: 0, created_at: '2026-11-20T10:00:00Z', content: '<USER_REQUEST>先实现登录</USER_REQUEST>' },
  {
    type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-20T10:00:05Z', thinking: '分析登录流程',
    tool_calls: [{ id: 'cmd-inferred', name: 'run_command', args: { CommandLine: 'rg login' } }],
  },
  { type: 'USER_INPUT', step_index: 2, created_at: '2026-11-20T10:05:00Z', content: '<USER_REQUEST>继续</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 3, created_at: '2026-11-20T10:05:05Z', content: '继续实现登录页。' },
], 'agy-inferred')
const inferredCompletions = inferredTurns.events.filter(item => item.type === 'turn_completed')
assert.ok(inferredCompletions.length >= 1, '边界推断会补出完成事件')
assert.ok(inferredCompletions.every(item => item.payload?.inferred === true),
  '轨迹/ACP 回放按边界补出的 turn_completed 必须带 inferred 标记')
const inferredMarkup = renderToStaticMarkup(createElement(EventStream, {
  sessionId: 'agy-inferred', status: 'idle', events: inferredTurns.events,
}))
assert.equal(count(inferredMarkup, /processed-fold open/g), 0, '推断结束的中断回合不得展开')
const inferredFoldAt = inferredMarkup.indexOf('processed-fold closed')
const inferredBodyAt = inferredMarkup.indexOf('turn-interrupted-body kind-unexpected')
assert.ok(inferredFoldAt >= 0, '第一轮默认折叠为「已处理」')
assert.ok(inferredBodyAt > inferredFoldAt, '折叠条下方正文展示意外中断原因')
assert.equal(count(inferredMarkup, /turn-interrupted-body kind-unexpected/g), 1)
assert.match(inferredMarkup, /意外中断/)
assert.match(inferredMarkup, /继续实现登录页。/, '下一轮的正常回复不受影响')

// 反证：把 inferred 标记去掉后同样的轨迹不再被判为中断，说明开关就是该标记。
const withoutInferred = inferredTurns.events.map(item =>
  item.type === 'turn_completed' ? { ...item, payload: { ...item.payload, inferred: undefined } } : item)
const withoutInferredMarkup = renderToStaticMarkup(createElement(EventStream, {
  sessionId: 'agy-inferred', status: 'idle', events: withoutInferred,
}))
assert.equal(count(withoutInferredMarkup, /turn-interrupted-body/), 0,
  '非推断的真实 success 不会被当成意外中断')

// 显式中断记录优先于历史投影补出的 success：半句回复 + 本地 user 中断仍必须保留。
const inferredPartialNative = [
  { sessionId: 'agy-inferred', seq: 0, ts: 1, type: 'user_message' as const, payload: { text: '执行任务' } },
  { sessionId: 'agy-inferred', seq: 1, ts: 2, type: 'reasoning' as const, payload: { id: 'think', text: '思考' } },
  { sessionId: 'agy-inferred', seq: 2, ts: 3, type: 'agent_message' as const, payload: { id: 'reply', text: '中断前的半句回复。' } },
  { sessionId: 'agy-inferred', seq: 3, ts: 4, type: 'turn_completed' as const, state: 'success' as const,
    payload: { id: 'antigravity-history-turn-1', inferred: true } },
]
const inferredPartialRestored = hydrateSubmittedUserMessages(inferredPartialNative, [{
  type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('执行任务'),
  acceptedAt: 1_700_000_000_000, interruption: { kind: 'user', reason: '用户主动中断' },
}])
const inferredPartialCompletion = inferredPartialRestored.find(item => item.type === 'turn_completed')!
assert.equal(inferredPartialCompletion.state, 'cancelled', '推断 success 按用户中断修正为 cancelled')
assert.deepEqual(inferredPartialCompletion.payload.interruption, { kind: 'user', reason: '用户主动中断' },
  '显式中断记录不会被历史的推断 success 丢弃')
const inferredPartialMarkup = renderToStaticMarkup(createElement(EventStream, {
  sessionId: 'agy-inferred', status: 'idle', events: inferredPartialRestored,
}))
assert.equal(count(inferredPartialMarkup, /processed-fold closed/g), 1)
assert.match(inferredPartialMarkup, /中断前的半句回复。/, '部分正文保留')
assert.match(inferredPartialMarkup, /turn-interrupted-body kind-user is-partial/)
assert.match(inferredPartialMarkup, /用户主动中断/)
assert.doesNotMatch(inferredPartialMarkup, /意外中断/)

// ---------------------------------------------------------------- 11. P1-2：DeepSeek / ZCode 恢复入口
const resumeDirectory = await mkdtemp(join(tmpdir(), 'ua-interrupted-resume-'))
const resumeHosts: Orchestrator[] = []
const resumeAgent = (agentId: string, adapter: string): AgentDef => ({
  id: agentId, name: agentId, adapter, bin: '/usr/bin/true', builtin: true, icon: '', installed: true,
  models: [{ id: 'execution', label: 'Execution', efforts: [] }],
  capabilities: { streaming: true, modelSelect: true, reasoningEffort: false, permissionModes: [{ id: 'read-only', label: '只读', hint: '' }] },
} as unknown as AgentDef)
const renderFor = (sessionId: string, events: UAEvent[], status = 'idle'): string =>
  renderToStaticMarkup(createElement(EventStream, { sessionId, status, events }))
try {
  // DeepSeek：进程退出前只留下部分正文，没有 turn_completed；重启后由本地记录补齐原因。
  const deepseekDirectory = join(resumeDirectory, 'deepseek')
  await mkdir(deepseekDirectory, { recursive: true })
  const deepseekSessionFile = join(deepseekDirectory, 'sessions.json')
  const deepseekEvents = new DeepSeekEventStore(join(deepseekDirectory, 'deepseek', 'events'))
  for (const event of [
    { sessionId: 'deepseek-restore', seq: 0, ts: 1_000, type: 'user_message' as const, state: 'success' as const, payload: { id: 'ds-user', text: '实现登录页' } },
    { sessionId: 'deepseek-restore', seq: 1, ts: 2_000, type: 'reasoning' as const, state: 'success' as const, payload: { id: 'ds-think', text: '分析登录流程' } },
    { sessionId: 'deepseek-restore', seq: 2, ts: 3_000, type: 'agent_message' as const, state: 'success' as const, payload: { id: 'ds-reply', text: '这是中断前已输出的部分正文。' } },
  ]) deepseekEvents.append('deepseek-restore', event)
  await deepseekEvents.flush()
  await deepseekEvents.close()
  await writeFile(deepseekSessionFile, JSON.stringify([{
    id: 'deepseek-restore', title: 'DeepSeek 任务', status: 'running', createdAt: 1,
    config: { agentId: 'deepseek', model: 'execution', workdir: deepseekDirectory },
    submittedUserMessages: [{
      type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('实现登录页'), acceptedAt: 1_700_000_000_000,
    }],
  }], null, 2))

  const deepseekHost = new Orchestrator(() => resumeAgent('deepseek', 'deepseek'),
    new SessionStore(deepseekSessionFile), join(deepseekDirectory, 'artifacts'), join(deepseekDirectory, 'logs'))
  resumeHosts.push(deepseekHost)
  await deepseekHost.loadPersisted()
  const restoredDeepseek = await deepseekHost.getEvents('deepseek-restore')
  const deepseekCompletion = restoredDeepseek.find(item => item.type === 'turn_completed')
  assert.deepEqual(deepseekCompletion?.payload.interruption,
    { kind: 'unexpected', reason: '应用意外退出或重启，本轮执行已中断' },
    'DeepSeek 启动恢复把重启回填的中断原因合并进时间线')
  assert.equal(deepseekCompletion?.state, 'failed')
  const deepseekMarkup = renderFor('deepseek-restore', restoredDeepseek)
  assert.equal(count(deepseekMarkup, /processed-fold closed/g), 1, 'DeepSeek 恢复回合默认折叠')
  assert.match(deepseekMarkup, /这是中断前已输出的部分正文。/, '部分正文保留')
  assert.match(deepseekMarkup, /turn-interrupted-body kind-unexpected is-partial/)
  assert.match(deepseekMarkup, /意外中断/)

  // DeepSeek 懒加载入口（getEvents 无 loadPersisted）同样回填。
  const lazyStore = new SessionStore(deepseekSessionFile)
  const lazySession = lazyStore.load().find(item => item.id === 'deepseek-restore')!
  assert.equal(lazySession.submittedUserMessages?.[0].interruption?.kind, 'unexpected', '重启回填在 SessionStore 层生效')
  const lazyHost = new Orchestrator(() => resumeAgent('deepseek', 'deepseek'),
    new SessionStore(deepseekSessionFile), join(deepseekDirectory, 'lazy-artifacts'), join(deepseekDirectory, 'lazy-logs'))
  resumeHosts.push(lazyHost)
  const lazyInternal = lazyHost as any
  lazyInternal.sessions.set(lazySession.id, lazySession)
  lazyInternal.events.set(lazySession.id, [])
  lazyInternal.seqRefs.set(lazySession.id, { n: 0 })
  const lazyEvents = await lazyHost.getEvents(lazySession.id)
  assert.deepEqual(lazyEvents.find(item => item.type === 'turn_completed')?.payload.interruption?.kind, 'unexpected',
    'DeepSeek 懒加载恢复也应用已保存的中断原因')

  // ZCode：原生投影只给裸 cancelled，已保存的「用户主动中断」必须保留。
  const zcodeSessionFile = join(resumeDirectory, 'zcode', 'sessions.json')
  await mkdir(join(resumeDirectory, 'zcode'), { recursive: true })
  const zcodeHost = new Orchestrator(() => resumeAgent('zcode', 'zcode'),
    new SessionStore(zcodeSessionFile), join(resumeDirectory, 'zcode', 'artifacts'), join(resumeDirectory, 'zcode', 'logs'))
  resumeHosts.push(zcodeHost)
  const zcodeSession: Session = {
    id: 'zcode-restore', title: 'ZCode 任务', status: 'idle', createdAt: 1,
    config: { agentId: 'zcode', model: 'execution', workdir: resumeDirectory },
    submittedUserMessages: [{
      type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('实现登录页'),
      acceptedAt: 1, completedAt: 2, interruption: { kind: 'user', reason: '用户主动中断' },
    }],
  }
  const zcodeInternal = zcodeHost as any
  zcodeInternal.sessions.set(zcodeSession.id, zcodeSession)
  zcodeInternal.events.set(zcodeSession.id, [])
  zcodeInternal.seqRefs.set(zcodeSession.id, { n: 0 })
  const fakeRunner = Object.assign(new EventEmitter(), {
    snapshot: { config: {}, control: { phase: 'idle', canStop: false } },
    isRunning: () => false,
    interrupt: () => {},
    dispose: async () => {},
  })
  fakeRunner.setMaxListeners(50)
  zcodeInternal.zcodeRunners.set(zcodeSession.id, fakeRunner)
  zcodeInternal.bindZCodeRunner(zcodeSession, fakeRunner)
  fakeRunner.emit('eventsReset', [
    { sessionId: zcodeSession.id, seq: 0, ts: 1, type: 'user_message', state: 'success',
      payload: { id: 'zc-user', text: '实现登录页', zcodeQueueItemId: 'q1' } },
    { sessionId: zcodeSession.id, seq: 1, ts: 2, type: 'reasoning', state: 'success', payload: { id: 'zc-think', text: '分析登录流程' } },
    { sessionId: zcodeSession.id, seq: 2, ts: 3, type: 'turn_completed', state: 'cancelled',
      payload: { id: 'zc-turn', zcodeProjection: true } },
  ])
  const zcodeEvents = await zcodeHost.getEvents(zcodeSession.id)
  const zcodeCompletion = zcodeEvents.find(item => item.type === 'turn_completed')!
  assert.deepEqual(zcodeCompletion.payload.interruption, { kind: 'user', reason: '用户主动中断' },
    'ZCode 刷新/重启后保留用户主动中断（不退化为意外中断）')
  assert.equal(zcodeCompletion.state, 'cancelled')
  const zcodeMarkup = renderFor('zcode-restore', zcodeEvents)
  assert.equal(count(zcodeMarkup, /processed-fold closed/g), 1, 'ZCode 恢复回合默认折叠')
  assert.match(zcodeMarkup, /turn-interrupted-body kind-user/)
  assert.match(zcodeMarkup, /用户主动中断/)
  assert.doesNotMatch(zcodeMarkup, /意外中断/)
  assert.doesNotMatch(zcodeMarkup, /processed-fold open/)
  assert.ok(zcodeEvents.filter(item => item.type === 'user_message').every(item => item.payload.zcodeProjection !== false),
    '不重写原生用户消息本身')
} finally {
  for (const host of resumeHosts) { host.disposeAll(); await host.closeSessionLogs().catch(() => {}) }
  await rm(resumeDirectory, { recursive: true, force: true })
}

// ---------------------------------------------------------------- 12. P1-3：登录失效的富交互保留
const kimiLoginUrl = 'https://kimi.example/device?code=fixture'
const kimiAuthError = (seq: number, authStatus: string, text = 'Kimi Code 登录已失效'): UAEvent => ({
  sessionId: 'kimi-auth', seq, ts: 1_000 + seq * 100, type: 'error', state: 'failed',
  payload: { id: 'kimi-auth-1', message: text, authLogin: true, authStatus, loginUrl: kimiLoginUrl, detail: 'unauthorized' },
})
const kimiExplicitCompletion: UAEvent = {
  sessionId: 'kimi-auth', seq: 9, ts: 2_000, type: 'turn_completed', state: 'failed',
  payload: { id: 'kimi-turn-1', interruption: { kind: 'error', reason: 'Kimi Code 登录已失效' } },
}
const kimiAwaitingMarkup = renderFor('kimi-auth', [
  { sessionId: 'kimi-auth', seq: 0, ts: 1_000, type: 'user_message', payload: { text: '实现登录页' } },
  { sessionId: 'kimi-auth', seq: 1, ts: 1_100, type: 'reasoning', payload: { id: 'think', text: '检查授权' } },
  kimiAuthError(2, 'awaiting'),
  kimiExplicitCompletion,
])
assert.equal(count(kimiAwaitingMarkup, /processed-fold closed/g), 1)
assert.match(kimiAwaitingMarkup, /turn-interrupted-body kind-error/)
assert.match(kimiAwaitingMarkup, /已中断 · 执行错误/)
assert.match(kimiAwaitingMarkup, /Kimi Code 登录已失效/, '显式 interruption 下仍渲染登录失效卡片')
assert.match(kimiAwaitingMarkup, /https:\/\/kimi\.example\/device\?code=fixture/, '登录链接保留')
assert.match(kimiAwaitingMarkup, /正在等待登录完成/, '实时授权等待状态保留')
assert.equal((kimiAwaitingMarkup.match(/Kimi Code 登录已失效/g) || []).length, 1,
  '折叠区不重复渲染已被正文接管的登录错误')

// turn_completed 之后继续收到同一登录交互的授权状态更新：正文实时更新，折叠仍默认关闭。
const kimiAuthorizedMarkup = renderFor('kimi-auth', [
  { sessionId: 'kimi-auth', seq: 0, ts: 1_000, type: 'user_message', payload: { text: '实现登录页' } },
  { sessionId: 'kimi-auth', seq: 1, ts: 1_100, type: 'reasoning', payload: { id: 'think', text: '检查授权' } },
  kimiAuthError(2, 'awaiting'),
  kimiExplicitCompletion,
  kimiAuthError(10, 'success'),
])
assert.equal(count(kimiAuthorizedMarkup, /processed-fold closed/g), 1, '折叠条保持默认关闭')
assert.equal(count(kimiAuthorizedMarkup, /processed-fold open/g), 0)
assert.match(kimiAuthorizedMarkup, /Kimi Code 登录已完成/, '正文更新到最新授权状态')
assert.equal((kimiAuthorizedMarkup.match(/正在等待登录完成/g) || []).length, 0, '旧授权状态不再展示')
assert.equal((kimiAuthorizedMarkup.match(/Kimi Code 登录已失效/g) || []).length, 1,
  '同一登录交互的多条错误快照只渲染最新一条')

// 上下文上限错误同样保留技术详情。
const contextLimitBody = renderFor('ctx-limit', [
  { sessionId: 'ctx-limit', seq: 0, ts: 1_000, type: 'user_message', payload: { text: '继续' } },
  { sessionId: 'ctx-limit', seq: 1, ts: 1_100, type: 'error', state: 'failed',
    payload: { id: 'ctx-limit-1', message: 'context_length_exceeded: please reduce the prompt' } },
  { sessionId: 'ctx-limit', seq: 2, ts: 1_200, type: 'turn_completed', state: 'failed',
    payload: { id: 'ctx-turn', interruption: { kind: 'error', reason: '上下文超限' } } },
])
assert.match(contextLimitBody, /turn-interrupted-body kind-error/)
assert.match(contextLimitBody, /本次请求超过模型上下文上限/)
assert.match(contextLimitBody, /技术详情/)

// ---------------------------------------------------------------- 13. P1-A：插话/分页后的精确匹配
const matchDirectory = await mkdtemp(join(tmpdir(), 'ua-interrupted-match-'))
const matchHosts: Orchestrator[] = []
try {
  // DeepSeek：第一轮内插话（appendedToTurn）后重启，第二轮（ordinal 2）仍要匹配到自己的记录。
  const interjectionDirectory = join(matchDirectory, 'deepseek-interjection')
  await mkdir(interjectionDirectory, { recursive: true })
  const interjectionSessionFile = join(interjectionDirectory, 'sessions.json')
  const interjectionStore = new DeepSeekEventStore(join(interjectionDirectory, 'deepseek', 'events'))
  const interjectionId = 'deepseek-interjection'
  const interjectionEvents: UAEvent[] = [
    { sessionId: interjectionId, seq: 0, ts: 1_000, type: 'user_message', state: 'success', payload: { id: 'ds-u1', text: '第一轮任务' } },
    { sessionId: interjectionId, seq: 1, ts: 1_050, type: 'user_message', state: 'success',
      payload: { id: 'ds-append', text: '插话补充', appendedToTurn: true } },
    { sessionId: interjectionId, seq: 2, ts: 1_100, type: 'agent_message', state: 'success', payload: { id: 'ds-r1', text: '第一轮完成。' } },
    { sessionId: interjectionId, seq: 3, ts: 1_200, type: 'turn_completed', state: 'success', payload: { id: 'ds-t1' } },
    { sessionId: interjectionId, seq: 4, ts: 2_000, type: 'user_message', state: 'success', payload: { id: 'ds-u2', text: '第二轮任务' } },
    { sessionId: interjectionId, seq: 5, ts: 2_100, type: 'reasoning', state: 'success', payload: { id: 'ds-think', text: '分析第二轮' } },
    { sessionId: interjectionId, seq: 6, ts: 2_200, type: 'agent_message', state: 'success', payload: { id: 'ds-r2', text: '第二轮的部分正文。' } },
  ]
  for (const event of interjectionEvents) interjectionStore.append(interjectionId, event)
  await interjectionStore.flush()
  await interjectionStore.close()
  await writeFile(interjectionSessionFile, JSON.stringify([{
    id: interjectionId, title: 'DeepSeek 插话任务', status: 'running', createdAt: 1,
    config: { agentId: 'deepseek', model: 'execution', workdir: interjectionDirectory },
    submittedUserMessages: [
      { type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('第一轮任务'), acceptedAt: 1_000, completedAt: 1_200 },
      // 插话消息同样占用一个序号：恢复匹配必须与写入时口径一致。
      { type: 'user_message', userOrdinal: 1, textHash: submittedTextHash('插话补充'), acceptedAt: 1_050,
        completedAt: 1_200, appendedToTurn: true },
      { type: 'user_message', userOrdinal: 2, textHash: submittedTextHash('第二轮任务'), acceptedAt: 2_000 },
    ],
  }], null, 2))
  const interjectionHost = new Orchestrator(() => resumeAgent('deepseek', 'deepseek'),
    new SessionStore(interjectionSessionFile), join(interjectionDirectory, 'artifacts'), join(interjectionDirectory, 'logs'))
  matchHosts.push(interjectionHost)
  await interjectionHost.loadPersisted()
  const interjectionRestored = await interjectionHost.getEvents(interjectionId)
  const interjectionCompletions = interjectionRestored.filter(item => item.type === 'turn_completed')
  assert.equal(interjectionCompletions.length, 2, '插话消息同样计入序号：两轮各自收口一次')
  assert.equal(interjectionCompletions[0].payload.interruption, undefined, '第一轮没有被误加中断记录')
  assert.deepEqual(interjectionCompletions[1].payload.interruption,
    { kind: 'unexpected', reason: '应用意外退出或重启，本轮执行已中断' },
    '插话后第二轮的序号仍然对得上自己的中断记录')
  const interjectionMarkup = renderFor(interjectionId, interjectionRestored)
  // 第一轮折叠里含插话节点，第二轮折叠里是中断前过程：两轮都默认折叠。
  assert.equal(count(interjectionMarkup, /processed-fold closed/g), 2, '两轮都默认折叠')
  assert.match(interjectionMarkup, /含 1 条用户追加消息/, '插话消息保留在第一轮折叠里')
  assert.equal(count(interjectionMarkup, /turn-interrupted-body kind-unexpected is-partial/g), 1)
  assert.match(interjectionMarkup, /第二轮的部分正文。/, '部分正文保留')
  assert.match(interjectionMarkup, /意外中断/)

  // ZCode 分页窗口：eventsReset 只给后段历史，靠原生 ID / 文本+时间戳兜底匹配。
  const zcodeWindow = async (
    name: string,
    submitted: Array<Partial<SubmittedUserMessage>>,
    window: Array<Omit<UAEvent, 'sessionId' | 'seq' | 'ts'> & { ts?: number }>,
    sessionId = name,
  ): Promise<UAEvent[]> => {
    const directory = join(matchDirectory, name)
    await mkdir(directory, { recursive: true })
    const host = new Orchestrator(() => resumeAgent('zcode', 'zcode'),
      new SessionStore(join(directory, 'sessions.json')), join(directory, 'artifacts'), join(directory, 'logs'))
    matchHosts.push(host)
    const session: Session = {
      id: sessionId, title: 'ZCode 分页任务', status: 'idle', createdAt: 1,
      config: { agentId: 'zcode', model: 'execution', workdir: directory },
      submittedUserMessages: submitted as SubmittedUserMessage[],
    }
    const internal = host as any
    internal.sessions.set(session.id, session)
    internal.events.set(session.id, [])
    internal.seqRefs.set(session.id, { n: 0 })
    const runner = Object.assign(new EventEmitter(), {
      snapshot: { config: {}, control: { phase: 'idle', canStop: false } },
      isRunning: () => false,
      interrupt: () => {},
      dispose: async () => {},
    })
    runner.setMaxListeners(50)
    internal.zcodeRunners.set(session.id, runner)
    internal.bindZCodeRunner(session, runner)
    runner.emit('eventsReset', window.map((event, index) => ({
      ...event, sessionId, seq: index, ts: event.ts ?? 1_000 + index * 1_000,
    })))
    return host.getEvents(session.id)
  }
  const partialWindowBase = { payload: {}, zcodeProjection: true } as { payload: Record<string, any>; zcodeProjection: boolean }
  const windowPayload = (payload: Record<string, any>) => ({ ...partialWindowBase, payload: { ...payload, nativeHasEarlier: true } })

  // (1) 有 sourceCommandId / turnId：精确 ID 匹配，即使窗口序号从 0 重新开始。
  const exactWindow = await zcodeWindow('zcode-window-exact', [
    { type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('第一轮'), acceptedAt: 1_000, completedAt: 1_200 },
    { type: 'user_message', userOrdinal: 1, textHash: submittedTextHash('第二轮'), acceptedAt: 2_000, completedAt: 2_200,
      interruption: { kind: 'user', reason: '用户主动中断' }, sourceCommandId: 'cmd-2', nativeTurnId: 'turn-2' },
    { type: 'user_message', userOrdinal: 2, textHash: submittedTextHash('第三轮'), acceptedAt: 3_000, completedAt: 3_200 },
  ], [
    { ...windowPayload({ id: 'zc-u2', text: '第二轮', sourceCommandId: 'cmd-2', turnId: 'turn-2' }), type: 'user_message', state: 'success', ts: 2_000 },
    { ...windowPayload({ id: 'zc-think2', text: '第二轮思考', sourceCommandId: 'cmd-2', turnId: 'turn-2' }), type: 'reasoning', state: 'success', ts: 2_100 },
    { ...windowPayload({ id: 'zc-t2', sourceCommandId: 'cmd-2', turnId: 'turn-2' }), type: 'turn_completed', state: 'cancelled', ts: 2_200 },
    { ...windowPayload({ id: 'zc-u3', text: '第三轮', sourceCommandId: 'cmd-3', turnId: 'turn-3' }), type: 'user_message', state: 'success', ts: 3_000 },
    { ...windowPayload({ id: 'zc-t3', sourceCommandId: 'cmd-3', turnId: 'turn-3' }), type: 'turn_completed', state: 'success', ts: 3_200 },
  ])
  const exactCompletion = exactWindow.find(item => item.type === 'turn_completed' && item.payload?.id === 'zc-t2')!
  assert.deepEqual(exactCompletion.payload.interruption, { kind: 'user', reason: '用户主动中断' },
    'ZCode 分页窗口靠 sourceCommandId/turnId 精确匹配用户中断')
  const exactMarkup = renderFor('zcode-window-exact', exactWindow)
  assert.equal(count(exactMarkup, /turn-interrupted-body kind-user/g), 1)
  assert.match(exactMarkup, /用户主动中断/)

  // (2) 升级前的老记录（无 ID）：窗口内文本一致 + 时间戳唯一最近才匹配。
  const legacyWindow = await zcodeWindow('zcode-window-legacy', [
    { type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('第一轮'), acceptedAt: 1_000, completedAt: 1_200 },
    { type: 'user_message', userOrdinal: 1, textHash: submittedTextHash('第二轮'), acceptedAt: 2_000, completedAt: 2_200,
      interruption: { kind: 'user', reason: '用户主动中断' } },
    { type: 'user_message', userOrdinal: 2, textHash: submittedTextHash('第三轮'), acceptedAt: 3_000, completedAt: 3_200 },
  ], [
    { ...windowPayload({ id: 'zc-lu2', text: '第二轮' }), type: 'user_message', state: 'success', ts: 2_000 },
    { ...windowPayload({ id: 'zc-lt2' }), type: 'turn_completed', state: 'cancelled', ts: 2_200 },
    { ...windowPayload({ id: 'zc-lu3', text: '第三轮' }), type: 'user_message', state: 'success', ts: 3_000 },
    { ...windowPayload({ id: 'zc-lt3' }), type: 'turn_completed', state: 'success', ts: 3_200 },
  ])
  const legacyCompletion = legacyWindow.find(item => item.type === 'turn_completed' && item.payload?.id === 'zc-lt2')!
  assert.deepEqual(legacyCompletion.payload.interruption, { kind: 'user', reason: '用户主动中断' },
    '老 ZCode 记录在分页窗口下靠文本+时间戳兜底匹配')

  // (3) 无法唯一确认（同一输入、时间戳等距）时不乱匹配。
  const ambiguousWindow = await zcodeWindow('zcode-window-ambiguous', [
    { type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('重复输入'), acceptedAt: 500, completedAt: 900,
      interruption: { kind: 'user', reason: '用户主动中断' } },
    { type: 'user_message', userOrdinal: 1, textHash: submittedTextHash('重复输入'), acceptedAt: 1_500, completedAt: 1_900,
      interruption: { kind: 'user', reason: '用户主动中断' } },
  ], [
    { ...windowPayload({ id: 'zc-au', text: '重复输入' }), type: 'user_message', state: 'success', ts: 1_000 },
    { ...windowPayload({ id: 'zc-at' }), type: 'turn_completed', state: 'cancelled', ts: 1_100 },
  ])
  const ambiguousCompletion = ambiguousWindow.find(item => item.type === 'turn_completed')!
  assert.equal(ambiguousCompletion.payload.interruption, undefined,
    '无法唯一确认的匹配必须放弃，不能把中断原因安到错误的回合上')

  // (4) 两轮都输入「继续」（第一轮成功、第二轮用户停止）：带原生 ID 与老版无 ID 都不能把第二轮中断贴到第一轮。
  const dupIdWindow = await zcodeWindow('zcode-window-dup-id', [
    { type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('前序'), acceptedAt: 100, completedAt: 200 },
    { type: 'user_message', userOrdinal: 1, textHash: submittedTextHash('继续'), acceptedAt: 1_000, completedAt: 1_500 },
    { type: 'user_message', userOrdinal: 2, textHash: submittedTextHash('继续'), acceptedAt: 2_000, completedAt: 2_500,
      interruption: { kind: 'user', reason: '用户主动中断' }, sourceCommandId: 'cmd-cont-2', nativeTurnId: 'turn-cont-2' },
  ], [
    { ...windowPayload({ id: 'zc-du1', text: '继续', sourceCommandId: 'cmd-cont-1', turnId: 'turn-cont-1' }), type: 'user_message', state: 'success', ts: 1_000 },
    { ...windowPayload({ id: 'zc-dr1', text: '第一轮完成。', sourceCommandId: 'cmd-cont-1', turnId: 'turn-cont-1' }), type: 'agent_message', state: 'success', ts: 1_400 },
    { ...windowPayload({ id: 'zc-dt1', sourceCommandId: 'cmd-cont-1', turnId: 'turn-cont-1' }), type: 'turn_completed', state: 'success', ts: 1_500 },
    { ...windowPayload({ id: 'zc-du2', text: '继续', sourceCommandId: 'cmd-cont-2', turnId: 'turn-cont-2' }), type: 'user_message', state: 'success', ts: 2_000 },
    { ...windowPayload({ id: 'zc-dth2', text: '思考中', sourceCommandId: 'cmd-cont-2', turnId: 'turn-cont-2' }), type: 'reasoning', state: 'success', ts: 2_200 },
    { ...windowPayload({ id: 'zc-dt2', sourceCommandId: 'cmd-cont-2', turnId: 'turn-cont-2' }), type: 'turn_completed', state: 'cancelled', ts: 2_500 },
  ])
  assert.equal(dupIdWindow.find(item => item.payload?.id === 'zc-dt1')?.payload.interruption, undefined,
    '同文本成功回合不得抢走后一轮带原生 ID 的中断记录')
  assert.deepEqual(dupIdWindow.find(item => item.payload?.id === 'zc-dt2')?.payload.interruption,
    { kind: 'user', reason: '用户主动中断' },
    '第二轮带原生 ID 精准命中自己的用户主动中断记录')

  const dupLegacyWindow = await zcodeWindow('zcode-window-dup-legacy', [
    { type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('前序'), acceptedAt: 100, completedAt: 200 },
    { type: 'user_message', userOrdinal: 1, textHash: submittedTextHash('继续'), acceptedAt: 1_000, completedAt: 1_500 },
    { type: 'user_message', userOrdinal: 2, textHash: submittedTextHash('继续'), acceptedAt: 2_000, completedAt: 2_500,
      interruption: { kind: 'user', reason: '用户主动中断' } },
  ], [
    { ...windowPayload({ id: 'zc-dlu1', text: '继续' }), type: 'user_message', state: 'success', ts: 1_000 },
    { ...windowPayload({ id: 'zc-dlr1', text: '第一轮完成。' }), type: 'agent_message', state: 'success', ts: 1_400 },
    { ...windowPayload({ id: 'zc-dlt1' }), type: 'turn_completed', state: 'success', ts: 1_500 },
    { ...windowPayload({ id: 'zc-dlu2', text: '继续' }), type: 'user_message', state: 'success', ts: 2_000 },
    { ...windowPayload({ id: 'zc-dlth2', text: '思考中' }), type: 'reasoning', state: 'success', ts: 2_200 },
    { ...windowPayload({ id: 'zc-dlt2' }), type: 'turn_completed', state: 'cancelled', ts: 2_500 },
  ])
  assert.equal(dupLegacyWindow.find(item => item.payload?.id === 'zc-dlt1')?.payload.interruption, undefined,
    '老版无 ID 分页窗口必须把同文本正常回合纳入时间比较，第一轮不得抢走第二轮中断记录')
  assert.deepEqual(dupLegacyWindow.find(item => item.payload?.id === 'zc-dlt2')?.payload.interruption,
    { kind: 'user', reason: '用户主动中断' },
    '老版无 ID 分页窗口下第二轮准确保留用户主动中断')

  // (5) 老版无 ID 分页窗口 + 提交延迟 5s（第一轮被停止、第二轮成功）：保留回合先后顺序，且绝不把中断覆写到原生 success 回合。
  const delayedLegacyWindow = await zcodeWindow('zcode-window-delayed-legacy', [
    { type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('前序'), acceptedAt: 100, completedAt: 200 },
    { type: 'user_message', userOrdinal: 1, textHash: submittedTextHash('继续'), acceptedAt: 1_000, completedAt: 6_500,
      interruption: { kind: 'user', reason: '用户主动中断' } },
    { type: 'user_message', userOrdinal: 2, textHash: submittedTextHash('继续'), acceptedAt: 7_000, completedAt: 8_000 },
  ], [
    { ...windowPayload({ id: 'zc-del-u1', text: '继续' }), type: 'user_message', state: 'success', ts: 6_000 },
    { ...windowPayload({ id: 'zc-del-th1', text: '第一轮思考' }), type: 'reasoning', state: 'success', ts: 6_200 },
    { ...windowPayload({ id: 'zc-del-t1' }), type: 'turn_completed', state: 'cancelled', ts: 6_500 },
    { ...windowPayload({ id: 'zc-del-u2', text: '继续' }), type: 'user_message', state: 'success', ts: 7_500 },
    { ...windowPayload({ id: 'zc-del-r2', text: '第二轮正常完成。' }), type: 'agent_message', state: 'success', ts: 7_900 },
    { ...windowPayload({ id: 'zc-del-t2' }), type: 'turn_completed', state: 'success', ts: 8_000 },
  ])
  assert.deepEqual(delayedLegacyWindow.find(item => item.payload?.id === 'zc-del-t1')?.payload.interruption,
    { kind: 'user', reason: '用户主动中断' },
    '老记录提交延迟 5s 时仍按先后顺序把用户中断归属第一轮')
  assert.equal(delayedLegacyWindow.find(item => item.payload?.id === 'zc-del-t2')?.state, 'success',
    '第二轮原生 success 不得被老记录兜底改写成 cancelled')
  assert.equal(delayedLegacyWindow.find(item => item.payload?.id === 'zc-del-t2')?.payload.interruption, undefined,
    '第二轮正常成功回合不得被贴上第一轮中断原因')

  // (6) ZCode 加载到最早一页（nativeHasEarlier: false）时，老记录保存的是当时局部窗口序号（userOrdinal: 0）：
  // 不可把页内序号当成全量序号覆写更早的同文本成功回合，而应准确落到真正停止的第二轮。
  const loadedFullPayload = (payload: Record<string, any>) => ({
    ...partialWindowBase,
    payload: { ...payload, zcodeProjection: true, nativeHasEarlier: false },
  })
  const loadedEarliestWindow = await zcodeWindow('zcode-window-loaded-earliest', [
    // 发送当时只加载了后段历史，保存的 userOrdinal=0 实际对应全量里的第二轮（acceptedAt=5_000）。
    { type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('继续'), acceptedAt: 5_000, completedAt: 5_500,
      interruption: { kind: 'user', reason: '用户主动中断' } },
  ], [
    { ...loadedFullPayload({ id: 'zc-full-u1', text: '继续' }), type: 'user_message', state: 'success', ts: 1_000 },
    { ...loadedFullPayload({ id: 'zc-full-r1', text: '更早一页已完成。' }), type: 'agent_message', state: 'success', ts: 1_400 },
    { ...loadedFullPayload({ id: 'zc-full-t1' }), type: 'turn_completed', state: 'success', ts: 1_500 },
    { ...loadedFullPayload({ id: 'zc-full-u2', text: '继续' }), type: 'user_message', state: 'success', ts: 5_000 },
    { ...loadedFullPayload({ id: 'zc-full-th2', text: '分析中' }), type: 'reasoning', state: 'success', ts: 5_200 },
    { ...loadedFullPayload({ id: 'zc-full-t2' }), type: 'turn_completed', state: 'cancelled', ts: 5_500 },
  ])
  assert.equal(loadedEarliestWindow.find(item => item.payload?.id === 'zc-full-t1')?.state, 'success',
    '加载最早一页后，更早的同文本成功回合不得被老记录的页内序号覆写')
  assert.equal(loadedEarliestWindow.find(item => item.payload?.id === 'zc-full-t1')?.payload.interruption, undefined)
  assert.deepEqual(loadedEarliestWindow.find(item => item.payload?.id === 'zc-full-t2')?.payload.interruption,
    { kind: 'user', reason: '用户主动中断' },
    '加载最早一页后，真正被停止的第二轮仍准确保留用户主动中断')

  // (7) ZCode 重开后页内序号倒序（先提交的窗口序号 120，后提交重开后窗口序号 7）：必须按 acceptedAt 排序，不倒置配对。
  const invertedOrdinalWindow = await zcodeWindow('zcode-window-inverted-ordinal', [
    { type: 'user_message', userOrdinal: 120, textHash: submittedTextHash('继续'), acceptedAt: 1_000, completedAt: 1_500 },
    { type: 'user_message', userOrdinal: 7, textHash: submittedTextHash('继续'), acceptedAt: 5_000, completedAt: 5_500,
      interruption: { kind: 'user', reason: '用户主动中断' } },
  ], [
    { ...windowPayload({ id: 'zc-inv-u1', text: '继续' }), type: 'user_message', state: 'success', ts: 1_000 },
    { ...windowPayload({ id: 'zc-inv-r1', text: '第一轮成功。' }), type: 'agent_message', state: 'success', ts: 1_400 },
    { ...windowPayload({ id: 'zc-inv-t1' }), type: 'turn_completed', state: 'success', ts: 1_500 },
    { ...windowPayload({ id: 'zc-inv-u2', text: '继续' }), type: 'user_message', state: 'success', ts: 5_000 },
    { ...windowPayload({ id: 'zc-inv-th2', text: '分析中' }), type: 'reasoning', state: 'success', ts: 5_200 },
    { ...windowPayload({ id: 'zc-inv-t2' }), type: 'turn_completed', state: 'cancelled', ts: 5_500 },
  ])
  assert.equal(invertedOrdinalWindow.find(item => item.payload?.id === 'zc-inv-t1')?.payload.interruption, undefined,
    '页内序号倒序时第一轮成功回合不得被错配')
  assert.deepEqual(invertedOrdinalWindow.find(item => item.payload?.id === 'zc-inv-t2')?.payload.interruption,
    { kind: 'user', reason: '用户主动中断' },
    '按 acceptedAt 排序后，后提交的停止回合仍准确保留用户主动中断')
} finally {
  for (const host of matchHosts) { host.disposeAll(); await host.closeSessionLogs().catch(() => {}) }
  await rm(matchDirectory, { recursive: true, force: true })
}

// ---------------------------------------------------------------- 14. P1-B：正常结束的纯工具回合与旧版中断回合
const toolOnlyTurns = projectAntigravityTranscript([
  { type: 'USER_INPUT', step_index: 0, created_at: '2026-11-21T09:00:00Z', content: '<USER_REQUEST>先执行命令</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-21T09:00:03Z',
    tool_calls: [{ id: 'tool-only-cmd', name: 'run_command', args: { CommandLine: 'rg login' } }] },
  { type: 'USER_INPUT', step_index: 2, created_at: '2026-11-21T09:05:00Z', content: '<USER_REQUEST>继续</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 3, created_at: '2026-11-21T09:05:03Z', content: '继续完成。' },
], 'agy-tool-only')
const toolOnlyUser = toolOnlyTurns.events.find(item => item.type === 'user_message')!
const toolOnlyTextHash = submittedTextHash(String(toolOnlyUser.payload.text))
const toolOnlyCompletionOf = (restored: UAEvent[]): UAEvent | undefined =>
  restored.find(item => item.type === 'turn_completed')
assert.equal(toolOnlyCompletionOf(toolOnlyTurns.events)?.payload.inferred, true,
  '历史投影补出的第一轮完成事件一开始是推断状态')

// 诊断日志确认过真实 success：升级为真实完成，不再误报意外中断。
const timedToolOnly = hydrateSubmittedUserMessages(toolOnlyTurns.events, [{
  type: 'user_message', userOrdinal: 0, textHash: toolOnlyTextHash, acceptedAt: toolOnlyUser.ts,
}], {
  recordedTimings: [{
    type: 'user_message', textHash: toolOnlyTextHash, startedAt: toolOnlyUser.ts,
    completedAt: toolOnlyUser.ts + 3_000, hasCompletion: true, completionState: 'success',
  }],
})
assert.equal(toolOnlyCompletionOf(timedToolOnly)?.payload.inferred, undefined,
  '权威 success 证据把推断完成升级为真实完成')
const timedToolOnlyMarkup = renderFor('agy-tool-only', timedToolOnly)
assert.equal(count(timedToolOnlyMarkup, /turn-interrupted-body/), 0,
  '正常结束的纯工具回合不得被误报为意外中断')
assert.match(timedToolOnlyMarkup, /继续完成。/)

// Qoder 等原生历史缺少 turn_completed 的纯工具回合：若诊断日志明确记录 success，应补齐真实 success 终态，不误报意外中断。
const qoderToolOnlyBase: UAEvent[] = [
  { sessionId: 'qoder-tool-only', seq: 0, ts: 10_000, type: 'user_message', payload: { text: '只跑检查命令' } },
  { sessionId: 'qoder-tool-only', seq: 1, ts: 11_000, type: 'command_exec', state: 'success',
    payload: { id: 'q-cmd-1', command: 'rg login', output: 'ok', exitCode: 0 } },
  { sessionId: 'qoder-tool-only', seq: 2, ts: 20_000, type: 'user_message', payload: { text: '继续' } },
  { sessionId: 'qoder-tool-only', seq: 3, ts: 21_000, type: 'agent_message', state: 'success', payload: { id: 'q-r2', text: '第二轮完成。' } },
  { sessionId: 'qoder-tool-only', seq: 4, ts: 22_000, type: 'turn_completed', state: 'success', payload: { id: 'q-t2' } },
]
const qoderToolOnlyHash = submittedTextHash('只跑检查命令')
const hydratedQoderToolOnly = hydrateSubmittedUserMessages(qoderToolOnlyBase, [{
  type: 'user_message', userOrdinal: 0, textHash: qoderToolOnlyHash, acceptedAt: 10_000, completedAt: 12_000,
}], {
  recordedTimings: [{
    type: 'user_message', textHash: qoderToolOnlyHash, startedAt: 10_000,
    completedAt: 12_000, hasCompletion: true, completionState: 'success',
  }],
})
const qoderToolOnlyCompletions = hydratedQoderToolOnly.filter(item => item.type === 'turn_completed')
assert.equal(qoderToolOnlyCompletions.length, 2, '原生历史缺少完成事件但诊断日志明确 success 时补齐真实完成事件')
assert.equal(qoderToolOnlyCompletions[0].state, 'success')
assert.equal(qoderToolOnlyCompletions[0].payload.inferred, undefined)
assert.equal(count(renderFor('qoder-tool-only', hydratedQoderToolOnly), /turn-interrupted-body/), 0,
  '有诊断日志 success 确认的 Qoder 纯工具回合不再误报意外中断')

// 旧版中断回合在日志轮转后只剩 completedAt（旧版取消也会写 completedAt）：不能据此升级为成功，仍保留中断提示。
const legacyCompletedOnly = hydrateSubmittedUserMessages(toolOnlyTurns.events, [{
  type: 'user_message', userOrdinal: 0, textHash: toolOnlyTextHash, acceptedAt: toolOnlyUser.ts,
  completedAt: toolOnlyUser.ts + 3_000,
}])
assert.equal(toolOnlyCompletionOf(legacyCompletedOnly)?.payload.inferred, true,
  '仅有 completedAt（无诊断日志 success 证据）时不得把推断完成升级为成功')
const legacyCompletedMarkup = renderFor('agy-tool-only', legacyCompletedOnly)
assert.equal(count(legacyCompletedMarkup, /turn-interrupted-body kind-unexpected/g), 1,
  '旧版只剩 completedAt 的中断回合仍正常折叠并展示意外中断')
assert.match(legacyCompletedMarkup, /意外中断/)

// 反证：没有任何成功确认记录时，推断完成保留，真正的旧中断回合仍正确折叠并展示原因。
const unconfirmedToolOnly = hydrateSubmittedUserMessages(toolOnlyTurns.events, [{
  type: 'user_message', userOrdinal: 0, textHash: toolOnlyTextHash, acceptedAt: toolOnlyUser.ts,
}])
assert.equal(toolOnlyCompletionOf(unconfirmedToolOnly)?.payload.inferred, true,
  '没有成功证据时保留 inferred')
const unconfirmedMarkup = renderFor('agy-tool-only', unconfirmedToolOnly)
assert.equal(count(unconfirmedMarkup, /turn-interrupted-body kind-unexpected/g), 1)
assert.match(unconfirmedMarkup, /意外中断/)

// 日志轮转后跨天同文本回归：前一天「继续」无快照且中断，今天「继续」有快照且日志记录 success；
// 必须优先绑定持有快照的新轮，不得让旧轮抢走新轮的 success 日志。
const day1Turns = projectAntigravityTranscript([
  { type: 'USER_INPUT', step_index: 0, created_at: '2026-11-20T09:00:00Z', content: '<USER_REQUEST>继续</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-20T09:00:03Z',
    tool_calls: [{ id: 'day1-cmd', name: 'run_command', args: { CommandLine: 'rg old' } }] },
  { type: 'USER_INPUT', step_index: 2, created_at: '2026-11-21T09:00:00Z', content: '<USER_REQUEST>继续</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 3, created_at: '2026-11-21T09:00:03Z',
    tool_calls: [{ id: 'day2-cmd', name: 'run_command', args: { CommandLine: 'rg new' } }] },
  { type: 'USER_INPUT', step_index: 4, created_at: '2026-11-21T09:05:00Z', content: '<USER_REQUEST>总结</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 5, created_at: '2026-11-21T09:05:03Z', content: '已完成。' },
], 'agy-log-rotate')
const dayUsers = day1Turns.events.filter(item => item.type === 'user_message')
const continueHash = submittedTextHash('继续')
const rotatedHydrated = hydrateSubmittedUserMessages(day1Turns.events, [{
  // 旧轮（userOrdinal 0）已滑出快照窗口，只剩新轮（userOrdinal 1）的快照。
  type: 'user_message', userOrdinal: 1, textHash: continueHash, acceptedAt: dayUsers[1].ts,
}], {
  recordedTimings: [{
    type: 'user_message', textHash: continueHash, startedAt: dayUsers[1].ts,
    completedAt: dayUsers[1].ts + 3_000, hasCompletion: true, completionState: 'success',
  }],
})
const rotatedCompletions = rotatedHydrated.filter(item => item.type === 'turn_completed')
assert.equal(rotatedCompletions[0]?.payload.inferred, true,
  '无快照的旧轮不得抢走今天新轮的 success 诊断日志')
assert.equal(rotatedCompletions[1]?.payload.inferred, undefined,
  '持有快照的新轮优先绑定自己的 success 日志并升级为真实完成')
const rotatedMarkup = renderFor('agy-log-rotate', rotatedHydrated)
assert.equal(count(rotatedMarkup, /turn-interrupted-body kind-unexpected/g), 1,
  '只有真正中断的旧轮展示意外中断，新轮不得被误报')

// 5 秒内连续两次发送「继续」+ 日志轮转仅剩新轮（与新轮快照时间完全一致）：旧轮不得在 5s 容差内抢走新轮的 success 日志。
const closeTurns = projectAntigravityTranscript([
  { type: 'USER_INPUT', step_index: 0, created_at: '2026-11-21T09:00:00Z', content: '<USER_REQUEST>继续</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-21T09:00:01Z',
    tool_calls: [{ id: 'close-cmd-1', name: 'run_command', args: { CommandLine: 'rg step1' } }] },
  { type: 'USER_INPUT', step_index: 2, created_at: '2026-11-21T09:00:03Z', content: '<USER_REQUEST>继续</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 3, created_at: '2026-11-21T09:00:04Z',
    tool_calls: [{ id: 'close-cmd-2', name: 'run_command', args: { CommandLine: 'rg step2' } }] },
  { type: 'USER_INPUT', step_index: 4, created_at: '2026-11-21T09:01:00Z', content: '<USER_REQUEST>收尾</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 5, created_at: '2026-11-21T09:01:02Z', content: '全部完成。' },
], 'agy-close-5s')
const closeUsers = closeTurns.events.filter(item => item.type === 'user_message')
const closeHydrated = hydrateSubmittedUserMessages(closeTurns.events, [
  { type: 'user_message', userOrdinal: 0, textHash: continueHash, acceptedAt: closeUsers[0].ts },
  { type: 'user_message', userOrdinal: 1, textHash: continueHash, acceptedAt: closeUsers[1].ts },
], {
  recordedTimings: [{
    type: 'user_message', textHash: continueHash, startedAt: closeUsers[1].ts,
    completedAt: closeUsers[1].ts + 1_000, hasCompletion: true, completionState: 'success',
  }],
})
const closeCompletions = closeHydrated.filter(item => item.type === 'turn_completed')
assert.equal(closeCompletions[0]?.payload.inferred, true,
  '5 秒内相邻旧轮不得抢走与新轮时间完全一致的 success 诊断日志')
assert.equal(closeCompletions[1]?.payload.inferred, undefined,
  '与诊断日志时间完全一致的新轮优先绑定 success 并升级为真实完成')
const closeMarkup = renderFor('agy-close-5s', closeHydrated)
assert.equal(count(closeMarkup, /turn-interrupted-body kind-unexpected/g), 1,
  '仅中断的旧轮展示意外中断，5 秒内的新轮成功回合不被误报')

// 两轮都没有提交快照、相隔 3.9 秒且同文本，日志仅保留与新轮时间一致的 success：旧轮不得在 5 分钟容差内抢走新轮日志。
const noSnapshotCloseHydrated = hydrateSubmittedUserMessages(closeTurns.events, undefined, {
  recordedTimings: [{
    type: 'user_message', textHash: continueHash, startedAt: closeUsers[1].ts,
    completedAt: closeUsers[1].ts + 1_000, hasCompletion: true, completionState: 'success',
  }],
})
const noSnapshotCompletions = noSnapshotCloseHydrated.filter(item => item.type === 'turn_completed')
assert.equal(noSnapshotCompletions[0]?.payload.inferred, true,
  '无快照时相隔 3.9s 的旧轮不得抢走与新轮时间精确一致的 success 日志')
assert.equal(noSnapshotCompletions[1]?.payload.inferred, undefined,
  '无快照但原生时间精确一致的新轮优先绑定 success 日志并升级为真实完成')
assert.equal(count(renderFor('agy-close-5s-nosnap', noSnapshotCloseHydrated), /turn-interrupted-body kind-unexpected/g), 1)

// 两条日志都保留且原生历史整体晚 3 秒（09:00:01 / 09:00:05 vs 原生 09:00:04 / 09:00:08）：
// 必须单调保序对齐，不得交叉交换第一轮（用户停止）与第二轮（正常成功）的终态。
const shiftedTurns = projectAntigravityTranscript([
  { type: 'USER_INPUT', step_index: 0, created_at: '2026-11-21T09:00:04Z', content: '<USER_REQUEST>继续</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-21T09:00:05Z',
    tool_calls: [{ id: 'shift-cmd-1', name: 'run_command', args: { CommandLine: 'rg shift1' } }] },
  { type: 'USER_INPUT', step_index: 2, created_at: '2026-11-21T09:00:08Z', content: '<USER_REQUEST>继续</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 3, created_at: '2026-11-21T09:00:09Z',
    tool_calls: [{ id: 'shift-cmd-2', name: 'run_command', args: { CommandLine: 'rg shift2' } }] },
  { type: 'USER_INPUT', step_index: 4, created_at: '2026-11-21T09:01:00Z', content: '<USER_REQUEST>收尾</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 5, created_at: '2026-11-21T09:01:02Z', content: '全部完成。' },
], 'agy-shifted-3s')
const shiftedUsers = shiftedTurns.events.filter(item => item.type === 'user_message')
const shiftedHydrated = hydrateSubmittedUserMessages(shiftedTurns.events, undefined, {
  recordedTimings: [
    {
      type: 'user_message', textHash: continueHash, startedAt: shiftedUsers[0].ts - 3_000,
      completedAt: shiftedUsers[0].ts - 1_000, hasCompletion: true, completionState: 'cancelled',
      interruption: { kind: 'user', reason: '用户主动中断' },
    },
    {
      type: 'user_message', textHash: continueHash, startedAt: shiftedUsers[1].ts - 3_000,
      completedAt: shiftedUsers[1].ts - 1_000, hasCompletion: true, completionState: 'success',
    },
  ],
})
const shiftedCompletions = shiftedHydrated.filter(item => item.type === 'turn_completed')
assert.equal(shiftedCompletions[0]?.state, 'cancelled', '第一轮保留用户主动中断，不得与第二轮交叉交换')
assert.deepEqual(shiftedCompletions[0]?.payload.interruption, { kind: 'user', reason: '用户主动中断' })
assert.equal(shiftedCompletions[1]?.state, 'success', '第二轮保持正常成功，不得被贴上第一轮中断')
assert.equal(shiftedCompletions[1]?.payload.inferred, undefined)
assert.equal(shiftedCompletions[1]?.payload.interruption, undefined)
const shiftedMarkup = renderFor('agy-shifted-3s', shiftedHydrated)
assert.equal(count(shiftedMarkup, /turn-interrupted-body kind-user/g), 1)
assert.equal(count(shiftedMarkup, /turn-interrupted-body/g), 1)

// 局部等距歧义不牵连已唯一确定的前序回合：三轮「继续」位于 0s/10s/14s，日志有 0s(success) 与 12s(success)；
// 0s 的第一轮在所有最优解中一致命中，必须保留成功状态，只让有等距歧义的 10s/14s 留空。
const partialAmbiguousTurns = projectAntigravityTranscript([
  { type: 'USER_INPUT', step_index: 0, created_at: '2026-11-21T09:00:00Z', content: '<USER_REQUEST>继续</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-21T09:00:01Z',
    tool_calls: [{ id: 'pa-cmd-1', name: 'run_command', args: { CommandLine: 'rg p1' } }] },
  { type: 'USER_INPUT', step_index: 2, created_at: '2026-11-21T09:00:10Z', content: '<USER_REQUEST>继续</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 3, created_at: '2026-11-21T09:00:11Z',
    tool_calls: [{ id: 'pa-cmd-2', name: 'run_command', args: { CommandLine: 'rg p2' } }] },
  { type: 'USER_INPUT', step_index: 4, created_at: '2026-11-21T09:00:14Z', content: '<USER_REQUEST>继续</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 5, created_at: '2026-11-21T09:00:15Z',
    tool_calls: [{ id: 'pa-cmd-3', name: 'run_command', args: { CommandLine: 'rg p3' } }] },
  { type: 'USER_INPUT', step_index: 6, created_at: '2026-11-21T09:01:00Z', content: '<USER_REQUEST>收尾</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 7, created_at: '2026-11-21T09:01:02Z', content: '收尾完成。' },
], 'agy-partial-ambiguous')
const paUsers = partialAmbiguousTurns.events.filter(item => item.type === 'user_message')
const paHydrated = hydrateSubmittedUserMessages(partialAmbiguousTurns.events, undefined, {
  recordedTimings: [
    {
      type: 'user_message', textHash: continueHash, startedAt: paUsers[0].ts,
      completedAt: paUsers[0].ts + 1_000, hasCompletion: true, completionState: 'success',
    },
    {
      type: 'user_message', textHash: continueHash, startedAt: paUsers[0].ts + 12_000,
      completedAt: paUsers[0].ts + 13_000, hasCompletion: true, completionState: 'success',
    },
  ],
})
const paCompletions = paHydrated.filter(item => item.type === 'turn_completed')
assert.equal(paCompletions[0]?.payload.inferred, undefined,
  '所有最优解一致命中的第一轮成功日志必须保留，不得被后两轮的等距歧义连坐丢弃')
assert.equal(paCompletions[1]?.payload.inferred, true, '存在等距歧义的第二轮留空')
assert.equal(paCompletions[2]?.payload.inferred, true, '存在等距歧义的第三轮留空')
assert.equal(count(renderFor('agy-partial-ambiguous', paHydrated), /turn-interrupted-body kind-unexpected/g), 2)

console.log('interrupted turn fold, body reasons, restart restore and log replay passed')
