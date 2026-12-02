import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { normalizeCardAction } from '@larksuiteoapi/node-sdk'

const directory = await mkdtemp(join(tmpdir(), 'uniagent-model-card-'))
globalThis.__feishuModelNormalize = normalizeCardAction
after(async () => {
  delete globalThis.__feishuModelNormalize
  await rm(directory, { recursive: true, force: true })
})
await build({
  entryPoints: ['src/main/feishuBridge.ts'], bundle: true, platform: 'node', format: 'esm',
  outfile: join(directory, 'bridge.mjs'),
  plugins: [{ name: 'transport', setup(builder) {
    builder.onResolve({ filter: /^(electron|@larksuiteoapi\/node-sdk)$/ }, args => ({ path: args.path, namespace: 'stub' }))
    builder.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({ contents: args.path === 'electron'
      ? 'export const powerMonitor={on(){},off(){}}; export const systemPreferences={subscribeWorkspaceNotification(){},unsubscribeWorkspaceNotification(){}}'
      : 'export class Client {}; export class WSClient {}; export class EventDispatcher {}; export const defaultHttpInstance={}; export const normalizeCardAction=globalThis.__feishuModelNormalize;' }))
  } }]
})
const { FeishuBridge } = await import(pathToFileURL(join(directory, 'bridge.mjs')).href)
const codex = () => ({
  id: 'codex', name: 'Codex', adapter: 'codex', defaultModel: 'm1',
  capabilities: { modelSelect: true, reasoningEffort: true },
  models: [
    { id: 'm1', label: 'Model 1', efforts: ['low', 'high'], defaultEffort: 'high' },
    { id: 'm2', label: 'Model 2', efforts: ['low', 'medium'], defaultEffort: 'medium', modelSource: { kind: 'native' } },
    { id: 'plain', label: 'Plain model', efforts: [] }
  ]
})
function fixture(t, { assistant = false, group = false, agent = codex(), config = {} } = {}) {
  const session = { id: 's1', status: 'idle', config: { agentId: agent.id, model: agent.models[0].id,
    effort: 'high', permissionMode: 'ask', workdir: '/project', ...(assistant ? { assistantSnapshot: { name: 'Assistant' } } : {}), ...config } }
  const sessions = new Map([[session.id, session]])
  const link = { sessionId: session.id, chatId: 'chat', rootMessageId: 'root', threadId: 'thread',
    replyInThread: !assistant || group, botAppId: 'app', lastPushedSeq: 0 }
  const links = new Map([[session.id, link]])
  const sent = [], patches = [], updates = [], snapshots = [], errors = []
  const settings = { enabled: true, appId: 'app' }
  const orchestrator = {
    getSessionById: id => sessions.get(id),
    forceSend() { assert.fail('/model must not reach an Agent') },
    respondToRequest() { assert.fail('/model must not answer pending questions') },
    async updateSessionConfig(id, patch) {
      updates.push(patch)
      Object.assign(sessions.get(id).config, patch)
      return sessions.get(id)
    }
  }
  const store = {
    bySession: id => links.get(id), all: () => [...links.values()],
    topic: (id, root) => links.get(id)?.rootMessageId === root ? links.get(id) : undefined,
    byThread: id => [...links.values()].find(link => link.threadId === id),
    byRootMessage: id => [...links.values()].find(link => link.rootMessageId === id),
    patch(id, value) { Object.assign(links.get(id), value); return links.get(id) }
  }
  const bridge = new FeishuBridge({ orchestrator, threadStore: store, getAgents: () => [agent], getSettings: () => settings,
    onStatus() {}, onSessionUpdated: session => snapshots.push(session), onError: error => errors.push(error),
    ...(assistant ? { createAssistantSession() { assert.fail('/model must not create an assistant session') }, acceptsSession: s => !!s.config.assistantSnapshot } : {}) })
  bridge.clientAppId = 'app'
  const send = async (request, method) => {
    const id = 'msg-' + (sent.length + 1)
    sent.push({ id, method, request, content: JSON.parse(request.data.content) })
    return { code: 0, data: { message_id: id, thread_id: 'thread' } }
  }
  bridge.client = { im: { v1: { message: {
    reply: request => send(request, 'reply'), create: request => send(request, 'create'),
    patch: async request => { patches.push(JSON.parse(request.data.content)); return {} }
  } } } }
  t.after(() => bridge.dispose())
  const inbound = (overrides = {}) => bridge.onInboundMessage({ sender: { sender_type: 'user' }, message: {
    message_id: 'user', chat_id: 'chat', chat_type: group ? 'group' : 'p2p', message_type: 'text',
    content: JSON.stringify({ text: group ? '@_user_1 /model' : ' /model ' }),
    thread_id: 'thread', ...(group ? { mentions: [{ key: '@_user_1' }] } : {}), ...overrides
  } })
  const action = (card, act, option, overrides = {}) => {
    const values = []
    const walk = node => { if (!node || typeof node !== 'object') return; if (node.value?.act === act) values.push(node.value); Object.values(node).forEach(walk) }
    walk(card.content || card)
    assert.equal(values.length, 1, 'card supplies one action for ' + act)
    return bridge.onCardAction({ context: { open_message_id: card.id || sent.at(-1).id, open_chat_id: 'chat' },
      operator: { open_id: 'user' }, action: { value: values[0], option }, ...overrides })
  }
  return { session, sessions, links, link, store, agent, bridge, sent, patches, updates, snapshots, errors, settings, orchestrator, inbound, action }
}
const tick = () => new Promise(setImmediate)
const named = (card, name) => card.body.elements.find(element => element.name === name)

