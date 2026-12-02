#!/usr/bin/env node

// Deterministic Step Code (`step`) fixture.
//
// The wire shapes below are copied from the real `step 0.1.8`
// (`packages/coding-agent/src/modes/rpc/rpc-mode.ts`, `rpc-types.ts`,
// `modes/json-event.ts`):
//   - commands arrive on stdin as one JSON object per LF-terminated line;
//   - replies are `{ id, type: 'response', command, success, data? | error? }`;
//   - session events stream on stdout, `extension_ui_request` asks the host for a
//     decision and `extension_ui_response` carries the answer back on stdin;
//   - records are separated by `\n` ONLY — U+2028/U+2029 are ordinary payload
//     characters and must survive intact, which is why the decoder under test
//     cannot use `readline`.
//
// Behaviour is scenario driven through `FAKE_STEPCODE_SCENARIO` (JSON):
//   { models, thinkingLevels, text, thinking, toolCall, usage, approval,
//     fullAccessDialog, errorMessage, hangOnAbort, requireAuth, sessionState }
// Every frame is mirrored to `FAKE_STEPCODE_LOG` for assertions.
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { dirname, join } = require('node:path')
const { StringDecoder } = require('node:string_decoder')

const argv = process.argv.slice(2)
const logPath = process.env.FAKE_STEPCODE_LOG
const scenario = (() => {
  try { return JSON.parse(process.env.FAKE_STEPCODE_SCENARIO || '{}') } catch { return {} }
})()

function append(record) {
  if (logPath) appendFileSync(logPath, `${JSON.stringify({ pid: process.pid, ...record })}\n`, 'utf8')
}

// `step --version` short-circuits before any protocol work.
if (argv.includes('--version') || argv.includes('-v')) {
  process.stdout.write('0.1.8\n')
  process.exit(0)
}
if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write('Usage: step [options]\n  --mode <mode>  Output mode: text (default), json, or rpc\n')
  process.exit(0)
}

/** Native config root, resolved the way the real binary resolves it. */
function configRoot() {
  const agentDir = process.env.STEP_CODING_AGENT_DIR
  if (agentDir) return dirname(agentDir)
  return join(process.env.HOME || '/tmp', '.stepcode')
}
function authFile() {
  return process.env.STEPCODE_AUTH_PATH || join(configRoot(), 'auth.json')
}
function hasCredential() {
  if (process.env.STEP_API_KEY && process.env.STEP_API_KEY.trim()) return true
  try {
    const parsed = JSON.parse(readFileSync(authFile(), 'utf8'))
    return !!parsed?.step?.access
  } catch { return false }
}

const noSession = argv.includes('--no-session')
const sessionArgIndex = argv.indexOf('--session')
const requestedSession = sessionArgIndex === -1 ? undefined : argv[sessionArgIndex + 1]
const statePath = process.env.FAKE_STEPCODE_STATE || join(configRoot(), 'fake-sessions.json')

function readState() {
  try {
    const value = JSON.parse(readFileSync(statePath, 'utf8'))
    return { sessions: Array.isArray(value.sessions) ? value.sessions : [] }
  } catch { return { sessions: [] } }
}
function writeState(value) {
  mkdirSync(dirname(statePath), { recursive: true })
  writeFileSync(statePath, JSON.stringify(value, null, 2))
}

const state = readState()
let sessionId = requestedSession || `fake-session-${process.pid}`
if (!noSession && !requestedSession) {
  state.sessions.push({ id: sessionId, createdAt: Date.now() })
  writeState(state)
}

const MODELS = scenario.models || [
  { provider: 'step', id: 'step-3.5-flash-2603', name: 'step-3.5-flash-2603', reasoning: true, contextWindow: 262144, maxTokens: 262144, input: ['text'],
    thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null } },
  { provider: 'step', id: 'step-3.5-flash', name: 'step-3.5-flash', reasoning: true, contextWindow: 262144, maxTokens: 262144, input: ['text', 'image'],
    thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null } }
]
const THINKING_LEVELS = scenario.thinkingLevels || ['low', 'medium', 'high']
const COMMANDS = scenario.commands || [
  { name: 'usage', description: 'Show usage', source: 'extension' },
  { name: 'compact', description: 'Compact context', source: 'extension' },
  { name: 'plan', description: 'Enter plan mode', source: 'extension' }
]

let currentModel = MODELS[0]
let thinkingLevel = 'medium'
let isStreaming = false
let aborted = false
let queue = []

