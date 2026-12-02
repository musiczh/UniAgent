import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { normalizeCardAction } from '@larksuiteoapi/node-sdk'

const directory = await mkdtemp(join(tmpdir(), 'uniagent-assistant-new-card-'))
globalThis.__feishuAssistantNewNormalize = normalizeCardAction
after(async () => {
  delete globalThis.__feishuAssistantNewNormalize
  await rm(directory, { recursive: true, force: true })
})

await build({
  entryPoints: ['src/main/feishuBridge.ts'],
  bundle: true,
  platform: 'node',
  format: 'esm',
  outfile: join(directory, 'bridge.mjs'),
  plugins: [{
    name: 'transport',
    setup(builder) {
      builder.onResolve({ filter: /^(electron|@larksuiteoapi\/node-sdk)$/ }, args => ({ path: args.path, namespace: 'stub' }))
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({
        contents: args.path === 'electron'
          ? 'export const powerMonitor={on(){},off(){}}; export const systemPreferences={subscribeWorkspaceNotification(){},unsubscribeWorkspaceNotification(){}}'
          : 'export class Client {}; export class WSClient {}; export class EventDispatcher {}; export const defaultHttpInstance={}; export const normalizeCardAction=globalThis.__feishuAssistantNewNormalize;'
      }))
    }
  }]
})

const { FeishuBridge } = await import(pathToFileURL(join(directory, 'bridge.mjs')).href)

const codex = () => ({
  id: 'codex',
  name: 'Codex',
  adapter: 'codex',
  lifecycle: { availability: 'available', auth: 'authenticated', health: 'healthy' },
  capabilities: {
    startupSystemPrompt: true,
    modelSelect: true,
    reasoningEffort: true,
    permissionModes: [{ id: 'full-access', label: '完全访问', hint: '' }]
  },
  defaultModel: 'm1',
  models: [
    { id: 'm1', label: 'Model 1', efforts: ['low', 'high'], defaultEffort: 'high' },
    { id: 'm2', label: 'Model 2', efforts: ['low', 'medium'], defaultEffort: 'medium', modelSource: { kind: 'native' } },
    { id: 'm3', label: 'Model 3', efforts: ['medium', 'xhigh'], defaultEffort: 'xhigh' },
    { id: 'plain', label: 'Plain Model', efforts: [] }
  ]
})

const kimi = () => ({
  id: 'kimi',
  name: 'Kimi Code',
  adapter: 'kimi',
  lifecycle: { availability: 'available', auth: 'authenticated', health: 'healthy' },
  capabilities: {
    startupSystemPrompt: true,
    modelSelect: true,
    reasoningEffort: false,
    permissionModes: [{ id: 'unattended', label: '无人值守', hint: '' }]
  },
  defaultModel: 'kimi-k2',
  models: [
    { id: 'kimi-k2', label: 'Kimi K2', efforts: [], thinkingOptions: ['off', 'on'], defaultThinking: 'off' }
  ]
})

const zcode = () => ({
  id: 'zcode',
  name: 'ZCode',
  adapter: 'zcode',
  lifecycle: { availability: 'available', auth: 'authenticated', health: 'healthy' },
  capabilities: {
    startupSystemPrompt: true,
    modelSelect: true,
    reasoningEffort: false,
    permissionModes: [{ id: 'full-access', label: '完全访问', hint: '' }]
  },
  defaultModel: 'zc-1',
  models: [
    {
      id: 'zc-1',
      label: 'ZCode Pro',
      efforts: [],
      thinkingOptions: ['fast', 'deep'],
      defaultThinking: 'fast',
      zcodeSelection: { providerId: 'p1', modelId: 'zc-1', options: { reasoningLevel: 'fast' } }
    }
  ]
})

const autoAgent = () => ({
  id: 'auto-agent',
  name: 'Auto Agent',
  adapter: 'claude',
  lifecycle: { availability: 'available', auth: 'authenticated', health: 'healthy' },
  capabilities: {
    startupSystemPrompt: true,
    modelSelect: false,
    reasoningEffort: false,
    permissionModes: [{ id: 'full-access', label: '完全访问', hint: '' }]
  },
  models: []
})

const incompatibleAgent = () => ({
  id: 'no-system',
  name: 'No System Prompt',
  adapter: 'generic',
  lifecycle: { availability: 'available', auth: 'authenticated', health: 'healthy' },
  capabilities: {
    startupSystemPrompt: false,
    modelSelect: false,
    reasoningEffort: false,
    permissionModes: [{ id: 'full-access', label: '完全访问', hint: '' }]
  },
  models: []
})