const antigravity = () => ({
  ...codex(), id: 'antigravity', name: 'Antigravity', adapter: 'antigravity',
  models: [codex().models[0], { id: 'm2', label: 'Native Model 2', efforts: [] }]
})
function antigravityContract({ currentModelId = 'm2', efforts = ['low', 'high'], defaultEffort = 'high' } = {}) {
  return {
    models: [currentModelId === 'm1' ? codex().models[0] : { id: 'm1', label: 'Model 1', efforts: [] },
      { id: 'm2', label: 'Native Model 2', efforts: currentModelId === 'm2' ? efforts : [],
        ...(currentModelId === 'm2' ? { defaultEffort } : {}) }],
    currentModelId, permissionModes: [{ id: 'ask', label: 'Ask' }], currentPermissionMode: 'ask',
    imageAttachments: false, fileAttachments: false, sessionList: false, sessionLoad: false,
    sessionResume: false, sessionFork: false, commands: []
  }
}
function nativeDefaultSave(f) {
  f.orchestrator.updateSessionConfig = async (_id, patch) => {
    f.updates.push(patch)
    Object.assign(f.session.config, patch, { effort: 'high' })
    f.session.agentContract = antigravityContract()
    return f.session
  }
}

for (const assistant of [false, true]) for (const group of [false, true]) {
  test(`/model routes ${assistant ? 'assistant' : 'ordinary'} ${group ? 'group topic' : 'private chat'} without answering questions`, async t => {
    const f = fixture(t, { assistant, group })
    f.bridge.pending.set('s1/question', { sessionId: 's1', fields: [{}, {}] })
    await f.inbound()
    const card = f.sent[0]
    assert.equal(card.method, assistant && !group ? 'create' : 'reply')
    assert.equal(card.content.header.title.content, '⚙️ 模型与思考深度')
    assert.equal(named(card.content, 'model').initial_option, 'm1')
    assert.equal(named(card.content, 'depth').initial_option, 'high')
    assert.ok(!JSON.stringify(card.content).includes('当前对话：'), 'approved design omits the conversation row')
    assert.equal(f.updates.length, 0)
    const changed = await f.action(card, 'selectModel', 'm2')
    assert.deepEqual(named(changed.card.data, 'depth').options.map(option => option.value), ['low', 'medium'])
    assert.equal(named(changed.card.data, 'depth').initial_option, 'medium')
    await f.action(card, 'selectDepth', 'low')
    assert.equal(f.session.config.model, 'm1', 'selection is not saved until Apply')
    assert.equal((await f.action(card, 'applyModel')).toast.type, 'info')
    await tick()
    assert.equal(f.session.config.model, 'm2')
    assert.equal(f.session.config.effort, 'low')
    assert.deepEqual(f.session.config.modelSource, { kind: 'native' })
    assert.equal(f.session.config.permissionMode, 'ask')
    assert.equal(f.session.config.workdir, '/project')
    assert.equal(!!f.session.config.assistantSnapshot, assistant)
    assert.equal(f.snapshots.length, 1, 'App receives the saved session')
    assert.match(JSON.stringify(f.patches[0]), /Model 2 · 低/)
    await f.action(card, 'applyModel')
    assert.equal(f.updates.length, 1, 'duplicate Apply is idempotent')
  })
}