const output = obj => process.stdout.write(`${JSON.stringify(obj)}\n`)
const reply = (id, command, data) => output({ id, type: 'response', command, success: true, ...(data === undefined ? {} : { data }) })
const fail = (id, command, error) => output({ id, type: 'response', command, success: false, error })
const emit = obj => { append({ dir: 'out', ...obj }); output(obj) }

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function usageFor(prompt) {
  return scenario.usage || { input: 1200, output: 42, cacheRead: 300, cacheWrite: 0, reasoning: 0, totalTokens: 1242, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
}

async function runTurn(message, images) {
  isStreaming = true
  aborted = false
  emit({ type: 'agent_start' })
  emit({ type: 'turn_start' })
  emit({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: message }], timestamp: Date.now() } })
  emit({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: message }], timestamp: Date.now() } })
  emit({ type: 'message_start', message: { role: 'assistant', content: [], api: 'openai-completions', provider: currentModel.provider, model: currentModel.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, stopReason: null } })

  if (scenario.errorMessage) {
    emit({ type: 'message_end', message: { role: 'assistant', content: [], provider: currentModel.provider, model: currentModel.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, stopReason: 'error', errorMessage: scenario.errorMessage } })
    emit({ type: 'turn_end', messageRole: 'assistant', toolResultCount: 0 })
    emit({ type: 'agent_end', willRetry: false, messageCount: 2 })
    isStreaming = false
    return
  }

  const thinking = scenario.thinking ?? '考虑一下。'
  const text = scenario.text ?? `已处理：${message}`

  for (const chunk of thinking.match(/[\s\S]{1,4}/g) || []) {
    if (aborted) break
    emit({ type: 'message_update', usage: usageFor(message), assistantMessageEvent: { type: 'thinking_delta', delta: chunk } })
    await sleep(1)
  }
  for (const chunk of text.match(/[\s\S]{1,4}/g) || []) {
    if (aborted) break
    emit({ type: 'message_update', usage: usageFor(message), assistantMessageEvent: { type: 'text_delta', delta: chunk } })
    await sleep(1)
  }

  if (scenario.toolCall && !aborted) {
    const toolCallId = `call-${Date.now()}`
    emit({ type: 'tool_execution_start', toolCallId, toolName: scenario.toolCall.name || 'read_file', args: scenario.toolCall.args || { path: 'hello.txt' } })
    emit({ type: 'tool_execution_update', toolCallId, toolName: scenario.toolCall.name || 'read_file', partialResult: { content: [{ type: 'text', text: 'partial' }] } })
    emit({ type: 'tool_execution_end', toolCallId, toolName: scenario.toolCall.name || 'read_file',
      result: scenario.toolCall.result || { content: [{ type: 'text', text: 'fixture-file-content' }] }, isError: scenario.toolCall.isError === true })
    // Emitting text after the tool proves the final answer opens a new bubble
    // instead of being appended to the pre-tool one.
    if (scenario.textAfterTool) {
      for (const chunk of String(scenario.textAfterTool).match(/[\s\S]{1,4}/g) || []) {
        if (aborted) break
        emit({ type: 'message_update', usage: usageFor(message), assistantMessageEvent: { type: 'text_delta', delta: chunk } })
        await sleep(1)
      }
    }
  }

  if (scenario.approval && !aborted) {
    const requestId = `ui-${Date.now()}`
    if (scenario.approval === 'confirm') {
      emit({ type: 'extension_ui_request', id: requestId, method: 'confirm', title: 'Approve bash [deadbeef]',
        message: 'Call: call-1\nDestructive command\n\nrm -rf /tmp/x\n\nBatch calls may ask separately' })
      const answer = await waitForUi(requestId)
      append({ dir: 'in', ui: answer })
    } else if (scenario.approval === 'select') {
      emit({ type: 'extension_ui_request', id: requestId, method: 'select', title: 'Which environment?', options: ['staging', 'production'] })
      const answer = await waitForUi(requestId)
      append({ dir: 'in', ui: answer })
    } else if (scenario.approval === 'question') {
      emit({ type: 'extension_ui_request', id: requestId, method: 'input', title: 'What should the file be called?', placeholder: 'name.txt' })
      const answer = await waitForUi(requestId)
      append({ dir: 'in', ui: answer })
    }
  }

  if (scenario.fullAccessDialog && !aborted) {
    emit({ type: 'extension_ui_request', id: `ui-full-${Date.now()}`, method: 'select',
      title: 'Enable full access?\n\nWhen Step runs with full access, it can edit any file on your computer and run commands with network, without your approval.',
      options: ["Yes, continue anyway — apply full access for this session", "Yes, and don't ask again", 'No, keep asking'] })
  }

  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }], provider: currentModel.provider,
    model: currentModel.id, usage: usageFor(message), stopReason: aborted ? 'aborted' : 'stop' } })
  emit({ type: 'turn_end', messageRole: 'assistant', toolResultCount: scenario.toolCall ? 1 : 0 })
  if (scenario.noAgentEnd) {
    // Emulates a wedged agent: the turn never closes, so the host must fall back
    // to closing the process instead of staying in `cancelling` forever.
    isStreaming = false
    return
  }
  emit({ type: 'agent_end', willRetry: false, messageCount: 2 })
  isStreaming = false
}

