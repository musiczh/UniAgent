import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ACPRunner } from '../src/main/acp/acpRunner.ts'
import { readAntigravityTranscriptIncremental, type AntigravityTranscriptIncrementalState, type AntigravityTranscriptIncrementalResult } from '../src/main/antigravityTranscriptUsage.ts'
import { computeContext } from '../src/renderer/contextWindow.ts'
import type { AgentDef, UAEvent } from '../src/shared/types.ts'

const root = await mkdtemp(join(tmpdir(), 'ua-agy-live-usage-'))
const bin = join(root, 'agy')
await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${resolve('test/fixtures/fake-antigravity.cjs')}" "$@"\n`, { mode: 0o700 })
const agent = { id: 'antigravity', name: 'Antigravity', adapter: 'antigravity', bin, models: [], capabilities: {} } as unknown as AgentDef
const wait = async (predicate: () => boolean, timeout = 8000): Promise<void> => {
  const until = Date.now() + timeout
  while (!predicate()) {
    assert.ok(Date.now() < until, 'Antigravity live usage fixture timeout')
    await delay(10)
  }
}
const usageEvents = (events: UAEvent[]): UAEvent[] => events.filter(event => event.type === 'system_notice' && event.payload.kind === 'usage')
const sum = (events: UAEvent[], key: 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'totalTokens'): number =>
  events.reduce((total, event) => total + (typeof event.payload.usage?.[key] === 'number' ? event.payload.usage[key] : 0), 0)
const usageByTurn = (events: UAEvent[]): UAEvent[][] => {
  const turns: UAEvent[][] = []
  let current: UAEvent[] = []
  for (const event of events) {
    if (event.type === 'turn_completed') { turns.push(current); current = [] }
    else if (event.payload.kind === 'usage') current.push(event)
  }
  return turns
}
const assertUsageBeforeCompletion = (events: UAEvent[], expected: { input: number; output: number; cached?: number }): UAEvent[] => {
  const usage = usageEvents(events)
  assert.equal(sum(usage, 'inputTokens'), expected.input)
  assert.equal(sum(usage, 'outputTokens'), expected.output)
  if (expected.cached !== undefined) assert.equal(sum(usage, 'cachedInputTokens'), expected.cached)
  const completion = events.find(event => event.type === 'turn_completed')
  assert.ok(completion, 'turn must complete')
  assert.equal(events.at(-1)?.type, 'turn_completed')
  for (const event of usage) assert.ok(event.seq < completion.seq, 'usage notice must precede turn_completed')
  for (const event of usage) assert.ok('cost' in event.payload.usage, 'usage notice always carries a cost field')
  return usage
}

async function makeRunner(
  name: string,
  scenario: Record<string, unknown>,
  options: { readAntigravityTranscript?: (path: string, state?: AntigravityTranscriptIncrementalState) => Promise<AntigravityTranscriptIncrementalResult> } = {}
): Promise<{ runner: ACPRunner; events: UAEvent[]; done: any[]; home: string }> {
  const home = join(root, name)
  await mkdir(home, { recursive: true })
  const runner = new ACPRunner('live-' + name, { n: 0 }, agent,
    { agentId: agent.id, workdir: home, permissionMode: 'ask' }, undefined, {
      ...process.env, HOME: home, UNIAGENT_USER_DATA: join(home, 'ua'),
      FAKE_AGY_TRANSCRIPT_ROOT: join(home, '.gemini', 'antigravity-cli'),
      FAKE_AGY_SCENARIO: JSON.stringify(scenario)
    }, options)
  const events: UAEvent[] = [], done: any[] = []
  runner.on('event', event => events.push(event))
  runner.on('done', value => done.push(value))
  return { runner, events, done, home }
}

async function fixture(
  name: string,
  scenario: Record<string, unknown>,
  run: (context: { runner: ACPRunner; events: UAEvent[]; done: any[] }) => Promise<void>
): Promise<void> {
  const { runner, events, done } = await makeRunner(name, scenario)
  try {
    if (scenario.nativeOpening) await runner.probeSession(false)
    else await runner.startTurn(String(scenario.prompt))
    await wait(() => done.length === 1)
    await run({ runner, events, done })
  } finally {
    await runner.disposeAndWait()
  }
}

async function writeTranscriptRows(home: string, rows: any[]): Promise<void> {
  const logs = join(home, '.gemini', 'antigravity-cli', 'brain', 'agy-fixture-session', '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  await writeFile(join(logs, 'transcript.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''))
}

