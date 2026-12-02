/**
 * Offline unit tests for the Step Code RPC transport and runner.
 *
 * The JSONL decoder is exercised in-process; every other case drives the real
 * `StepCodeRunner` against the deterministic `fake-stepcode.cjs` fixture, with
 * an isolated `HOME`/`PATH` so no real `step` binary or credential is touched.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Orchestrator } from '../src/main/orchestrator.ts'
import { SessionStore } from '../src/main/sessionStore.ts'
import { StepJsonlDecoder, serializeStepRpcCommand } from '../src/main/stepcode/protocol.ts'
import { stepCodeSessionRuntimeEnv } from '../src/main/stepcode/env.ts'
import { StepCodeRunner } from '../src/main/stepcode/runner.ts'
import { STEPCODE_PERMISSION_MODES } from '../src/shared/stepcode.ts'
import { encodeAnswer, normalizeQuestions } from '../src/shared/questions.ts'
import type { AgentDef, SessionConfig, UAEvent } from '../src/shared/types.ts'

const root = await mkdtemp(join(tmpdir(), 'uniagent-stepcode-runner-'))
const home = join(root, 'home')
const binDir = join(root, 'bin')
const workdir = join(root, 'workdir')
await Promise.all([home, binDir, workdir].map(dir => mkdir(dir, { recursive: true })))

const keys = ['HOME', 'USERPROFILE', 'PATH', 'STEPCODE_AUTH_PATH', 'STEP_CODE_AGENT_DIR', 'STEP_CODING_AGENT_DIR',
  'STEP_INSTALL_DIR', 'STEP_API_KEY', 'STEPCODE_CONFIG_DIR', 'FAKE_STEPCODE_LOG', 'FAKE_STEPCODE_STATE', 'FAKE_STEPCODE_SCENARIO',
  'UNIAGENT_USER_DATA']
const original = Object.fromEntries(keys.map(key => [key, process.env[key]]))

const fixture = resolve('test/fixtures/fake-stepcode.cjs')
const wrapper = `#!${process.execPath}\nrequire(${JSON.stringify(fixture)})\n`
const bin = join(binDir, 'step')
const logPath = join(root, 'protocol.jsonl')
await writeFile(bin, wrapper, { mode: 0o700 })

Object.assign(process.env, {
  HOME: home,
  PATH: binDir,
  FAKE_STEPCODE_LOG: logPath,
  FAKE_STEPCODE_STATE: join(root, 'fake-sessions.json'),
  FAKE_STEPCODE_SCENARIO: '{}'
})
for (const key of ['USERPROFILE', 'STEPCODE_AUTH_PATH', 'STEP_CODE_AGENT_DIR', 'STEP_CODING_AGENT_DIR',
  'STEP_INSTALL_DIR', 'STEP_API_KEY', 'STEPCODE_CONFIG_DIR']) delete process.env[key]

const agent: AgentDef = {
  id: 'stepcode', name: 'Step Code', adapter: 'stepcode', bin, icon: 'stepcode', builtin: true,
  models: [], capabilities: { protocol: 'step-rpc', modelSelect: true, reasoningEffort: true, permissionModes: STEPCODE_PERMISSION_MODES }
}

const readLog = async (): Promise<Array<Record<string, any>>> => {
  try {
    return (await readFile(logPath, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
  } catch { return [] }
}

const inbound = async (...types: string[]) => (await readLog()).filter(row => row.dir === 'in' && types.includes(String(row.type)))
const lifecycle = async (event: string) => (await readLog()).filter(row => row.dir === 'lifecycle' && row.event === event)

async function waitFor<T>(check: () => T | undefined | Promise<T | undefined>, description: string, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`)
    await new Promise(done => setTimeout(done, 10))
  }
}

/** Segments are cumulative, so the last payload per id is that segment's full text. */
function segmentText(events: UAEvent[], type: string): string {
  const segments = new Map<string, string>()
  for (const event of events) {
    if (event.type !== type) continue
    segments.set(String(event.payload.id), String(event.payload.text ?? ''))
  }
  return [...segments.values()].join('')
}

let sessionSeq = 0
let runner: StepCodeRunner | undefined

interface Harness {
  runner: StepCodeRunner
  events: UAEvent[]
  contract: () => any
  nativeSessionId: () => string | undefined
}