const unavailableAgent = () => ({
  id: 'down-agent',
  name: 'Down Agent',
  adapter: 'claude',
  lifecycle: { availability: 'unavailable', auth: 'authenticated', health: 'healthy' },
  capabilities: {
    startupSystemPrompt: true,
    modelSelect: true,
    reasoningEffort: true,
    permissionModes: [{ id: 'full-access', label: '完全访问', hint: '' }]
  },
  defaultModel: 'c1',
  models: [{ id: 'c1', label: 'C1', efforts: ['low', 'high'], defaultEffort: 'high' }]
})

function fixture(t, {
  bound = true,
  group = false,
  assistantSessionCreator = true,
  agents = [codex(), kimi(), zcode(), autoAgent(), incompatibleAgent(), unavailableAgent()],
  assistant = {
    id: 'personal',
    enabled: true,
    defaultAgentId: 'codex',
    defaultModel: 'm1',
    defaultPermissionMode: 'full-access',
    autoReviewEnabled: false,
    createdAt: 1,
    updatedAt: 1
  },
  prefs = { codex: { defaultEffort: 'low' } },
  initialConfig = {
    agentId: 'kimi',
    model: 'kimi-k2',
    kimiThinking: 'on',
    permissionMode: 'unattended',
    workdir: '/assistant',
    assistantSnapshot: { assistantId: 'personal', soul: '', soulRevision: 1, workingRules: '', workingRulesRevision: 1 }
  }
} = {}) {
  const sessions = new Map()
  const links = new Map()
  let counter = 1
  if (bound) {
    const initial = { id: 's1', status: 'idle', config: structuredClone(initialConfig) }
    sessions.set(initial.id, initial)
    links.set(initial.id, {
      sessionId: initial.id,
      chatId: 'chat',
      rootMessageId: 'root',
      threadId: group ? 'thread' : undefined,
      replyInThread: group,
      botAppId: 'app',
      lastPushedSeq: 0
    })
  }
  const sent = []
  const patches = []
  const commands = []
  const drafts = []
  const createdNormal = []
  const forwarded = []
  const createdSessions = []
  const errors = []
  const settings = { enabled: true, appId: 'app' }

  const buildConfig = (selection) => {
    const targetId = selection?.agentId || assistant.defaultAgentId
    const agent = agents.find(item => item.id === targetId)
    if (!agent || agent.lifecycle?.availability !== 'available') throw new Error('所选 Agent 当前不可用，请重新选择')
    const modelId = selection?.model ?? (agent.id === assistant.defaultAgentId ? assistant.defaultModel : agent.defaultModel)
    const model = agent.models.find(item => item.id === modelId)
    const prefEffort = prefs[agent.id]?.defaultEffort
    const effort = agent.adapter === 'kimi' || agent.adapter === 'zcode' || !agent.capabilities.reasoningEffort
      ? undefined
      : (selection?.effort || (model?.efforts.includes(prefEffort) ? prefEffort : model?.defaultEffort))
    const kimiThinking = agent.adapter === 'kimi' ? (selection?.thinking || model?.defaultThinking) : undefined
    const zcodeModelSelection = agent.adapter === 'zcode' && model?.zcodeSelection
      ? { ...model.zcodeSelection, options: { ...model.zcodeSelection.options, ...(selection?.thinking ? { reasoningLevel: selection.thinking } : {}) } }
      : undefined
    return {
      agentId: agent.id,
      model: model?.id,
      effort,
      ...(kimiThinking ? { kimiThinking } : {}),
      ...(zcodeModelSelection ? { zcodeModelSelection } : {}),
      permissionMode: assistant.defaultPermissionMode || 'full-access',
      workdir: '/assistant',
      assistantSnapshot: { assistantId: 'personal', soul: '', soulRevision: 1, workingRules: '', workingRulesRevision: 1 }
    }
  }

  const orchestrator = {
    getSessionById: id => sessions.get(id),
    listSessions: () => [...sessions.values()],
    forceSend: async (sessionId, text, attachments) => { forwarded.push({ sessionId, text, attachments }) },
    respondToRequest() { assert.fail('/new must not answer pending questions') },
    interrupt() { assert.fail('/new card open must not interrupt active session') }
  }

  const store = {
    bySession: id => links.get(id),
    forSession: id => links.has(id) ? [links.get(id)] : [],
    topic: (id, root) => links.get(id)?.rootMessageId === root ? links.get(id) : undefined,
    all: () => [...links.values()],
    byThread: id => (id ? [...links.values()].find(item => item.threadId === id) : undefined),
    byRootMessage: id => (id ? [...links.values()].find(item => item.rootMessageId === id) : undefined),
    upsert(link) { links.set(link.sessionId, link); return link },
    patch(id, value) { const cur = links.get(id); if (!cur) return undefined; const next = { ...cur, ...value }; links.set(id, next); return next },
    remove(id) { links.delete(id) }
  }

  const bridge = new FeishuBridge({
    orchestrator,
    threadStore: store,
    getAgents: () => agents,
    getSettings: () => settings,
    getAgentPref: id => prefs[id],
    getAssistant: async () => assistant,
    onStatus() {},
    onSessionCreated: session => createdSessions.push(session),
    onError: error => errors.push(error),
    acceptsSession: session => !!session.config.assistantSnapshot,
    assistantCommand: async (sessionId, command, requestId, selection) => {
      commands.push({ sessionId, command, requestId, selection })
      const previous = sessions.get(sessionId)
      previous.assistantEndReason = command
      const next = {
        id: 's' + (++counter),
        previousSessionId: sessionId,
        status: 'draft',
        config: command === 'clear' ? structuredClone(previous.config) : buildConfig(selection)
      }
      sessions.set(next.id, next)
      return next
    },
    ...(assistantSessionCreator ? {
      createAssistantDraft: async (selection, bind, assertCurrent) => {
        await new Promise(setImmediate)
        assertCurrent()
        const next = { id: 's' + (++counter), status: 'draft', config: buildConfig(selection) }
        sessions.set(next.id, next)
        drafts.push({ sessionId: next.id, selection })
        bind(next)
        return next
      },
      createAssistantSession: async (text, attachments, bind, assertCurrent) => {
        await new Promise(setImmediate)
        assertCurrent()
        const next = { id: 's' + (++counter), status: 'idle', config: buildConfig(undefined) }
        sessions.set(next.id, next)
        createdNormal.push({ sessionId: next.id, text, attachments })
        bind(next)
        return next
      }
    } : {})
  })
  bridge.clientAppId = 'app'
  const send = async (request, method) => {
    const id = 'msg-' + (sent.length + 1)
    sent.push({ id, method, request, content: JSON.parse(request.data.content) })
    return { code: 0, data: { message_id: id, thread_id: group ? (bound ? 'thread' : 'thread-new') : undefined } }
  }
  bridge.client = {
    im: {
      v1: {
        message: {
          reply: request => send(request, 'reply'),
          create: request => send(request, 'create'),
          patch: async request => { patches.push(request); return { code: 0 } }
        },
        messageReaction: { create: async () => ({ data: { reaction_id: 'r1' } }), delete: async () => ({}) }
      }
    }
  }
  t.after(() => bridge.dispose())

  const inbound = (text = '/new', overrides = {}) => bridge.onInboundMessage({
    sender: { sender_type: 'user' },
    message: {
      message_id: 'user-' + Math.random().toString(36).slice(2, 8),
      chat_id: 'chat',
      chat_type: group ? 'group' : 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: group ? `@_user_1 ${text}` : ` ${text} ` }),
      ...(group && bound ? { thread_id: 'thread' } : {}),
      ...(group ? { mentions: [{ key: '@_user_1' }] } : {}),
      ...overrides
    }
  })

  const action = (card, act, option, overrides = {}) => {
    const values = []
    const walk = node => {
      if (!node || typeof node !== 'object') return
      if (node.value?.act === act) values.push(node.value)
      Object.values(node).forEach(walk)
    }
    walk(card.content || card)
    assert.equal(values.length, 1, 'card supplies one action for ' + act)
    return bridge.onCardAction({
      context: { open_message_id: card.id || sent.at(-1).id, open_chat_id: 'chat' },
      operator: { open_id: 'user' },
      action: { value: values[0], option },
      ...overrides
    })
  }

  return {
    sessions, links, sent, patches, commands, drafts, createdNormal, forwarded,
    createdSessions, errors, settings, assistant, prefs, bridge, store, inbound, action
  }
}