test('capability linkage removes unsupported depth and preserves negotiated Kimi / ZCode options', async t => {
  const f = fixture(t)
  await f.inbound()
  const card = f.sent[0]
  const changed = await f.action(card, 'selectModel', 'plain')
  assert.equal(named(changed.card.data, 'depth'), undefined)
  assert.match(JSON.stringify(changed.card.data), /此模型不支持设置思考深度/)
  await f.action(card, 'applyModel'); await tick()
  assert.equal(f.session.config.effort, undefined)
  for (const adapter of ['kimi', 'zcode']) {
    const agent = { ...codex(), id: adapter, adapter, capabilities: { modelSelect: false, reasoningEffort: false } }
    if (adapter === 'kimi') agent.capabilities.modelSelect = true
    const g = fixture(t, { agent, config: { model: 'negotiated', effort: undefined, kimiThinking: 'off',
      zcodeModelSelection: { providerId: 'native-provider', modelId: 'native-id', options: { reasoningLevel: 'off' } } } })
    g.session.agentContract = { models: [{ id: 'negotiated', label: 'Negotiated', efforts: [], thinkingOptions: ['off', 'on'],
      defaultThinking: 'off', zcodeSelection: { providerId: 'native-provider', modelId: 'native-id', options: { reasoningLevel: 'off' } } }], currentModelId: 'negotiated' }
    await g.inbound()
    assert.deepEqual(named(g.sent[0].content, 'depth').options.map(option => option.value), ['off', 'on'])
    await g.action(g.sent[0], 'selectDepth', 'on')
    await g.action(g.sent[0], 'applyModel'); await tick()
    assert.equal(g.session.config.effort, undefined)
    if (adapter === 'kimi') assert.equal(g.session.config.kimiThinking, 'on')
    else assert.deepEqual(g.session.config.zcodeModelSelection, { providerId: 'native-provider', modelId: 'native-id', options: { reasoningLevel: 'on' } })
  }
})

test('busy sessions retain selection; asynchronous apply ACKs before completion and rejects concurrent actions', async t => {
  const f = fixture(t)
  f.session.status = 'running'
  await f.inbound()
  const card = f.sent[0]
  await f.action(card, 'selectModel', 'm2')
  for (const status of ['running', 'queued', 'awaiting-approval', 'cancelling']) {
    f.session.status = status
    assert.match((await f.action(card, 'applyModel')).toast.content, /等待本轮结束/)
  }
  assert.equal(f.updates.length, 0)
  f.session.status = 'idle'
  let finish
  f.orchestrator.updateSessionConfig = async (_id, patch) => {
    f.updates.push(patch)
    await new Promise(resolve => { finish = resolve })
    Object.assign(f.session.config, patch)
    return f.session
  }
  assert.match((await f.action(card, 'applyModel')).toast.content, /正在保存/)
  assert.equal(f.session.config.model, 'm1')
  assert.match((await f.action(card, 'applyModel')).toast.content, /正在保存/)
  assert.match((await f.action(card, 'selectModel', 'plain')).toast.content, /正在保存/)
  assert.match((await f.action(card, 'cancelModel')).toast.content, /正在保存/)
  await f.inbound()
  assert.equal(f.bridge.modelCards.get('s1').messageId, card.id, 'a second /model cannot replace an in-flight save')
  assert.equal(f.updates.length, 1)
  finish(); await tick()
  assert.equal(f.session.config.model, 'm2')
  assert.equal(f.session.config.effort, 'medium')
})

test('cancel, invalid options, missing capabilities, attachments and unbound commands never change configuration', async t => {
  const f = fixture(t)
  await f.inbound()
  const card = f.sent[0]
  assert.equal((await f.action(card, 'selectModel', 'missing')).toast.type, 'error')
  assert.equal((await f.action(card, 'selectDepth', 'ultra')).toast.type, 'error')
  await f.action(card, 'cancelModel')
  await f.action(card, 'applyModel')
  assert.equal(f.updates.length, 0)
  for (const assistant of [true, false]) {
    const g = fixture(t, { assistant })
    g.links.clear()
    await g.inbound({ root_id: 'missing-root' })
    assert.match(JSON.stringify(g.sent[0].content), /先建立对话/)
    assert.equal(g.bridge.modelCards.size, 0)
  }
  const unavailable = fixture(t)
  unavailable.agent.capabilities.modelSelect = false
  await unavailable.inbound()
  assert.match(JSON.stringify(unavailable.sent[0].content), /暂无可选模型/)
  const images = fixture(t)
  await images.inbound({ message_type: 'post', content: JSON.stringify({ content: [[{ tag: 'text', text: '/model' }, { tag: 'img', image_key: 'image' }]] }) })
  assert.match(JSON.stringify(images.sent[0].content), /不支持附件/)
  assert.equal(images.bridge.modelCards.size, 0)
})

