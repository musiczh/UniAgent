import assert from 'node:assert/strict'
import DOMPurify from 'dompurify'
import { appendFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadAntigravityACPEvents } from '../src/main/acp/acpRunner.ts'
import {
  applyAntigravityTranscriptUsage,
  clearAntigravityTranscriptIncrementalRows,
  extractAntigravityTranscriptTurns,
  readAntigravityTranscriptIncremental,
  readAntigravityTranscriptRows,
  summarizeAntigravityTranscriptSteps
} from '../src/main/antigravityTranscriptUsage.ts'
import { computeCost, type PricingFile } from '../src/main/pricing.ts'
import { hydrateSubmittedUserMessages, submittedTextHash } from '../src/main/submittedUserMessages.ts'
import { computeContext } from '../src/renderer/contextWindow.ts'
import { EventStream } from '../src/renderer/components/EventStream.tsx'
import type { UAEvent } from '../src/shared/types.ts'

Object.assign(DOMPurify, { sanitize: (html: string) => html })

const root = await mkdtemp(join(tmpdir(), 'ua-agy-transcript-usage-'))
const bin = join(root, 'agy')
await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${resolve('test/fixtures/fake-antigravity.cjs')}" "$@"\n`, { mode: 0o700 })

const event = (type: UAEvent['type'], payload: Record<string, any> = {}, seq = 0): UAEvent => ({
  sessionId: 's', seq, ts: 1_700_000_000_000 + seq, type, payload
})

