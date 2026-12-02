import assert from 'node:assert/strict'
import test from 'node:test'
import DOMPurify from 'dompurify'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentDef, Session } from '../src/shared/types.ts'

Object.assign(DOMPurify, { sanitize: (html: string) => html })

const suiteRoot = await mkdtemp(join(tmpdir(), 'ua-duration-suite-'))
const originalHome = process.env.HOME
const originalUserData = process.env.UNIAGENT_USER_DATA
process.env.HOME = suiteRoot
process.env.UNIAGENT_USER_DATA = join(suiteRoot, 'ua')

const [
  { loadAntigravityACPEvents },
  { Orchestrator },
  { SessionStore },
  { submittedTextHash },
  { ANTIGRAVITY_PERMISSION_MODES },
  { MCODE_PERMISSION_MODES },
  { EventStream, TurnStatusBar }
] = await Promise.all([
  import('../src/main/acp/acpRunner.ts'),
  import('../src/main/orchestrator.ts'),
  import('../src/main/sessionStore.ts'),
  import('../src/main/submittedUserMessages.ts'),
  import('../src/shared/antigravity.ts'),
  import('../src/main/acp/acpProvider.ts'),
  import('../src/renderer/components/EventStream.tsx')
])

async function writeFakeAntigravityBin(dir: string, extraEnv: Record<string, string> = {}): Promise<string> {
  const bin = join(dir, 'agy')
  const envPrefix = Object.entries(extraEnv)
    .map(([key, value]) => `process.env[${JSON.stringify(key)}] = ${JSON.stringify(value)}`)
    .join('\n')
  await writeFile(
    bin,
    `#!${process.execPath}\n${envPrefix}\nrequire(${JSON.stringify(resolve('test/fixtures/fake-antigravity.cjs'))})\n`,
    { mode: 0o700 }
  )
  return bin
}

async function writeFakeMCodeBin(dir: string, stateFile: string, logFile: string): Promise<string> {
  const bin = join(dir, 'mcode-cli')
  await writeFile(
    bin,
    `#!${process.execPath}\nprocess.env.FAKE_MCODE_STATE=${JSON.stringify(stateFile)}\nprocess.env.FAKE_MCODE_LOG=${JSON.stringify(logFile)}\nrequire(${JSON.stringify(resolve('test/fixtures/fake-mcode.cjs'))})\n`,
    { mode: 0o700 }
  )
  return bin
}

function makeAntigravityAgent(bin: string): AgentDef {
  return {
    id: 'antigravity',
    name: 'Antigravity',
    adapter: 'antigravity',
    bin,
    icon: '',
    builtin: true,
    installed: true,
    models: [],
    capabilities: {
      protocol: 'acp',
      sessionList: true,
      sessionLoad: true,
      sessionResume: true,
      permissionModes: ANTIGRAVITY_PERMISSION_MODES
    }
  } as unknown as AgentDef
}

function makeMCodeAgent(bin: string): AgentDef {
  return {
    id: 'mcode',
    name: 'MiniMax Code',
    adapter: 'mcode',
    bin,
    icon: 'mcode',
    builtin: true,
    installed: true,
    models: [],
    capabilities: {
      protocol: 'acp',
      modelSelect: true,
      reasoningEffort: true,
      permissionModes: MCODE_PERMISSION_MODES,
      sessionList: true,
      sessionLoad: true,
      sessionResume: true,
      sessionFork: true,
      nativeGoal: true,
      steer: true
    }
  } as unknown as AgentDef
}

function makeGrokAgent(bin: string): AgentDef {
  return {
    id: 'grok',
    name: 'Grok',
    adapter: 'grok',
    bin,
    icon: '',
    builtin: true,
    installed: true,
    models: [],
    capabilities: {
      protocol: 'acp',
      sessionList: true,
      sessionLoad: true,
      sessionResume: true,
      permissionModes: []
    }
  } as unknown as AgentDef
}

function makeCodexAgent(): AgentDef {
  return {
    id: 'codex',
    name: 'Codex',
    adapter: 'codex',
    bin: '/usr/bin/true',
    icon: '',
    builtin: true,
    installed: true,
    models: [],
    capabilities: {
      sessionLoad: true,
      sessionResume: true,
      permissionModes: [{ id: 'ask', label: '询问' }]
    }
  } as unknown as AgentDef
}

async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `timed out waiting for: ${label}`)
    await new Promise(resolveDelay => setTimeout(resolveDelay, 20))
  }
}