test('stale, cross-chat, rebound, forbidden and disconnected cards cannot save', async t => {
  const f = fixture(t)
  await f.inbound()
  const card = f.sent[0]
  assert.equal((await f.action(card, 'applyModel', undefined, { context: { open_message_id: card.id, open_chat_id: 'other' } })).toast.type, 'error')
  assert.equal((await f.action(card, 'applyModel', undefined, { context: { open_message_id: 'other', open_chat_id: 'chat' } })).toast.type, 'error')
  for (const prop of ['archived', 'readOnly']) {
    f.session[prop] = true
    assert.equal((await f.action(card, 'applyModel')).toast.type, 'error')
    f.session[prop] = false
  }
  f.session.config.roleSnapshot = { id: 'role' }
  assert.match((await f.action(card, 'applyModel')).toast.content, /角色/)
  delete f.session.config.roleSnapshot
  await f.inbound()
  assert.equal((await f.action(card, 'applyModel')).toast.type, 'error', 'new card supersedes old selection')
  const latest = f.sent.at(-1)
  f.link.rootMessageId = 'new-root'
  assert.equal((await f.action(latest, 'applyModel')).toast.type, 'error')
  f.link.rootMessageId = 'root'
  await f.bridge.stopNow(true)
  assert.equal((await f.action(latest, 'applyModel')).toast.type, 'error')
  assert.equal(f.updates.length, 0)
  const assistant = fixture(t, { assistant: true })
  await assistant.inbound()
  assistant.links.delete('s1')
  assert.equal((await assistant.action(assistant.sent[0], 'applyModel')).toast.type, 'error', '/new invalidates the old session card')
  assert.equal(assistant.updates.length, 0)
})

test('failed or ignored updates report failure and allow retry; patch failure does not repeat a successful save', async t => {
  const f = fixture(t)
  await f.inbound()
  const card = f.sent[0]
  await f.action(card, 'selectModel', 'm2')
  const save = f.orchestrator.updateSessionConfig
  f.orchestrator.updateSessionConfig = async () => { throw new Error('provider rejected') }
  await f.action(card, 'applyModel'); await tick()
  assert.match(JSON.stringify(f.sent.at(-1).content), /provider rejected/)
  assert.equal(f.session.config.model, 'm1')
  assert.equal(f.patches.length, 0)
  f.orchestrator.updateSessionConfig = async () => f.session
  await f.action(card, 'applyModel'); await tick()
  assert.match(JSON.stringify(f.sent.at(-1).content), /未生效/)
  assert.equal(f.patches.length, 0)
  f.orchestrator.updateSessionConfig = save
  f.bridge.client.im.v1.message.patch = async () => ({ code: 999, msg: 'unavailable' })
  await f.action(card, 'applyModel'); await tick()
  assert.equal(f.session.config.model, 'm2')
  assert.match(JSON.stringify(f.sent.at(-1).content), /已保存/)
  const retry = await f.action(card, 'applyModel')
  assert.match(JSON.stringify(retry.card.data), /Model 2 · 中/)
  assert.equal(f.updates.length, 1)
})