const tick = async () => {
  await new Promise(setImmediate)
  await new Promise(setImmediate)
}
const named = (card, name) => card.body.elements.find(element => element.name === name)
const button = (card, act) => {
  let found
  const walk = node => {
    if (!node || typeof node !== 'object' || found) return
    if (node.tag === 'button' && node.behaviors?.some(b => b.value?.act === act)) { found = node; return }
    Object.values(node).forEach(walk)
  }
  walk(card)
  return found
}

for (const group of [false, true]) {
  test(`bound ${group ? 'group topic' : 'private chat'} /new: defaults follow assistant config without altering active session, confirm creates & patches`, async t => {
    const f = fixture(t, { bound: true, group })
    f.bridge.pending.set('s1/q1', { sessionId: 's1', fields: [{}] })
    await f.inbound('/new')

    assert.equal(f.commands.length, 0, 'opening /new card does not end or switch current session')
    assert.equal(f.sessions.get('s1').assistantEndReason, undefined)
    const card = f.sent[0]
    assert.equal(card.method, group ? 'reply' : 'create')
    if (group) assert.equal(card.request.data.reply_in_thread, true)
    assert.equal(card.content.header.title.content, '🚀 新对话配置')
    assert.match(JSON.stringify(card.content), /初始配置：\*\*跟随助手默认\*\*/)
    assert.equal(named(card.content, 'agentId').initial_option, 'codex', 'follows assistant default agent rather than active session kimi')
    assert.equal(named(card.content, 'model').initial_option, 'm1')
    assert.equal(named(card.content, 'depth').initial_option, 'low')

    // Confirm directly without changing any select -> passes undefined selection so main reads latest defaults
    const ack = await f.action(card, 'confirmNew')
    assert.equal(ack.toast.type, 'info')
    await tick()
    assert.equal(f.commands.length, 1)
    assert.equal(f.commands[0].sessionId, 's1')
    assert.equal(f.commands[0].command, 'new')
    assert.equal(f.commands[0].selection, undefined)
    assert.equal(f.sessions.get('s1').assistantEndReason, 'new')
    assert.equal(f.store.bySession('s1'), undefined)
    assert.ok(f.store.bySession('s2'))
    assert.equal(f.createdSessions.at(-1).id, 's2')
    const patched = JSON.parse(f.patches[0].data.content)
    assert.equal(patched.header.title.content, '✅ 已开启新对话')
    assert.match(patched.body.elements[0].content, /Agent：Codex/)
    assert.match(patched.body.elements[0].content, /模型：Model 1/)
    assert.match(patched.body.elements[0].content, /思考强度：低/)

    // Send /new on the new session and cancel it -> active session stays intact
    await f.inbound('/new')
    const secondCard = f.sent[1]
    const cancelAck = await f.action(secondCard, 'cancelNew')
    assert.equal(cancelAck.card.data.header.title.content, '✅ 已取消')
    assert.match(cancelAck.card.data.body.elements[0].content, /继续使用当前对话/)
    assert.equal(f.commands.length, 1)
    assert.equal(f.sessions.get('s2').assistantEndReason, undefined)
  })
}