const uiWaiters = new Map()
function waitForUi(id) {
  return new Promise(resolve => { uiWaiters.set(id, resolve) })
}

function handle(command) {
  const id = command.id
  switch (command.type) {
    case 'get_state':
      return reply(id, 'get_state', {
        model: currentModel, thinkingLevel, isStreaming, isCompacting: false,
        steeringMode: 'one-at-a-time', followUpMode: 'one-at-a-time',
        sessionFile: noSession ? undefined : join(configRoot(), 'agent', 'sessions', `${sessionId}.jsonl`),
        sessionId, autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: queue.length
      })
    case 'get_available_models':
      return reply(id, 'get_available_models', { models: MODELS })
    case 'get_available_thinking_levels':
      return reply(id, 'get_available_thinking_levels', { levels: THINKING_LEVELS })
    case 'get_commands':
      return reply(id, 'get_commands', { commands: COMMANDS })
    case 'set_model': {
      const found = MODELS.find(model => model.provider === command.provider && model.id === command.modelId)
      if (!found) return fail(id, 'set_model', `Model not found: ${command.provider}/${command.modelId}`)
      currentModel = found
      return reply(id, 'set_model', found)
    }
    case 'set_thinking_level':
      if (!THINKING_LEVELS.includes(command.level)) return fail(id, 'set_thinking_level', `Unknown thinking level: ${command.level}`)
      thinkingLevel = command.level
      return reply(id, 'set_thinking_level')
    case 'prompt':
      if (scenario.requireAuth && !hasCredential()) return fail(id, 'prompt', '401 Unauthorized: no credential')
      if (scenario.exitOnPrompt) {
        // Emulates a process that dies after reading the command but before
        // answering it, which is what makes a later write hit a closed pipe.
        append({ dir: 'lifecycle', event: 'exit-on-prompt' })
        process.exit(1)
      }
      reply(id, 'prompt')
      void runTurn(command.message, command.images)
      return undefined
    case 'steer':
      append({ dir: 'in', steer: command.message })
      return reply(id, 'steer')
    case 'abort':
      aborted = true
      isStreaming = false
      return reply(id, 'abort')
    case 'clear_queue': {
      const cleared = { steering: queue.slice(), followUp: [] }
      queue = []
      return reply(id, 'clear_queue', cleared)
    }
    case 'compact':
      return reply(id, 'compact', { compacted: true, tokensBefore: 100, tokensAfter: 10 })
    case 'get_session_stats':
      return reply(id, 'get_session_stats', { sessionId, messageCount: 0 })
    case 'set_auto_compaction':
      return reply(id, 'set_auto_compaction')
    case 'set_auto_retry':
      return reply(id, 'set_auto_retry')
    default:
      return fail(id, command.type, `Unknown command: ${command.type}`)
  }
}

// Strict LF-only framing: no readline, because it also splits on U+2028/U+2029.
const decoder = new StringDecoder('utf8')
let buffer = ''
process.stdin.on('data', chunk => {
  buffer += decoder.write(chunk)
  for (;;) {
    const index = buffer.indexOf('\n')
    if (index === -1) break
    const line = buffer.slice(0, index).endsWith('\r') ? buffer.slice(0, index - 1) : buffer.slice(0, index)
    buffer = buffer.slice(index + 1)
    if (!line.trim()) continue
    let parsed
    try { parsed = JSON.parse(line) } catch {
      output({ type: 'response', command: 'parse', success: false, error: 'Failed to parse command' })
      continue
    }
    append({ dir: 'in', ...parsed })
    if (parsed.type === 'extension_ui_response') {
      const waiter = uiWaiters.get(parsed.id)
      if (waiter) { uiWaiters.delete(parsed.id); waiter(parsed) }
      continue
    }
    try { handle(parsed) } catch (error) {
      fail(parsed.id, parsed.type, error instanceof Error ? error.message : String(error))
    }
  }
})

process.stdin.on('end', () => {
  append({ dir: 'lifecycle', event: 'stdin-end' })
  if (scenario.hangOnAbort) {
    // Emulates a wedged agent: only SIGTERM/SIGKILL ends it.
    process.on('SIGTERM', () => process.exit(143))
    return
  }
  process.exit(0)
})

process.on('SIGTERM', () => { append({ dir: 'lifecycle', event: 'sigterm' }); process.exit(143) })

append({ dir: 'lifecycle', event: 'start', argv, pid: process.pid, configRoot: configRoot() })