for (const knownBeforeApply of [false, true]) {
  test(`Antigravity unspecified depth accepts confirmed native default when capabilities arrive ${knownBeforeApply ? 'before Apply' : 'during save'}`, async t => {
    const f = fixture(t, { agent: antigravity() })
    await f.inbound()
    const card = f.sent[0]
    const selected = await f.action(card, 'selectModel', 'm2')
    assert.ok(selected.card, 'non-current model with unknown efforts can be selected')
    assert.deepEqual(f.bridge.modelCards.get('s1').selection, { model: 'm2', depth: undefined })
    assert.equal(f.updates.length, 0, 'selection alone does not save')
    if (knownBeforeApply) {
      f.session.agentContract = antigravityContract()
      f.session.config.model = 'm2'
    }
    const reply = f.bridge.client.im.v1.message.reply
    f.bridge.client.im.v1.message.reply = request => {
      assert.equal(f.patches.length, 1, 'original success card is patched before offering the editable card')
      return reply(request)
    }
    f.orchestrator.updateSessionConfig = async (_id, patch) => {
      f.updates.push(patch)
      Object.assign(f.session.config, patch, { effort: 'high' })
      f.session.agentContract = antigravityContract()
      return f.session
    }
    const applied = await f.action(card, 'applyModel')
    await tick()
    assert.equal(applied.toast.type, 'info', 'newly known efforts must not reject unspecified intent at Apply')
    assert.equal(f.updates.length, 1)
    assert.ok(Object.hasOwn(f.updates[0], 'effort'), 'patch explicitly clears the old model effort')
    assert.equal(f.updates[0].effort, undefined, 'unspecified intent reaches the orchestrator unchanged')
    assert.equal(f.updates[0].model, 'm2')
    assert.equal(f.session.config.model, 'm2')
    assert.equal(f.session.config.effort, 'high', 'native runner owns default resolution')
    assert.equal(f.snapshots.length, 1)
    assert.equal(f.snapshots[0], f.session, 'App receives the actual returned session')
    assert.ok(!JSON.stringify(f.sent.slice(1)).includes('模型配置保存失败'), 'confirmed default must not emit a false save failure notice')
    assert.equal(f.sent.length, 2, 'unknown-to-known save offers exactly one fresh card')
    const fresh = f.sent[1]
    assert.equal(named(fresh.content, 'model').initial_option, 'm2')
    assert.equal(named(fresh.content, 'depth').initial_option, 'high')
    assert.deepEqual(named(fresh.content, 'depth').options.map(option => option.value), ['low', 'high'])
    assert.equal(f.patches.length, 1, 'successful save resolves the original card')
    assert.match(JSON.stringify(f.patches[0]), /Native Model 2 · 高/, 'summary reports the actual native default')
    assert.match(JSON.stringify(f.patches[0]), /模型配置已更新/)
    assert.match(JSON.stringify(f.patches[0]), /如未出现思考深度选项，请重新发送 \/model。/)
    assert.equal(f.errors.length, 0)
    await f.action(card, 'applyModel'); await tick()
    assert.equal(f.updates.length, 1, 'confirmed default save is idempotent')
    assert.equal(f.sent.length, 2, 'old callback cannot refresh or resave')
    await f.action(fresh, 'selectDepth', 'low')
    assert.equal(f.session.config.effort, 'high', 'fresh selection alone does not mutate config')
    f.orchestrator.updateSessionConfig = async (_id, patch) => {
      f.updates.push(patch)
      Object.assign(f.session.config, patch)
      return f.session
    }
    await f.action(fresh, 'applyModel'); await tick()
    assert.equal(f.updates.length, 2)
    assert.equal(f.session.config.effort, 'low')
    assert.match(JSON.stringify(f.patches[1]), /Native Model 2 · 低/)
    assert.ok(!JSON.stringify(f.patches[1]).includes('如未出现思考深度选项'))
    assert.equal(f.sent.length, 2, 'known-to-known explicit save does not refresh again')
  })
}

for (const scenario of [
  { name: 'ignored model', model: 'm1' },
  { name: 'explicit low returned as high', explicit: 'low' },
  { name: 'returned effort absent from current model options', contract: { efforts: ['low'] } },
  { name: 'current model default mismatch', contract: { defaultEffort: 'low' } },
  { name: 'contract confirms a different current model', contract: { currentModelId: 'm1' } },
  { name: 'missing session contract', missingContract: true },
  { name: 'absent current model contract', missingModel: true },
  { name: 'missing current model confirmation', missingCurrentModel: true }
]) {
  test(`Antigravity native default negative control: ${scenario.name}`, async t => {
    const f = fixture(t, { agent: antigravity() })
    if (scenario.explicit) {
      f.session.agentContract = antigravityContract()
      f.session.config.model = 'm2'
    }
    await f.inbound()
    const card = f.sent[0]
    const selected = await f.action(card, 'selectModel', 'm2')
    if (scenario.explicit) await f.action(selected.card.data, 'selectDepth', scenario.explicit)
    f.orchestrator.updateSessionConfig = async (_id, patch) => {
      f.updates.push(patch)
      Object.assign(f.session.config, patch, { model: scenario.model || 'm2', effort: 'high' })
      if (!scenario.missingContract) {
        f.session.agentContract = antigravityContract(scenario.contract)
        if (scenario.missingModel) f.session.agentContract.models = [codex().models[0]]
        if (scenario.missingCurrentModel) delete f.session.agentContract.currentModelId
      }
      return f.session
    }
    assert.equal((await f.action(card, 'applyModel')).toast.type, 'info')
    await tick()
    assert.equal(f.updates.length, 1, 'negative control reaches saved-result verification')
    assert.ok(Object.hasOwn(f.updates[0], 'effort'))
    assert.equal(f.updates[0].effort, scenario.explicit)
    assert.match(JSON.stringify(f.sent.at(-1).content), /模型配置保存失败：所选配置未生效/)
    assert.equal(f.patches.length, 0, 'unconfirmed or non-exact result must not resolve as success')
    assert.equal(f.bridge.modelCards.get('s1').resolved, undefined)
    assert.equal(f.bridge.modelCards.get('s1').submitting, false, 'failed verification releases the save lock')
  })
}