try {
  await test('1. Persisted completedAt restores exact Antigravity ACP turn duration after restart', async () => {
    const dir = await mkdtemp(join(suiteRoot, 'case1-'))
    process.env.HOME = dir
    process.env.UNIAGENT_USER_DATA = join(dir, 'ua')
    const hosts: InstanceType<typeof Orchestrator>[] = []
    try {
      const bin = await writeFakeAntigravityBin(dir)
      const agent = makeAntigravityAgent(bin)
      const t0 = Date.now() - 4 * 3600_000
      const t1 = t0 + 95_000 // 1m 35s
      const store = new SessionStore(join(dir, 'ua', 'sessions.json'))
      const session: Session = {
        id: 'agy-persisted',
        title: 'Persisted duration',
        status: 'idle',
        createdAt: t0,
        updatedAt: t1,
        nativeSessionId: 'agy-fixture-session',
        config: { agentId: 'antigravity', workdir: dir, permissionMode: 'ask' },
        submittedUserMessages: [{
          type: 'user_message',
          userOrdinal: 0,
          textHash: submittedTextHash('history input'),
          acceptedAt: t0,
          completedAt: t1
        } as any]
      }
      store.saveOrThrow([session])

      const host = new Orchestrator(id => (id === 'antigravity' ? agent : undefined), store)
      hosts.push(host)
      await host.loadPersisted()

      const events = await host.getEvents(session.id)
      const userEvent = events.find(event => event.type === 'user_message')
      const turnDone = events.findLast(event => event.type === 'turn_completed')
      assert.equal(userEvent?.ts, t0)
      assert.equal(turnDone?.ts, t1)
      const userIndex = events.indexOf(userEvent!)
      for (let i = userIndex; i < events.length; i++) {
        assert.ok(events[i].ts >= t0 && events[i].ts <= t1, `event ${events[i].type} ts ${events[i].ts} must be clamped inside [${t0}, ${t1}]`)
      }

      const markup = renderToStaticMarkup(createElement(EventStream, { sessionId: session.id, status: 'idle', events }))
      const timerMarkup = renderToStaticMarkup(createElement(TurnStatusBar, { events, status: 'idle' }))
      assert.match(markup, /已处理 1m 35s/)
      assert.match(timerMarkup, /class="turn-timer-text"[^>]*>1m 35s</)
      assert.doesNotMatch(markup, /已处理 0s/)
      assert.doesNotMatch(timerMarkup, /class="turn-timer-text"[^>]*>0s</)
    } finally {
      for (const host of hosts) { host.disposeAll(); await host.closeSessionLogs() }
    }
  })

  await test('2. Pre-fix session without completedAt recovers duration from SessionLogStore and backfills store', async () => {
    const dir = await mkdtemp(join(suiteRoot, 'case2-'))
    process.env.HOME = dir
    process.env.UNIAGENT_USER_DATA = join(dir, 'ua')
    const hosts: InstanceType<typeof Orchestrator>[] = []
    try {
      const bin = await writeFakeAntigravityBin(dir)
      const agent = makeAntigravityAgent(bin)
      const t0 = Date.now() - 3 * 3600_000
      const toolTs = t0 + 18_000
      const t1 = t0 + 72_000 // 1m 12s
      const lateWarningTs = t0 + 3_600_000 // 1h after start, must NOT extend turn duration

      const store = new SessionStore(join(dir, 'ua', 'sessions.json'))
      const session: Session = {
        id: 'agy-prefix',
        title: 'Pre-fix session',
        status: 'idle',
        createdAt: t0,
        updatedAt: t1,
        nativeSessionId: 'agy-fixture-session',
        config: { agentId: 'antigravity', workdir: dir, permissionMode: 'ask' },
        submittedUserMessages: [{
          type: 'user_message',
          userOrdinal: 0,
          textHash: submittedTextHash('history input'),
          acceptedAt: t0
        }]
      }
      store.saveOrThrow([session])

      const logsDir = join(dir, 'ua', 'session-logs')
      await mkdir(logsDir, { recursive: true })
      const logLines = [
        { ts: new Date(t0).toISOString(), sessionId: session.id, kind: 'ua_event', data: { channel: 'main', event: { sessionId: session.id, seq: 0, ts: t0, type: 'user_message', payload: { text: 'history input' } } } },
        { ts: new Date(toolTs).toISOString(), sessionId: session.id, kind: 'ua_event', data: { channel: 'main', event: { sessionId: session.id, seq: 1, ts: toolTs, type: 'command_exec', state: 'running', payload: { id: 'history-tool', command: 'printf history' } } } },
        { ts: new Date(t1 - 2_000).toISOString(), sessionId: session.id, kind: 'ua_event', data: { channel: 'main', event: { sessionId: session.id, seq: 2, ts: t1 - 2_000, type: 'agent_message', state: 'success', payload: { id: 'a', text: 'first' } } } },
        { ts: new Date(t1).toISOString(), sessionId: session.id, kind: 'ua_event', data: { channel: 'main', event: { sessionId: session.id, seq: 3, ts: t1, type: 'turn_completed', state: 'success', payload: { id: 'turn-1' } } } },
        { ts: new Date(lateWarningTs).toISOString(), sessionId: session.id, kind: 'ua_event', data: { channel: 'main', event: { sessionId: session.id, seq: 4, ts: lateWarningTs, type: 'system_notice', payload: { kind: 'warning', text: 'unrelated late warning' } } } }
      ]
      await writeFile(join(logsDir, `${session.id}.jsonl`), logLines.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8')

      const host1 = new Orchestrator(id => (id === 'antigravity' ? agent : undefined), store)
      hosts.push(host1)
      await host1.loadPersisted()
      const events1 = await host1.getEvents(session.id)
      const toolEvent = events1.find(event => event.type === 'command_exec')
      assert.equal(toolEvent?.ts, toolTs, 'tool timestamp inside turn is restored from SessionLogStore')
      assert.equal(events1.find(event => event.type === 'user_message')?.ts, t0)
      assert.equal(events1.findLast(event => event.type === 'turn_completed')?.ts, t1)

      const markup1 = renderToStaticMarkup(createElement(EventStream, { sessionId: session.id, status: 'idle', events: events1 }))
      const timerMarkup1 = renderToStaticMarkup(createElement(TurnStatusBar, { events: events1, status: 'idle' }))
      assert.match(markup1, /已处理 1m 12s/)
      assert.match(timerMarkup1, /class="turn-timer-text"[^>]*>1m 12s</)
      assert.doesNotMatch(markup1, /已处理 1h/)

      // Verify completedAt was backfilled into SessionStore so a second restart without the log still works.
      const persisted = store.load().find(item => item.id === session.id)
      assert.equal((persisted?.submittedUserMessages?.[0] as any)?.completedAt, t1)

      await rm(logsDir, { recursive: true, force: true })
      const host2 = new Orchestrator(id => (id === 'antigravity' ? agent : undefined), new SessionStore(join(dir, 'ua', 'sessions.json')))
      hosts.push(host2)
      await host2.loadPersisted()
      const events2 = await host2.getEvents(session.id)
      const markup2 = renderToStaticMarkup(createElement(EventStream, { sessionId: session.id, status: 'idle', events: events2 }))
      const timerMarkup2 = renderToStaticMarkup(createElement(TurnStatusBar, { events: events2, status: 'idle' }))
      assert.match(markup2, /已处理 1m 12s/)
      assert.match(timerMarkup2, /class="turn-timer-text"[^>]*>1m 12s</)
    } finally {
      for (const host of hosts) { host.disposeAll(); await host.closeSessionLogs() }
    }
  })

  await test('3. Imported native Antigravity session enriches ACP replay timestamps from transcript.jsonl', async () => {
    const dir = await mkdtemp(join(suiteRoot, 'case3-'))
    process.env.HOME = dir
    const importedId = 'agy-imported-1'
    const cliRoot = join(dir, '.gemini', 'antigravity-cli')
    const logsDir = join(cliRoot, 'brain', importedId, '.system_generated', 'logs')
    await mkdir(join(cliRoot, 'conversations'), { recursive: true })
    await mkdir(logsDir, { recursive: true })
    await writeFile(join(cliRoot, 'conversations', `${importedId}.db`), 'db')

    const t0Iso = '2026-11-24T10:00:00Z'
    const tMidIso = '2026-11-24T10:00:15Z'
    const tEndIso = '2026-11-24T10:00:42Z'
    await writeFile(join(logsDir, 'transcript.jsonl'), [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: t0Iso, content: '<USER_REQUEST>\nhistory input\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: tMidIso, tool_calls: [{ name: 'run_command' }] },
      { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: tEndIso, content: 'history output' }
    ].map(row => JSON.stringify(row)).join('\n') + '\n')

    const bin = await writeFakeAntigravityBin(dir, {
      FAKE_AGY_SCENARIO: JSON.stringify({ sessionId: importedId, requireAppDataDir: 'antigravity-cli' })
    })
    const loaded = await loadAntigravityACPEvents(importedId, bin, dir, { HOME: dir })
    assert.equal(loaded.events.find(event => event.type === 'user_message')?.ts, Date.parse(t0Iso))
    assert.equal(loaded.events.findLast(event => event.type === 'turn_completed')?.ts, Date.parse(tEndIso))

    const markup = renderToStaticMarkup(createElement(EventStream, { sessionId: importedId, status: 'idle', events: loaded.events }))
    const timerMarkup = renderToStaticMarkup(createElement(TurnStatusBar, { events: loaded.events, status: 'idle' }))
    assert.match(markup, /已处理 42s/)
    assert.match(timerMarkup, /class="turn-timer-text"[^>]*>42s</)
  })

  await test('4. Multi-turn + appendedToTurn steering + mcode synthetic replay preserves exact per-turn durations', async () => {
    const dir = await mkdtemp(join(suiteRoot, 'case4-'))
    process.env.HOME = dir
    process.env.UNIAGENT_USER_DATA = join(dir, 'ua')
    const hosts: InstanceType<typeof Orchestrator>[] = []
    try {
      const stateFile = join(dir, 'state.json')
      const logFile = join(dir, 'mcode.jsonl')
      const bin = await writeFakeMCodeBin(dir, stateFile, logFile)
      const agent = makeMCodeAgent(bin)
      const nativeId = 'mvs_00000000000000000000000000000001'
      await writeFile(stateFile, JSON.stringify({
        sessions: [{
          sessionId: nativeId,
          cwd: dir,
          title: 'Multi turn steering',
          updatedAt: '2026-11-24T05:00:00.000Z',
          transcript: [
            { role: 'user', text: 'First task' },
            { role: 'thought', text: 'Thinking first' },
            { role: 'user', text: 'Steer first' },
            { role: 'assistant', text: 'Done first' },
            { role: 'user', text: 'Second task' },
            { role: 'thought', text: 'Thinking second' },
            { role: 'assistant', text: 'Done second' }
          ]
        }]
      }), 'utf8')

      const t1Start = Date.now() - 5 * 3600_000
      const steerTs = t1Start + 18_000
      const t1End = t1Start + 50_000 // 50s
      const t2Start = t1End + 600_000
      const t2End = t2Start + 25_000 // 25s

      const store = new SessionStore(join(dir, 'ua', 'sessions.json'))
      const session: Session = {
        id: 'mcode-multi',
        title: 'Multi turn steering',
        status: 'idle',
        createdAt: t1Start,
        updatedAt: t2End,
        nativeSessionId: nativeId,
        config: { agentId: 'mcode', workdir: dir, permissionMode: 'ask' },
        submittedUserMessages: [
          { type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('First task'), acceptedAt: t1Start, completedAt: t1End } as any,
          { type: 'user_message', userOrdinal: 1, textHash: submittedTextHash('Steer first'), acceptedAt: steerTs, appendedToTurn: true },
          { type: 'user_message', userOrdinal: 2, textHash: submittedTextHash('Second task'), acceptedAt: t2Start, completedAt: t2End } as any
        ]
      }
      store.saveOrThrow([session])

      const host = new Orchestrator(id => (id === 'mcode' ? agent : undefined), store)
      hosts.push(host)
      await host.loadPersisted()

      const events = await host.getEvents(session.id)
      const users = events.filter(event => event.type === 'user_message')
      assert.equal(users.length, 3)
      assert.equal(users[0].ts, t1Start)
      assert.equal(users[1].payload.appendedToTurn, true)
      assert.equal(users[1].ts, steerTs)
      assert.equal(users[2].ts, t2Start)

      const turn2StartIdx = events.indexOf(users[2])
      for (let i = 0; i < turn2StartIdx; i++) {
        assert.ok(events[i].ts >= t1Start && events[i].ts <= t1End, `turn 1 event ${events[i].type} ts ${events[i].ts} must lie in [${t1Start}, ${t1End}]`)
      }
      for (let i = turn2StartIdx; i < events.length; i++) {
        assert.ok(events[i].ts >= t2Start && events[i].ts <= t2End, `turn 2 event ${events[i].type} ts ${events[i].ts} must lie in [${t2Start}, ${t2End}]`)
      }

      const markup = renderToStaticMarkup(createElement(EventStream, { sessionId: session.id, status: 'idle', events }))
      const timerMarkup = renderToStaticMarkup(createElement(TurnStatusBar, { events, status: 'idle' }))
      assert.match(markup, /已处理 50s/)
      assert.match(markup, /已处理 25s/)
      assert.match(timerMarkup, /class="turn-timer-text"[^>]*>25s</)
      assert.doesNotMatch(markup, /5h/)
      assert.doesNotMatch(markup, /已处理 0s/)
      assert.doesNotMatch(timerMarkup, /class="turn-timer-text"[^>]*>0s</)
    } finally {
      for (const host of hosts) { host.disposeAll(); await host.closeSessionLogs() }
    }
  })

  await test('5. Live Orchestrator records completedAt on turn_completed and afterTurn fallback', async () => {
    const dir = await mkdtemp(join(suiteRoot, 'case5-'))
    process.env.HOME = dir
    process.env.UNIAGENT_USER_DATA = join(dir, 'ua')
    const hosts: InstanceType<typeof Orchestrator>[] = []
    try {
      const bin = await writeFakeAntigravityBin(dir)
      const agent = makeAntigravityAgent(bin)
      const store = new SessionStore(join(dir, 'ua', 'sessions.json'))
      const host = new Orchestrator(id => (id === 'antigravity' ? agent : undefined), store)
      hosts.push(host)

      const session = host.createSession({ agentId: 'antigravity', workdir: dir, permissionMode: 'ask' }, 'hello')
      await waitUntil(() => host.getSessionById(session.id)?.status === 'idle', 'live turn settle')
      const saved1 = store.load().find(item => item.id === session.id)
      const msg1 = saved1?.submittedUserMessages?.[0] as any
      assert.ok(msg1 && typeof msg1.completedAt === 'number' && msg1.completedAt >= msg1.acceptedAt, 'turn_completed persists completedAt >= acceptedAt')

      // Fallback path: afterTurn settles a turn that never received turn_completed.
      const fallbackSession: Session = {
        id: 'afterturn-fallback',
        title: 'Fallback',
        status: 'running',
        createdAt: 100_000,
        config: { agentId: 'antigravity', workdir: dir, permissionMode: 'ask' },
        submittedUserMessages: [{
          type: 'user_message',
          userOrdinal: 0,
          textHash: submittedTextHash('fallback prompt'),
          acceptedAt: 100_000
        }]
      }
      const internal = host as any
      internal.sessions.set(fallbackSession.id, fallbackSession)
      internal.events.set(fallbackSession.id, [
        { sessionId: fallbackSession.id, seq: 0, ts: 100_000, type: 'user_message', payload: { text: 'fallback prompt' } },
        { sessionId: fallbackSession.id, seq: 1, ts: 112_000, type: 'agent_message', state: 'success', payload: { id: 'm1', text: 'done' } }
      ])
      internal.seqRefs.set(fallbackSession.id, { n: 2 })
      internal.afterTurn(fallbackSession, false)
      const saved2 = store.load().find(item => item.id === fallbackSession.id)
      const msg2 = saved2?.submittedUserMessages?.[0] as any
      assert.equal(msg2?.completedAt, 112_000, 'afterTurn backfills completedAt from tail event when turn_completed was absent')
    } finally {
      for (const host of hosts) { host.disposeAll(); await host.closeSessionLogs() }
    }
  })

  await test('6. Non-synthetic native histories (Codex / Grok) preserve native timestamps untouched', async () => {
    const dir = await mkdtemp(join(suiteRoot, 'case6-'))
    process.env.HOME = suiteRoot
    process.env.UNIAGENT_USER_DATA = join(dir, 'ua')
    const hosts: InstanceType<typeof Orchestrator>[] = []
    try {
      // 6a. Codex rollout in suiteRoot/.codex (CODEX_DIR) with real timestamps + legacy submittedUserMessages acceptedAt: 1
      const codexId = '12345678-1234-4234-8234-123456789abc'
      const nativeDir = join(suiteRoot, '.codex', 'sessions', '2026', '11', '09')
      await mkdir(nativeDir, { recursive: true })
      const codexStartIso = '2026-11-09T00:00:00Z'
      const codexEndIso = '2026-11-09T00:01:30Z'
      await writeFile(join(nativeDir, `rollout-2026-11-09T00-00-00-${codexId}.jsonl`), [
        { timestamp: codexStartIso, type: 'session_meta', payload: { id: codexId, cwd: dir } },
        { timestamp: codexStartIso, type: 'event_msg', payload: { type: 'user_message', message: 'Codex question' } },
        { timestamp: codexEndIso, type: 'event_msg', payload: { type: 'agent_message', message: 'Codex answer' } }
      ].map(JSON.stringify).join('\n') + '\n')

      // 6b. Grok ACP replay with _meta.agentTimestampMs
      const grokId = 'grok-timed-history'
      const grokStart = Date.parse('2026-11-10T12:00:00Z')
      const grokEnd = Date.parse('2026-11-10T12:00:45Z')
      const grokBin = join(dir, 'grok')
      await writeFile(
        grokBin,
        `#!${process.execPath}
const { createInterface } = require('node:readline');
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  const f = JSON.parse(line);
  if (f.method === 'initialize') return send({ id: f.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } } });
  if (f.method === 'session/list') return send({ id: f.id, result: { sessions: [{ sessionId: ${JSON.stringify(grokId)}, cwd: ${JSON.stringify(dir)}, title: 'Timed Grok', updatedAt: '2026-11-10T12:00:45Z' }] } });
  if (f.method === 'session/load') {
    send({ method: 'session/update', params: { sessionId: ${JSON.stringify(grokId)}, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Grok question' } }, _meta: { agentTimestampMs: ${grokStart} } } });
    send({ method: 'session/update', params: { sessionId: ${JSON.stringify(grokId)}, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Grok answer' } }, _meta: { agentTimestampMs: ${grokEnd} } } });
    send({ method: '_x.ai/session/update', params: { sessionId: ${JSON.stringify(grokId)}, update: { sessionUpdate: 'turn_completed', prompt_id: 'p1', stop_reason: 'end_turn' }, _meta: { agentTimestampMs: ${grokEnd} } } });
    return send({ id: f.id, result: { sessionId: ${JSON.stringify(grokId)}, configOptions: [{ id: 'model', type: 'select', category: 'model', currentValue: 'grok-4.6', options: [{ value: 'grok-4.6', name: 'grok-4.6' }] }] } });
  }
  send({ id: f.id, result: {} });
});
`,
        { mode: 0o700 }
      )

      const codexAgent = makeCodexAgent()
      const grokAgent = makeGrokAgent(grokBin)
      const store = new SessionStore(join(dir, 'ua', 'sessions.json'))
      store.saveOrThrow([
        {
          id: 'codex-native',
          title: 'Codex',
          status: 'idle',
          createdAt: 1,
          nativeSessionId: codexId,
          config: { agentId: 'codex', workdir: dir, permissionMode: 'ask' },
          submittedUserMessages: [{ type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('Codex question'), acceptedAt: 1 }]
        },
        {
          id: 'grok-native',
          title: 'Grok',
          status: 'idle',
          createdAt: 1,
          nativeSessionId: grokId,
          config: { agentId: 'grok', workdir: dir, permissionMode: 'ask' },
          submittedUserMessages: [{ type: 'user_message', userOrdinal: 0, textHash: submittedTextHash('Grok question'), acceptedAt: 1 }]
        }
      ])

      const host = new Orchestrator(id => (id === 'codex' ? codexAgent : id === 'grok' ? grokAgent : undefined), store)
      hosts.push(host)
      await host.loadPersisted()

      const codexEvents = await host.getEvents('codex-native')
      assert.equal(codexEvents.find(event => event.type === 'user_message')?.ts, Date.parse(codexStartIso))
      assert.equal(codexEvents.find(event => event.type === 'agent_message')?.ts, Date.parse(codexEndIso))

      const grokEvents = await host.getEvents('grok-native')
      assert.equal(grokEvents.find(event => event.type === 'user_message')?.ts, grokStart)
      assert.equal(grokEvents.find(event => event.type === 'turn_completed')?.ts, grokEnd)
    } finally {
      for (const host of hosts) { host.disposeAll(); await host.closeSessionLogs() }
    }
  })
} finally {
  if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome
  if (originalUserData === undefined) delete process.env.UNIAGENT_USER_DATA; else process.env.UNIAGENT_USER_DATA = originalUserData
  await rm(suiteRoot, { recursive: true, force: true })
}
