import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'vite'

// Personal-assistant inputs carry a UniAgent host context prefix such as
// <uniagent_channel_context>. Codex persists it as a separate input_text block
// (joined back with a single newline); Claude may persist it in the prompt
// string. History replay used to drop every user line starting with "<", so
// after a restart the assistant transcript lost the user's own messages.
const home = await mkdtemp(join(tmpdir(), 'ua-assistant-channel-history-'))
const priorHome = process.env.HOME
process.env.HOME = home
const channel = '<uniagent_channel_context>\n当前消息通道：UniAgent App\n</uniagent_channel_context>'
const initial = '<uniagent_initial_context>\n初始化指令\n</uniagent_initial_context>'

const codexDir = join(home, '.codex', 'sessions', '2026', '11', '18')
await mkdir(codexDir, { recursive: true })
const codexIds = {
  blocks: '11111111-1111-4111-8111-111111111111',
  events: '22222222-2222-4222-8222-222222222222',
  items: '44444444-4444-4444-8444-444444444444'
}
const meta = id => ({ type: 'session_meta', payload: { id, session_id: id, cwd: '/Users/test', originator: 'codex_app_server' } })
const userItem = (content, turnId) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content, internal_chat_message_metadata_passthrough: { turn_id: turnId } } })
const replyItem = text => ({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })
await writeFile(join(codexDir, `rollout-2026-11-18T11-29-39-${codexIds.blocks}.jsonl`), [
  meta(codexIds.blocks),
  userItem([{ type: 'input_text', text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>rules</INSTRUCTIONS>' }], 't1'),
  userItem([{ type: 'input_text', text: channel }, { type: 'input_text', text: 'gemini 模型能力支持新加坡吗' }], 't1'),
  replyItem('支持。'),
  userItem([{ type: 'input_text', text: `${initial}\n\n${channel}\n\n第二条消息` }], 't2'),
  replyItem('收到第二条。'),
  // A host-context-only input has nothing the user typed and stays hidden.
  userItem([{ type: 'input_text', text: channel }], 't3'),
  userItem([{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }], 't3')
].map(item => JSON.stringify(item)).join('\n') + '\n')
await writeFile(join(codexDir, `rollout-2026-11-18T11-30-00-${codexIds.events}.jsonl`), [
  meta(codexIds.events),
  { type: 'event_msg', payload: { type: 'user_message', message: `${channel}\n\n事件格式消息` } },
  userItem([{ type: 'input_text', text: channel }, { type: 'input_text', text: '事件格式消息' }], 't1'),
  { type: 'event_msg', payload: { type: 'agent_message', message: '事件回复' } }
].map(item => JSON.stringify(item)).join('\n') + '\n')

// Current Codex app-server rollouts also record display items (item_completed
// UserMessage / history_mutation display_completions), which win copy selection.
const displayItem = (id, text) => ({ type: 'UserMessage', id, content: [{ type: 'text', text: channel, text_elements: [] }, { type: 'text', text, text_elements: [] }] })
await writeFile(join(codexDir, `rollout-2026-11-18T11-31-00-${codexIds.items}.jsonl`), [
  meta(codexIds.items),
  { type: 'event_msg', payload: { type: 'task_started', turn_attribution: { turn_id: 't1' } } },
  userItem([{ type: 'input_text', text: channel }, { type: 'input_text', text: '显示项消息' }], 't1'),
  { type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: displayItem('u1', '显示项消息') } },
  { type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'a1', text: '显示项回复' } } },
  { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } },
  { type: 'history_mutation', payload: { operation: 'append', display_completions: [{ turn_id: 't2', item: displayItem('u2', '变更项消息') }] } }
].map(item => JSON.stringify(item)).join('\n') + '\n')

const claudeId = '33333333-3333-4333-8333-333333333333'
const claudeProject = join(home, '.claude', 'projects', '-Users-test')
await mkdir(claudeProject, { recursive: true })
await writeFile(join(claudeProject, `${claudeId}.jsonl`), [
  { type: 'user', cwd: '/Users/test', message: { content: `${channel}\n\nClaude 渠道消息` } },
  { type: 'assistant', message: { id: 'reply-1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Claude 回复' }] } },
  { type: 'user', message: { content: [{ type: 'text', text: channel }, { type: 'text', text: 'Claude 分块渠道消息' }] } },
  { type: 'assistant', message: { id: 'reply-2', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Claude 第二条回复' }] } },
  { type: 'user', message: { content: '<command-name>/clear</command-name>' } }
].map(item => JSON.stringify(item)).join('\n') + '\n')

const server = await createServer({ root: process.cwd(), server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' })
try {
  const { loadSessionEvents } = await server.ssrLoadModule('/src/main/history.ts')
  const { stripAssistantContext } = await server.ssrLoadModule('/src/main/assistant/context.ts')
  const users = history => history.events.filter(event => event.type === 'user_message').map(event => event.payload.text)

  const blocks = await loadSessionEvents('codex', codexIds.blocks)
  assert.deepEqual(users(blocks), ['gemini 模型能力支持新加坡吗', '第二条消息'],
    'Codex replay keeps assistant inputs whose host context is a separate block or a joined prefix')
  assert.ok(blocks.events.some(event => event.type === 'agent_message' && event.payload.text === '支持。'))
  assert.doesNotMatch(JSON.stringify(users(blocks)), /AGENTS\.md|environment_context|uniagent_/,
    'harness context and UniAgent host blocks never render as user text')

  const events = await loadSessionEvents('codex', codexIds.events)
  assert.deepEqual(users(events), ['事件格式消息'],
    'event_msg and response_item copies of one prefixed input collapse into a single user bubble')

  const items = await loadSessionEvents('codex', codexIds.items)
  assert.deepEqual(users(items), ['显示项消息', '变更项消息'],
    'display-item user messages with a channel prefix replay once each')

  const claude = await loadSessionEvents('claude', claudeId)
  assert.deepEqual(users(claude), ['Claude 渠道消息', 'Claude 分块渠道消息'], 'Claude string and block prompts with a channel prefix replay; harness tags stay hidden')

  // Display stripping tolerates any separator after the host blocks.
  assert.equal(stripAssistantContext(`${channel}\n真实输入`), '真实输入')
  assert.equal(stripAssistantContext(`${channel}真实输入`), '真实输入')
  assert.equal(stripAssistantContext(`${initial}\n\n${channel}\n\n真实输入`), '真实输入')
  assert.equal(stripAssistantContext('<b>普通标签开头</b>'), '<b>普通标签开头</b>', 'non-UniAgent tags are kept')
  assert.equal(stripAssistantContext('  正常输入'), '  正常输入', 'plain input is not trimmed or rewritten')
  console.log('assistant channel history replay: ok')
} finally {
  await server.close()
  if (priorHome === undefined) delete process.env.HOME
  else process.env.HOME = priorHome
  await rm(home, { recursive: true, force: true })
}