test('Antigravity explicit depth remains strict when negotiated options change before Apply', async t => {
  const f = fixture(t, { agent: antigravity() })
  f.session.agentContract = antigravityContract()
  f.session.config.model = 'm2'
  await f.inbound()
  const card = f.sent[0]
  const selected = await f.action(card, 'selectModel', 'm2')
  assert.equal((await f.action(selected.card.data, 'selectDepth', 'low')).toast.type, 'info')
  f.session.agentContract = antigravityContract({ efforts: ['high'] })
  assert.equal((await f.action(card, 'applyModel')).toast.type, 'error', 'removed explicit depth cannot fall back to default')
  assert.equal(f.bridge.modelCards.get('s1').selection.depth, 'low', 'invalid explicit intent is not erased')
  assert.equal(f.updates.length, 0)
  assert.equal(f.session.config.model, 'm2')
  assert.equal(f.patches.length, 0)
})

for (const option of [undefined, null, 42, {}, ['low'], '']) {
  test(`Antigravity malformed selectDepth ${JSON.stringify(option)} cannot become unspecified intent`, async t => {
    const f = fixture(t, { agent: antigravity() })
    await f.inbound()
    const card = f.sent[0]
    await f.action(card, 'selectModel', 'm2')
    const before = { ...f.bridge.modelCards.get('s1').selection }
    assert.equal((await f.action(card, 'selectDepth', option)).toast.type, 'error', 'invalid callback payload must be rejected, not accepted as default intent')
    assert.deepEqual(f.bridge.modelCards.get('s1').selection, before)
    assert.equal(f.updates.length, 0)
    assert.equal(f.patches.length, 0)
    assert.equal(f.session.config.model, 'm1')
  })
}

test('Antigravity unknown-depth copy is scoped to non-current models without changing layout', async t => {
  const f = fixture(t, { agent: antigravity() })
  f.session.agentContract = antigravityContract({ currentModelId: 'm1', efforts: [] })
  await f.inbound()
  const original = f.sent[0].content
  const changed = (await f.action(f.sent[0], 'selectModel', 'm2')).card.data
  assert.equal(changed.body.elements[4].content, '切换后可获取思考深度选项。应用后先使用原生默认值。')
  assert.deepEqual(changed.header, original.header)
  assert.deepEqual(changed.body.elements.at(-1), original.body.elements.at(-1), 'buttons and callbacks retain the same scope')
  assert.equal(changed.body.elements[5].content, original.body.elements[5].content)
  assert.equal(named(changed, 'depth'), undefined)
  assert.equal(f.updates.length, 0)
  f.session.config.model = 'm2'
  f.session.config.effort = undefined
  f.session.agentContract = antigravityContract({ efforts: [], defaultEffort: undefined })
  await f.inbound()
  assert.equal(f.sent[1].content.body.elements[4].content, '此模型不支持设置思考深度。')
  await f.action(f.sent[1], 'applyModel'); await tick()
  assert.equal(f.updates.length, 1)
  assert.equal(f.session.config.effort, undefined)
  assert.equal(f.patches.length, 1)
  assert.equal(f.sent.length, 2, 'confirmed unsupported model does not create a fresh card')
})

test('Antigravity already-known current default saves without unnecessary editable cards', async t => {
  const f = fixture(t, { agent: antigravity(), config: { model: 'm2' } })
  f.session.agentContract = antigravityContract()
  await f.inbound()
  nativeDefaultSave(f)
  await f.action(f.sent[0], 'applyModel'); await tick()
  assert.equal(f.updates.length, 1)
  assert.equal(f.patches.length, 1)
  assert.equal(f.sent.length, 1)
  assert.match(JSON.stringify(f.patches[0]), /Native Model 2 · 高/)
  assert.ok(!JSON.stringify(f.patches[0]).includes('如未出现思考深度选项'))
})