test('three-level linkage: eligible agents only, model/depth cascades, Kimi/ZCode native thinking, modelSelect:false, no pref mutation', async t => {
  const f = fixture(t, { bound: true, group: false })
  const beforeDefaults = structuredClone({ assistant: f.assistant, prefs: f.prefs })
  await f.inbound('/new')
  const card = f.sent[0]

  assert.deepEqual(
    named(card.content, 'agentId').options.map(o => o.value),
    ['codex', 'kimi', 'zcode', 'auto-agent'],
    'excludes unavailable and non-startupSystemPrompt agents'
  )

  // First depth pick flips status to 仅本次生效
  const depthUpdated = await f.action(card, 'selectDepth', 'low')
  assert.match(JSON.stringify(depthUpdated.card.data), /配置状态：\*\*仅本次生效（不修改助手默认设置）\*\*/)

  // Switch model to m2 (supports low/medium) -> preserves 'low'
  const m2Card = await f.action(card, 'selectModel', 'm2')
  assert.equal(named(m2Card.card.data, 'model').initial_option, 'm2')
  assert.deepEqual(named(m2Card.card.data, 'depth').options.map(o => o.value), ['low', 'medium'])
  assert.equal(named(m2Card.card.data, 'depth').initial_option, 'low')

  // Pick medium (already customized -> returns toast only), then switch back to m1 (medium unsupported -> falls back to pref default 'low')
  const mediumRes = await f.action(card, 'selectDepth', 'medium')
  assert.equal(mediumRes.toast.type, 'info')
  assert.equal(mediumRes.card, undefined)
  const m1Card = await f.action(card, 'selectModel', 'm1')
  assert.equal(named(m1Card.card.data, 'depth').initial_option, 'low')

  // Switch to m3 (pref default 'low' unsupported -> falls back to model defaultEffort 'xhigh')
  const m3Card = await f.action(card, 'selectModel', 'm3')
  assert.equal(named(m3Card.card.data, 'depth').initial_option, 'xhigh')

  // Switch to plain model (no depth) -> hides depth select and shows unsupported hint
  const plainCard = await f.action(card, 'selectModel', 'plain')
  assert.equal(named(plainCard.card.data, 'depth'), undefined)
  assert.match(JSON.stringify(plainCard.card.data), /该模型不支持调节思考强度/)

  // Switch to Kimi -> native thinkingOptions ['off', 'on']
  const kimiCard = await f.action(card, 'selectAgent', 'kimi')
  assert.equal(named(kimiCard.card.data, 'agentId').initial_option, 'kimi')
  assert.equal(named(kimiCard.card.data, 'model').initial_option, 'kimi-k2')
  assert.deepEqual(named(kimiCard.card.data, 'depth').options.map(o => o.value), ['off', 'on'])
  assert.equal(named(kimiCard.card.data, 'depth').initial_option, 'off')
  await f.action(card, 'selectDepth', 'on')

  await f.action(card, 'confirmNew')
  await tick()
  assert.deepEqual(f.commands[0].selection, { agentId: 'kimi', model: 'kimi-k2', thinking: 'on' })
  assert.equal(f.commands[0].selection.effort, undefined, 'native thinking does not become effort')
  assert.match(JSON.parse(f.patches.at(-1).data.content).body.elements[0].content, /思考强度：开启/)

  // ZCode native thinking & Auto Agent (modelSelect: false)
  await f.inbound('/new')
  const card2 = f.sent.at(-1)
  const zcCard = await f.action(card2, 'selectAgent', 'zcode')
  assert.deepEqual(named(zcCard.card.data, 'depth').options.map(o => o.value), ['fast', 'deep'])
  await f.action(card2, 'selectDepth', 'deep')
  await f.action(card2, 'confirmNew')
  await tick()
  assert.deepEqual(f.commands[1].selection, { agentId: 'zcode', model: 'zc-1', thinking: 'deep' })
  assert.equal(f.sessions.get('s3').config.zcodeModelSelection?.options?.reasoningLevel, 'deep')
  assert.match(JSON.parse(f.patches.at(-1).data.content).body.elements[0].content, /思考强度：deep/)

  await f.inbound('/new')
  const card3 = f.sent.at(-1)
  const autoCard = await f.action(card3, 'selectAgent', 'auto-agent')
  assert.equal(named(autoCard.card.data, 'model'), undefined, 'modelSelect:false does not render empty model select')
  assert.equal(named(autoCard.card.data, 'depth'), undefined)
  assert.match(JSON.stringify(autoCard.card.data), /由 Agent 自动选择/)
  assert.match(JSON.stringify(autoCard.card.data), /该模型不支持调节思考强度/)
  await f.action(card3, 'confirmNew')
  await tick()
  assert.deepEqual(f.commands[2].selection, { agentId: 'auto-agent' })
  const autoSummary = JSON.parse(f.patches.at(-1).data.content).body.elements[0].content
  assert.match(autoSummary, /模型：由 Agent 自动选择/)
  assert.match(autoSummary, /思考强度：默认（不可调节）/)
  assert.deepEqual({ assistant: f.assistant, prefs: f.prefs }, beforeDefaults, 'one-off choices never mutate defaults or prefs')
})