async function withRunner(
  options: { permissionMode?: string; scenario?: Record<string, unknown>; resumeSessionId?: string },
  run: (harness: Harness) => Promise<void>
): Promise<void> {
  await writeFile(logPath, '')
  process.env.FAKE_STEPCODE_SCENARIO = JSON.stringify(options.scenario ?? {})
  const events: UAEvent[] = []
  let contract: any
  let nativeSessionId: string | undefined
  const config = {
    agentId: 'stepcode', workdir, permissionMode: options.permissionMode ?? 'ask'
  } as SessionConfig
  const current = new StepCodeRunner(
    `stepcode-session-${++sessionSeq}`, { n: 0 }, agent, config, options.resumeSessionId,
    () => stepCodeSessionRuntimeEnv()
  )
  runner = current
  current.on('event', (event: UAEvent) => events.push(event))
  current.on('contract', (value: any) => { contract = value })
  current.on('nativeSession', (value: any) => { nativeSessionId = value.nativeSessionId })
  try {
    await run({ runner: current, events, contract: () => contract, nativeSessionId: () => nativeSessionId })
  } finally {
    await current.disposeAndWait()
    runner = undefined
  }
}

try {
  // ---------------------------------------------------------------------------
  // 1. Strict LF-only JSONL framing.
  // ---------------------------------------------------------------------------
  {
    const line = JSON.stringify({ type: 'message_update', text: '中文测试' })
    const bytes = Buffer.from(`${line}\n`, 'utf8')
    // Cut one byte into the three-byte `中` so the sequence spans two chunks.
    const cut = bytes.indexOf(Buffer.from('中', 'utf8')) + 1
    const split = new StepJsonlDecoder()
    assert.deepEqual(split.push(bytes.subarray(0, cut)), [], 'an incomplete multi-byte character must not emit a line')
    const lines = split.push(bytes.subarray(cut))
    assert.deepEqual(lines, [line], 'the split character is reassembled')
    assert.equal(JSON.parse(lines[0]).text, '中文测试')
  }
  {
    // U+2028/U+2029 are legal inside a JSON string; `readline` would split on them.
    const decoder = new StepJsonlDecoder()
    const record = { type: 'message_update', text: 'before\u2028middle\u2029after' }
    const chunk = Buffer.from(`${JSON.stringify(record)}\n${JSON.stringify({ type: 'agent_end' })}\n`, 'utf8')
    const lines = decoder.push(chunk)
    assert.equal(lines.length, 2, 'a U+2028/U+2029 payload stays on one line')
    assert.equal(JSON.parse(lines[0]).text, 'before\u2028middle\u2029after')
    assert.deepEqual(JSON.parse(lines[1]), { type: 'agent_end' })
  }
  {
    const decoder = new StepJsonlDecoder()
    assert.deepEqual(decoder.push('{"a":1}\r\n{"b":2}\r\n'), ['{"a":1}', '{"b":2}'], 'CRLF framing is tolerated')
    assert.deepEqual(decoder.flush(), [])
  }
  {
    const decoder = new StepJsonlDecoder()
    assert.deepEqual(decoder.push('{"a":1}\n{"b":2}'), ['{"a":1}'])
    assert.deepEqual(decoder.flush(), ['{"b":2}'], 'a trailing record without a newline is emitted on flush')
    assert.deepEqual(decoder.flush(), [])
  }
  {
    const serialized = serializeStepRpcCommand({ type: 'prompt', message: 'a\u2028b' })
    assert.ok(serialized.endsWith('\n'), 'every command is LF terminated')
    assert.equal(serialized.split('\n').length, 2, 'exactly one LF terminator')
    assert.deepEqual(JSON.parse(serialized), { type: 'prompt', message: 'a\u2028b' })
  }

  // ---------------------------------------------------------------------------
  // 2-3-5. Handshake contract, streamed thinking/text, usage notice.
  // ---------------------------------------------------------------------------
  await withRunner({ scenario: { thinking: '思考', text: 'hello world' } }, async ({ runner, events, contract, nativeSessionId }) => {
    await runner.startTurn('hi')

    const value = contract()
    assert.ok(value, 'the handshake must publish a contract')
    assert.equal(value.currentModelId, 'step-3.5-flash-2603')
    assert.equal(value.models.length, 2)
    assert.deepEqual(value.models.map((model: any) => model.id), ['step-3.5-flash-2603', 'step-3.5-flash'])
    assert.ok(value.commands.includes('usage'), `commands: ${JSON.stringify(value.commands)}`)
    assert.equal(value.steer, true)
    assert.equal(value.sessionResume, true)
    assert.equal(value.currentPermissionMode, 'ask')

    const nativeId = nativeSessionId()
    assert.ok(nativeId && nativeId.length > 0, 'a native session id must be reported')

    assert.equal(segmentText(events, 'reasoning'), '思考')
    assert.equal(segmentText(events, 'agent_message'), 'hello world')
    assert.ok(events.filter(event => event.type === 'reasoning').length >= 1)

    const completed = events.filter(event => event.type === 'turn_completed')
    assert.equal(completed.length, 1, 'exactly one turn_completed per turn')
    assert.equal(completed[0].state, 'success')

    const usage = events.find(event => event.type === 'system_notice' && event.payload.kind === 'usage')
    assert.ok(usage, 'a usage notice must be published after the turn')
    // `input` and `cacheRead` are disjoint in the CLI payload, so the total prompt
    // is their sum — the basis `computeCost` expects (`input - cached` = uncached).
    assert.equal(usage!.payload.usage.inputTokens, 1500, 'total prompt tokens include the cached subset')
    assert.equal(usage!.payload.usage.outputTokens, 42)
    assert.equal(usage!.payload.usage.cachedInputTokens, 300)

    const starts = await lifecycle('start')
    assert.equal(starts.length, 1)
    assert.ok(!starts[0].argv.includes('--no-session'), 'a real turn owns a resumable session')
    assert.ok(starts[0].argv.includes('--approval-mode'))
    assert.equal(starts[0].argv[starts[0].argv.indexOf('--approval-mode') + 1], 'confirm', 'ask mode maps to --approval-mode confirm')
  })

  // ---------------------------------------------------------------------------
  // 4. Tool calls are projected onto UniAgent's tool_call vocabulary.
  // ---------------------------------------------------------------------------
  await withRunner({ scenario: { toolCall: { name: 'read_file', args: { path: 'hello.txt' } } } }, async ({ runner, events }) => {
    await runner.startTurn('read hello.txt')
    const calls = events.filter(event => event.type === 'tool_call')
    assert.ok(calls.length >= 2, `expected a running and a terminal frame, got ${calls.length}`)
    assert.equal(calls[0].payload.name, 'read_file')
    assert.equal(calls[0].payload.rawName, 'read_file')
    assert.deepEqual(calls[0].payload.input, { path: 'hello.txt' })
    assert.equal(calls[0].state, 'running')
    const last = calls.at(-1)!
    assert.equal(last.state, 'success')
    assert.equal(last.payload.id, calls[0].payload.id, 'every frame belongs to the same tool call')
    // Step returns `{ content: [{ type: 'text', text }] }`. The runner unwraps it
    // into an ACP content array so the tool card renders its body; forwarding the
    // bare object would leave `payload.output` empty.
    assert.deepEqual(last.payload.raw.rawOutput, { content: [{ type: 'text', text: 'fixture-file-content' }] })
    assert.equal(last.payload.output, 'fixture-file-content', 'the tool result text must reach the card')
  })

  // ---------------------------------------------------------------------------
  // 6. `ask` mode surfaces a permission confirmation and accepts every payload
  //    the real renderer sends for the ACP permission surface.
  // ---------------------------------------------------------------------------
  const approvalCases: Array<{ label: string; answer: any; expect: Record<string, unknown> }> = [
    // The ACP option buttons send this shape.
    { label: 'allow_once option', answer: { outcome: { outcome: 'selected', optionId: 'allow_once' } }, expect: { confirmed: true } },
    // The standard permission buttons send these.
    { label: 'decision accept', answer: { decision: 'accept' }, expect: { confirmed: true } },
    { label: 'decision acceptForSession', answer: { decision: 'acceptForSession' }, expect: { confirmed: true } },
    { label: 'decision decline', answer: { decision: 'decline' }, expect: { confirmed: false } },
    // The cancel button.
    { label: 'cancelled outcome', answer: { outcome: { outcome: 'cancelled' } }, expect: { cancelled: true } }
  ]
  for (const approvalCase of approvalCases) {
    await withRunner({ scenario: { approval: 'confirm' } }, async ({ runner, events }) => {
      const turn = runner.startTurn('rm -rf /tmp/x')
      turn.catch(() => {})
      const pending = await waitFor(
        () => events.find(event => event.type === 'approval_request' && event.state === 'pending'),
        `the permission confirmation (${approvalCase.label})`
      )
      assert.equal(pending.payload.kind, 'permission')
      // The real renderer only renders ACP option buttons for this method, and
      // it offers exactly the scopes Step can honour.
      assert.equal(pending.payload.method, 'session/request_permission')
      assert.match(String(pending.payload.params.title), /^Approve bash \[[^\]]+\]$/u)
      assert.deepEqual(
        pending.payload.options.map((option: any) => option.optionId),
        ['allow_once', 'reject_once'],
        'Step only understands allow/deny, so no session-wide scope may be advertised'
      )

      const answered = await runner.respondResult(pending.payload.requestId, approvalCase.answer)
      assert.deepEqual(answered, { handled: true, hasPendingRequests: false }, approvalCase.label)
      await turn

      const responses = await inbound('extension_ui_response')
      assert.equal(responses.length, 1, approvalCase.label)
      assert.ok(String(pending.payload.requestId).endsWith(String(responses[0].id)),
        `the answer must carry the CLI request id: ${pending.payload.requestId} vs ${responses[0].id}`)
      for (const [key, value] of Object.entries(approvalCase.expect)) {
        assert.equal(responses[0][key], value, `${approvalCase.label} → ${key}`)
      }
      assert.equal(events.filter(event => event.type === 'approval_request' && event.state === 'success').length, 1)
      assert.equal(events.filter(event => event.type === 'turn_completed').length, 1)
    })
  }

  // ---------------------------------------------------------------------------
  // 7. `select` / `input` produce params the REAL QuestionForm can render, and
  //    the REAL encodeAnswer payload round-trips back to the CLI.
  // ---------------------------------------------------------------------------
  await withRunner({ scenario: { approval: 'select' } }, async ({ runner, events }) => {
    const turn = runner.startTurn('deploy it')
    turn.catch(() => {})
    const pending = await waitFor(
      () => events.find(event => event.type === 'approval_request' && event.state === 'pending'),
      'the select question'
    )
    assert.equal(pending.payload.kind, 'question')
    assert.equal(pending.payload.method, 'stepcode/select')
    // The real UI derives its form from `params.questions`; a bare title renders
    // no fields and leaves the agent waiting on a form nobody can submit.
    const fields = normalizeQuestions('question', pending.payload.params)
    assert.ok(fields.length > 0, 'the real QuestionForm must find a field to render')
    assert.deepEqual(fields[0].options.map(option => option.value), ['staging', 'production'])
    assert.equal(fields[0].type, 'single')
    assert.equal(fields[0].required, true)

    const payload = encodeAnswer('question', fields, { [fields[0].id]: { choice: ['production'], text: '', other: '' } })
    assert.deepEqual(payload, { answers: { [fields[0].id]: { answers: ['production'] } } })
    assert.equal((await runner.respondResult(pending.payload.requestId, payload)).handled, true)
    await turn
    const responses = await inbound('extension_ui_response')
    assert.equal(responses.length, 1)
    assert.equal(responses[0].value, 'production')
    assert.equal(responses[0].confirmed, undefined, 'a select answer must not look like a confirmation')
  })

  // A free-text `input` question round-trips through the same real payload.
  await withRunner({ scenario: { approval: 'question' } }, async ({ runner, events }) => {
    const turn = runner.startTurn('name the file')
    turn.catch(() => {})
    const pending = await waitFor(
      () => events.find(event => event.type === 'approval_request' && event.state === 'pending'),
      'the input question'
    )
    assert.equal(pending.payload.kind, 'question')
    assert.equal(pending.payload.method, 'stepcode/input')
    const fields = normalizeQuestions('question', pending.payload.params)
    assert.ok(fields.length > 0)
    assert.equal(fields[0].type, 'text')
    const payload = encodeAnswer('question', fields, { [fields[0].id]: { choice: [], text: 'name.txt', other: '' } })
    assert.equal((await runner.respondResult(pending.payload.requestId, payload)).handled, true)
    await turn
    const responses = await inbound('extension_ui_response')
    assert.equal(responses[0].value, 'name.txt')
  })

  // Cancelling a question must release the CLI instead of leaving it parked.
  await withRunner({ scenario: { approval: 'select' } }, async ({ runner, events }) => {
    const turn = runner.startTurn('deploy it')
    turn.catch(() => {})
    const pending = await waitFor(
      () => events.find(event => event.type === 'approval_request' && event.state === 'pending'),
      'the select question to cancel'
    )
    assert.equal((await runner.respondResult(pending.payload.requestId, { action: 'cancel' })).handled, true)
    await turn
    const responses = await inbound('extension_ui_response')
    assert.equal(responses[0].cancelled, true)
    assert.equal(responses[0].value, undefined)
  })

  // ---------------------------------------------------------------------------
  // 8. `full-access` answers both dialogs itself and never asks the user.
  // ---------------------------------------------------------------------------
  await withRunner({ permissionMode: 'full-access', scenario: { fullAccessDialog: true, approval: 'confirm' } }, async ({ runner, events }) => {
    await runner.startTurn('do the dangerous thing')
    assert.equal(events.filter(event => event.type === 'approval_request').length, 0,
      'full access must not raise an approval request')

    const responses = await waitFor(async () => {
      const rows = await inbound('extension_ui_response')
      return rows.length >= 2 ? rows : undefined
    }, 'both automatic answers')
    const confirmed = responses.find(row => row.confirmed !== undefined)
    const session = responses.find(row => row.value !== undefined)
    assert.ok(confirmed, 'the tool confirmation is auto-approved')
    assert.equal(confirmed!.confirmed, true)
    assert.ok(session, 'the one-time full-access dialog is auto-answered')
    assert.equal(session!.value, 'Yes, continue anyway — apply full access for this session')
    assert.ok(!JSON.stringify(responses).includes("don't ask again"),
      'the persisted "don\'t ask again" answer must never be chosen')
    const starts = await lifecycle('start')
    // `--approval-mode auto` outranks the preset upstream and would silently
    // downgrade this tier to "Approve for Me", so only the preset may select it.
    assert.ok(!starts[0].argv.includes('--approval-mode'),
      'full-access must not pass --approval-mode: it would downgrade the preset')
    assert.ok(starts[0].argv.includes('--non-interactive-approval'))
    assert.equal(process.env.STEP_PERMISSION_PRESET, undefined,
      'the preset travels in the child env, not this process env')
  })

  // ---------------------------------------------------------------------------
  // 9. Steering reaches the live process.
  // ---------------------------------------------------------------------------
  await withRunner({ scenario: { approval: 'confirm' } }, async ({ runner, events }) => {
    const turn = runner.startTurn('start the job')
    turn.catch(() => {})
    const pending = await waitFor(
      () => events.find(event => event.type === 'approval_request' && event.state === 'pending'),
      'the permission confirmation'
    )
    const steered = await runner.steer('more')
    assert.equal(steered.appendedToTurn, true)
    const [steer] = await waitFor(async () => {
      const rows = await inbound('steer')
      return rows.length ? rows : undefined
    }, 'the steer command')
    assert.equal(steer.message, 'more')
    await runner.respondResult(pending.payload.requestId, { confirmed: true })
    await turn
  })

  // ---------------------------------------------------------------------------
  // 10. Interrupting clears the queue first, then aborts.
  // ---------------------------------------------------------------------------
  await withRunner({ scenario: { thinking: '', text: 'x'.repeat(6000) } }, async ({ runner, events }) => {
    const turn = runner.startTurn('run a long job')
    turn.catch(() => {})
    await waitFor(() => events.find(event => event.type === 'agent_message'), 'the first streamed delta')
    runner.interrupt()
    await turn

    const commands = (await readLog()).filter(row => row.dir === 'in' && ['clear_queue', 'abort'].includes(String(row.type)))
      .map(row => String(row.type))
    assert.ok(commands.includes('clear_queue'), 'interrupt must clear the queued input first')
    assert.ok(commands.includes('abort'), 'interrupt must abort the running turn')
    assert.ok(commands.indexOf('clear_queue') < commands.indexOf('abort'),
      `clear_queue must precede abort, got ${JSON.stringify(commands)}`)
    const completed = events.filter(event => event.type === 'turn_completed')
    assert.equal(completed.length, 1)
    assert.equal(completed[0].state, 'cancelled', 'an interrupted turn settles as cancelled, not success')
  })

  // ---------------------------------------------------------------------------
  // 11. Orchestrator: create, then resume the same native session in a new process.
  // ---------------------------------------------------------------------------
  {
    const userData = join(root, 'user-data')
    await mkdir(userData, { recursive: true })
    process.env.UNIAGENT_USER_DATA = userData
    process.env.FAKE_STEPCODE_SCENARIO = JSON.stringify({ text: 'orchestrated' })
    await writeFile(logPath, '')
    const store = new SessionStore(join(userData, 'sessions.json'))
    const host = new Orchestrator(id => id === 'stepcode' ? agent : undefined, store)
    const settle = async (id: string): Promise<void> => {
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        const session = host.getSessionById(id)
        assert.ok(session, 'the session disappeared')
        if (session.status === 'error') {
          const failures = (await host.getEvents(id)).filter(event => event.type === 'error').map(event => event.payload)
          throw new Error(`Step Code session failed: ${JSON.stringify(failures)}`)
        }
        if (session.nativeSessionId && (session.status === 'idle' || session.status === 'completed')) return
        await new Promise(done => setTimeout(done, 20))
      }
      throw new Error(`Step Code session did not settle: ${host.getSessionById(id)?.status}`)
    }
    const waitForLog = async (
      predicate: (rows: Array<Record<string, any>>) => boolean, description: string
    ): Promise<Array<Record<string, any>>> => {
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        const rows = await readLog()
        if (predicate(rows)) return rows
        await new Promise(done => setTimeout(done, 20))
      }
      throw new Error(`timed out waiting for ${description}`)
    }
    try {
      const created = host.createSession({ agentId: 'stepcode', workdir, permissionMode: 'ask' }, 'first turn')
      await settle(created.id)
      const nativeId = created.nativeSessionId
      assert.ok(nativeId && nativeId.length > 0, 'the orchestrator must persist the native session id')
      const first = await lifecycle('start')
      assert.equal(first.length, 1)
      assert.ok(!first[0].argv.includes('--session'), `the first process starts fresh: ${JSON.stringify(first[0].argv)}`)

      // A second session bound to the captured native id must resume it: the
      // freshly spawned process receives `--session <nativeId>`.
      const resumedSession = await host.importSession('stepcode', nativeId, 'direct', workdir)
      assert.ok(resumedSession, 'a step-rpc session must be importable by native id')
      assert.equal(resumedSession!.nativeSessionId, nativeId)
      assert.equal(resumedSession!.readOnly, false, 'a direct import stays writable so the resume can run')
      await host.sendMessage(resumedSession!.id, 'second turn')

      const rows = await waitForLog(candidate => {
        const starts = candidate.filter(row => row.dir === 'lifecycle' && row.event === 'start')
        if (starts.length < 2) return false
        const pid = starts[1].pid
        return candidate.some(row => row.pid === pid && row.dir === 'out' && row.type === 'agent_end')
      }, 'the resumed Step Code turn')
      assert.equal(host.getSessionById(resumedSession!.id)?.nativeSessionId, nativeId)

      const starts = rows.filter(row => row.dir === 'lifecycle' && row.event === 'start')
      assert.equal(starts.length, 2, `expected exactly two processes, got ${JSON.stringify(starts.map(row => row.argv))}`)
      const resumedArgv = starts[1].argv as string[]
      const index = resumedArgv.indexOf('--session')
      assert.ok(index >= 0, `the resumed process must pass --session: ${JSON.stringify(resumedArgv)}`)
      assert.equal(resumedArgv[index + 1], nativeId)
      assert.equal(resumedArgv[resumedArgv.indexOf('--cwd') + 1], workdir)
      assert.ok(rows.some(row => row.pid === starts[1].pid && row.dir === 'in' && row.type === 'prompt' && row.message === 'second turn'),
        'the resumed process must receive the second prompt')
    } finally {
      host.disposeAll()
      await host.closeSessionLogs()
    }
  }

  // ---------------------------------------------------------------------------
  // 12. File-mutating tools produce a non-empty change card; shell tools produce
  //     a command card. An empty "文件改动" card must never be emitted.
  // ---------------------------------------------------------------------------
  await withRunner({ scenario: { toolCall: { name: 'write_file', args: { path: '/tmp/out.txt', content: 'hello\n' } } } }, async ({ runner, events }) => {
    await runner.startTurn('write the file')
    const changes = events.filter(event => event.type === 'file_change')
    const last = changes.at(-1)
    assert.ok(last, 'a write_file call must render as a file change card')
    assert.equal(last!.state, 'success')
    assert.ok(last!.payload.changes.length > 0, 'the change card must carry at least one diff')
    assert.equal(last!.payload.changes[0].path, '/tmp/out.txt')
    assert.equal(last!.payload.changes[0].kind, 'add', 'a write with no old text is an add')
    assert.equal(last!.payload.changes[0].newText, 'hello\n')
  })

  await withRunner({ scenario: { toolCall: { name: 'edit_file', args: { path: '/tmp/out.txt', old_string: 'a', new_string: 'b' } } } }, async ({ runner, events }) => {
    await runner.startTurn('edit the file')
    const last = events.filter(event => event.type === 'file_change').at(-1)
    assert.ok(last)
    assert.equal(last!.payload.changes[0].kind, 'modify')
    assert.equal(last!.payload.changes[0].oldText, 'a')
    assert.equal(last!.payload.changes[0].newText, 'b')
  })

  await withRunner({ scenario: { toolCall: { name: 'bash', args: { command: 'echo hi' } } } }, async ({ runner, events }) => {
    await runner.startTurn('run it')
    const exec = events.filter(event => event.type === 'command_exec').at(-1)
    assert.ok(exec, 'a shell tool must render as a command card')
    assert.equal(exec!.payload.command, 'echo hi')
  })

  // ---------------------------------------------------------------------------
  // 13. "say → tool → say" keeps two independent bubbles; the final answer must
  //     not overwrite the pre-tool one.
  // ---------------------------------------------------------------------------
  await withRunner({ scenario: { text: 'before-tool', thinking: '', textAfterTool: 'after-tool', toolCall: { name: 'read_file', args: { path: 'hello.txt' } } } }, async ({ runner, events }) => {
    await runner.startTurn('do it')
    const segments = new Map<string, string>()
    for (const event of events) {
      if (event.type !== 'agent_message') continue
      segments.set(String(event.payload.id), String(event.payload.text ?? ''))
    }
    assert.ok(segments.size >= 2, `expected a bubble before and after the tool, got ${segments.size}`)
    assert.deepEqual([...segments.values()], ['before-tool', 'after-tool'], 'the final answer must not overwrite the pre-tool bubble')
    // Every pre-tool bubble must have been closed before the tool ran.
    const toolIndex = events.findIndex(event => event.type === 'tool_call')
    const settledBefore = events.slice(0, toolIndex).filter(event => event.type === 'agent_message' && event.state === 'success')
    assert.ok(settledBefore.length >= 1, 'the pre-tool bubble must be settled with a terminal event')
  })

  // ---------------------------------------------------------------------------
  // 14. Ids stay unique across consecutive turns of one runner.
  // ---------------------------------------------------------------------------
  await withRunner({ scenario: { text: 'hi', thinking: '' } }, async ({ runner, events }) => {
    await runner.startTurn('first')
    await runner.startTurn('second')
    const completed = events.filter(event => event.type === 'turn_completed')
    assert.equal(completed.length, 2)
    // `turn_started` and `turn_completed` of one turn deliberately share an id
    // (the UI merges them); what must never collide is two different turns.
    const turnIds = completed.map(event => String(event.payload.id))
    assert.equal(new Set(turnIds).size, 2, `each turn needs its own identity, got ${JSON.stringify(turnIds)}`)
    for (const type of ['agent_message', 'system_notice']) {
      const ids = [...new Set(events.filter(event => event.type === type).map(event => String(event.payload.id)))]
      const perTurn = new Map<string, Set<string>>()
      for (const event of events.filter(entry => entry.type === type)) {
        const turn = String(event.payload.id).includes('-t2-') ? 'second' : 'first'
        const bucket = perTurn.get(turn) ?? new Set<string>()
        bucket.add(String(event.payload.id))
        perTurn.set(turn, bucket)
      }
      const first = perTurn.get('first') ?? new Set<string>()
      const second = perTurn.get('second') ?? new Set<string>()
      assert.ok(first.size > 0 && second.size > 0, `${type} must appear in both turns`)
      for (const id of second) assert.ok(!first.has(id), `${type} id leaked across turns: ${id}`)
      assert.equal(ids.length, first.size + second.size)
    }
  })

  // ---------------------------------------------------------------------------
  // 15. A spawn failure and a dead stdin must not crash the main process.
  // ---------------------------------------------------------------------------
  const broken = new StepCodeRunner(`stepcode-session-${++sessionSeq}`, { n: 0 },
    { ...agent, bin: join(binDir, 'definitely-missing-step') },
    { agentId: 'stepcode', workdir, permissionMode: 'ask' } as SessionConfig, undefined, () => stepCodeSessionRuntimeEnv())
  const brokenEvents: UAEvent[] = []
  broken.on('event', (event: UAEvent) => brokenEvents.push(event))
  const brokenStarted = Date.now()
  await broken.startTurn('this must fail cleanly')
  assert.ok(Date.now() - brokenStarted < 15_000, 'a spawn failure must not wait out the graceful close timeout')
  assert.equal(broken.isRunning(), false)
  assert.equal(brokenEvents.filter(event => event.type === 'error').length, 1, 'exactly one error is reported')
  assert.equal(brokenEvents.filter(event => event.type === 'turn_completed').at(-1)?.state, 'failed')
  await broken.disposeAndWait()

  // A child that dies mid-turn makes `stdin.write` raise EPIPE asynchronously;
  // without a stdin error listener that would be an unhandled 'error' event.
  await withRunner({ scenario: { hangOnAbort: true } }, async ({ runner: hanging, events }) => {
    const turn = hanging.startTurn('write something long')
    turn.catch(() => {})
    await waitFor(() => events.find(event => event.type === 'turn_started'), 'the hanging turn to start')
    // Kill the child out from under the client, then keep writing to it.
    await hanging.interrupt()
    await turn.catch(() => {})
    await waitFor(() => events.find(event => event.type === 'turn_completed'), 'the interrupted turn to settle')
    assert.equal(events.filter(event => event.type === 'turn_completed').at(-1)?.state, 'cancelled')
  })

  // ---------------------------------------------------------------------------
  // 16. Interrupting while a UI request is pending must answer it so the CLI is
  //     not parked forever, and must settle the turn even without `agent_end`.
  // ---------------------------------------------------------------------------
  await withRunner({ scenario: { approval: 'confirm', hangOnAbort: true } }, async ({ runner: blocked, events }) => {
    const turn = blocked.startTurn('rm -rf /tmp/x')
    turn.catch(() => {})
    const pending = await waitFor(
      () => events.find(event => event.type === 'approval_request' && event.state === 'pending'),
      'the pending confirmation'
    )
    blocked.interrupt()
    await turn.catch(() => {})
    const responses = await inbound('extension_ui_response')
    assert.ok(responses.some(row => row.cancelled === true && String(pending.payload.requestId).endsWith(String(row.id))),
      `the pending request must be answered with a cancelled envelope, got ${JSON.stringify(responses)}`)
    assert.equal(events.filter(event => event.type === 'approval_request' && event.state === 'cancelled').length >= 1, true)
    assert.equal(events.filter(event => event.type === 'turn_completed').at(-1)?.state, 'cancelled')
  })

  // A wedged agent never sends `agent_end`; the bounded fallback must close the
  // process and settle the turn instead of leaving the runner stuck cancelling.
  process.env.UNIAGENT_STEPCODE_ABORT_GRACE_MS = '250'
  try {
    await withRunner({ scenario: { noAgentEnd: true } }, async ({ runner: wedged, events }) => {
      const turn = wedged.startTurn('this turn never closes')
      turn.catch(() => {})
      await waitFor(() => events.find(event => event.type === 'turn_started'), 'the wedged turn to start')
      wedged.interrupt()
      await turn.catch(() => {})
      const completed = events.filter(event => event.type === 'turn_completed').at(-1)
      assert.equal(completed?.state, 'cancelled', 'the fallback must settle the turn as cancelled')
      assert.equal(wedged.isRunning(), false)
      assert.equal(events.filter(event => event.type === 'error').length, 0,
        'a cancelled turn must not also report an error')
    })
  } finally {
    delete process.env.UNIAGENT_STEPCODE_ABORT_GRACE_MS
  }

  console.log('stepcode-rpc-runner: LF-only JSONL framing, handshake, streaming, tool calls, usage, approvals, full-access, steer, abort ordering, interrupt release, abort fallback, change cards, id uniqueness and orchestrator resume passed')
} finally {
  await runner?.disposeAndWait().catch(() => {})
  for (const key of keys) {
    if (original[key] === undefined) delete process.env[key]
    else process.env[key] = original[key]
  }
  await rm(root, { recursive: true, force: true })
}