for (const phase of ['save', 'patch', 'delivery']) for (const change of ['disconnect', 'rebind', 'forbidden']) {
  test(`Antigravity ${change} during awaited ${phase} cannot publish or resave into changed scope`, async t => {
    const f = fixture(t, { agent: antigravity() })
    await f.inbound()
    const card = f.sent[0]
    await f.action(card, 'selectModel', 'm2')
    const originalState = f.bridge.modelCards.get('s1')
    nativeDefaultSave(f)
    const save = f.orchestrator.updateSessionConfig
    const transport = f.bridge.client.im.v1.message
    const patch = transport.patch, reply = transport.reply
    let release
    const pause = () => new Promise(resolve => { release = resolve })
    if (phase === 'save') f.orchestrator.updateSessionConfig = async (...args) => { await pause(); return save(...args) }
    if (phase === 'patch') transport.patch = async request => { await pause(); return patch(request) }
    if (phase === 'delivery') transport.reply = async request => { await pause(); return reply(request) }
    assert.equal((await f.action(card, 'applyModel')).toast.type, 'info', 'callback ACK precedes awaited work')
    await tick()
    assert.equal(typeof release, 'function', 'test pauses the real asynchronous boundary')
    if (change === 'disconnect') await f.bridge.stopNow(true)
    if (change === 'rebind') {
      f.link.chatId = 'other-chat'
      f.link.rootMessageId = 'other-root'
      f.link.threadId = 'other-thread'
    }
    if (change === 'forbidden') f.session.readOnly = true
    release(); await tick()
    assert.equal(f.session.config.model, 'm2')
    assert.equal(f.session.config.effort, 'high')
    assert.match(JSON.stringify(originalState.resolved), /Native Model 2 · 高/, 'save result is verified even when publication is forbidden')
    assert.equal(f.updates.length, 1)
    assert.equal(f.patches.length, phase === 'save' ? 0 : 1)
    assert.equal(f.sent.length, phase === 'delivery' ? 2 : 1, 'no outbound operation after the awaited scope change')
    assert.ok(f.sent.every(message => message.request.path?.message_id === 'root'))
    assert.ok(!JSON.stringify(f.sent).includes('模型配置保存失败'))
    assert.equal((await f.action(card, 'applyModel')).toast.type, 'error')
    assert.equal(f.updates.length, 1)
    if (phase === 'delivery') assert.equal(f.bridge.modelCards.size, 0, 'late delivered editable card is not retained as active')
  })
}

for (const failure of ['patch', 'delivery']) {
  test(`Antigravity fresh-card ${failure} failure retains resolved save and never retries native RPC`, async t => {
    const f = fixture(t, { agent: antigravity() })
    await f.inbound()
    const card = f.sent[0]
    await f.action(card, 'selectModel', 'm2')
    const originalState = f.bridge.modelCards.get('s1')
    nativeDefaultSave(f)
    let attempts = 0
    if (failure === 'patch') f.bridge.client.im.v1.message.patch = async () => { attempts++; throw new Error('patch unavailable') }
    else f.bridge.client.im.v1.message.reply = async () => { attempts++; throw new Error('delivery unavailable') }
    await f.action(card, 'applyModel'); await tick()
    assert.equal(attempts, 1, 'failed outbound operation is not retried')
    assert.equal(f.updates.length, 1)
    assert.equal(f.session.config.effort, 'high')
    assert.equal(f.bridge.modelCards.get('s1'), originalState)
    assert.match(JSON.stringify(originalState.resolved), /Native Model 2 · 高/)
    assert.ok(!JSON.stringify(f.sent).includes('模型配置保存失败'))
    assert.equal(f.errors.length, 1, 'delivery failure remains an observable transport error')
    const repeated = await f.action(card, 'applyModel')
    assert.match(JSON.stringify(repeated.card.data), /模型配置已更新/)
    assert.equal(attempts, 1)
    assert.equal(f.updates.length, 1)
    if (failure === 'patch') assert.match(JSON.stringify(f.sent.at(-1).content), /模型配置已保存：Native Model 2 · 高/)
    else {
      assert.equal(f.patches.length, 1, 'original success patch plus one failed delivery is the entire request budget')
      assert.equal(f.sent.length, 1, 'failed fresh delivery does not send a separate error notice')
      assert.match(JSON.stringify(f.patches[0]), /如未出现思考深度选项，请重新发送 \/model。/, 'visible original success card explains recovery')
      assert.match(JSON.stringify(repeated.card.data), /如未出现思考深度选项，请重新发送 \/model。/)
    }
  })
}