test('unbound private & group /new: offers card, creates draft on confirm, cancels cleanly, invalidates if started first, keeps /clear text', async t => {
  // Private unbound
  const priv = fixture(t, { bound: false, group: false })
  await priv.inbound('/clear')
  assert.equal(priv.drafts.length, 0)
  assert.equal(priv.sent[0].request.data.msg_type, 'text')
  assert.match(priv.sent[0].content.text, /当前没有助手对话/)

  await priv.inbound('/new')
  assert.equal(priv.drafts.length, 0)
  const firstCard = priv.sent[1]
  assert.equal(firstCard.method, 'create')
  assert.equal(firstCard.content.header.title.content, '🚀 新对话配置')
  const cancel = await priv.action(firstCard, 'cancelNew')
  assert.equal(cancel.card.data.header.title.content, '✅ 已取消')
  assert.equal(priv.drafts.length, 0)

  await priv.inbound('/new')
  const secondCard = priv.sent[2]
  await priv.action(secondCard, 'selectAgent', 'codex')
  await priv.action(secondCard, 'selectModel', 'plain')
  await priv.action(secondCard, 'confirmNew')
  await tick()
  assert.equal(priv.drafts.length, 1)
  assert.deepEqual(priv.drafts[0].selection, { agentId: 'codex', model: 'plain' })
  assert.equal(priv.store.bySession(priv.drafts[0].sessionId).replyInThread, false)
  assert.equal(JSON.parse(priv.patches[0].data.content).header.title.content, '✅ 已开启新对话')

  // Next message routes straight into the newly created draft session
  await priv.inbound('你好，继续')
  assert.equal(priv.createdNormal.length, 0)
  assert.equal(priv.forwarded.length, 1)
  assert.equal(priv.forwarded[0].sessionId, priv.drafts[0].sessionId)

  // Group unbound top-level @bot /new
  const grp = fixture(t, { bound: false, group: true })
  await grp.inbound('/new', { message_id: 'grp-new-root' })
  const grpCard = grp.sent[0]
  assert.equal(grpCard.method, 'reply')
  assert.equal(grpCard.request.path.message_id, 'grp-new-root')
  assert.equal(grpCard.request.data.reply_in_thread, true)
  await grp.action(grpCard, 'confirmNew')
  await tick()
  assert.equal(grp.drafts.length, 1)
  const grpLink = grp.store.bySession(grp.drafts[0].sessionId)
  assert.equal(grpLink.replyInThread, true)
  assert.equal(grpLink.rootMessageId, 'grp-new-root')
  assert.equal(grpLink.threadId, 'thread-new')
  await grp.inbound('群内继续', { thread_id: 'thread-new', root_id: 'grp-new-root' })
  assert.equal(grp.forwarded[0].sessionId, grp.drafts[0].sessionId)

  // Race: user sends a normal message before confirming unbound /new card -> stale card cannot overwrite
  const race = fixture(t, { bound: false, group: false })
  await race.inbound('/new')
  const staleCard = race.sent[0]
  await race.inbound('先直接开聊')
  assert.equal(race.createdNormal.length, 1)
  const raceAck = await race.action(staleCard, 'confirmNew')
  assert.equal(raceAck.toast.type, 'error')
  assert.equal(race.drafts.length, 0)
})