try {
  // Pure transcript readers: corrupt lines are ignored and truncated rows merge
  // with transcript_full.jsonl by step_index/type.
  const pureRoot = join(root, 'pure')
  const pureId = 'pure-session'
  const logs = join(pureRoot, 'brain', pureId, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  await writeFile(join(logs, 'transcript.jsonl'), [
    JSON.stringify({ type: 'USER_INPUT', step_index: 0, content: 'truncated', truncated_fields: ['content'] }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 10, cache_read_tokens: 20, output_tokens: 5, thinking_tokens: 2, model: 'gemini-4-neon' }),
    '{broken-json',
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, output_tokens: 9 }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 3, input_tokens: 4, output_tokens: 2, model: 'gemini-4-neon-xhigh' })
  ].join('\n'))
  await writeFile(join(logs, 'transcript_full.jsonl'), JSON.stringify({
    type: 'USER_INPUT', step_index: 0, content: '<USER_REQUEST>complete question</USER_REQUEST>'
  }) + '\n')
  const rows = await readAntigravityTranscriptRows(pureRoot, pureId, { hydrateTruncatedUserInputs: true })
  assert.equal(rows.length, 4)
  assert.equal(rows[0].content, '<USER_REQUEST>complete question</USER_REQUEST>')
  const turns = extractAntigravityTranscriptTurns(rows, 'fallback-model')
  assert.equal(turns.length, 1)
  assert.equal(turns[0].text, 'complete question')
  assert.equal(turns[0].summary?.stepCount, 2, 'invalid usage row is skipped')
  assert.equal(turns[0].summary?.inputTokens, 34)
  assert.equal(turns[0].summary?.cachedInputTokens, 20)
  assert.equal(turns[0].summary?.outputTokens, 7)
  assert.equal(turns[0].summary?.totalTokens, 41)
  assert.equal(turns[0].summary?.reasoningTokens, 2)
  assert.equal(turns[0].summary?.lastStepContextTokens, 6)
  assert.equal(turns[0].summary?.maxStepIndex, 3, 'invalid usage still advances the scan ceiling')
  assert.equal(turns[0].summary?.modelId, 'gemini-4-neon-xhigh')
  const expectedCost = (computeCost({ inputTokens: 30, outputTokens: 5, cachedInputTokens: 20 }, 'gemini-4-neon') ?? NaN)
    + (computeCost({ inputTokens: 4, outputTokens: 2, cachedInputTokens: 0 }, 'gemini-4-neon-xhigh') ?? NaN)
  assert.ok(Number.isFinite(expectedCost))
  assert.ok(Math.abs((turns[0].summary?.cost ?? NaN) - expectedCost) < 1e-12)
  const after = summarizeAntigravityTranscriptSteps(rows, { afterStepIndex: 1 })
  assert.equal(after?.stepCount, 1)
  assert.equal(after?.inputTokens, 4)
  assert.equal(after?.maxStepIndex, 3)

  // Matching: exact text, equal-count fallback between anchors, and no zero usage.
  const replayEvents: UAEvent[] = [
    event('user_message', { text: 'first' }, 0),
    event('agent_message', { id: 'a1', text: 'reply 1' }, 1),
    event('turn_completed', { id: 't1' }, 2),
    event('user_message', { text: 'look\n[图片内容（image/png），当前 ACP 消息无法直接展示]' }, 3),
    event('agent_message', { id: 'a2', text: 'reply 2' }, 4),
    event('turn_completed', { id: 't2' }, 5)
  ]
  const transcriptRows = [
    { type: 'USER_INPUT', step_index: 0, content: '<USER_REQUEST>first</USER_REQUEST>', created_at: '2026-11-24T01:00:00Z' },
    { type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 10, cache_read_tokens: 20, output_tokens: 5, model: 'gemini', created_at: '2026-11-24T01:00:01Z' },
    { type: 'USER_INPUT', step_index: 2, content: '<USER_REQUEST>look</USER_REQUEST>', created_at: '2026-11-24T01:01:00Z' },
    { type: 'PLANNER_RESPONSE', step_index: 3, input_tokens: 7, cache_read_tokens: 3, output_tokens: 4, model: 'argon', created_at: '2026-11-24T01:01:01Z' }
  ]
  assert.equal(applyAntigravityTranscriptUsage(replayEvents, transcriptRows, { sessionId: 'match' }), true)
  const matchUsage = replayEvents.filter(ev => ev.type === 'system_notice' && ev.payload.kind === 'usage')
  assert.equal(matchUsage.length, 2, 'empty turn must not fabricate zero usage')
  assert.deepEqual(matchUsage.map(ev => [ev.payload.usage.inputTokens, ev.payload.usage.outputTokens]), [[30, 5], [10, 4]])
  assert.equal(replayEvents.filter(ev => ev.type === 'system_notice' && ev.payload.kind === 'context').length, 1)
  assert.equal(replayEvents.at(-1)?.type, 'turn_completed')
  assert.deepEqual(replayEvents.map(ev => ev.seq), replayEvents.map((_, index) => index))
  for (const usage of matchUsage) {
    const completed = replayEvents.findIndex(ev => ev.type === 'turn_completed' && ev.seq > usage.seq)
    assert.ok(completed >= 0, 'usage must precede its turn completion')
  }
  assert.equal(replayEvents.some(ev => ev.payload.id === 'antigravity-history-usage-match-1'), true)
  assert.equal(replayEvents.some(ev => ev.payload.id === 'antigravity-history-context-match'), true)

  // The same equal-count fallback also covers an unmatched leading turn before
  // the first exact anchor (attachment placeholders are not text-equal).
  const leadingEvents: UAEvent[] = [
    event('user_message', { text: 'first\n[图片内容（image/png），当前 ACP 消息无法直接展示]' }, 0),
    event('agent_message', { id: 'l1', text: 'reply 1' }, 1),
    event('turn_completed', { id: 'lt1' }, 2),
    event('user_message', { text: 'look' }, 3),
    event('agent_message', { id: 'l2', text: 'reply 2' }, 4),
    event('turn_completed', { id: 'lt2' }, 5)
  ]
  applyAntigravityTranscriptUsage(leadingEvents, transcriptRows, { sessionId: 'leading' })
  assert.deepEqual(leadingEvents.filter(ev => ev.payload.kind === 'usage').map(ev => [ev.payload.usage.inputTokens, ev.payload.usage.outputTokens]), [[30, 5], [10, 4]])

  // Cost is all-or-nothing: an unpriceable step keeps the whole batch null.
  const unknownCost = summarizeAntigravityTranscriptSteps([
    { type: 'PLANNER_RESPONSE', step_index: 0, input_tokens: 1, output_tokens: 1, model: 'gemini-4-neon' },
    { type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 1, output_tokens: 1, model: 'definitely-unpriceable-antigravity-model' }
  ])
  assert.equal(unknownCost?.cost, null)
  const fallbackModel = summarizeAntigravityTranscriptSteps([
    { type: 'PLANNER_RESPONSE', step_index: 0, input_tokens: 1, output_tokens: 1 }
  ], { fallbackModel: 'gemini-4-neon' })
  assert.equal(fallbackModel?.modelId, 'gemini-4-neon')
  assert.equal(typeof fallbackModel?.cost, 'number')

  // Batch pricing is loaded once and reused for every step in the batch.
  const customPricing: PricingFile = {
    version: 1,
    models: { 'custom-antigravity': { input: 1, output: 2, cachedInput: 0.5, source: 'manual' } }
  }
  const pricedBatch = summarizeAntigravityTranscriptSteps([
    { type: 'PLANNER_RESPONSE', step_index: 0, input_tokens: 1_000_000, output_tokens: 1_000_000, model: 'custom-antigravity' },
    { type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 1_000_000, output_tokens: 1_000_000, model: 'custom-antigravity' }
  ], { pricing: customPricing })
  assert.equal(pricedBatch?.cost, 6, 'two steps at input 1 + output 2 per million')

  // Leading autonomous spend is visible and must be inserted into its prefix.
  const autonomousRows = [
    { type: 'PLANNER_RESPONSE', step_index: 0, input_tokens: 100, output_tokens: 0, model: 'gemini-4-neon', created_at: '2026-11-24T04:00:00Z' },
    { type: 'USER_INPUT', step_index: 1, content: '<USER_REQUEST>hello</USER_REQUEST>', created_at: '2026-11-24T04:01:00Z' },
    { type: 'PLANNER_RESPONSE', step_index: 2, input_tokens: 20, output_tokens: 0, model: 'gemini-4-neon', created_at: '2026-11-24T04:01:01Z' }
  ]
  const autonomousEvents: UAEvent[] = [
    event('agent_message', { id: 'auto', text: 'autonomous work' }, 0),
    event('turn_completed', { id: 'auto-done' }, 1),
    event('user_message', { text: 'hello' }, 2),
    event('agent_message', { id: 'hello-reply', text: 'hello reply' }, 3),
    event('turn_completed', { id: 'hello-done' }, 4)
  ]
  applyAntigravityTranscriptUsage(autonomousEvents, autonomousRows, { sessionId: 'autonomous' })
  const autonomousUsage = autonomousEvents.filter(ev => ev.payload.kind === 'usage')
  assert.deepEqual(autonomousUsage.map(ev => ev.payload.usage.inputTokens), [100, 20])
  assert.deepEqual(autonomousUsage.map(ev => ev.payload.usage.sessionInputTokens), [100, 120])
  assert.equal(autonomousEvents.some(ev => ev.payload.id === 'antigravity-history-usage-autonomous-leading'), true)

  // When the leading autonomous prefix has no visible replay events, its spend
  // remains in the session cumulative attached to the user turn.
  const hiddenAutonomousEvents: UAEvent[] = [
    event('user_message', { text: 'hello' }, 0),
    event('agent_message', { id: 'hello-reply', text: 'hello reply' }, 1),
    event('turn_completed', { id: 'hello-done' }, 2)
  ]
  applyAntigravityTranscriptUsage(hiddenAutonomousEvents, autonomousRows, { sessionId: 'hidden-autonomous' })
  const hiddenUsage = hiddenAutonomousEvents.filter(ev => ev.payload.kind === 'usage')
  assert.equal(hiddenUsage.length, 1)
  assert.equal(hiddenUsage[0].payload.usage.inputTokens, 20)
  assert.equal(hiddenUsage[0].payload.usage.sessionInputTokens, 120)

  // Repeated prompts: assistant text and tool ids disambiguate the later turn.
  const repeatedRows = [
    { type: 'USER_INPUT', step_index: 0, content: '<USER_REQUEST>继续</USER_REQUEST>', created_at: '2026-11-24T05:00:00Z' },
    { type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 10, output_tokens: 0, model: 'gemini-4-neon', content: 'early answer', tool_calls: [{ id: 'early-tool' }], created_at: '2026-11-24T05:00:01Z' },
    { type: 'USER_INPUT', step_index: 2, content: '<USER_REQUEST>继续</USER_REQUEST>', created_at: '2026-11-24T05:10:00Z' },
    { type: 'PLANNER_RESPONSE', step_index: 3, input_tokens: 90, output_tokens: 0, model: 'gemini-4-neon', content: 'late answer', tool_calls: [{ id: 'late-tool' }], created_at: '2026-11-24T05:10:01Z' }
  ]
  const lateReplay: UAEvent[] = [
    event('user_message', { text: '继续' }, 0),
    event('tool_call', { id: 'late-tool', name: 'tool', input: {} }, 1),
    event('agent_message', { id: 'late-reply', text: 'late answer' }, 2),
    event('turn_completed', { id: 'late-done' }, 3)
  ]
  applyAntigravityTranscriptUsage(lateReplay, repeatedRows, { sessionId: 'repeated' })
  const lateUsage = lateReplay.filter(ev => ev.payload.kind === 'usage')
  assert.equal(lateUsage.length, 1)
  assert.equal(lateUsage[0].payload.usage.inputTokens, 90)
  assert.equal(lateUsage[0].payload.usage.sessionInputTokens, 100)

  // Timestamp proximity is the fallback disambiguator when text evidence is absent.
  const timestampReplay: UAEvent[] = [
    { ...event('user_message', { text: '继续' }, 0), ts: Date.parse('2026-11-24T05:10:00Z') },
    event('agent_message', { id: 'generic-reply', text: 'generic' }, 1),
    event('turn_completed', { id: 'timestamp-done' }, 2)
  ]
  applyAntigravityTranscriptUsage(timestampReplay, repeatedRows, { sessionId: 'timestamp', hasNativeTimestamps: true })
  const timestampUsage = timestampReplay.filter(ev => ev.payload.kind === 'usage')
  assert.equal(timestampUsage.length, 1)
  assert.equal(timestampUsage[0].payload.usage.inputTokens, 90)

  // Incremental byte cursor: unchanged, appended, no trailing newline, partial
  // line completion, truncation reset and settled-row cleanup.
  const incrementalPath = join(root, 'incremental', 'transcript.jsonl')
  await mkdir(dirname(incrementalPath), { recursive: true })
  const incrementalRow = (step: number, input: number, output = 0) => JSON.stringify({
    type: 'PLANNER_RESPONSE', step_index: step, input_tokens: input, output_tokens: output, model: 'gemini-4-neon', created_at: `2026-11-24T06:00:0${step}Z`
  })
  await writeFile(incrementalPath, incrementalRow(0, 1) + '\n')
  const inc1 = await readAntigravityTranscriptIncremental(incrementalPath)
  assert.equal(inc1.rows.length, 1)
  assert.equal(inc1.maxStepIndex, 0)
  const inc2 = await readAntigravityTranscriptIncremental(incrementalPath, inc1.state)
  assert.equal(inc2.grew, false)
  assert.equal(inc2.added.length, 0)
  assert.equal(inc2.rows.length, 1)
  await appendFile(incrementalPath, incrementalRow(1, 2) + '\n')
  const inc3 = await readAntigravityTranscriptIncremental(incrementalPath, inc2.state)
  assert.equal(inc3.grew, true)
  assert.equal(inc3.added.length, 1)
  assert.equal(inc3.rows.length, 2)
  await appendFile(incrementalPath, incrementalRow(2, 3))
  const inc4 = await readAntigravityTranscriptIncremental(incrementalPath, inc3.state)
  assert.equal(inc4.added.length, 1, 'a complete JSON line without newline is still read')
  assert.equal(inc4.rows.length, 3)
  await appendFile(incrementalPath, '\n{"type":"PLANNER_RESPONSE","step_index":3')
  const inc5 = await readAntigravityTranscriptIncremental(incrementalPath, inc4.state)
  assert.equal(inc5.added.length, 0, 'a partial trailing line stays pending')
  assert.equal(inc5.rows.length, 3)
  await appendFile(incrementalPath, ',"input_tokens":4,"output_tokens":2}\n')
  const inc6 = await readAntigravityTranscriptIncremental(incrementalPath, inc5.state)
  assert.equal(inc6.added.length, 1)
  assert.equal(inc6.rows.length, 4)
  assert.equal(inc6.rows.at(-1)?.step_index, 3)
  await writeFile(incrementalPath, incrementalRow(10, 9) + '\n')
  const inc7 = await readAntigravityTranscriptIncremental(incrementalPath, inc6.state)
  assert.equal(inc7.reset, true)
  assert.equal(inc7.rows.length, 1)
  assert.equal(inc7.maxStepIndex, 10)
  const cleared = clearAntigravityTranscriptIncrementalRows(inc7.state, 10)
  assert.equal(cleared.rows.length, 0)

  // A matched zero-step turn stays silent; the next valid turn still gets usage.
  const zeroEvents: UAEvent[] = [
    event('user_message', { text: 'first' }, 0),
    event('agent_message', { id: 'z1', text: 'reply' }, 1),
    event('turn_completed', { id: 'zt1' }, 2),
    event('user_message', { text: 'empty' }, 3),
    event('turn_completed', { id: 'zt2' }, 4),
    event('user_message', { text: 'second' }, 5),
    event('agent_message', { id: 'z2', text: 'reply 2' }, 6),
    event('turn_completed', { id: 'zt3' }, 7)
  ]
  const zeroRows = [
    ...transcriptRows.slice(0, 2),
    { type: 'USER_INPUT', step_index: 2, content: '<USER_REQUEST>empty</USER_REQUEST>', created_at: '2026-11-24T01:02:00Z' },
    { type: 'USER_INPUT', step_index: 3, content: '<USER_REQUEST>second</USER_REQUEST>', created_at: '2026-11-24T01:03:00Z' },
    { type: 'PLANNER_RESPONSE', step_index: 4, input_tokens: 2, output_tokens: 1, model: 'gemini', created_at: '2026-11-24T01:03:01Z' }
  ]
  applyAntigravityTranscriptUsage(zeroEvents, zeroRows, { sessionId: 'zero' })
  const zeroUsage = zeroEvents.filter(ev => ev.payload.kind === 'usage')
  assert.equal(zeroUsage.length, 2)
  assert.equal(zeroUsage.some(ev => ev.payload.usage.inputTokens === 0 && ev.payload.usage.outputTokens === 0), false)
  const emptyStart = zeroEvents.findIndex(ev => ev.type === 'user_message' && ev.payload.text === 'empty')
  const emptyEnd = zeroEvents.findIndex(ev => ev.type === 'turn_completed' && ev.payload.id === 'zt2')
  assert.equal(zeroEvents.slice(emptyStart, emptyEnd).some(ev => ev.payload.kind === 'usage'), false)

  // Existing ACP usage/context notices are authoritative and never duplicated.
  const already: UAEvent[] = [
    event('user_message', { text: 'first' }, 0),
    event('system_notice', { id: 'native-usage', kind: 'usage', usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, totalTokens: 2 } }, 1),
    event('system_notice', { id: 'native-context', kind: 'context', usage: { contextTokens: 99 } }, 2),
    event('agent_message', { id: 'a', text: 'reply' }, 3),
    event('turn_completed', { id: 't' }, 4)
  ]
  applyAntigravityTranscriptUsage(already, transcriptRows, { sessionId: 'already' })
  assert.equal(already.filter(ev => ev.payload.kind === 'usage').length, 1)
  assert.equal(already.filter(ev => ev.payload.kind === 'context').length, 1)
  assert.equal(already.find(ev => ev.payload.kind === 'context')?.payload.usage.contextTokens, 99)

  // A user-less replay still recovers a single aggregate usage notice.
  const noUser: UAEvent[] = [event('agent_message', { id: 'a', text: 'reply' }, 0), event('turn_completed', { id: 't' }, 1)]
  applyAntigravityTranscriptUsage(noUser, transcriptRows, { sessionId: 'no-user' })
  assert.equal(noUser.filter(ev => ev.payload.kind === 'usage').length, 1)
  assert.equal(noUser.find(ev => ev.payload.kind === 'usage')?.payload.usage.inputTokens, 40)

  // Real `session/load` shape: no per-turn usage and no usage_update. The
  // transcript supplies one notice per completed turn and one context notice.
  const home = join(root, 'history')
  const id = 'agy-history-usage'
  const historyLogs = join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs')
  await mkdir(historyLogs, { recursive: true })
  await writeFile(join(historyLogs, 'transcript.jsonl'), [
    JSON.stringify({ type: 'USER_INPUT', step_index: 0, content: '<USER_REQUEST>first question</USER_REQUEST>', created_at: '2026-11-24T02:00:00Z' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 10, cache_read_tokens: 20, output_tokens: 5, model: 'gemini', created_at: '2026-11-24T02:00:01Z' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 2, input_tokens: 5, output_tokens: 3, model: 'gemini', created_at: '2026-11-24T02:00:02Z' }),
    JSON.stringify({ type: 'USER_INPUT', step_index: 3, content: '<USER_REQUEST>second question</USER_REQUEST>', created_at: '2026-11-24T02:01:00Z' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 4, input_tokens: 7, cache_read_tokens: 3, output_tokens: 4, model: 'argon', created_at: '2026-11-24T02:01:01Z' })
  ].join('\n'))
  const scenario = {
    sessionId: id,
    loadOmitsUsage: true,
    loadTurns: [
      { user: 'first question', assistant: 'first answer' },
      { user: 'second question', assistant: 'second answer' }
    ]
  }
  const env = { ...process.env, HOME: home, FAKE_AGY_SCENARIO: JSON.stringify(scenario) }
  const history = await loadAntigravityACPEvents(id, bin, home, env)
  const historyUsage = history.events.filter(ev => ev.payload.kind === 'usage')
  assert.equal(historyUsage.length, 2)
  assert.deepEqual(historyUsage.map(ev => [ev.payload.usage.inputTokens, ev.payload.usage.outputTokens, ev.payload.usage.cachedInputTokens]), [[35, 8, 20], [10, 4, 3]])
  assert.deepEqual(historyUsage.map(ev => ev.payload.usage.modelId), ['gemini', 'argon'])
  const historyContext = history.events.filter(ev => ev.payload.kind === 'context')
  assert.equal(historyContext.length, 1)
  assert.equal(historyContext[0].payload.usage.contextTokens, 14)
  assert.equal(historyContext[0].payload.usage.modelId, 'argon')
  assert.equal(history.events.at(-1)?.type, 'turn_completed')
  assert.deepEqual(computeContext(history.events), { used: 14, window: undefined, detail: {} })
  const historyMarkup = renderToStaticMarkup(createElement(EventStream, { sessionId: id, status: 'idle', events: history.events }))
  assert.match(historyMarkup, /aria-label="查看 Token 用量"/)

  // ACP's own usage_update already owns the context slot; transcript usage is
  // still needed because that snapshot carries no per-turn spend.
  const withAcpContext = await loadAntigravityACPEvents(id, bin, home, {
    ...process.env, HOME: home, FAKE_AGY_SCENARIO: JSON.stringify({ ...scenario, loadOmitsUsage: false })
  })
  assert.equal(withAcpContext.events.filter(ev => ev.payload.kind === 'context').length, 1)
  assert.equal(withAcpContext.events.find(ev => ev.payload.kind === 'context')?.payload.usage.contextTokens, 3)
  assert.equal(withAcpContext.events.filter(ev => ev.payload.kind === 'usage').length, 2)

  // Interjection: the second user turn is really appended to the first. The
  // synthetic completion is removed and both usage notices remain cumulative.
  const hydrated = hydrateSubmittedUserMessages(history.events.map(ev => ({ ...ev })), [
    { type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('first question'), acceptedAt: 1 },
    { type: 'user_message', userOrdinal: 1, textHash: submittedTextHash('second question'), acceptedAt: 2, appendedToTurn: true }
  ])
  assert.equal(hydrated.filter(ev => ev.type === 'turn_completed').length, 1)
  assert.equal(hydrated.filter(ev => ev.payload.kind === 'usage').length, 2)
  assert.equal(hydrated.filter(ev => ev.type === 'user_message' && ev.payload.appendedToTurn === true).length, 1)
  assert.equal(hydrated.reduce((sum, ev) => sum + (ev.payload.kind === 'usage' ? ev.payload.usage.inputTokens : 0), 0), 45)
  assert.equal(hydrated.reduce((sum, ev) => sum + (ev.payload.kind === 'usage' ? ev.payload.usage.outputTokens : 0), 0), 12)
  assert.equal(computeContext(hydrated).used, 14)
  const hydratedMarkup = renderToStaticMarkup(createElement(EventStream, { sessionId: id, status: 'idle', events: hydrated }))
  assert.match(hydratedMarkup, /aria-label="查看 Token 用量"/)
  assert.match(hydratedMarkup, /本轮 · 输入 45 · 输出 12 · 命中缓存 23/)
  assert.match(hydratedMarkup, /second answer/)

  // A trailing empty turn never fabricates usage and never moves the context
  // notice past the final completion.
  const emptyId = 'agy-history-empty-turn'
  const emptyLogs = join(home, '.gemini', 'antigravity-cli', 'brain', emptyId, '.system_generated', 'logs')
  await mkdir(emptyLogs, { recursive: true })
  await writeFile(join(emptyLogs, 'transcript.jsonl'), [
    JSON.stringify({ type: 'USER_INPUT', step_index: 0, content: '<USER_REQUEST>first</USER_REQUEST>', created_at: '2026-11-24T03:00:00Z' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 2, output_tokens: 1, model: 'gemini', created_at: '2026-11-24T03:00:01Z' }),
    JSON.stringify({ type: 'USER_INPUT', step_index: 2, content: '<USER_REQUEST>empty</USER_REQUEST>', created_at: '2026-11-24T03:01:00Z' })
  ].join('\n'))
  const emptyHistory = await loadAntigravityACPEvents(emptyId, bin, home, {
    ...process.env, HOME: home, FAKE_AGY_SCENARIO: JSON.stringify({
      sessionId: emptyId, loadOmitsUsage: true, loadTurns: [{ user: 'first', assistant: 'answer' }, { user: 'empty' }]
    })
  })
  assert.equal(emptyHistory.events.filter(ev => ev.payload.kind === 'usage').length, 1)
  assert.equal(emptyHistory.events.find(ev => ev.payload.kind === 'usage')?.payload.usage.totalTokens, 3)
  const emptyContextIndex = emptyHistory.events.findIndex(ev => ev.payload.kind === 'context')
  const emptyCompletionIndex = emptyHistory.events.findLastIndex(ev => ev.type === 'turn_completed')
  assert.ok(emptyContextIndex >= 0 && emptyContextIndex < emptyCompletionIndex)
  assert.equal(emptyHistory.events.at(-1)?.type, 'user_message')

  // No turn_completed at all: both notices still land at the array tail.
  const noCompletion: UAEvent[] = [event('user_message', { text: 'first' }, 0), event('agent_message', { id: 'nc', text: 'reply' }, 1)]
  applyAntigravityTranscriptUsage(noCompletion, transcriptRows, { sessionId: 'no-completion' })
  assert.equal(noCompletion.at(-2)?.payload.kind, 'usage')
  assert.equal(noCompletion.at(-1)?.payload.kind, 'context')

  // An unmatched leading attachment-placeholder turn must not prevent later
  // exact-text turns from anchoring when transcript has extra earlier turns.
  const sparseAttachmentReplay: UAEvent[] = [
    event('user_message', { text: 'look\n[图片内容（image/png），当前 ACP 消息无法直接展示]' }, 0),
    event('agent_message', { id: 'sa1', text: 'reply 1' }, 1),
    event('turn_completed', { id: 'sat1' }, 2),
    event('user_message', { text: 'third' }, 3),
    event('agent_message', { id: 'sa2', text: 'reply 2' }, 4),
    event('turn_completed', { id: 'sat2' }, 5)
  ]
  const sparseTranscriptRows = [
    { type: 'USER_INPUT', step_index: 0, content: '<USER_REQUEST>older omitted</USER_REQUEST>', created_at: '2026-11-24T04:00:00Z' },
    { type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 50, output_tokens: 5, model: 'gemini', created_at: '2026-11-24T04:00:01Z' },
    { type: 'USER_INPUT', step_index: 2, content: '<USER_REQUEST>look</USER_REQUEST>', created_at: '2026-11-24T04:01:00Z' },
    { type: 'PLANNER_RESPONSE', step_index: 3, input_tokens: 12, output_tokens: 3, model: 'gemini', created_at: '2026-11-24T04:01:01Z' },
    { type: 'USER_INPUT', step_index: 4, content: '<USER_REQUEST>third</USER_REQUEST>', created_at: '2026-11-24T04:02:00Z' },
    { type: 'PLANNER_RESPONSE', step_index: 5, input_tokens: 8, output_tokens: 2, model: 'gemini', created_at: '2026-11-24T04:02:01Z' }
  ]
  applyAntigravityTranscriptUsage(sparseAttachmentReplay, sparseTranscriptRows, { sessionId: 'sparse-attach' })
  const sparseUsage = sparseAttachmentReplay.filter(ev => ev.payload.kind === 'usage')
  assert.equal(sparseUsage.length, 1)
  assert.equal(sparseUsage[0].payload.usage.inputTokens, 8)
  assert.equal(sparseUsage[0].payload.usage.sessionInputTokens, 70)

  // Feishu/Weixin channel context wrappers in replay user_message still match
  // the clean USER_INPUT text even when later turns failed before reaching ACP.
  const feishuReplay: UAEvent[] = [
    event('user_message', { text: 'hi\n\n<uniagent_feishu_context>\n本条消息来自飞书\n</uniagent_feishu_context>' }, 0),
    event('agent_message', { id: 'f1', text: 'hello' }, 1),
    event('turn_completed', { id: 'ft1' }, 2),
    event('user_message', { text: 'failed later turn' }, 3),
    event('turn_completed', { id: 'ft2' }, 4)
  ]
  const feishuRows = [
    { type: 'USER_INPUT', step_index: 0, content: '<USER_REQUEST>\nhi\n</USER_REQUEST>', created_at: '2026-11-25T03:58:23Z' },
    { type: 'PLANNER_RESPONSE', step_index: 1, input_tokens: 200, output_tokens: 15, model: 'gemini', created_at: '2026-11-25T03:58:24Z' }
  ]
  applyAntigravityTranscriptUsage(feishuReplay, feishuRows, { sessionId: 'feishu-wrap' })
  assert.deepEqual(feishuReplay.filter(ev => ev.payload.kind === 'usage').map(ev => [ev.payload.usage.inputTokens, ev.payload.usage.outputTokens]), [[200, 15]])

  console.log('Antigravity transcript usage: pure aggregation, history injection, attachment fallback, truncation, empty turns and interjection hydration passed')
} finally {
  await rm(root, { recursive: true, force: true })
}
