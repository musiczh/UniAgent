import assert from 'node:assert/strict'
import { renderEventStream } from './regression/render-event-stream.mjs'
import { mergeSessionEvent } from '../src/renderer/App.tsx'
import type { UAEvent } from '../src/shared/types.ts'

function task(seq: number, state: UAEvent['state'], status: string): UAEvent {
  return {
    sessionId: 'task-session', seq, ts: 1_000 + seq,
    type: 'background_task' as UAEvent['type'], state,
    payload: {
      id: 'task-message-1', turnId: 'turn-1', taskId: '6201', status,
      summary: status === 'failed' ? 'Shell task failed with exit code 1' : 'Shell task completed with exit code 0',
      outputFile: '/tmp/task_output-6201.txt'
    }
  }
}

const merged = [
  task(1, 'running', 'running'),
  task(2, 'success', 'completed')
].reduce<UAEvent[]>(mergeSessionEvent, [])
assert.equal(merged.length, 1, 'started/completed updates for one background task must replace in place')
assert.equal(merged[0].state, 'success')

async function markup(event: UAEvent): Promise<string> {
  // Markdown sanitization requires a DOM; exercise the actual disclosures in the browser.
  return renderEventStream([
    { sessionId: 'task-session', seq: 0, ts: 1_000, type: 'user_message', payload: { text: 'run' } },
    event
  ], 'running', 'task-session', { inspect: `(async () => {
    for (let pass = 0; pass < 8; pass++) {
      const closed = [...document.querySelectorAll('button.process-step-meta[aria-expanded=false],button.steps-fold-row[aria-expanded=false]')];
      if (!closed.length) return document.body.innerHTML;
      for (const button of closed) button.click();
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw Error('background task disclosures did not settle');
  })()` })
}
const successMarkup = await markup(merged[0])
assert.match(successMarkup, /后台任务 #6201/)
assert.match(successMarkup, /Shell task completed with exit code 0/)
assert.match(successMarkup, /task_output-6201.txt/)
assert.doesNotMatch(successMarkup, /<details[^>]* open=""/, 'successful background tasks must stay collapsed by default')

const failedMarkup = await markup(task(3, 'failed', 'failed'))
assert.match(failedMarkup, /background-task open state-failed/, 'failed background tasks must open by default')
assert.match(failedMarkup, /Shell task failed with exit code 1/)

const autonomousMarkup = await renderEventStream([
  { sessionId: 'auto-session', seq: 0, ts: 1_000, type: 'user_message', payload: { text: '查一下看板' } },
  { sessionId: 'auto-session', seq: 1, ts: 1_010, type: 'turn_started', payload: { turnId: '1' } },
  { sessionId: 'auto-session', seq: 2, ts: 1_020, type: 'agent_message', state: 'success', payload: { id: 'reply-1', turnId: '1', text: '请先点链接完成授权。' } },
  { sessionId: 'auto-session', seq: 3, ts: 1_030, type: 'turn_completed', state: 'success', payload: { turnId: '1' } },
  { sessionId: 'auto-session', seq: 4, ts: 2_000, type: 'turn_started', payload: { turnId: '2' } },
  { sessionId: 'auto-session', seq: 5, ts: 2_010, type: 'agent_message', state: 'success', payload: { id: 'reply-2', turnId: '2', text: '授权完成后已自动读取看板并给出结论。' } },
  { sessionId: 'auto-session', seq: 6, ts: 2_020, type: 'turn_completed', state: 'success', payload: { turnId: '2' } }
], 'idle', 'auto-session')
assert.match(autonomousMarkup, /请先点链接完成授权。/)
assert.match(autonomousMarkup, /授权完成后已自动读取看板并给出结论。/, 'autonomous follow-up turn after a completed turn must render visibly as its own turn')

const nativeTurnIdAutonomousMarkup = await renderEventStream([
  { sessionId: 'auto-native', seq: 0, ts: 1_000, type: 'user_message', payload: { text: '执行目标' } },
  { sessionId: 'auto-native', seq: 1, ts: 1_010, type: 'turn_started', payload: { id: 'kimi-turn-t1', nativeTurnId: 't1' } },
  { sessionId: 'auto-native', seq: 2, ts: 1_020, type: 'agent_message', state: 'success', payload: { id: 'reply-1', text: '第一轮目标进展。' } },
  { sessionId: 'auto-native', seq: 3, ts: 1_030, type: 'turn_completed', state: 'success', payload: { id: 'kimi-turn-t1', turnId: 't1' } },
  { sessionId: 'auto-native', seq: 4, ts: 2_000, type: 'turn_started', payload: { id: 'kimi-turn-t2', nativeTurnId: 't2' } },
  { sessionId: 'auto-native', seq: 5, ts: 2_010, type: 'agent_message', state: 'success', payload: { id: 'reply-2', text: '第二轮自主续跑结论。' } },
  { sessionId: 'auto-native', seq: 6, ts: 2_020, type: 'turn_completed', state: 'success', payload: { id: 'kimi-turn-t2', turnId: 't2' } }
], 'idle', 'auto-native')
assert.match(nativeTurnIdAutonomousMarkup, /第一轮目标进展。/)
assert.match(nativeTurnIdAutonomousMarkup, /第二轮自主续跑结论。/)
assert.doesNotMatch(nativeTurnIdAutonomousMarkup, /reply-supplements/, 'nativeTurnId-only autonomous turns must not collapse into supplements')

const kimiTaskContinuationMarkup = await renderEventStream([
  { sessionId: 'kimi-task', seq: 0, ts: 1_000, type: 'user_message', payload: { text: '继续' } },
  { sessionId: 'kimi-task', seq: 1, ts: 1_010, type: 'turn_started', payload: { id: 'kimi-native-turn-t27', turnId: 't27', nativeTurnId: 't27', originKind: 'user' } },
  { sessionId: 'kimi-task', seq: 2, ts: 1_020, type: 'agent_message', state: 'success', payload: { id: 'r27', text: '正在修改旧测试契约。' } },
  { sessionId: 'kimi-task', seq: 3, ts: 1_030, type: 'turn_completed', state: 'success', payload: { id: 'kimi-native-turn-t27', turnId: 't27' } },
  { sessionId: 'kimi-task', seq: 4, ts: 2_000, type: 'turn_started', payload: { id: 'kimi-native-turn-t28', turnId: 't28', nativeTurnId: 't28', originKind: 'task' } },
  { sessionId: 'kimi-task', seq: 5, ts: 2_010, type: 'system_notice', state: 'success', payload: { id: 'kimi-native-frame-task:bash-1:completed', kind: 'task_notification', taskId: 'bash-1', message: 'build completed.' } },
  { sessionId: 'kimi-task', seq: 6, ts: 2_020, type: 'agent_message', state: 'success', payload: { id: 'r28', text: '全部回归通过，最终结论如下。' } },
  { sessionId: 'kimi-task', seq: 7, ts: 2_030, type: 'turn_completed', state: 'success', payload: { id: 'kimi-native-turn-t28', turnId: 't28' } }
], 'idle', 'kimi-task')
assert.match(kimiTaskContinuationMarkup, /全部回归通过，最终结论如下。/, 'task continuation reply becomes the turn final reply')
assert.doesNotMatch(kimiTaskContinuationMarkup, /reply-supplements/, 'task continuation must not dump follow-up replies into supplements')
assert.equal((kimiTaskContinuationMarkup.match(/processed-fold closed/g) || []).length, 1, 'task continuation merges into one user turn instead of splitting into multiple folds')

const legacyPersistedTaskMarkup = await renderEventStream([
  { sessionId: 'kimi-legacy', seq: 0, ts: 1_000, type: 'user_message', payload: { text: '继续' } },
  { sessionId: 'kimi-legacy', seq: 1, ts: 1_010, type: 'turn_started', payload: { id: 'kimi-turn-t27', nativeTurnId: 't27' } },
  { sessionId: 'kimi-legacy', seq: 2, ts: 1_020, type: 'agent_message', state: 'success', payload: { id: 'r27', text: '中间状态说明。' } },
  { sessionId: 'kimi-legacy', seq: 3, ts: 1_030, type: 'turn_completed', state: 'success', payload: { id: 'kimi-turn-t27', turnId: 't27' } },
  { sessionId: 'kimi-legacy', seq: 4, ts: 2_000, type: 'turn_started', payload: { id: 'kimi-turn-t28', nativeTurnId: 't28' } },
  { sessionId: 'kimi-legacy', seq: 5, ts: 2_005, type: 'turn_started', payload: { id: 'kimi-turn-undefined' } },
  { sessionId: 'kimi-legacy', seq: 6, ts: 2_010, type: 'system_notice', state: 'success', payload: { id: 'kimi-native-frame-task:bash-2:failed', message: 'Wall time: 9s failed.' } },
  { sessionId: 'kimi-legacy', seq: 7, ts: 2_020, type: 'agent_message', state: 'success', payload: { id: 'r28', text: '排查修复后的最终结论。' } },
  { sessionId: 'kimi-legacy', seq: 8, ts: 2_030, type: 'turn_completed', state: 'success', payload: { id: 'kimi-turn-t28', turnId: 't28' } }
], 'idle', 'kimi-legacy')
assert.match(legacyPersistedTaskMarkup, /排查修复后的最终结论。/, 'persisted logs without originKind/turnId also merge task continuations cleanly')
assert.doesNotMatch(legacyPersistedTaskMarkup, /reply-supplements/, 'persisted Kimi task continuations must not render as supplements')
assert.equal((legacyPersistedTaskMarkup.match(/processed-fold closed/g) || []).length, 1)

console.log('background task event stream: ok')