test('error & degradation: attachments blocked, /clear immediate, disabled assistant, no eligible agents, unavailable default recovery', async t => {
  // Attachments blocked on both bound & unbound /new; /clear stays immediate
  for (const bound of [true, false]) {
    const f = fixture(t, { bound })
    await f.inbound('/new', {
      message_type: 'post',
      content: JSON.stringify({ content: [[{ tag: 'text', text: '/new' }, { tag: 'img', image_key: 'img-1' }]] })
    })
    assert.match(JSON.stringify(f.sent[0].content), /不支持附件/)
    assert.equal(f.sent[0].request.data.msg_type, bound ? 'post' : 'text')
  }

  const clearFix = fixture(t, { bound: true })
  await clearFix.inbound('/clear')
  assert.equal(clearFix.commands.length, 1)
  assert.equal(clearFix.commands[0].command, 'clear')
  assert.match(JSON.stringify(clearFix.sent[0].content), /已清空当前对话/)

  // Disabled assistant
  const disabled = fixture(t, {
    bound: true,
    assistant: { id: 'personal', enabled: false, defaultAgentId: 'codex', autoReviewEnabled: false, createdAt: 1, updatedAt: 1 }
  })
  await disabled.inbound('/new')
  assert.match(JSON.stringify(disabled.sent[0].content), /停用/)
  assert.equal(disabled.sent[0].request.data.msg_type, 'post')

  // No eligible agents
  const noPool = fixture(t, { bound: true, agents: [incompatibleAgent(), unavailableAgent()] })
  await noPool.inbound('/new')
  assert.match(JSON.stringify(noPool.sent[0].content), /没有可承接个人助手的可用 Agent/)

  // Default agent unavailable while another agent is available -> no invalid initial_option, disabled button, recovers on agent switch
  const missingAgent = fixture(t, {
    bound: true,
    assistant: {
      id: 'personal', enabled: true, defaultAgentId: 'down-agent', defaultPermissionMode: 'full-access',
      autoReviewEnabled: false, createdAt: 1, updatedAt: 1
    },
    agents: [codex(), unavailableAgent()]
  })
  await missingAgent.inbound('/new')
  const degradedCard = missingAgent.sent[0]
  assert.equal(named(degradedCard.content, 'agentId').initial_option, undefined)
  assert.equal(named(degradedCard.content, 'model'), undefined)
  assert.equal(button(degradedCard.content, 'confirmNew').disabled, true)
  const recovered = await missingAgent.action(degradedCard, 'selectAgent', 'codex')
  assert.equal(named(recovered.card.data, 'agentId').initial_option, 'codex')
  assert.equal(button(recovered.card.data, 'confirmNew').disabled, false)

  // Default model unavailable -> no invalid initial_option on model, recovers on model select
  const missingModel = fixture(t, {
    bound: true,
    assistant: {
      id: 'personal', enabled: true, defaultAgentId: 'codex', defaultModel: 'removed-model',
      defaultPermissionMode: 'full-access', autoReviewEnabled: false, createdAt: 1, updatedAt: 1
    },
    agents: [codex()]
  })
  await missingModel.inbound('/new')
  const modelCard = missingModel.sent[0]
  assert.equal(named(modelCard.content, 'agentId').initial_option, 'codex')
  assert.equal(named(modelCard.content, 'model').initial_option, undefined)
  assert.equal(button(modelCard.content, 'confirmNew').disabled, true)
  const modelRecovered = await missingModel.action(modelCard, 'selectModel', 'm2')
  assert.equal(named(modelRecovered.card.data, 'model').initial_option, 'm2')
  assert.equal(button(modelRecovered.card.data, 'confirmNew').disabled, false)
})