try {
  // session/prompt omits usage entirely: the transcript backfill recovers it.
  await fixture('omit', {
    prompt: 'simple reply', nativeIdle: true, omitUsage: true,
    transcriptRows: [{ input_tokens: 10, cache_read_tokens: 20, output_tokens: 5, thinking_tokens: 2 }]
  }, async ({ runner, events, done }) => {
    const usage = assertUsageBeforeCompletion(events, { input: 30, output: 5, cached: 20 })
    assert.equal(usage.length, 1)
    assert.equal(usage[0].payload.usage.totalTokens, 35)
    assert.equal(usage[0].payload.usage.modelId, 'gemini')
    assert.equal(usage[0].payload.usage.reasoningTokens, 2)
    assert.equal(done[0].failed, false)
    const queried = await runner.queryUsage()
    assert.deepEqual(queried && [queried.inputTokens, queried.outputTokens, queried.cachedInputTokens, queried.totalTokens], [30, 5, 20, 35])
  })
  // A complete ACP usage with no later activity must not be counted twice.
  await fixture('no-duplicate', {
    prompt: 'simple reply', nativeIdle: true,
    transcriptRows: [{ input_tokens: 10, cache_read_tokens: 20, output_tokens: 5 }]
  }, async ({ runner, events, done }) => {
    const usage = assertUsageBeforeCompletion(events, { input: 30, output: 5, cached: 20 })
    assert.equal(usage.length, 1, 'fast path must skip transcript backfill')
    assert.equal(usage[0].payload.usage.totalTokens, 35)
    assert.equal(done[0].failed, false)
    const queried = await runner.queryUsage()
    assert.equal(queried?.inputTokens, 30)
    assert.equal(queried?.totalTokens, 35)
  })
  // Background continuation after session/prompt returns: only the delta is added.
  await fixture('background-delta', {
    prompt: 'audit:native-chain', nativeIdle: true,
    transcriptRows: [
      { input_tokens: 10, cache_read_tokens: 20, output_tokens: 5 },
      { input_tokens: 5, output_tokens: 3 },
      { input_tokens: 2, output_tokens: 1 }
    ]
  }, async ({ runner, events, done }) => {
    const usage = assertUsageBeforeCompletion(events, { input: 37, output: 9, cached: 20 })
    assert.equal(usage.length, 2, 'one ACP usage plus one background delta')
    assert.equal(sum(usage, 'totalTokens'), 46)
    assert.equal(done[0].failed, false)
    const queried = await runner.queryUsage()
    assert.deepEqual(queried && [queried.inputTokens, queried.outputTokens, queried.cachedInputTokens, queried.totalTokens], [37, 9, 20, 46])
  })
  // Native opening revives a background turn without a foreground prompt.
  await fixture('native-opening', {
    nativeIdle: true, nativeOpening: true,
    transcriptRows: [{ input_tokens: 4, cache_read_tokens: 2, output_tokens: 3 }]
  }, async ({ runner, events, done }) => {
    const usage = assertUsageBeforeCompletion(events, { input: 6, output: 3, cached: 2 })
    assert.equal(usage.length, 1)
    assert.equal(done[0].failed, false)
    const queried = await runner.queryUsage()
    assert.equal(queried?.inputTokens, 6)
    assert.equal(queried?.totalTokens, 9)
  })
  // User interruption preserves the already-spent model call.
  {
    const home = join(root, 'interrupt')
    await mkdir(home, { recursive: true })
    const runner = new ACPRunner('live-interrupt', { n: 0 }, agent,
      { agentId: agent.id, workdir: home, permissionMode: 'ask' }, undefined, {
        ...process.env, HOME: home, UNIAGENT_USER_DATA: join(home, 'ua'),
        FAKE_AGY_TRANSCRIPT_ROOT: join(home, '.gemini', 'antigravity-cli'),
        FAKE_AGY_SCENARIO: JSON.stringify({
          nativeIdle: true, omitUsage: true,
          transcriptRows: [{ input_tokens: 6, output_tokens: 2 }]
        })
      })
    const events: UAEvent[] = [], done: any[] = []
    runner.on('event', event => events.push(event))
    runner.on('done', value => done.push(value))
    try {
      await runner.startTurn('audit:cancel-tool')
      await wait(() => events.some(event => event.payload.backgroundUnconfirmed === true))
      runner.interrupt()
      await wait(() => done.length === 1)
      const usage = assertUsageBeforeCompletion(events, { input: 6, output: 2 })
      assert.equal(usage.length, 1)
      assert.equal(done[0].interrupted, true)
      assert.equal(events.find(event => event.type === 'turn_completed')?.state, 'cancelled')
      assert.equal((await runner.queryUsage())?.totalTokens, 8)
    } finally { await runner.disposeAndWait() }
  }

  // Quota exhaustion retires the connection but still records spent tokens.
  await fixture('quota', {
    prompt: 'audit:native-quota-timeout', nativeIdle: true, omitUsage: true,
    transcriptRows: [{ input_tokens: 8, output_tokens: 2 }]
  }, async ({ runner, events, done }) => {
    const usage = assertUsageBeforeCompletion(events, { input: 8, output: 2 })
    assert.equal(usage.length, 1)
    assert.equal(done[0].failed, true)
    const completion = events.find(event => event.type === 'turn_completed')
    assert.equal(completion?.payload.stopReason, 'quota_exhausted')
    assert.equal((await runner.queryUsage())?.totalTokens, 10)
  })
  // Transport failure still backfills the model call that already ran.
  await fixture('disconnect', {
    prompt: 'audit:disconnect', nativeIdle: false, omitUsage: true,
    transcriptRows: [{ input_tokens: 3, output_tokens: 1 }]
  }, async ({ runner, events, done }) => {
    const usage = assertUsageBeforeCompletion(events, { input: 3, output: 1 })
    assert.equal(usage.length, 1)
    assert.equal(done[0].failed, true)
    assert.equal((await runner.queryUsage())?.totalTokens, 4)
  })

  // Mixed steer replies: first carries usage, second omits it; the transcript
  // delta must fill the missing 20.
  {
    const { runner, events, done } = await makeRunner('mixed-steer', {
      nativeIdle: true,
      usageSequence: [{ inputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0, totalTokens: 10 }],
      steerOmitUsage: true,
      transcriptRows: [{ input_tokens: 10, output_tokens: 0 }, { input_tokens: 20, output_tokens: 0 }]
    })
    try {
      const turn = runner.startTurn('hold')
      await wait(() => events.some(event => event.type === 'agent_message' && event.payload.text === 'reply'))
      await runner.steer('steer')
      await turn
      await wait(() => done.length === 1)
      const usage = assertUsageBeforeCompletion(events, { input: 30, output: 0 })
      assert.equal(usage.length, 2, 'ACP 10 plus the missing steer delta 20')
      assert.equal(done[0].failed, false)
      assert.equal((await runner.queryUsage())?.inputTokens, 30)
    } finally { await runner.disposeAndWait() }
  }

  // Background work writes a new transcript step and emits only usage_update;
  // the settlement must still see the new 20.
  await fixture('silent-background', {
    prompt: 'audit:native-silent', nativeIdle: true,
    usageSequence: [{ inputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0, totalTokens: 10 }],
    transcriptRows: [{ input_tokens: 10, output_tokens: 0 }, { input_tokens: 20, output_tokens: 0 }]
  }, async ({ runner, events, done }) => {
    const usage = assertUsageBeforeCompletion(events, { input: 30, output: 0 })
    assert.equal(usage.length, 2)
    assert.equal(done[0].failed, false)
    assert.equal((await runner.queryUsage())?.inputTokens, 30)
  })

  // Two foreground turns on the same runner keep their own spend.
  {
    const { runner, events, done } = await makeRunner('continuous', {
      nativeIdle: true,
      usageSequence: [
        { inputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0, totalTokens: 10 },
        { inputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0, totalTokens: 20 }
      ],
      transcriptRows: [{ input_tokens: 10, output_tokens: 0 }, { input_tokens: 20, output_tokens: 0 }]
    })
    try {
      await runner.startTurn('simple reply')
      await wait(() => done.length === 1)
      await runner.startTurn('simple reply')
      await wait(() => done.length === 2)
      const turns = usageByTurn(events)
      assert.deepEqual(turns.map(turn => sum(turn, 'inputTokens')), [10, 20])
      assert.equal((await runner.queryUsage())?.inputTokens, 20)
    } finally { await runner.disposeAndWait() }
  }

  // A background revival after a completed turn must start at the settled
  // cursor and count only the revived step.
  {
    const { runner, events, done } = await makeRunner('revive', {
      nativeIdle: true,
      usageSequence: [{ inputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 0, totalTokens: 10 }],
      transcriptRows: [{ input_tokens: 10, output_tokens: 0 }, { input_tokens: 20, output_tokens: 0 }]
    })
    try {
      await runner.startTurn('audit:native-revive')
      await wait(() => done.length === 2, 12_000)
      const turns = usageByTurn(events)
      assert.deepEqual(turns.map(turn => sum(turn, 'inputTokens')), [10, 20])
      assert.equal(done.every(value => !value.failed), true)
    } finally { await runner.disposeAndWait() }
  }

  // startTurn waits for the baseline read; cancellation during that window must
  // never emit turn_started or session/prompt.
  {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let reads = 0
    const { runner, events, done, home } = await makeRunner('race-start', { nativeIdle: true }, {
      readAntigravityTranscript: async (path, state) => {
        if (++reads === 1) await gate
        return readAntigravityTranscriptIncremental(path, state)
      }
    })
    await writeTranscriptRows(home, [])
    try {
      const turn = runner.startTurn('simple reply')
      await wait(() => reads === 1)
      runner.interrupt()
      release()
      await turn
      await wait(() => done.length === 1)
      assert.equal(events.some(event => event.type === 'turn_started'), false)
      assert.equal(events.some(event => event.type === 'turn_completed' && event.state === 'cancelled'), true)
      assert.equal(done[0].interrupted, true)
    } finally { await runner.disposeAndWait() }
  }

  // Idle confirmation waits for settlement; cancellation during that window
  // must not commit a stale success or usage event.
  {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let reads = 0
    const { runner, events, done, home } = await makeRunner('race-idle', { nativeIdle: true, omitUsage: true }, {
      readAntigravityTranscript: async (path, state) => {
        if (++reads === 2) await gate
        return readAntigravityTranscriptIncremental(path, state)
      }
    })
    await writeTranscriptRows(home, [])
    try {
      await runner.startTurn('simple reply')
      await wait(() => reads >= 2)
      runner.interrupt()
      release()
      await wait(() => done.length === 1)
      assert.equal(done[0].interrupted, true)
      assert.equal(events.filter(event => event.type === 'turn_completed').length, 1)
      assert.equal(events.find(event => event.type === 'turn_completed')?.state, 'cancelled')
      assert.equal(usageEvents(events).length, 0)
    } finally { await runner.disposeAndWait() }
  }

  // New ACP activity during the idle settlement must keep the turn open and
  // settle again after the new activity is stable.
  {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let reads = 0
    const { runner, events, done, home } = await makeRunner('race-activity', {
      nativeIdle: true, omitUsage: true,
      transcriptRows: [{ input_tokens: 10, output_tokens: 0 }]
    }, {
      readAntigravityTranscript: async (path, state) => {
        if (++reads === 2) await gate
        return readAntigravityTranscriptIncremental(path, state)
      }
    })
    await writeTranscriptRows(home, [])
    try {
      await runner.startTurn('simple reply')
      await wait(() => reads >= 2)
      const sessionId = (runner as any).nativeSessionId
      ;(runner as any).onNotification({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LATE' } } } })
      release()
      await wait(() => done.length === 1)
      assert.equal(done[0].failed, false)
      assert.ok(events.some(event => event.type === 'agent_message' && event.payload.text === 'LATE'))
      assert.equal(events.filter(event => event.type === 'turn_completed').length, 1)
      assert.equal(sum(usageEvents(events), 'inputTokens'), 10)
    } finally { await runner.disposeAndWait() }
  }

  // Without native usage_update, the transcript's last step supplies context.
  await fixture('context-fallback', {
    prompt: 'simple reply', nativeIdle: true, omitUsage: true, loadOmitsUsage: true,
    transcriptRows: [{ input_tokens: 10, cache_read_tokens: 20, output_tokens: 5 }]
  }, async ({ runner, events, done }) => {
    const contexts = events.filter(event => event.payload.kind === 'context')
    assert.equal(contexts.length, 1)
    assert.equal(contexts[0].payload.usage.contextTokens, 35)
    assert.equal(computeContext(events).used, 35)
    assert.equal((await runner.queryUsage())?.contextTokens, 35)
    assert.equal(done[0].failed, false)
  })

  // Opening session/new usage_update is stale for a subsequent live turn that
  // emits no usage_update of its own: transcript last-step context updates UI.
  await fixture('context-opening-stale', {
    prompt: 'simple reply', nativeIdle: true,
    transcriptRows: [{ input_tokens: 10, cache_read_tokens: 20, output_tokens: 5 }]
  }, async ({ runner, events, done }) => {
    const contexts = events.filter(event => event.payload.kind === 'context')
    assert.equal(contexts.at(-1)?.payload.usage.contextTokens, 35)
    assert.equal(computeContext(events).used, 35)
    assert.equal((await runner.queryUsage())?.contextTokens, 35)
    assert.equal(done[0].failed, false)
  })

  // A live native usage_update during the turn owns the context slot and must
  // not be overwritten by transcript fallback.
  await fixture('context-priority', {
    prompt: 'audit:native-chain', nativeIdle: true,
    transcriptRows: [
      { input_tokens: 10, cache_read_tokens: 20, output_tokens: 5 },
      { input_tokens: 5, output_tokens: 3 },
      { input_tokens: 2, output_tokens: 1 }
    ]
  }, async ({ runner, events, done }) => {
    const contexts = events.filter(event => event.payload.kind === 'context')
    assert.equal(contexts.at(-1)?.payload.usage.contextTokens, 99)
    assert.equal(computeContext(events).used, 99)
    assert.equal((await runner.queryUsage())?.contextTokens, 99)
    assert.equal(done[0].failed, false)
  })

  console.log('Antigravity live usage: omitted usage, mixed steer, silent background, continuous turns, revival, cancellation races, context fallback and ACP priority passed')
} finally {
  await import('node:fs/promises').then(({ rm }) => rm(root, { recursive: true, force: true }))
}