test('Antigravity returned explicit depth must remain advertised even when saved value is exact', async t => {
  const f = fixture(t, { agent: antigravity(), config: { model: 'm2' } })
  f.session.agentContract = antigravityContract()
  await f.inbound()
  const card = f.sent[0]
  await f.action(card, 'selectDepth', 'low')
  f.orchestrator.updateSessionConfig = async (_id, patch) => {
    f.updates.push(patch)
    Object.assign(f.session.config, patch)
    f.session.agentContract = antigravityContract({ efforts: ['high'] })
    return f.session
  }
  await f.action(card, 'applyModel'); await tick()
  assert.equal(f.updates.length, 1)
  assert.equal(f.session.config.effort, 'low')
  assert.match(JSON.stringify(f.sent.at(-1).content), /模型配置保存失败/)
  assert.equal(f.patches.length, 0)
  assert.equal(f.bridge.modelCards.get('s1').resolved, undefined)
})

for (const replacement of [false, true]) for (const assistant of [false, true]) for (const group of [false, true]) {
  for (const agent of [codex(), antigravity()]) {
    test(`${agent.id} first card accepts own thread backfill with ${replacement ? 'replaced' : 'mutated'} store link (${assistant ? 'assistant' : 'ordinary'} ${group ? 'group' : 'private'})`, async t => {
      const f = fixture(t, { agent, assistant, group })
      f.link.threadId = undefined
      let backfills = 0
      const patch = f.store.patch
      f.store.patch = (id, value) => {
        backfills++
        if (!replacement) return patch(id, value)
        const link = { ...f.links.get(id), ...value }
        f.links.set(id, link)
        return link
      }
      await f.bridge.offerModelCard(f.session, f.link)
      const card = f.sent[0]
      assert.equal(f.sent.length, 1)
      assert.equal(card.method, assistant && !group ? 'create' : 'reply')
      assert.equal(backfills, assistant && !group ? 0 : 1)
      assert.equal(f.links.get('s1').threadId, assistant && !group ? undefined : 'thread')
      assert.equal(f.bridge.modelCards.get('s1')?.messageId, card.id, 'authoritative own backfill preserves editable card')
      assert.equal((await f.action(card, 'selectDepth', 'low')).toast.type, 'info')
      assert.equal(f.updates.length, 0)
      assert.equal((await f.action(card, 'applyModel')).toast.type, 'info')
      await tick()
      assert.equal(f.updates.length, 1)
      assert.equal(f.session.config.effort, 'low')
      assert.equal(f.patches.length, 1)
      assert.equal(f.sent.length, 1)
    })
  }
}

for (const change of ['threadId', 'rootMessageId', 'chatId', 'botAppId', 'client', 'generation']) {
  test(`first model card rejects genuine ${change} change while awaiting reply metadata`, async t => {
    const f = fixture(t)
    if (change !== 'threadId') f.link.threadId = undefined
    const transport = f.bridge.client.im.v1.message
    const reply = transport.reply
    let release
    transport.reply = async request => {
      await new Promise(resolve => { release = resolve })
      return reply(request)
    }
    const offered = f.bridge.offerModelCard(f.session, f.link)
    await tick()
    assert.equal(typeof release, 'function')
    if (change === 'client') f.bridge.client = { im: { v1: { message: transport } } }
    else if (change === 'generation') f.bridge.connectionGeneration++
    else f.links.set('s1', { ...f.links.get('s1'), [change]: 'changed-' + change })
    release()
    await offered.catch(() => {})
    assert.equal(f.sent.length, 1)
    assert.equal(f.bridge.modelCards.size, 0)
    if (change === 'threadId') assert.equal(f.links.get('s1').threadId, 'changed-threadId', 'late reply cannot overwrite genuine rebinding')
    else assert.equal(f.links.get('s1').threadId, undefined, 'late reply cannot backfill a changed binding')
    assert.equal((await f.action(f.sent[0], 'applyModel')).toast.type, 'error')
    assert.equal(f.updates.length, 0)
    assert.equal(f.patches.length, 0)
  })
}