test('concurrency, serialization, failure retry with fresh requestId, patch fallback, and stale/cross-chat/rebound/disconnected guards', async t => {
  const f = fixture(t, { bound: true })
  let releaseCommand
  const gate = new Promise(resolve => { releaseCommand = resolve })
  const origCmd = f.bridge.deps.assistantCommand
  const seenRequests = []
  let failOnce = false
  f.bridge.deps.assistantCommand = async (id, cmd, requestId, selection) => {
    seenRequests.push(requestId)
    await gate
    if (failOnce) { failOnce = false; throw new Error('temporary backend failure') }
    return origCmd(id, cmd, requestId, selection)
  }

  await f.inbound('/new')
  const card = f.sent[0]
  await f.action(card, 'selectAgent', 'kimi')
  await f.action(card, 'selectDepth', 'on')

  // In-flight locks duplicate actions and serializes incoming chat messages behind creation
  const confirmAck = await f.action(card, 'confirmNew')
  assert.match(confirmAck.toast.content, /正在创建新对话/)
  assert.match((await f.action(card, 'confirmNew')).toast.content, /请稍候/)
  assert.match((await f.action(card, 'selectAgent', 'codex')).toast.content, /请稍候/)
  assert.match((await f.action(card, 'cancelNew')).toast.content, /请稍候/)

  const followUp = f.inbound('新会话第一句')
  await new Promise(setImmediate)
  assert.equal(f.forwarded.length, 0, 'incoming user message waits for in-flight /new creation')
  releaseCommand()
  await followUp
  await tick()
  assert.equal(f.forwarded.length, 1)
  assert.equal(f.forwarded[0].sessionId, 's2')
  assert.equal(seenRequests.length, 1)

  // Non-serialized bridge (bound assistant thread without createAssistantSession) rejects replacing an in-flight card with a second /new
  const nonSerial = fixture(t, { bound: true, group: true, assistantSessionCreator: false })
  let releaseNonSerial
  const nonSerialGate = new Promise(resolve => { releaseNonSerial = resolve })
  const baseNonSerialCmd = nonSerial.bridge.deps.assistantCommand
  nonSerial.bridge.deps.assistantCommand = async (id, cmd, requestId, selection) => {
    await nonSerialGate
    return baseNonSerialCmd(id, cmd, requestId, selection)
  }
  await nonSerial.inbound('/new')
  const nsCard = nonSerial.sent[0]
  await nonSerial.action(nsCard, 'confirmNew')
  await nonSerial.inbound('/new')
  assert.equal(nonSerial.sent.length, 2)
  assert.match(JSON.stringify(nonSerial.sent[1].content), /请稍候/)
  releaseNonSerial()
  await tick()
  assert.equal(nonSerial.commands.length, 1)

  // Failure preserves selection and allows retry with a fresh requestId
  const retryFix = fixture(t, { bound: true })
  const retryIds = []
  let shouldFail = true
  const baseCmd = retryFix.bridge.deps.assistantCommand
  retryFix.bridge.deps.assistantCommand = async (id, cmd, requestId, selection) => {
    retryIds.push(requestId)
    if (shouldFail) { shouldFail = false; throw new Error('assistant_busy_once') }
    return baseCmd(id, cmd, requestId, selection)
  }
  await retryFix.inbound('/new')
  const retryCard = retryFix.sent[0]
  await retryFix.action(retryCard, 'selectAgent', 'kimi')
  await retryFix.action(retryCard, 'selectDepth', 'on')
  await retryFix.action(retryCard, 'confirmNew')
  await tick()
  assert.match(JSON.stringify(retryFix.sent.at(-1).content), /assistant_busy_once/)
  assert.equal(retryFix.sessions.get('s1').assistantEndReason, undefined)
  await retryFix.action(retryCard, 'confirmNew')
  await tick()
  assert.equal(retryIds.length, 2)
  assert.notEqual(retryIds[0], retryIds[1], 'retry uses a new requestId so command cache does not replay the failure')
  assert.deepEqual(retryFix.commands[0].selection, { agentId: 'kimi', model: 'kimi-k2', thinking: 'on' })
  assert.equal(JSON.parse(retryFix.patches.at(-1).data.content).header.title.content, '✅ 已开启新对话')

  // Patch failure after creation sends text notice and returns resolved card on repeat click without recreating
  const patchFail = fixture(t, { bound: true })
  patchFail.bridge.client.im.v1.message.patch = async () => ({ code: 999, msg: 'patch unavailable' })
  await patchFail.inbound('/new')
  const pfCard = patchFail.sent[0]
  await patchFail.action(pfCard, 'confirmNew')
  await tick()
  assert.equal(patchFail.commands.length, 1)
  assert.match(JSON.stringify(patchFail.sent.at(-1).content), /原配置卡片更新失败/)
  const repeat = await patchFail.action(pfCard, 'confirmNew')
  assert.equal(patchFail.commands.length, 1, 'resolved card never creates twice even if patch failed')
  assert.equal(repeat.toast.type, 'info')
  assert.equal(repeat.card.data.header.title.content, '✅ 已开启新对话')

  // Stale guards: wrong chat, wrong message, superseded by newer /new, App switch, /clear switch, disconnected
  const guards = fixture(t, { bound: true })
  await guards.inbound('/new')
  const c1 = guards.sent[0]
  assert.equal((await guards.action(c1, 'confirmNew', undefined, { context: { open_message_id: c1.id, open_chat_id: 'other' } })).toast.type, 'error')
  assert.equal((await guards.action(c1, 'confirmNew', undefined, { context: { open_message_id: 'other', open_chat_id: 'chat' } })).toast.type, 'error')
  await guards.inbound('/new')
  const c2 = guards.sent[1]
  assert.equal((await guards.action(c1, 'confirmNew')).toast.type, 'error', 'newer /new invalidates old card')

  // App-side rebind invalidates active card
  const appSwitched = { id: 's-app', status: 'idle', config: structuredClone(guards.sessions.get('s1').config) }
  guards.sessions.get('s1').assistantEndReason = 'new'
  guards.sessions.set('s-app', appSwitched)
  guards.bridge.rebindAssistantSession('s1', appSwitched)
  assert.equal((await guards.action(c2, 'confirmNew')).toast.type, 'error', 'App /new invalidates Feishu card')

  // /clear invalidates card
  await guards.inbound('/new')
  const c3 = guards.sent.at(-1)
  await guards.inbound('/clear')
  assert.equal((await guards.action(c3, 'confirmNew')).toast.type, 'error', '/clear invalidates active /new card')

  // Disconnected bridge invalidates card
  await guards.inbound('/new')
  const c4 = guards.sent.at(-1)
  await guards.bridge.stopNow(true)
  assert.equal((await guards.action(c4, 'confirmNew')).toast.type, 'error')
  assert.equal(guards.commands.filter(c => c.command === 'new').length, 0)
})
