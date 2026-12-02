import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test, { after, afterEach } from 'node:test'
import { build } from 'esbuild'

const directory = await mkdtemp(join(tmpdir(), 'uniagent-feishu-dedup-'))
const output = join(directory, 'build')
const transport = { handler: undefined, clients: [], replies: [] }
const bridges = new Set()
globalThis.__UNIAGENT_FEISHU_DEDUP_TEST__ = transport
afterEach(async () => {
  for (const bridge of bridges) { await bridge.stop(); bridge.dispose() }
  bridges.clear()
})
after(async () => {
  delete globalThis.__UNIAGENT_FEISHU_DEDUP_TEST__
  await rm(directory, { recursive: true, force: true })
})

await build({
  entryPoints: {
    feishuBridge: 'src/main/feishuBridge.ts',
    feishuThreadStore: 'src/main/feishuThreadStore.ts',
    appSettingsStore: 'src/main/appSettingsStore.ts',
    eventSnapshots: 'src/shared/eventSnapshots.ts'
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  outdir: output,
  plugins: [{
    name: 'feishu-bridge-stubs',
    setup(builder) {
      builder.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
      builder.onResolve({ filter: /^@larksuiteoapi\/node-sdk$/ }, () => ({ path: 'lark', namespace: 'stub' }))
      builder.onLoad({ filter: /^electron$/, namespace: 'stub' }, () => ({
        contents: 'export const powerMonitor={on(){},off(){}}; export const systemPreferences={subscribeWorkspaceNotification(){return 1},unsubscribeWorkspaceNotification(){}}'
      }))
      builder.onLoad({ filter: /^lark$/, namespace: 'stub' }, () => ({
        contents: `
          import { writeFile } from 'node:fs/promises';
          const transport = globalThis.__UNIAGENT_FEISHU_DEDUP_TEST__;
          export class EventDispatcher {
            register(handles) { this.handles = handles; return this; }
            async invoke(data) { return this.handles['im.message.receive_v1'](data); }
          }
          export class WSClient {
            constructor(options) { this.options = options; this.closed = false; transport.clients.push(this); }
            async start({ eventDispatcher }) {
              this.dispatcher = eventDispatcher;
              transport.handler = (data) => eventDispatcher.invoke(data);
              transport.cardHandler = (data) => eventDispatcher.handles['card.action.trigger'](data);
              if (!transport.deferReady) this.options.onReady?.();
            }
            close() { this.closed = true; }
          }
          export class Client {
            constructor() {
              this.cardkit = { v1: {
                card: {
                  create: async (request) => {
                    transport.cardCreates = [...(transport.cardCreates || []), request];
                    return { data: { card_id: 'card-' + transport.cardCreates.length } };
                  },
                  settings: async (request) => {
                    transport.cardSettings = [...(transport.cardSettings || []), request];
                    return transport.cardSettingsHook?.(request) ?? {};
                  },
                  update: async (request) => {
                    transport.cardUpdates = [...(transport.cardUpdates || []), request];
                    return transport.cardUpdateHook?.(request) ?? {};
                  }
                },
                cardElement: { content: async (request) => {
                  transport.cardContents = [...(transport.cardContents || []), request];
                  return {};
                } }
              } };
              this.im = { v1: {
                image: { create: async request => {
                  transport.iconUploads = [...(transport.iconUploads || []), request];
                  return { image_key: 'progress-icon-' + transport.iconUploads.length };
                } },
                message: {
                  get: async (request) => transport.rootMessages?.get(request) ?? { data: { items: [] } },
                  update: async (request) => transport.rootMessages?.update(request) ?? { code: 0 },
                  create: async (request) => transport.rootMessages?.create
                    ? transport.rootMessages.create(request) : { data: { message_id: 'bot-created', thread_id: 'thread-1' } },
                  reply: async (request) => {
                    transport.replyAttempts = (transport.replyAttempts || 0) + 1;
                    if (request.data.msg_type === 'interactive') transport.cardReplyAttempts = (transport.cardReplyAttempts || 0) + 1;
                    if (transport.failReplyOnce) { transport.failReplyOnce = false; throw new Error('temporary reply failure'); }
                    if (transport.replyHook) return transport.replyHook(request);
                    transport.replies.push(request); return { data: { message_id: 'bot-reply', thread_id: 'thread-1' } };
                  }
                },
                chat: { list: async ({ params }) => {
                  const page = transport.chatPages?.[params?.page_token || ''] || { items: [], has_more: false };
                  return { data: page };
                } },
                messageResource: { get: async (request) => {
                  transport.downloads = [...(transport.downloads || []), request];
                  return {
                    headers: { 'content-type': request.params.type === 'file' ? 'application/pdf' : 'image/png' },
                    writeFile: (path) => writeFile(path, Buffer.from(request.params.type === 'file' ? '%PDF-fixture' : 'image bytes'))
                  };
                } },
                messageReaction: {
                  create: async () => ({ data: { reaction_id: 'reaction-1' } }),
                  delete: async () => ({})
                }
              } };
            }
          }
          export const defaultHttpInstance = {
            defaults: {},
            interceptors: { response: { use() {} } }
          };
          export const normalizeCardAction = (value) => value;
        `
      }))
    }
  }]
})

const stamp = Date.now()
const { FeishuBridge } = await import(`${pathToFileURL(join(output, 'feishuBridge.js')).href}?${stamp}`)
const { FeishuThreadStore } = await import(`${pathToFileURL(join(output, 'feishuThreadStore.js')).href}?${stamp}`)
const { AppSettingsStore } = await import(`${pathToFileURL(join(output, 'appSettingsStore.js')).href}?${stamp}`)
const { appendEventSnapshot } = await import(`${pathToFileURL(join(output, 'eventSnapshots.js')).href}?${stamp}`)

test('team cards bind native requests and skip removed Leader questions', async () => {
  const calls = []
  const p = { id: 'project', runId: 1, name: 'Team', status: 'waiting_user', summary: '', goal: 'Goal', team: { leaderMemberId: 'leader', members: [{ id: 'leader', role: { name: 'Leader' } }, { id: 'alpha', role: { name: 'Alpha' } }, { id: 'beta', role: { name: 'Beta' } }] }, memberSessions: { leader: 's-leader', alpha: 's-alpha', beta: 's-beta' }, assignments: [], interactions: [
    { id: 'native-alpha', revision: 1, runId: 1, memberId: 'alpha', sessionId: 's-alpha', requestId: 'req_1_0', kind: 'native_approval', state: 'pending', event: { payload: { kind: 'approval', method: 'mcpServer/elicitation/request', params: { message: 'Allow tool?' } } } },
    { id: 'native-beta', revision: 1, runId: 1, memberId: 'beta', sessionId: 's-beta', requestId: 'req_1_0', kind: 'native_question', state: 'pending', event: { payload: { kind: 'question', params: { questions: [{ id: 'q', question: 'Value?' }] } } } },
    { id: 'leader-native', revision: 1, runId: 1, memberId: 'leader', sessionId: 's-leader', requestId: 'req_lead_q', kind: 'native_question', state: 'pending', event: { payload: { kind: 'question', method: 'item/tool/requestUserInput', params: { questions: [{ id: 'q', question: 'Ask?' }] } } } },
    { id: 'business', revision: 3, runId: 1, memberId: 'leader', sessionId: 's-leader', kind: 'leader_question', state: 'pending', questions: [{ id: 'answered', prompt: 'Old?', answer: 'Keep' }, { id: 'next', prompt: 'Next?' }] }
  ] }
  const bridge = new FeishuBridge({ orchestrator: { getSessionById: id => ({ id, status: 'idle', teamBinding: { teamProjectId: p.id } }) }, teams: { binding: () => ({ p }), respond: async (...args) => { calls.push(args); const i=p.interactions.find(i=>i.id===args[1]); i.state='answered'; i.revision++ } }, threadStore: {}, getAgents: () => [], getSettings: () => undefined, onStatus() {} })
  const sent = [], patched = []
  bridge.client = { im: { v1: { message: { reply: async r => { sent.push(r); return { data: { message_id: 'card-' + sent.length } } }, patch: async r => { patched.push(r); return {} } } } } }
  bridge.ensureThread = async () => ({ rootMessageId: 'leader-topic' })
  bridge.replyText = async () => {}
  bridge.clearAck = async () => {}
  await bridge.pushTeamProject(p)
  assert.equal(sent.length, 2, 'only the member permission and the Leader native question reach users')
  assert.ok(sent[0].data.uuid, 'interaction delivery has a stable idempotency key')
  assert.ok(sent.every(r => r.path.message_id === 'leader-topic'), 'all members share the Leader topic')
  const actions = []
  const walk = v => { if (!v || typeof v !== 'object') return; if (v.value?.requestId) actions.push(v.value); Object.values(v).forEach(walk) }
  sent.forEach(r => walk(JSON.parse(r.data.content)))
  const approve = actions.find(a => a.teamInteractionId === 'native-alpha' && a.act === 'accept')
  assert.ok(approve, 'MCP permission has an actionable approval button')
  const answer = actions.find(a => a.teamInteractionId === 'native-beta')
  assert.equal(answer, undefined, 'member business question belongs to Leader')
  assert.equal(actions.find(a => a.teamInteractionId === 'business'), undefined, 'removed leader_question cards are never re-published')
  assert.equal((await bridge.onTeamCardAction('s-alpha', 'req_1_0', approve, {})).toast.type, 'info')
  await new Promise(setImmediate)
  assert.deepEqual(calls[0], ['project', 'native-alpha', 1, { decision: 'accept' }, false, 'feishu'])
  assert.equal((await bridge.onTeamCardAction('s-alpha', 'req_1_0', approve, {})).toast.type, 'error')
  assert.equal(calls.length, 1, 'duplicate card never responds twice')
  const leaderQuestion = actions.find(a => a.teamInteractionId === 'leader-native')
  assert.ok(leaderQuestion, 'the Leader native question has a form action')
  const submitted = await bridge.onTeamCardAction('s-leader', 'req_lead_q', leaderQuestion, { action: { form_value: { f0: 'New answer' } } })
  assert.equal(submitted.toast?.type, 'info')
  await new Promise(setImmediate)
  assert.deepEqual(calls[1][3], { answers: { q: { answers: ['New answer'] } } }, 'the Leader answer keeps the native question shape')
  await bridge.pushTeamProject(p)
  assert.equal(patched.length, 2, 'resolved requests patch their original cards')
  assert.equal(JSON.parse(patched[1].data.content).header.title.content, '✅ 已回答', 'team Feishu answers keep their source')
  const leaderCard = p.interactions.find(i => i.id === 'leader-native')
  leaderCard.answer = { answers: { q: { answers: ['App answer'] } } }
  leaderCard.event.payload.submittedAnswer = leaderCard.answer
  leaderCard.state = 'answered'
  leaderCard.revision++
  bridge.teamCards.get(leaderCard.id).source = undefined
  bridge.deps.threadStore.bySession = () => ({ rootMessageId: 'leader-topic' })
  await bridge.pushTeamProject(p, true)
  const appCard = JSON.parse(patched.at(-1).data.content)
  assert.equal(appCard.header.title.content, '✅ 已在 UniAgent App 回复')
  assert.ok(appCard.body.elements[0].content.includes('App answer'))
  bridge.dispose()
})

test('team interaction transport retries retain their request uuid', async () => {
  const p = { id: 'retry-project', runId: 1, name: 'Team', team: { leaderMemberId: 'leader', members: [{ id: 'leader', role: { name: 'Leader' } }] }, memberSessions: { leader: 's-leader' }, assignments: [], interactions: [{ id: 'approval', revision: 1, runId: 1, memberId: 'leader', sessionId: 's-leader', kind: 'native_approval', state: 'pending', requestId: 'req_approval', event: { payload: { kind: 'command', method: 'item/commandExecution/requestApproval', params: { command: 'ls' } } } }] }
  const attempts = []
  const bridge = new FeishuBridge({ orchestrator: { getSessionById: id => ({ id, status: 'idle' }) }, teams: { binding: () => ({ p }) }, threadStore: {}, getAgents: () => [], getSettings: () => undefined, onStatus() {} })
  bridge.client = { im: { v1: { message: { reply: async request => {
    attempts.push(request.data.uuid)
    if (attempts.length === 1) throw new Error('temporary transport failure')
    return { data: { message_id: 'question-card' } }
  } } } } }
  bridge.ensureThread = async () => ({ rootMessageId: 'leader-topic' })
  bridge.replyText = async () => {}
  bridge.clearAck = async () => {}
  await assert.rejects(bridge.pushTeamProject(p), /temporary transport/)
  assert.equal(await bridge.pushTeamProject(p), true)
  assert.equal(attempts[0], attempts[1])
  bridge.dispose()
})

const agent = {
  id: 'codex',
  name: 'Codex',
  adapter: 'codex',
  lifecycle: { availability: 'available' },
  capabilities: { permissionModes: [{ id: 'full-access' }], modelSelect: false },
  models: []
}
const message = (messageId, eventId = messageId) => ({
  event_id: eventId,
  sender: { sender_type: 'user' },
  message: {
    message_id: messageId,
    chat_id: 'chat-1',
    chat_type: 'p2p',
    message_type: 'text',
    content: JSON.stringify({ text: 'hello' })
  }
})
const makeBridge = (threadStore, getAgents, createSession, orchestrator = {}) => {
  const bridge = new FeishuBridge({
    orchestrator: { createSession, listSessions: () => [], latestUserMessageText: () => '', ...orchestrator,
      getSessionById: (...args) => { const session = orchestrator.getSessionById?.(...args); return session && !session.config ? { ...session, config: { workdir: directory } } : session } },
    threadStore,
    getAgents,
    getSettings: () => ({ enabled: true, appId: 'cli_1234567890abcdef', appSecret: 'secret' }),
    onStatus: () => {},
    onLog: (sessionId, kind, data) => {
      transport.logs = [...(transport.logs || []), { sessionId, kind, data }]
    }
  })
  bridges.add(bridge)
  return bridge
}
const emit = async (data) => {
  await transport.handler(data)
  await new Promise(setImmediate)
}
// 需求 — a new top-level message now offers a config card (im.message.reply) rather
// than creating a session blind; the session is created later when the user presses
// 开始 on the card. The inbound dedup/ACK machinery is unchanged, so these tests
// count the card offer (a reply anchored on the user's message) as the business
// action that must fire exactly once and stay retryable.
const offers = () => transport.replies.filter((r) => r?.path?.message_id?.startsWith('om-')).length
const offersFor = (id) => transport.replies.filter((r) => r?.path?.message_id === id).length

const notificationFixture = async (t, name, initial = {}) => {
  const settings = new AppSettingsStore(join(directory, name))
  settings.set({ feishu: { enabled: true, appId: 'cli_binding', appSecret: 'fixture', notifyOnlyWhenLocked: false, ...initial } })
  const store = new FeishuThreadStore(join(directory, name))
  const status = []
  const bridge = new FeishuBridge({
    orchestrator: { getSessionById: () => undefined, listSessions: () => [] },
    threadStore: store, getAgents: () => [], getSettings: () => settings.get().feishu,
    onStatus: value => status.push(value),
    saveNotificationTarget: target => settings.set({ feishu: {
      notifyChatId: target?.chatId || '', notifyChatType: target?.kind, notifyChatName: target?.name || ''
    } })
  })
  await bridge.start()
  t.after(() => bridge.dispose())
  return { bridge, settings, store, status }
}

test('private notification binding persists without creating a session or requiring an Agent', async t => {
  const { bridge, settings, store, status } = await notificationFixture(t, 'notification-private')
  bridge.beginNotificationBinding({ kind: 'private' })
  assert.equal(bridge.getStatus().notificationTarget, undefined, 'opening the guide is not a successful binding')
  await emit(message('om-notification-private'))
  assert.deepEqual(bridge.getStatus().notificationTarget, { kind: 'private', chatId: 'chat-1', name: undefined })
  assert.equal(bridge.getStatus().notificationBinding, undefined)
  assert.equal(status.at(-1).notificationTarget.chatId, 'chat-1', 'success is pushed to the renderer')
  assert.equal(offersFor('om-notification-private'), 0, 'binding text never offers a new task')
  assert.equal(store.all().length, 0, 'the target does not depend on a session')
  assert.equal(store.hasHandledInbound('om-notification-private'), true)
  assert.equal(new AppSettingsStore(join(directory, 'notification-private')).get().feishu.notifyChatType, 'private')
  assert.equal(bridge.fallbackChatId(), settings.get().feishu.notifyChatId)
  await bridge.start()
  assert.equal(bridge.getStatus().notificationTarget.chatId, 'chat-1', 'the saved target survives reconnects')
  let outbound
  bridge.client.im.v1.message.create = async request => {
    outbound = request
    return { data: { message_id: 'notification-root', thread_id: 'notification-thread' } }
  }
  const link = await bridge.ensureThread({ id: 'app-after-binding', config: {}, title: '新任务' })
  assert.equal(outbound.data.receive_id, 'chat-1', 'the next App task uses the saved DM destination')
  assert.equal(outbound.params.receive_id_type, 'chat_id')
  assert.equal(link.rootMessageId, 'notification-root')
})

test('selecting a group persists the notification target immediately without consuming a group message', async t => {
  const { bridge, settings } = await notificationFixture(t, 'notification-group', { notifyChatId: 'old-private', notifyChatType: 'private' })
  const existing = { id: 'existing-app-session', config: {}, title: '已有会话' }
  await bridge.ensureThread(existing)
  bridge.beginNotificationBinding({ kind: 'group' })
  assert.equal(settings.get().feishu.notifyChatId, 'old-private', 'opening the group picker preserves the old target')
  const result = bridge.beginNotificationBinding({ kind: 'group', chatId: 'group-selected', name: '项目群' })
  assert.deepEqual(result.notificationTarget, { kind: 'group', chatId: 'group-selected', name: '项目群' })
  assert.equal(result.notificationBinding, undefined, 'selecting a group finishes binding without waiting for a message')
  assert.equal(new AppSettingsStore(join(directory, 'notification-group')).get().feishu.notifyChatId, 'group-selected')
  bridge.deps.getAgents = () => [agent]
  const group = (id, chatId, mentions = [{ key: '@_user_1' }]) => ({ ...message(id), message: {
    ...message(id).message, chat_type: 'group', chat_id: chatId, mentions,
    content: JSON.stringify({ text: '@_user_1 绑定通知' })
  } })
  await emit(group('om-binding-no-mention', 'group-selected', []))
  assert.equal(offersFor('om-binding-no-mention'), 0)
  await emit(group('om-binding-other-group', 'group-other'))
  assert.equal(offersFor('om-binding-other-group'), 1, 'unrelated conversations retain their task flow')
  await emit(group('om-binding-selected', 'group-selected'))
  assert.deepEqual(bridge.getStatus().notificationTarget, { kind: 'group', chatId: 'group-selected', name: '项目群' })
  assert.equal(offersFor('om-binding-selected'), 1, 'the next group message follows the normal task flow')
  assert.equal(bridge.fallbackChatId(), 'group-selected')
  assert.equal((await bridge.ensureThread(existing)).chatId, 'old-private', 'switching destinations preserves existing topics')
  assert.equal((await bridge.ensureThread({ id: 'new-app-session', config: {}, title: '新会话' })).chatId, 'group-selected')
})

test('failed group selection preserves the original target and allows retry without a message', async t => {
  const { bridge, status } = await notificationFixture(t, 'notification-group-save-failure', { notifyChatId: 'old-private', notifyChatType: 'private' })
  bridge.beginNotificationBinding({ kind: 'group' })
  const save = bridge.deps.saveNotificationTarget
  for (const [persist, error] of [[() => { throw new Error('disk unavailable') }, /disk unavailable/], [() => {}, /绑定未能保存/]]) {
    bridge.deps.saveNotificationTarget = persist
    const before = status.length
    assert.throws(() => bridge.beginNotificationBinding({ kind: 'group', chatId: 'group-selected', name: '项目群' }), error)
    assert.equal(bridge.getStatus().notificationTarget.chatId, 'old-private')
    assert.deepEqual(bridge.getStatus().notificationBinding, { kind: 'group' })
    assert.equal(status.length, before, 'failed persistence must not publish a successful binding')
  }
  bridge.deps.saveNotificationTarget = save
  const result = bridge.beginNotificationBinding({ kind: 'group', chatId: 'group-selected', name: '项目群' })
  assert.equal(result.notificationBinding, undefined)
  assert.equal(result.notificationTarget.chatId, 'group-selected')
  assert.equal(status.at(-1).notificationTarget.chatId, 'group-selected')
})

test('cancel and unbind cannot silently reuse a previously learned notification target', async t => {
  const { bridge, settings } = await notificationFixture(t, 'notification-cancel', { notifyChatId: 'old-group' })
  bridge.beginNotificationBinding({ kind: 'private' })
  bridge.cancelNotificationBinding()
  assert.equal(settings.get().feishu.notifyChatId, 'old-group')
  bridge.deps.getAgents = () => [agent]
  await emit(message('om-binding-cancelled'))
  assert.equal(offersFor('om-binding-cancelled'), 1)
  assert.equal(settings.get().feishu.notifyChatId, 'old-group')
  bridge.unbindNotificationTarget()
  assert.equal(bridge.getStatus().notificationTarget, undefined)
  assert.equal(bridge.fallbackChatId(), undefined, 'explicit unbind must not fall back to an old DM')
  bridge.deps.orchestrator.getSessionById = id => ({ id, config: {} })
  bridge.handleEvent({ sessionId: 'unbound-app', seq: 1, type: 'turn_started', state: 'running', payload: {} })
  assert.equal(bridge.progressCards.size, 0, 'unbound App tasks do not retry delivery without a destination')
})

test('failed target persistence keeps the guide and original target and consumes only the binding message', async t => {
  const { bridge, store } = await notificationFixture(t, 'notification-save-failure', { notifyChatId: 'old-group' })
  bridge.beginNotificationBinding({ kind: 'private' })
  const save = bridge.deps.saveNotificationTarget
  bridge.deps.saveNotificationTarget = () => { throw new Error('disk unavailable') }
  await emit(message('om-binding-save-failure'))
  assert.equal(bridge.getStatus().notificationTarget.chatId, 'old-group')
  assert.match(bridge.getStatus().notificationBinding.error, /绑定未完成/)
  assert.equal(offersFor('om-binding-save-failure'), 0)
  assert.equal(store.hasHandledInbound('om-binding-save-failure'), true)
  bridge.deps.saveNotificationTarget = save
  await emit(message('om-binding-save-retry'))
  assert.equal(bridge.getStatus().notificationTarget.chatId, 'chat-1')
})

test('notification binding requires saved settings with the expected chat and type before reporting success', async t => {
  const { bridge, settings } = await notificationFixture(t, 'notification-save-verification')
  const getSettings = bridge.deps.getSettings
  const save = bridge.deps.saveNotificationTarget
  for (const saved of [undefined, { notifyChatId: 'other-chat', notifyChatType: 'private' }, { notifyChatId: 'chat-1', notifyChatType: 'group' }]) {
    bridge.deps.getSettings = getSettings
    bridge.beginNotificationBinding({ kind: 'private' })
    bridge.deps.saveNotificationTarget = () => { bridge.deps.getSettings = () => saved }
    assert.equal(bridge.completeNotificationBinding(message('om-binding-unverified')), true)
    assert.equal(bridge.getStatus().notificationBinding.kind, 'private')
    assert.match(bridge.getStatus().notificationBinding.error, /绑定未完成/)
    assert.equal(settings.get().feishu.notifyChatId, undefined)
  }
  bridge.deps.getSettings = getSettings
  bridge.deps.saveNotificationTarget = save
  await emit(message('om-binding-verified-retry'))
  assert.equal(bridge.getStatus().notificationBinding, undefined)
  assert.equal(bridge.getStatus().notificationTarget.chatId, 'chat-1')
})

test('notification binding validates input, ignores empty messages and resets when the bot changes', async t => {
  const { bridge, settings } = await notificationFixture(t, 'notification-validation')
  assert.throws(() => bridge.beginNotificationBinding({ kind: 'invalid' }), /绑定方式/)
  for (const chatId of ['', '   ', 'a'.repeat(201), null, 1]) {
    assert.throws(() => bridge.beginNotificationBinding({ kind: 'group', chatId }), /绑定方式/)
    assert.equal(bridge.getStatus().notificationTarget, undefined, 'an invalid selection cannot create a notification target')
  }
  bridge.beginNotificationBinding({ kind: 'group' })
  bridge.deps.getAgents = () => [agent]
  await emit({ ...message('om-binding-empty'), message: { ...message('om-binding-empty').message, content: JSON.stringify({ text: '   ' }) } })
  assert.equal(bridge.getStatus().notificationBinding.kind, 'group')
  settings.set({ feishu: { appId: 'cli_replacement' } })
  await bridge.start()
  assert.equal(bridge.getStatus().notificationBinding, undefined)
  assert.equal(bridge.fallbackChatId(), undefined)
  await bridge.stop()
  assert.throws(() => bridge.beginNotificationBinding({ kind: 'private' }), /未连接/)
})

const assertFeishuPrompt = (prompt, text) => {
  const marker = '\n\n<uniagent_feishu_context>\n'
  const offset = prompt.indexOf(marker)
  assert.ok(offset > 0, 'the bridge appends Feishu context after the user message')
  assert.equal(prompt.slice(0, offset), text || '[图片]')
  assert.equal(prompt.slice(offset + marker.length),
    '本条消息来自飞书；图片、文件用 send_to_feishu 回传当前话题，不带此context的消息为非飞书发送消息。 回复将发送到飞书，正文不得引用本地文件路径、file:// URL 或本地 Markdown 链接、图片；需要用户查看或下载的图片、设计稿、文档等文件，必须用 send_to_feishu 单独发送，正文只写文件名和必要说明。只有发送成功后才可声称附件已发送；失败时说明原因，不用本地链接替代。\n</uniagent_feishu_context>')
}

test('session titles edit only bot-owned roots, coalesce changes and survive reconnects', async () => {
  const stateDir = join(directory, 'title-sync-state')
  const store = new FeishuThreadStore(stateDir)
  const session = { id: 'session-title', title: '最新标题' }
  store.upsert({ sessionId: session.id, chatId: 'chat-1', rootMessageId: 'root-title', lastPushedSeq: 9, driver: 'feishu' })
  const bridge = makeBridge(store, () => [agent], () => {}, { getSessionById: () => session })
  const edits = []
  let reads = 0
  let failure
  let blockEdit
  const messages = {
    get: async ({ path }) => {
      reads++
      return { data: { items: [{
        message_id: path.message_id, msg_type: 'text',
        sender: { sender_type: 'app', id_type: 'app_id', id: 'cli_1234567890abcdef' },
        body: { content: JSON.stringify({ text: '🧵 初始标题' }) }
      }] } }
    },
    update: async (request) => {
      if (blockEdit) await blockEdit
      if (failure) return failure
      edits.push(request)
      return { code: 0 }
    }
  }
  transport.rootMessages = messages
  await bridge.start()
  const flush = async () => { await bridge.pushChains.get(session.id) }
  try {
    await flush()
    assert.equal(reads, 1, 'legacy roots are inspected even after Feishu takes over the session')
    assert.deepEqual(edits.map((edit) => [edit.path.message_id, JSON.parse(edit.data.content).text]),
      [['root-title', '🧵 最新标题']])
    assert.equal(store.bySession(session.id).lastPushedSeq, 9, 'title edits preserve reply deduplication')

    bridge.handleSessionUpdated(session)
    await flush()
    assert.equal(edits.length, 1, 'unchanged titles do not consume the twenty-edit quota')
    session.title = '中间标题'
    bridge.handleSessionUpdated(session)
    session.title = '最终标题'
    bridge.handleSessionUpdated(session)
    await flush()
    assert.equal(edits.length, 2)
    assert.equal(JSON.parse(edits.at(-1).data.content).text, '🧵 最终标题')
    assert.equal(new FeishuThreadStore(stateDir).bySession(session.id).rootTitle, '最终标题')

    failure = { code: 300120, msg: 'Server Internal Error' }
    session.title = '失败后重试'
    bridge.handleSessionUpdated(session)
    await flush()
    assert.equal(store.bySession(session.id).rootTitle, '最终标题', 'business errors must not mark a title as synced')
    assert.ok(store.bySession(session.id).rootTitleRetryAt > Date.now())
    const queued = bridge.pushChains.get(session.id)
    bridge.handleSessionUpdated(session)
    assert.equal(bridge.pushChains.get(session.id), queued, 'cooldown prevents another title push')
    failure = undefined
    await bridge.stop()
    session.title = '离线改名'
    await bridge.start()
    await flush()
    assert.equal(store.bySession(session.id).rootTitle, '最终标题', 'reconnect must preserve the cooldown')
    store.patch(session.id, { rootTitleRetryAt: Date.now() - 1 })
    bridge.handleSessionUpdated(session)
    await flush()
    assert.equal(reads, 1, 'persisted ownership avoids re-reading the root')
    assert.equal(JSON.parse(edits.at(-1).data.content).text, '🧵 离线改名')

    let releaseEdit
    blockEdit = new Promise((resolve) => { releaseEdit = resolve })
    session.title = '正在提交的标题'
    bridge.handleSessionUpdated(session)
    await new Promise(setImmediate)
    session.title = '离线改名'
    bridge.handleSessionUpdated(session)
    releaseEdit()
    await flush()
    blockEdit = undefined
    assert.equal(JSON.parse(edits.at(-1).data.content).text, '🧵 离线改名', 'reverting during an in-flight edit must also sync')

    const beforeForeign = edits.length
    store.patch(session.id, { rootAppId: 'cli_other_bot', rootTitle: '其他机器人的标题' })
    bridge.handleSessionUpdated(session)
    await flush()
    store.patch(session.id, { rootAppId: undefined, rootTitle: undefined })
    messages.get = async () => ({ data: { items: [{
      message_id: 'root-title', msg_type: 'text',
      sender: { sender_type: 'user', id_type: 'open_id', id: 'ou_user' },
      body: { content: JSON.stringify({ text: '🧵 用户自己的消息' }) }
    }] } })
    bridge.handleSessionUpdated(session)
    await flush()
    assert.equal(store.bySession(session.id).rootAppId, null)
    assert.equal(edits.length, beforeForeign, 'user messages and another bot’s roots are never edited')

    store.remove(session.id)
    session.title = '创建时标题'
    let finishCreate
    messages.create = async () => new Promise((resolve) => { finishCreate = resolve })
    bridge.deps.getSettings = () => ({ enabled: true, appId: 'cli_1234567890abcdef', notifyChatId: 'chat-1' })
    const creating = bridge.ensureThread(session)
    await new Promise(setImmediate)
    session.title = '创建期间改名'
    bridge.handleSessionUpdated(session)
    finishCreate({ data: { message_id: 'new-root' } })
    await creating
    await flush()
    assert.equal(edits.at(-1).path.message_id, 'new-root')
    assert.equal(JSON.parse(edits.at(-1).data.content).text, '🧵 创建期间改名')
  } finally {
    delete transport.rootMessages
    await bridge.stop()
    bridge.dispose()
  }
})

test('expired or edit-exhausted title roots stop retrying across queued updates and restarts', async () => {
  for (const code of [230075, 230072]) {
    const stateDir = join(directory, `title-limit-${code}`)
    const session = { id: `title-limit-${code}`, title: 'New title' }
    const link = { sessionId: session.id, chatId: 'chat-1', rootMessageId: 'old-root',
      rootAppId: 'cli_1234567890abcdef', rootTitle: 'Old title', lastPushedSeq: 9, driver: 'feishu' }
    const store = new FeishuThreadStore(stateDir)
    store.upsert(link)
    let attempts = 0
    transport.rootMessages = { update: async () => {
      attempts++
      if (code === 230075) throw Object.assign(new Error('HTTP 400'), { response: { status: 400, data: { code } } })
      return { code, msg: 'edit limit' }
    } }
    const bridge = makeBridge(store, () => [agent], () => {}, { getSessionById: () => session })
    let restarted
    try {
      await bridge.start()
      for (let i = 0; i < 100; i++) bridge.handleSessionUpdated(session)
      await bridge.pushChains.get(session.id)
      assert.equal(attempts, 1, 'queued updates must not retry a permanent rejection')
      assert.deepEqual(store.bySession(session.id), { ...link, rootTitleSyncBlocked: true, rootTitleRetryAt: undefined })
      await bridge.replyText(store.bySession(session.id), 'Replies still work')
      assert.equal(transport.replies.at(-1).path.message_id, 'old-root', 'keep the original conversation')
      await bridge.stop()
      const restored = new FeishuThreadStore(stateDir)
      restarted = makeBridge(restored, () => [agent], () => {}, { getSessionById: () => session })
      await restarted.start()
      session.title = 'Another rename'
      restarted.handleSessionUpdated(session)
      await restarted.syncThreadTitle(session.id)
      assert.equal(attempts, 1, 'restart and another rename must preserve the stop flag')
      restored.upsert({ ...link, rootMessageId: 'new-root' })
      transport.rootMessages.update = async () => { attempts++; return { code: 0 } }
      restarted.handleSessionUpdated(session)
      await restarted.pushChains.get(session.id)
      assert.equal(attempts, 2, 'a new root has its own edit quota')
      assert.equal(restored.bySession(session.id).rootTitle, 'Another rename')
    } finally {
      delete transport.rootMessages
      await bridge.stop()
      bridge.dispose()
      await restarted?.stop()
      restarted?.dispose()
    }
  }
})

test('MCP sends require the current Feishu turn even after queuing or uploading', async () => {
  const sessionId = 'session-send-scope'
  const store = new FeishuThreadStore(join(directory, 'send-scope-state'))
  store.upsert({ sessionId, chatId: 'chat-1', rootMessageId: 'om-send-scope', lastPushedSeq: 0, driver: 'feishu' })
  let turn
  const bridge = makeBridge(store, () => [agent], () => {}, {
    getSessionById: () => ({ id: sessionId, config: { workdir: directory } }),
    getFeishuSendTurn: () => turn
  })
  await bridge.start()
  const repliesBefore = transport.replies.length
  try {
    await assert.rejects(bridge.sendToSession(sessionId, '不可发送', [], 100), /当前消息不是飞书消息/)
    turn = { ts: 100 }
    await assert.rejects(bridge.sendToSession(sessionId, '过期请求', [], 99), /禁止发送到飞书/)
    assert.equal(transport.replies.length, repliesBefore)
    assert.deepEqual(await bridge.sendToSession(sessionId, '当前飞书轮次', [], 100), ['文案'])

    let releaseQueue
    bridge.pushChains.set(sessionId, new Promise((resolve) => { releaseQueue = resolve }))
    const pending = bridge.sendToSession(sessionId, '不能跨轮次发送', [], 100)
    const rejected = assert.rejects(pending, /禁止发送到飞书/)
    turn = { ts: 101 }
    releaseQueue()
    await rejected
    assert.equal(transport.replies.length, repliesBefore + 1)

    const imagePath = join(directory, 'send-scope.png')
    await writeFile(imagePath, 'fixture image')
    let releaseUpload
    let startedUpload
    const uploading = new Promise((resolve) => { startedUpload = resolve })
    bridge.client.im.v1.image = { create: async () => {
      startedUpload()
      return new Promise((resolve) => { releaseUpload = () => resolve({ image_key: 'img-scope' }) })
    } }
    const upload = bridge.sendToSession(sessionId, undefined, [imagePath], 101)
    const uploadRejected = assert.rejects(upload, /禁止发送到飞书/)
    await uploading
    turn = undefined
    releaseUpload()
    await uploadRejected
    assert.equal(transport.replies.length, repliesBefore + 1, 'a completed upload must not send after desktop takeover')

    bridge.handleEvent({ sessionId, seq: 1, ts: 1, type: 'user_message', payload: { text: 'desktop', source: 'app' } })
    assert.equal(store.bySession(sessionId).driver, 'app', 'desktop delivery removes sticky Feishu notification ownership')
  } finally {
    await bridge.stop()
  }
})

test('a card callback ACKs before forwarding the answer', async () => {
  let responses = 0
  const store = new FeishuThreadStore(join(directory, 'card-ack-state'))
  store.upsert({ sessionId: 'session-card', chatId: 'chat-1', rootMessageId: 'ack-root', lastPushedSeq: 0, driver: 'feishu' })
  const bridge = makeBridge(
    store,
    () => [agent],
    (config, text) => ({ id: 'unused', title: text, config }),
    { getSessionById: () => ({ id: 'session-card', status: 'awaiting-approval' }), respondToRequest: () => { responses += 1; return { handled: true } } }
  )
  await bridge.start()

  bridge.handleEvent({ sessionId: 'session-card', seq: 1, ts: Date.now(), type: 'approval_request', state: 'pending', payload: { requestId: 'request-card', kind: 'question', params: { questions: [{ id: 'q', question: 'Answer?' }] } } })
  await new Promise(setImmediate)
  const ack = await transport.cardHandler({
    action: {
      value: { sessionId: 'session-card', requestId: 'request-card', requestSeq: 1, kind: 'question', act: 'submitQuestion' },
      form_value: { f0: 'answer' }
    }
  })

  assert.equal(responses, 0, 'the Feishu ACK must settle before answer forwarding starts')
  assert.equal(ack.toast.content, '正在向 Agent 提交，请等待确认')
  assert.equal(ack.card, undefined, 'the ACK leaves the pending card interactive until provider confirmation')
  await new Promise(setImmediate)
  assert.equal(responses, 1)
})

test('question cards sync App answers in place, reject stale clicks and retain safe summaries', async () => {
  const cases = [
    {
      kind: 'question',
      params: { questions: [
        { id: 'mode', header: '展示方式', question: '如何展示调用链路？', options: [{ label: '默认折叠（推荐）' }] },
        { id: 'details', question: '保留哪些摘要？', multiSelect: true, options: [{ label: '名称' }, { label: '耗时' }] },
        { id: 'other', question: '其他要求？', allowOther: true, options: [{ label: '无' }] },
        { id: 'note', question: '补充说明？' },
        { id: 'optional', question: '可选备注？', required: false },
        { id: 'secret', question: '访问密钥？', isSecret: true }
      ] },
      form: { f0: '默认折叠（推荐）', f1: ['名称', '耗时'], f2: '__other__', o2: '<at id=all></at> **自定义** & 内容', f3: '第一行\n第二行', f5: 'private-token' },
      visible: ['展示方式', '如何展示调用链路？', '默认折叠（推荐）', '保留哪些摘要？', '名称、耗时', '其他要求？', '&lt;at id=all&gt;&lt;/at&gt; \\*\\*自定义\\*\\* &amp; 内容', '补充说明？', '第一行\n第二行', '可选备注？', '未填写', '访问密钥？', '已隐藏'],
      answer: { answers: {
        mode: { answers: ['默认折叠（推荐）'] }, details: { answers: ['名称', '耗时'] },
        other: { answers: ['<at id=all></at> **自定义** & 内容'] }, note: { answers: ['第一行\n第二行'] },
        optional: { answers: [] }, secret: { answers: ['private-token'] }
      } }
    },
    {
      kind: 'elicitation',
      params: { requestedSchema: { properties: {
        env: { title: '环境', description: '选择环境？', enum: ['dev', 'prod'], enumNames: ['开发', '生产'] },
        tags: { title: '标签', type: 'array', items: { enum: ['a', 'b'], enumNames: ['标签甲', '标签乙'] } },
        token: { title: '密钥', type: 'string', format: 'password' }
      } } },
      form: { f0: 'dev', f1: ['a', 'b'], f2: 'private-token' },
      visible: ['环境', '选择环境？', '开发', '标签甲、标签乙', '密钥', '已隐藏'],
      answer: { action: 'accept', content: { env: 'dev', tags: ['a', 'b'], token: 'private-token' } }
    }
  ]
  for (const fixture of cases) {
    const sessionId = `summary-${fixture.kind}`
    const requestId = `request-${fixture.kind}`
    const store = new FeishuThreadStore(join(directory, sessionId))
    store.upsert({ sessionId, chatId: 'chat-1', rootMessageId: sessionId, lastPushedSeq: 0, driver: 'feishu' })
    const responses = []
    const bridge = makeBridge(store, () => [agent], () => {}, {
      getSessionById: () => ({ id: sessionId }),
      respondToRequest: (...args) => { responses.push(args); return { handled: true } }
    })
    await bridge.start()
    const patches = []
    bridge.client.im.v1.message.patch = async request => { patches.push(request); return {} }
    try {
      const event = { sessionId, seq: 1, type: 'approval_request', state: 'pending', payload: {
        requestId, kind: fixture.kind, params: fixture.params, method: 'item/tool/requestUserInput'
      } }
      bridge.handleEvent(event)
      await new Promise(setImmediate)
      const sent = JSON.parse(transport.replies.at(-1).data.content)
      const submit = sent.body.elements[0].elements.find((element) => element.name === 'submitQuestion')
      const ack = await transport.cardHandler({
        context: { open_message_id: 'bot-reply', open_chat_id: 'chat-1' },
        operator: { open_id: 'user-1' },
        action: { value: submit.behaviors[0].value, form_value: fixture.form }
      })
      assert.equal(responses.length, 0, 'card summary must not delay the ACK behind provider forwarding')
      assert.equal(ack.card, undefined, 'provider confirmation owns the final card')
      assert.equal(patches.length, 0, 'the callback must not patch before provider acceptance')
      await new Promise(setImmediate)
      await bridge.pushChains.get(sessionId)
      const resolvedCardData = JSON.parse(patches.at(-1).data.content)
      assert.equal(resolvedCardData.schema, '2.0')
      assert.equal(resolvedCardData.config.update_multi, true)
      const summary = resolvedCardData.body.elements.map((element) => element.content).join('\n')
      for (const text of fixture.visible) assert.ok(summary.includes(text), `missing summary content: ${text}`)
      assert.ok(!JSON.stringify(resolvedCardData).includes('private-token'), 'secret answers must not appear anywhere in the resolvedCardData card')
      assert.ok(!summary.includes('<at'), 'submitted text must not create mentions')
      assert.ok(resolvedCardData.body.elements.every((element) => element.tag === 'markdown'), 'submitted cards are read-only')
      const duplicate = await transport.cardHandler({ action: { value: submit.behaviors[0].value, form_value: fixture.form } })
      assert.equal(duplicate.card, undefined)
      await new Promise(setImmediate)
      assert.deepEqual(responses, [[sessionId, requestId, fixture.answer, { source: 'feishu' }]], 'a settled card forwards exactly one unchanged answer')
      bridge.handleEvent({ ...event, state: 'success', payload: { ...event.payload, submittedAnswer: fixture.answer } })
      await bridge.pushChains.get(sessionId)
      assert.deepEqual(JSON.parse(patches.at(-1).data.content), resolvedCardData, 'Feishu submission must retain its own source and summary')
      patches.length = 0

      const appEvent = { ...event, seq: 2, payload: { ...event.payload, requestId: requestId + '-app' } }
      bridge.handleEvent(appEvent)
      await bridge.pushChains.get(sessionId)
      const before = transport.replies.length
      const action = JSON.parse(transport.replies.at(-1).data.content).body.elements[0].elements.at(-1).behaviors[0].value
      bridge.shouldPushFor = () => false
      // Providers emit raw success before the merged event carrying the answer.
      bridge.handleEvent({ ...appEvent, state: 'success', payload: { requestId: appEvent.payload.requestId, resolved: true } })
      await bridge.pushChains.get(sessionId)
      assert.equal(patches.length, 0, 'raw success must not consume the question before its answer arrives')
      const resolved = { ...appEvent, state: 'success', payload: { ...appEvent.payload, submittedAnswer: fixture.answer } }
      bridge.handleEvent(resolved)
      assert.equal(bridge.pending.has(sessionId), false, 'the App answer immediately invalidates Feishu input')
      const stale = await transport.cardHandler({ action: { value: action, form_value: fixture.form } })
      assert.equal(stale.card, undefined, 'a stale callback must not replace the actual App answer')
      await bridge.pushChains.get(sessionId)
      assert.equal(patches.length, 1, 'the original card updates even with the notification gate closed')
      assert.equal(patches[0].path.message_id, 'bot-reply')
      const updated = JSON.parse(patches.at(-1).data.content)
      assert.equal(updated.schema, '2.0')
      assert.equal(updated.header.title.content, '✅ 已在 UniAgent App 回复')
      assert.deepEqual(updated.body, resolvedCardData.body, 'App and Feishu must display the same escaped, redacted answers')
      assert.equal(updated.config.update_multi, true)
      assert.equal(store.bySession(sessionId).pendingRequestId, undefined)
      bridge.handleEvent(resolved)
      await bridge.pushChains.get(sessionId)
      assert.equal(patches.length, 1, 'duplicate resolved events must not patch twice')
      assert.equal(transport.replies.length, before, 'do not send a second card')
      assert.equal(responses.length, 1, 'stale clicks never reach the provider')
    } finally {
      await bridge.stop()
    }
  }
})

test('App resolution waits for card delivery, preserves newer requests and retries failed patches on reconnect', async () => {
  const sessionId = 'app-answer-race'
  const store = new FeishuThreadStore(join(directory, sessionId))
  store.upsert({ sessionId, chatId: 'chat-1', rootMessageId: sessionId, lastPushedSeq: 0, driver: 'feishu' })
  const bridge = makeBridge(store, () => [agent], () => {}, { getSessionById: () => ({ id: sessionId }) })
  await bridge.start()
  const patches = []
  let finishSend, sending
  const started = new Promise(resolve => { sending = resolve })
  bridge.client.im.v1.message.reply = async () => {
    sending()
    return new Promise(resolve => { finishSend = () => resolve({ data: { message_id: 'slow-question' } }) })
  }
  bridge.client.im.v1.message.patch = async request => { patches.push(request); return { code: 999, msg: 'temporary error' } }
  try {
    const event = { sessionId, seq: 1, type: 'approval_request', state: 'pending', payload: {
      requestId: 'old-question', kind: 'question', params: { questions: [{ id: 'q', question: 'Answer?' }] }
    } }
    bridge.handleEvent(event)
    await started
    bridge.handleEvent({ ...event, state: 'success', payload: { ...event.payload, submittedAnswer: { answers: { q: { answers: ['App answer'] } } } } })
    bridge.pending.set(sessionId, { requestId: 'new-question', kind: 'question' })
    finishSend()
    await bridge.pushChains.get(sessionId)
    assert.equal(bridge.pending.get(sessionId).requestId, 'new-question')
    assert.equal(patches.length, 1)
    assert.equal(patches[0].path.message_id, 'slow-question')
    assert.ok(patches[0].data.content.includes('App answer'))
    assert.ok(bridge.requestCards.get(`${sessionId}/old-question`).resolved, 'failed patch remains available for retry')
    bridge.client.im.v1.message.patch = async request => { patches.push(request); return {} }
    bridge.connectionReady('test-reconnect')
    await bridge.pushChains.get(sessionId)
    assert.equal(patches.length, 2)
    assert.equal(bridge.requestCards.has(`${sessionId}/old-question`), false)
    assert.equal(bridge.pending.get(sessionId).requestId, 'new-question')
    bridge.client.im.v1.message.reply = async () => ({ data: { message_id: 'cancelled-question' } })
    const cancelled = { ...event, seq: 2, payload: { ...event.payload, requestId: 'cancelled-question' } }
    bridge.handleEvent(cancelled)
    await bridge.pushChains.get(sessionId)
    bridge.handleEvent({ ...cancelled, state: 'cancelled', payload: { requestId: 'cancelled-question', resolved: true } })
    await bridge.pushChains.get(sessionId)
    assert.equal(JSON.parse(patches.at(-1).data.content).header.title.content, '✅ 已取消', 'cancelled requests must not claim an App reply')
  } finally {
    finishSend?.()
    await bridge.stop()
  }
})

test('an approval card lists the specific files and echoes them after a decision', async () => {
  const sessionId = 'appr-fileChange'
  const requestId = 'request-fileChange'
  const store = new FeishuThreadStore(join(directory, sessionId))
  store.upsert({ sessionId, chatId: 'chat-1', rootMessageId: sessionId, lastPushedSeq: 0, driver: 'feishu' })
  const responses = []
  const bridge = makeBridge(store, () => [agent], () => {}, {
    getSessionById: () => ({ id: sessionId }),
    respondToRequest: (...args) => { responses.push(args); return { handled: true } }
  })
  await bridge.start()
  const patches = []
  bridge.client.im.v1.message.patch = async request => { patches.push(request); return {} }
  try {
    bridge.handleEvent({ sessionId, seq: 1, type: 'approval_request', state: 'pending', payload: {
      requestId, kind: 'fileChange', method: 'item/fileChange/requestApproval',
      params: { changes: [
        { kind: 'update', path: 'src/main/feishuBridge.ts' },
        { kind: 'add', path: 'src/main/approvalDetail.ts' },
        { kind: 'delete', path: 'src/legacy/oldCard.ts' }
      ] }
    } })
    await new Promise(setImmediate)
    // The pending card names each file with its change-type label and a count.
    const pending = JSON.parse(transport.replies.at(-1).data.content)
    const pendingText = pending.elements.map((element) => element.text?.content || '').join('\n')
    assert.ok(pendingText.includes('将修改 **3** 个文件'), 'the pending card must state the file count')
    for (const text of ['修改 src/main/feishuBridge.ts', '新增 src/main/approvalDetail.ts', '删除 src/legacy/oldCard.ts']) {
      assert.ok(pendingText.includes(text), `pending card missing: ${text}`)
    }
    // Approving locks the card and echoes the same files under the decision.
    const submit = pending.elements.find((element) => element.tag === 'action')
      .actions.find((action) => action.value.act === 'accept')
    const ack = await transport.cardHandler({
      context: { open_message_id: 'bot-reply', open_chat_id: 'chat-1' },
      operator: { open_id: 'user-1' },
      action: { value: submit.value }
    })
    assert.equal(ack.card, undefined)
    await new Promise(setImmediate)
    await bridge.pushChains.get(sessionId)
    const resolved = JSON.parse(patches.at(-1).data.content)
    const lockedText = JSON.stringify(resolved)
    assert.ok(!lockedText.includes('"button"') && !lockedText.includes('select_static'), 'the locked approval card has no interactive components')
    const locked = JSON.stringify(resolved)
    assert.ok(locked.includes(submit.value.actLabel), 'the locked card must show the selected decision label')
    assert.ok(locked.includes('将修改 **3** 个文件'), 'the locked card must echo the approved files count')
    assert.ok(locked.includes('修改 src/main/feishuBridge.ts'), 'the locked card must echo the approved files')
    await new Promise(setImmediate)
    assert.deepEqual(responses, [[sessionId, requestId, { decision: 'accept' }, { source: 'feishu' }]], 'the decision answer must be unchanged')
  } finally {
    await bridge.stop()
  }
})

test('a command approval card shows the working directory and echoes it after a decision', async () => {
  const sessionId = 'appr-command'
  const requestId = 'request-command'
  const store = new FeishuThreadStore(join(directory, sessionId))
  store.upsert({ sessionId, chatId: 'chat-1', rootMessageId: sessionId, lastPushedSeq: 0, driver: 'feishu' })
  const responses = []
  const bridge = makeBridge(store, () => [agent], () => {}, {
    getSessionById: () => ({ id: sessionId }),
    respondToRequest: (...args) => { responses.push(args); return { handled: true } }
  })
  await bridge.start()
  const patches = []
  bridge.client.im.v1.message.patch = async request => { patches.push(request); return {} }
  try {
    bridge.handleEvent({ sessionId, seq: 1, type: 'approval_request', state: 'pending', payload: {
      requestId, kind: 'command', method: 'execCommandApproval',
      params: { command: 'pnpm run pack', cwd: '/repo/UniAgent' }
    } })
    await new Promise(setImmediate)
    const pending = JSON.parse(transport.replies.at(-1).data.content)
    const pendingText = pending.elements.map((element) => element.text?.content || '').join('\n')
    assert.ok(pendingText.includes('pnpm run pack'), 'the pending card must show the command')
    assert.ok(pendingText.includes('工作目录：`/repo/UniAgent`'), 'the pending card must show the working directory')
    const decline = pending.elements.find((element) => element.tag === 'action')
      .actions.find((action) => action.value.act === 'decline')
    const ack = await transport.cardHandler({
      context: { open_message_id: 'bot-reply', open_chat_id: 'chat-1' },
      operator: { open_id: 'user-1' },
      action: { value: decline.value }
    })
    assert.equal(ack.card, undefined)
    await new Promise(setImmediate)
    await bridge.pushChains.get(sessionId)
    const locked = JSON.stringify(JSON.parse(patches.at(-1).data.content))
    assert.ok(locked.includes(decline.value.actLabel), 'the locked card must show the selected decline label')
    assert.ok(locked.includes('pnpm run pack'), 'the locked card must echo the command')
    assert.ok(locked.includes('工作目录：`/repo/UniAgent`'), 'the locked card must echo the working directory')
    await new Promise(setImmediate)
    assert.deepEqual(responses, [[sessionId, requestId, { decision: 'denied' }, { source: 'feishu' }]], 'the decision answer must be unchanged')
  } finally {
    await bridge.stop()
  }
})

test('a received Feishu message stays handled across reconnects and app restarts', async () => {
  const stateDirectory = join(directory, 'state')
  const createSession = (config, text) => ({ id: 'unused', title: text, config })
  const first = makeBridge(new FeishuThreadStore(stateDirectory), () => [agent], createSession)
  await first.start()
  await emit(message('om-1', 'evt-1'))
  await emit(message('om-1', 'evt-redelivery'))
  assert.equal(offersFor('om-1'), 1, 'one delivery offers one config card')

  await first.stop()
  await first.start()
  await emit(message('om-1', 'evt-after-reconnect'))
  assert.equal(offersFor('om-1'), 1, 'reconnecting must not forget acknowledged messages')

  const restarted = makeBridge(new FeishuThreadStore(stateDirectory), () => [agent], createSession)
  await restarted.start()
  await emit(message('om-1', 'evt-after-restart'))
  assert.equal(offersFor('om-1'), 1, 'the stable message id must survive process restarts')
  await emit(message('om-2', 'evt-2'))
  assert.equal(offersFor('om-2'), 1, 'a genuinely new message is still accepted')
})

test('a Feishu message created before this app process is not replayed', async () => {
  const store = new FeishuThreadStore(join(directory, 'pre-start-redelivery-state'))
  store.upsert({
    sessionId: 'session-pre-start',
    chatId: 'chat-1',
    rootMessageId: 'om-pre-start-root',
    threadId: 'thread-pre-start',
    lastPushedSeq: 1,
    driver: 'feishu'
  })
  let sends = 0
  const bridge = makeBridge(
    store,
    () => [agent],
    () => { throw new Error('unexpected create') },
    {
      getSessionById: () => ({ id: 'session-pre-start' }),
      forceSend: async () => { sends += 1 }
    }
  )
  await bridge.start()
  const stale = message('om-pre-start-redelivery')
  stale.message.thread_id = 'thread-pre-start'
  stale.message.create_time = String(Date.now() - 60 * 60 * 1000)

  await emit(stale)

  assert.equal(sends, 0)
  assert.equal(store.hasHandledInbound('om-pre-start-redelivery'), true)
})

test('persistence failure prevents ACK and business side effects, then permits retry', async () => {
  const blockedDirectory = join(directory, 'not-a-directory')
  await writeFile(blockedDirectory, 'blocked')
  const store = new FeishuThreadStore(blockedDirectory)
  const bridge = makeBridge(store, () => [agent], (config, text) => ({ id: 'unused', title: text, config }))
  await bridge.start()

  await assert.rejects(transport.handler(message('om-write-failed')))
  assert.equal(store.hasHandledInbound('om-write-failed'), false)
  assert.equal(offersFor('om-write-failed'), 0)

  await rm(blockedDirectory)
  await emit(message('om-write-failed'))
  assert.equal(offersFor('om-write-failed'), 1)
})

test('a new private message is not acknowledged until an Agent can accept it', async () => {
  const stateDirectory = join(directory, 'agent-retry-state')
  let agents = []
  const bridge = makeBridge(
    new FeishuThreadStore(stateDirectory),
    () => agents,
    (config, text) => ({ id: 'unused', title: text, config })
  )
  await bridge.start()

  await assert.rejects(transport.handler(message('om-agent-retry')))
  agents = [agent]
  await emit(message('om-agent-retry'))
  assert.equal(offersFor('om-agent-retry'), 1)
})

test('a failed business acceptance remains retryable', async () => {
  const stateDirectory = join(directory, 'business-retry-state')
  const bridge = makeBridge(
    new FeishuThreadStore(stateDirectory),
    () => [agent],
    (config, text) => ({ id: 'unused', title: text, config })
  )
  await bridge.start()

  transport.failReplyOnce = true
  await assert.rejects(transport.handler(message('om-business-retry')))
  assert.equal(offersFor('om-business-retry'), 0, 'a failed card offer is not recorded')
  await emit(message('om-business-retry'))
  assert.equal(offersFor('om-business-retry'), 1, 'the retry offers the card once accepted')
})

test('a failed pending cleanup remains retryable without memory and disk divergence', async () => {
  const store = new FeishuThreadStore(join(directory, 'cleanup-retry-state'))
  store.reserveInbound('om-cleanup-retry')
  const persistInbound = store.persistInbound.bind(store)
  store.persistInbound = () => { throw new Error('temporary cleanup failure') }

  assert.throws(() => store.forgetInbound('om-cleanup-retry'))
  assert.equal(store.hasPendingInbound('om-cleanup-retry'), true)
  assert.equal(store.hasHandledInbound('om-cleanup-retry'), true)

  store.persistInbound = persistInbound
  store.forgetInbound('om-cleanup-retry')
  assert.equal(store.hasPendingInbound('om-cleanup-retry'), false)
  assert.equal(store.hasHandledInbound('om-cleanup-retry'), false)
})

test('a cleanup write failure remains retryable after Agent availability recovers', async () => {
  const store = new FeishuThreadStore(join(directory, 'cleanup-agent-retry-state'))
  const forget = store.forgetInbound.bind(store)
  store.forgetInbound = () => { throw new Error('temporary cleanup failure') }
  let agents = [agent]
  const bridge = makeBridge(
    store,
    () => agents,
    (config, text) => ({ id: 'unused', title: text, config })
  )
  await bridge.start()

  transport.failReplyOnce = true
  await assert.rejects(transport.handler(message('om-cleanup-agent-retry')))
  agents = []
  await assert.rejects(transport.handler(message('om-cleanup-agent-retry')))
  store.forgetInbound = forget
  agents = [agent]
  await emit(message('om-cleanup-agent-retry'))
  assert.equal(offersFor('om-cleanup-agent-retry'), 1)
})

test('an ambiguous persisted in-flight id is not repeated after restart', async () => {
  const stateDirectory = join(directory, 'pending-restart-state')
  const store = new FeishuThreadStore(stateDirectory)
  store.reserveInbound('om-pending-restart')
  const restartedStore = new FeishuThreadStore(stateDirectory)
  const bridge = makeBridge(
    restartedStore,
    () => [agent],
    (config, text) => ({ id: 'unused', title: text, config })
  )
  await bridge.start()

  await emit(message('om-pending-restart'))
  assert.equal(offersFor('om-pending-restart'), 0)
})

test('a completed-id write retry does not repeat the accepted business action', async () => {
  const store = new FeishuThreadStore(join(directory, 'commit-retry-state'))
  const remember = store.rememberInbound.bind(store)
  let writes = 0
  store.rememberInbound = (id) => {
    writes += 1
    if (writes === 1) throw new Error('temporary commit failure')
    remember(id)
  }
  const bridge = makeBridge(
    store,
    () => [agent],
    (config, text) => ({ id: 'unused', title: text, config })
  )
  await bridge.start()

  await assert.rejects(transport.handler(message('om-commit-retry')))
  await emit(message('om-commit-retry'))
  assert.equal(offersFor('om-commit-retry'), 1)
  assert.equal(writes, 2)
})

test('a persisted in-flight id is not executed again after process restart', async () => {
  const stateDirectory = join(directory, 'crash-fence-state')
  const store = new FeishuThreadStore(stateDirectory)
  const remember = store.rememberInbound.bind(store)
  const first = makeBridge(
    store,
    () => [agent],
    (config, text) => ({ id: 'unused', title: text, config })
  )
  store.rememberInbound = () => { throw new Error('simulated process exit before commit') }
  await first.start()
  await assert.rejects(transport.handler(message('om-crash-fence')))
  store.rememberInbound = remember

  const restarted = makeBridge(
    new FeishuThreadStore(stateDirectory),
    () => [agent],
    (config, text) => ({ id: 'unused', title: text, config })
  )
  await restarted.start()
  await emit(message('om-crash-fence'))
  assert.equal(offersFor('om-crash-fence'), 1, 'the persisted root mapping fences the card offer')
})

test('background starts reuse ready, connecting and reconnecting clients', async () => {
  const before = transport.clients.length
  const bridge = makeBridge(
    new FeishuThreadStore(join(directory, 'connection-state')),
    () => [agent],
    (config, text) => ({ id: 'session-connection', title: text, config })
  )

  await Promise.all([bridge.start(), bridge.start()])
  const clients = transport.clients.slice(before)
  assert.equal(clients.length, 1)
  const client = bridge.client
  clients[0].options.onReconnecting()
  await bridge.start()
  assert.equal(bridge.client, client, 'SDK reconnect must not be interrupted by Agent discovery')
  await bridge.stop()
  assert.equal(clients[0].closed, true)
  transport.deferReady = true
  try {
    await bridge.start()
    const pending = transport.clients.at(-1)
    await bridge.start()
    assert.equal(transport.clients.at(-1), pending, 'start() resolves before the WS handshake')
    assert.equal(pending.closed, false)
  } finally {
    transport.deferReady = false
    await bridge.stop()
    bridge.dispose()
  }
})

test('credential changes and terminal failures replace the client, notification changes do not', async () => {
  const bridge = makeBridge(new FeishuThreadStore(join(directory, 'connection-settings')), () => [agent], () => {})
  let settings = bridge.deps.getSettings()
  bridge.deps.getSettings = () => settings
  try {
    await bridge.start()
    const first = transport.clients.at(-1)
    settings = { ...settings, notifyChatId: 'another-chat' }
    await bridge.start()
    assert.equal(transport.clients.at(-1), first)
    settings = { ...settings, appSecret: 'rotated-fixture-secret' }
    await bridge.start()
    const second = transport.clients.at(-1)
    assert.notEqual(second, first)
    assert.equal(first.closed, true)
    second.options.onError(new Error('terminal failure'))
    await bridge.start()
    assert.notEqual(transport.clients.at(-1), second)
    assert.equal(second.closed, true)
    settings = { ...settings, enabled: false }
    await bridge.start()
    assert.equal(bridge.client, null)
  } finally { await bridge.stop(); bridge.dispose() }
})

test('retired connections cannot accept new messages or card actions', async () => {
  const bridge = makeBridge(new FeishuThreadStore(join(directory, 'retired-connection')), () => [agent], () => {})
  let messages = 0, actions = 0
  bridge.onInboundMessage = async () => { messages++ }
  bridge.onCardAction = async () => { actions++ }
  try {
    await bridge.start()
    const old = transport.clients.at(-1)
    await bridge.start({ force: true })
    await old.dispatcher.invoke(message('retired-message'))
    await old.dispatcher.handles['card.action.trigger']({})
    assert.equal(messages, 0)
    assert.equal(actions, 0)
    await transport.handler(message('current-message'))
    await transport.cardHandler({})
    assert.equal(messages, 1)
    assert.equal(actions, 1)
  } finally { await bridge.stop(); bridge.dispose() }
})

test('MCP HTTP uploads work while WS reconnects and stop when the Bot is disabled', async () => {
  const sessionId = 'session-http-reconnect', turn = { ts: 100 }
  const store = new FeishuThreadStore(join(directory, 'http-reconnect'))
  store.upsert({ sessionId, chatId: 'chat-1', rootMessageId: 'om-http', lastPushedSeq: 0, driver: 'feishu' })
  const bridge = makeBridge(store, () => [agent], () => {}, {
    getSessionById: () => ({ id: sessionId, config: { workdir: directory } }), getFeishuSendTurn: () => turn
  })
  const image = join(directory, 'http-reconnect.png'), file = join(directory, 'http-reconnect.html')
  await writeFile(image, 'image fixture')
  await writeFile(file, '<p>file fixture</p>')
  try {
    await bridge.start()
    transport.clients.at(-1).options.onReconnecting()
    bridge.client.im.v1.file = { create: async () => ({ file_key: 'file-fixture' }) }
    const before = transport.replies.length
    assert.deepEqual(await bridge.sendToSession(sessionId, undefined, [image, file], 100), ['http-reconnect.png', 'http-reconnect.html'])
    assert.deepEqual(transport.replies.slice(before).map(r => r.data.msg_type), ['image', 'file'])
    assert.equal(bridge.getStatus().connected, false, 'sending does not pretend inbound WS is ready')
    await bridge.stop()
    await assert.rejects(bridge.sendToSession(sessionId, undefined, [image], 100), /未连接/)
    assert.equal(transport.replies.length, before + 2)
  } finally { await bridge.stop(); bridge.dispose() }
})

test('a failed thread continuation is not acknowledged and can retry', async () => {
  const stateDirectory = join(directory, 'thread-retry-state')
  const store = new FeishuThreadStore(stateDirectory)
  store.upsert({
    sessionId: 'session-thread',
    chatId: 'chat-1',
    rootMessageId: 'om-thread-root',
    threadId: 'thread-1',
    lastPushedSeq: 0,
    driver: 'feishu'
  })
  let attempts = 0
  const bridge = makeBridge(
    store,
    () => [agent],
    () => { throw new Error('unexpected create') },
    {
      getSessionById: () => ({ id: 'session-thread', status: 'running' }),
      forceSend: async (sessionId, text, attachments, nativeContext, bubble, queueIfBusy) => {
        assert.equal(sessionId, 'session-thread')
        assertFeishuPrompt(text, 'hello')
        assert.deepEqual(attachments, [])
        assert.equal(nativeContext, undefined)
        assert.deepEqual(bubble, { source: 'feishu' })
        assert.equal(queueIfBusy, false, 'a Feishu follow-up must never fall back to the task queue')
        attempts += 1
        if (attempts === 1) throw new Error('temporary send failure')
      }
    }
  )
  await bridge.start()
  const reply = {
    ...message('om-thread-reply'),
    message: { ...message('om-thread-reply').message, thread_id: 'thread-1' }
  }

  await assert.rejects(transport.handler(reply))
  assert.equal(store.hasHandledInbound('om-thread-reply'), false, 'a rejected steer stays retryable')
  await emit(reply)
  await emit(reply)
  assert.equal(attempts, 2)
})

test('a reply to the config card continues the topic bound to its root message', async () => {
  const store = new FeishuThreadStore(join(directory, 'topic-root-reply-state'))
  store.upsert({
    sessionId: 'session-topic-root',
    chatId: 'chat-1',
    rootMessageId: 'om-topic-root',
    lastPushedSeq: 0,
    driver: 'feishu'
  })
  let sent
  const bridge = makeBridge(
    store,
    () => [agent],
    () => { throw new Error('unexpected create') },
    {
      getSessionById: () => ({ id: 'session-topic-root' }),
      forceSend: async (sessionId, text) => { sent = { sessionId, text } }
    }
  )
  await bridge.start()
  const reply = message('om-topic-followup')
  reply.message.parent_id = 'bot-config-card'
  reply.message.root_id = 'om-topic-root'

  await emit(reply)

  assert.equal(sent.sessionId, 'session-topic-root')
  assertFeishuPrompt(sent.text, 'hello')
  assert.equal(offersFor('om-topic-followup'), 0, 'an existing topic must not show the config card again')
})

test('an unbound topic reply never falls back to a new-session config card', async () => {
  const bridge = makeBridge(
    new FeishuThreadStore(join(directory, 'unbound-topic-reply-state')),
    () => [agent],
    (config, text) => ({ id: 'unexpected', title: text, config })
  )
  await bridge.start()
  const reply = message('om-unbound-topic-reply')
  reply.message.thread_id = 'thread-missing-topic'
  reply.message.parent_id = 'bot-config-card'
  reply.message.root_id = 'om-missing-topic-root'

  await emit(reply)

  assert.equal(offersFor('om-unbound-topic-reply'), 0)
})

test('a new topic root with only a thread id still shows the config card', async () => {
  const bridge = makeBridge(
    new FeishuThreadStore(join(directory, 'new-topic-thread-state')),
    () => [agent],
    (config, text) => ({ id: 'unused', title: text, config })
  )
  await bridge.start()
  const root = message('om-new-topic-root')
  root.message.thread_id = 'thread-new-topic'

  await emit(root)

  assert.equal(offersFor('om-new-topic-root'), 1)
})

test('a standalone Feishu image reaches a newly-created Agent session as an attachment', async () => {
  let created
  const bridge = makeBridge(
    new FeishuThreadStore(join(directory, 'image-topic-state')),
    () => [agent],
    (config, text, attachments) => {
      created = { text, attachments }
      return { id: 'session-image-topic', title: text, config }
    }
  )
  await bridge.start()
  await emit({
    ...message('om-image-topic'),
    message: {
      ...message('om-image-topic').message,
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img-standalone' })
    }
  })

  const offer = transport.replies.find((reply) => reply?.path?.message_id === 'om-image-topic')
  assert.ok(offer, 'an image-only message must offer session configuration')
  const card = JSON.parse(offer.data.content)
  const start = card.body.elements.find((element) => element.behaviors?.[0]?.value?.act === 'startTopic')
  await transport.cardHandler({
    action: { value: start.behaviors[0].value }
  })
  for (let i = 0; i < 200 && !created; i++) await new Promise((r) => setTimeout(r, 5))

  assert.ok(created, 'the card action must create the Agent session')
  assertFeishuPrompt(created.text, '')
  assert.equal(created.attachments.length, 1)
  assert.equal(created.attachments[0].kind, 'image')
  assert.equal(created.attachments[0].mime, 'image/png')
  assert.equal(await readFile(created.attachments[0].path, 'utf8'), 'image bytes')
})

test('a standalone Feishu file reaches a newly-created Agent session through its topic card', async t => {
  let created
  const bridge = makeBridge(new FeishuThreadStore(join(directory, 'file-topic-state')), () => [agent], (config, text, attachments) => {
    created = { text, attachments }
    return { id: 'session-file-topic', title: text, config }
  })
  t.after(() => bridge.dispose())
  await bridge.start()
  await emit({ ...message('om-file-topic'), message: { ...message('om-file-topic').message,
    message_type: 'file', content: JSON.stringify({ file_key: 'file-topic', file_name: '82610235434.pdf' }) } })
  const offer = transport.replies.find(reply => reply?.path?.message_id === 'om-file-topic')
  assert.ok(offer, 'a file-only message must offer session configuration')
  const start = JSON.parse(offer.data.content).body.elements.find(element => element.behaviors?.[0]?.value?.act === 'startTopic')
  await transport.cardHandler({ action: { value: start.behaviors[0].value } })
  for (let i = 0; i < 200 && !created; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(created, 'the file must survive the topic card selection')
  assert.equal(created.attachments[0].kind, 'file')
  assert.equal(created.attachments[0].name, '82610235434.pdf')
  assert.equal(await readFile(created.attachments[0].path, 'utf8'), '%PDF-fixture')
})

test('topic cards and session creation follow the Agent last choices when fixed defaults are cleared', async () => {
  const agent = {
    id: 'codex', name: 'Codex', adapter: 'codex', lifecycle: { availability: 'available' },
    capabilities: { permissionModes: [{ id: 'read-only' }], modelSelect: true, reasoningEffort: true },
    defaultModel: 'native', models: [
      { id: 'native', label: 'Native', efforts: ['low', 'high'], defaultEffort: 'low' },
      { id: 'last', label: 'Last', efforts: ['low', 'high'], defaultEffort: 'low' }
    ]
  }
  let created
  const bridge = new FeishuBridge({
    orchestrator: {
      createSession: config => { created = config; return { id: 'last-choice-session', title: 'Fixture', config } },
      getSessionById: () => undefined, listSessions: () => []
    },
    threadStore: new FeishuThreadStore(join(directory, 'last-choice-state')),
    getAgents: () => [agent], getAgentPref: () => ({ model: 'last', effort: 'high' }),
    getSettings: () => ({ enabled: true, appId: 'cli_1234567890abcdef', appSecret: 'secret' }),
    onStatus: () => {}
  })
  await bridge.start()
  await emit(message('om-last-choice'))
  const offer = transport.replies.find(reply => reply?.path?.message_id === 'om-last-choice')
  const elements = JSON.parse(offer.data.content).body.elements
  assert.equal(elements.find(element => element.name === 'model').initial_option, 'last')
  assert.equal(elements.find(element => element.name === 'effort').initial_option, 'high')
  const start = elements.find(element => element.behaviors?.[0]?.value?.act === 'startTopic')
  await transport.cardHandler({ action: { value: start.behaviors[0].value } })
  for (let i = 0; i < 200 && !created; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(created.model, 'last')
  assert.equal(created.effort, 'high')
})

// 统一 — the config card must (1) never create a session with a model that belongs
// to a DIFFERENT agent — each select is standalone, so switching Agent fires
// `agentChange` which resets 模型/推理强度 to the new agent's default — and (2) lock
// the card in place on 开始 so it can no longer be clicked. `codexA`/`codexB` share
// no model ids.
test('switching Agent resets its model and 开始 locks the card', async () => {
  const codexA = {
    id: 'agent-a', name: 'Agent A', adapter: 'codex', lifecycle: { availability: 'available' },
    capabilities: { permissionModes: [{ id: 'read-only' }], modelSelect: true, reasoningEffort: true },
    defaultModel: 'a-default', models: [{ id: 'a-default', label: 'A Default', efforts: ['low'] }]
  }
  const codexB = {
    id: 'agent-b', name: 'Agent B', adapter: 'codex', lifecycle: { availability: 'available' },
    capabilities: { permissionModes: [{ id: 'read-only' }], modelSelect: true, reasoningEffort: true },
    defaultModel: 'b-default', models: [{ id: 'b-default', label: 'B Default', efforts: ['high'] }]
  }
  let created
  const bridge = new FeishuBridge({
    orchestrator: {
      createSession: (config, text) => { created = { config, text }; return { id: 'session-mix', title: text, config } },
      getSessionById: () => undefined, listSessions: () => []
    },
    threadStore: new FeishuThreadStore(join(directory, 'mix-model-state')),
    getAgents: () => [codexA, codexB],
    getSettings: () => ({ enabled: true, appId: 'cli_1234567890abcdef', appSecret: 'secret' }),
    onStatus: () => {}
  })
  await bridge.start()
  await emit(message('om-mix'))
  const offer = transport.replies.find((reply) => reply?.path?.message_id === 'om-mix')
  assert.ok(offer, 'a new message offers a config card')
  const agentSelect = JSON.parse(offer.data.content).body.elements.find((e) => e.name === 'agentId')

  // Standalone Agent select fires agentChange with only its own option → resets model.
  await transport.cardHandler({
    action: { value: agentSelect.behaviors[0].value, option: 'agent-b' }
  })
  // 开始 carries no form_value — the session uses the accumulated offer selection.
  const start = { topicId: agentSelect.behaviors[0].value.topicId, act: 'startTopic' }
  const ack = await transport.cardHandler({ action: { value: start } })
  for (let i = 0; i < 200 && !created; i++) await new Promise((r) => setTimeout(r, 5))

  assert.equal(created.config.agentId, 'agent-b', 'the chosen agent is honored')
  assert.equal(created.config.model, 'b-default', 'switching to Agent B reset the model to its default')
  assert.equal(created.config.effort, 'high', 'Agent B uses the selected model default effort')
  assertFeishuPrompt(created.text, 'hello')
  // The 开始 response locks the card (2.0, no interactive components).
  assert.equal(ack.card.type, 'raw')
  assert.equal(ack.card.data.schema, '2.0')
  const locked = JSON.stringify(ack.card.data)
  assert.ok(!locked.includes('select_static') && !locked.includes('startTopic'), 'the locked card has no selects/buttons')
})

// 统一 — switching Agent on the card re-renders it (via the callback response card),
// so the 模型/推理强度 options follow the newly-chosen agent instead of staying stale.
test('changing Agent re-renders the card with that agent’s models', async () => {
  const codexA = {
    id: 'agent-a', name: 'Agent A', adapter: 'codex', lifecycle: { availability: 'available' },
    capabilities: { permissionModes: [{ id: 'read-only' }], modelSelect: true, reasoningEffort: true },
    defaultModel: 'a-default', models: [{ id: 'a-default', label: 'A Default', efforts: ['low'] }]
  }
  const codexB = {
    id: 'agent-b', name: 'Agent B', adapter: 'codex', lifecycle: { availability: 'available' },
    capabilities: { permissionModes: [{ id: 'read-only' }], modelSelect: true, reasoningEffort: true },
    defaultModel: 'b-default', models: [{ id: 'b-default', label: 'B Default', efforts: ['high'] }]
  }
  const bridge = new FeishuBridge({
    orchestrator: { createSession: (config, text) => ({ id: 'unused', title: text, config }), getSessionById: () => undefined, listSessions: () => [] },
    threadStore: new FeishuThreadStore(join(directory, 'agent-change-state')),
    getAgents: () => [codexA, codexB],
    getSettings: () => ({ enabled: true, appId: 'cli_1234567890abcdef', appSecret: 'secret' }),
    onStatus: () => {}
  })
  await bridge.start()
  await emit(message('om-change'))
  const offer = transport.replies.find((reply) => reply?.path?.message_id === 'om-change')
  const agentSelect = JSON.parse(offer.data.content).body.elements.find((e) => e.name === 'agentId')

  // A standalone select change carries only `action.option` (the new value) — no form.
  const ack = await transport.cardHandler({
    action: { value: agentSelect.behaviors[0].value, option: 'agent-b' }
  })
  assert.equal(ack.card.type, 'raw', 'an agent change returns a fresh card, not a message.patch')
  const model = ack.card.data.body.elements.find((e) => e.name === 'model')
  assert.deepEqual(model.options.map((o) => o.value), ['b-default'], 'model options now follow Agent B')
  assert.equal(model.initial_option, 'b-default', 'and default to Agent B’s model, not the stale A model')
})

test('a Feishu rich-text image reaches the bound Agent session with its caption', async () => {
  const store = new FeishuThreadStore(join(directory, 'rich-image-state'))
  store.upsert({
    sessionId: 'session-rich-image',
    chatId: 'chat-1',
    rootMessageId: 'om-rich-image-root',
    threadId: 'thread-rich-image',
    lastPushedSeq: 0,
    driver: 'feishu'
  })
  let sent
  const bridge = makeBridge(
    store,
    () => [agent],
    () => { throw new Error('unexpected create') },
    {
      getSessionById: () => ({ id: 'session-rich-image', status: 'running' }),
      forceSend: async (sessionId, text, attachments, _nativeContext, bubble, queueIfBusy) => {
        assert.deepEqual(bubble, { source: 'feishu' })
        assert.equal(queueIfBusy, false)
        sent = { sessionId, text, attachments }
      }
    }
  )
  await bridge.start()
  await emit({
    ...message('om-rich-image'),
    message: {
      ...message('om-rich-image').message,
      thread_id: 'thread-rich-image',
      message_type: 'post',
      content: JSON.stringify({
        title: '',
        content: [[
          { tag: 'text', text: '请识别这张图' },
          { tag: 'img', image_key: 'img-rich' }
        ]]
      })
    }
  })

  assert.equal(sent.sessionId, 'session-rich-image')
  assertFeishuPrompt(sent.text, '请识别这张图')
  assert.equal(sent.attachments.length, 1)
  assert.equal(sent.attachments[0].kind, 'image')
  assert.equal(await readFile(sent.attachments[0].path, 'utf8'), 'image bytes')
})

test('a Feishu continuation replies after a restart resets the event sequence', async () => {
  const store = new FeishuThreadStore(join(directory, 'sequence-reset-state'))
  store.upsert({
    sessionId: 'session-sequence-reset',
    chatId: 'chat-1',
    rootMessageId: 'om-sequence-reset-root',
    threadId: 'thread-sequence-reset',
    lastPushedSeq: 1175,
    driver: 'feishu'
  })
  const bridge = makeBridge(
    store,
    () => [agent],
    () => { throw new Error('unexpected create') },
    {
      getSessionById: () => ({ id: 'session-sequence-reset' }),
      latestAgentMessageText: () => 'reply after restart',
      forceSend: async (sessionId, text, _attachments, _nativeContext, bubble) => {
        bridge.handleEvent({ sessionId, seq: 248, ts: Date.now(), type: 'user_message', payload: { text, ...bubble } })
      }
    }
  )
  await bridge.start()
  const repliesBefore = transport.replies.length
  await emit({
    ...message('om-sequence-reset-reply'),
    message: { ...message('om-sequence-reset-reply').message, thread_id: 'thread-sequence-reset' }
  })

  bridge.handleEvent({
    sessionId: 'session-sequence-reset',
    seq: 249,
    ts: Date.now(),
    type: 'turn_completed',
    state: 'success',
    payload: {}
  })
  await new Promise(setImmediate)

  assert.equal(transport.replies.length, repliesBefore + 2, 'receipt card precedes the final answer after sequence reset')
  assert.equal(transport.replies[repliesBefore].data.msg_type, 'interactive')
  assert.equal(transport.replies.at(-1).data.msg_type, 'post')
  assert.equal(bridge.isTurnReplyDelivered('session-sequence-reset', 249), true)
  await bridge.stop()
})

test('a Feishu-driven turn folds its process card and sends a separate Markdown answer', async () => {
  const sessionId = 'session-progress-card'
  const store = new FeishuThreadStore(join(directory, 'progress-card-state'))
  store.upsert({
    sessionId, chatId: 'chat-1', rootMessageId: 'om-progress-root',
    threadId: 'thread-progress', lastPushedSeq: 0, driver: 'feishu'
  })
  const session = {
    id: sessionId, title: '优化问答卡片展示', status: 'running', createdAt: Date.now(),
    config: { agentId: 'codex', model: 'gpt-5', effort: 'high' }
  }
  const bridge = makeBridge(store, () => [agent], () => {}, {
    getSessionById: () => session,
    latestAgentMessageText: () => '已完成卡片展示。'
  })
  await bridge.start()
  const cardCreatesBefore = transport.cardCreates?.length || 0
  const repliesBefore = transport.replies.length
  const settingsBefore = transport.cardSettings?.length || 0
  const updatesBefore = transport.cardUpdates?.length || 0

  bridge.handleEvent({ sessionId, seq: 1, ts: Date.now(), type: 'turn_started', state: 'running', payload: { turnId: 'turn-progress' } })
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(transport.cardCreates.length, cardCreatesBefore + 1)
  const initial = JSON.parse(transport.cardCreates.at(-1).data.data)
  assert.equal(initial.schema, '2.0')
  assert.equal(initial.config.streaming_mode, true)
  assert.ok(JSON.stringify(initial).includes('progress_stream'), 'the running card retains the complete history')
  assert.equal(initial.config.width_mode, 'compact')
  assert.equal(initial.header, undefined, 'the progress card has no large colored header')
  assert.ok(!JSON.stringify(initial).includes('工具调用'), 'the running card no longer shows a tool panel')
  assert.equal(transport.replies.length, repliesBefore + 1, 'the progress card is the only new thread reply')
  assert.deepEqual(JSON.parse(transport.replies.at(-1).data.content), { type: 'card', data: { card_id: 'card-' + transport.cardCreates.length } })

  // Two reasoning段 + one中间 agent_message段: each new id appends after the prior段,
  // and a growing snapshot for the SAME id replaces only its own段 (no overwrite).
  bridge.handleEvent({ sessionId, seq: 2, ts: Date.now(), type: 'reasoning', state: 'running', payload: { id: 'reason-1', text: '先核对原有卡片结构。' } })
  bridge.handleEvent({ sessionId, seq: 3, ts: Date.now(), type: 'reasoning', state: 'running', payload: { id: 'reason-1', text: '先核对原有卡片结构，确认改动落在桥接层。' } })
  bridge.handleEvent({ sessionId, seq: 4, ts: Date.now(), type: 'agent_message', state: 'running', payload: { id: 'msg-1', text: '正在按顺序累积每段输出。' } })
  bridge.handleEvent({ sessionId, seq: 5, ts: Date.now(), type: 'tool_call', state: 'running', payload: { id: 'tool-1', name: 'Read', input: { token: 'private-token' } } })
  bridge.handleEvent({ sessionId, seq: 6, ts: Date.now(), type: 'tool_call', state: 'success', payload: { id: 'tool-1', name: 'Read', result: 'private-result' } })
  await new Promise((resolve) => setTimeout(resolve, 1200))

  // The 1s ticker rebuilds the whole running card via a full update so the elapsed
  // time keeps counting; the body retains the accumulated reasoning (no tool calls).
  const running = transport.cardUpdates.slice(updatesBefore)
  assert.ok(running.length >= 1, 'the 1s ticker refreshes the running card at least once')
  const ticked = JSON.parse(running.at(-1).data.card.data)
  assert.equal(ticked.config.streaming_mode, true)
  assert.equal(ticked.body.elements[1].text.content, 'codex · gpt-5 · 高')
  assert.ok(!JSON.stringify(ticked).includes(session.title), 'the session title is absent')
  assert.ok(progressStatus(ticked).includes('执行中'))
  const controls = ticked.body.elements[0]
  assert.equal(controls.tag, 'column_set')
  assert.equal(controls.flex_mode, 'none', 'status and elapsed time stay on one row')
  assert.match(controls.columns[1].elements[0].text.content, /^\d+ 秒$/)
  assert.equal(controls.horizontal_spacing, '12px')
  assert.equal(controls.columns.at(-1).padding, '0px')
  assert.equal(ticked.body.elements[2].text.lines, 16, 'the preview capacity is four times the original four lines')
  assert.equal(progressButton(ticked).text.content, '中断对话')
  assert.equal(progressButton(ticked).margin, '0px')
  const runningHistory = ticked.body.elements.find(element => element.tag === 'collapsible_panel')
  assert.equal(runningHistory.expanded, false, 'running cards default to folded records')
  assert.equal(runningHistory.header.icon.token, 'right-small-ccm_outlined')
  assert.equal(runningHistory.header.icon_expanded_angle, 90)
  const stream = JSON.stringify(ticked.body)
  assert.ok(stream.includes('思考记录'), 'history is available in the folded record')
  assert.ok(stream.includes('确认改动落在桥接层'), 'the same-id段 grows in place to its latest snapshot')
  assert.ok(stream.includes('正在按顺序累积每段输出。'), 'a new段 is appended, not overwritten')
  assert.ok(!stream.includes('先核对原有卡片结构。\\n'), 'the earlier snapshot of the same id is replaced, only the latest survives')
  assert.ok(!stream.includes('Read'), 'tool calls are not shown in the stream')
  assert.ok(!JSON.stringify(running).includes('private-token'))
  assert.ok(!JSON.stringify(running).includes('private-result'))

  bridge.handleEvent({ sessionId, seq: 7, ts: Date.now(), type: 'agent_message', state: 'success', payload: { id: 'final-answer', phase: 'final_answer', text: '已完成卡片展示。' } })
  bridge.handleEvent({ sessionId, seq: 8, ts: Date.now(), type: 'turn_completed', state: 'success', payload: {} })
  await new Promise((resolve) => setTimeout(resolve, 20))

  assert.equal(transport.replies.length, repliesBefore + 2, 'completion sends one answer after the process card')
  const finalReply = transport.replies.at(-1)
  assert.equal(finalReply.data.msg_type, 'post')
  assert.deepEqual(JSON.parse(finalReply.data.content), { zh_cn: { content: [[{ tag: 'md', text: '已完成卡片展示。' }]] } })
  assert.equal(finalReply.data.reply_in_thread, true)
  assert.equal(transport.cardSettings.length, settingsBefore + 1)
  assert.equal(JSON.parse(transport.cardSettings.at(-1).data.settings).config.streaming_mode, false)
  const completed = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.equal(completed.config.streaming_mode, false)
  assert.ok(progressStatus(completed).includes("color='green'"))
  assert.equal(progressButton(completed), undefined, 'completed cards cannot interrupt later turns')
  assert.ok(!JSON.stringify(completed).includes('已完成卡片展示。'), 'the answer is absent from the process card and summary')
  assert.ok(!JSON.stringify(completed).includes('最终回复'))
  const history = completed.body.elements.find(element => element.tag === 'collapsible_panel')
  assert.equal(history.expanded, false)
  assert.ok(JSON.stringify(history).includes('确认改动落在桥接层'))
  assert.ok(JSON.stringify(history).includes('正在按顺序累积每段输出。'), 'earlier process messages remain available')
  const sequences = [
    ...running.map((request) => request.data.sequence),
    transport.cardSettings.at(-1).data.sequence,
    transport.cardUpdates.at(-1).data.sequence
  ]
  for (let i = 1; i < sequences.length; i++) {
    assert.ok(sequences[i] > sequences[i - 1], 'every CardKit operation uses a strictly increasing sequence')
  }
  await bridge.stop()
})

function progressButton(card) {
  return card.body.elements[0].columns.flatMap(column => column.elements).find(element => element.tag === 'button')
}

function progressStatus(card) {
  return card.body.elements[0].columns[0].elements[0].content
}

test('restart delivery gate waits for the final answer, not a later approval-card watermark', async t => {
  const { bridge, sessionId, event, settle } = await progressFixture(t, 'restart-delivery')
  event('turn_started')
  await settle()
  bridge.deps.threadStore.patch(sessionId, { lastPushedSeq: 999 })
  assert.equal(bridge.isTurnReplyDelivered(sessionId, 2), false)
  let release
  const gate = new Promise(resolve => { release = resolve })
  transport.replyHook = async request => {
    if (request.data.msg_type === 'post') await gate
    return { data: { message_id: 'restart-delivered' } }
  }
  transport.clients.at(-1).options.onReconnecting()
  event('turn_completed', {}, 'success')
  await settle()
  assert.equal(bridge.isTurnReplyDelivered(sessionId, 2), false)
  release()
  await settle(); await settle()
  assert.equal(bridge.isTurnReplyDelivered(sessionId, 2), true)
  assert.equal(bridge.isTurnReplyDelivered(sessionId, 3), false)
})

async function progressFixture(t, name, { privateAssistant = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 })
  const sessionId = `session-${name}`
  const store = new FeishuThreadStore(join(directory, name))
  store.upsert({ sessionId, chatId: 'chat-1', rootMessageId: `root-${name}`, lastPushedSeq: 0, driver: 'feishu',
    replyInThread: privateAssistant ? false : undefined })
  const session = { id: sessionId, title: name, status: 'running', config: { agentId: 'codex' } }
  const turn = { ts: Date.now() }
  let answer = '第一轮的最终回复'
  const bridge = makeBridge(store, () => [agent], () => {}, {
    getSessionById: () => session,
    latestAgentMessageText: () => answer,
    getFeishuSendTurn: () => turn
  })
  const settle = () => new Promise(setImmediate)
  const advance = async (milliseconds) => {
    for (let remaining = milliseconds; remaining > 0; remaining -= 1000) {
      t.mock.timers.tick(Math.min(1000, remaining))
      await settle()
    }
  }
  let seq = 0
  const event = (type, payload = {}, state = 'running') => {
    bridge.handleEvent({ sessionId, seq: ++seq, ts: Date.now(), type, state, payload })
  }
  t.after(async () => {
    transport.cardUpdateHook = undefined
    transport.cardSettingsHook = undefined
    transport.replyHook = undefined
    transport.failReplyOnce = false
    await bridge.stop()
  })
  await bridge.start()
  const direct = []
  if (privateAssistant) {
    session.config.assistantSnapshot = {}
    bridge.deps.createAssistantSession = async () => { throw new Error('unexpected_session_creation') }
    bridge.client.im.v1.message.create = async request => {
      direct.push(request)
      return { data: { message_id: `${name}-direct-${direct.length}` } }
    }
  }
  return { sessionId, session, bridge, settle, advance, event, direct, setAnswer: (value) => { answer = value } }
}

test('a post-completion supplement sends its final text without reopening the Feishu progress card', async t => {
  const { sessionId, bridge, event, settle, advance } = await progressFixture(t, 'post-completion')
  event('turn_started', { turnId: 'original' })
  event('turn_completed', {}, 'success')
  await settle()
  const repliesBefore = transport.replies.length
  const cardsBefore = transport.cardCreates.length
  event('reasoning', { postCompletion: true, text: '后台推理' })
  event('agent_message', { postCompletion: true, text: '后台命令' })
  event('agent_message', { postCompletion: true, phase: 'final_answer', text: '旁路回复', channel: 'side' }, 'success')
  event('agent_message', { postCompletion: true, phase: 'final_answer', text: '后台命令已停止。' }, 'success')
  await settle()
  await advance(2000)
  assert.equal(bridge.progressCards.has(sessionId), false)
  assert.equal(transport.cardCreates.length, cardsBefore)
  const replies = transport.replies.slice(repliesBefore)
  assert.equal(replies.length, 1)
  assert.equal(replies[0].data.msg_type, 'post')
  assert.equal(JSON.parse(replies[0].data.content).zh_cn.content[0][0].text, '**补充信息**\n\n后台命令已停止。')
  event('user_message', { source: 'feishu', text: '继续检查' })
  event('turn_started', { turnId: 'next' })
  await settle()
  assert.equal(transport.cardCreates.length, cardsBefore + 1, 'the next user turn gets its own card')
})

test('Feishu receipt reacts and sends one card before attachments or Agent startup, then shows failure in place', async t => {
  const { sessionId, bridge, settle, advance, event } = await progressFixture(t, 'receipt-before-start')
  const reactions = [], removed = []
  bridge.client.im.v1.messageReaction.create = async request => {
    reactions.push(request)
    return { data: { reaction_id: 'early-reaction' } }
  }
  bridge.client.im.v1.messageReaction.delete = async request => { removed.push(request) }
  let releaseDownload, submitted = false
  bridge.downloadAttachments = () => new Promise(resolve => { releaseDownload = resolve })
  bridge.deps.orchestrator.forceSend = async () => {
    submitted = true
    event('user_message', { source: 'feishu', text: 'hello' })
  }
  const cardsBefore = transport.cardCreates?.length || 0
  const repliesBefore = transport.replies.length
  const inbound = transport.handler({
    ...message('receipt-before-start'),
    message: { ...message('receipt-before-start').message, root_id: 'root-receipt-before-start' }
  })
  try {
    await settle()
    assert.equal(submitted, false, 'attachment preparation is still pending')
    assert.equal(reactions.length, 1, 'the original bubble is reacted to before preparation')
    assert.equal(reactions[0].path.message_id, 'receipt-before-start')
    assert.equal(transport.cardCreates.length, cardsBefore + 1, 'receipt creates the card without a provider event')
    const progress = bridge.progressCards.get(sessionId)
    assert.ok(progress.messageId, 'the card has reached Feishu while preparation is pending')
    assert.match(transport.cardCreates.at(-1).data.data, /已收到/)
    const startedAt = progress.startedAt
    await advance(3000)
    releaseDownload([])
    await inbound
    event('turn_started', { turnId: 'late-provider-turn' })
    await settle()
    assert.equal(bridge.progressCards.get(sessionId), progress, 'formal startup reuses the receipt card')
    assert.equal(progress.startedAt, startedAt, 'elapsed time includes preparation')
    assert.equal(progress.turnId, 'late-provider-turn')
    event('error', { message: 'Antigravity session/resume TLS handshake timeout' }, 'failed')
    event('turn_completed', {}, 'failed')
    await settle()
    const failed = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
    assert.equal(transport.cardUpdates.at(-1).path.card_id, progress.cardId)
    assert.match(progressStatus(failed), /未完成/)
    assert.match(JSON.stringify(failed), /TLS handshake timeout/)
    assert.equal(transport.cardCreates.length, cardsBefore + 1)
    assert.equal(transport.replies.length, repliesBefore + 1, 'failure is shown in the card without a second reply')
    assert.equal(removed.length, 1)
    assert.equal(bridge.finishingCards.size, 0)
  } finally {
    releaseDownload?.([])
    await inbound
  }
})

test('a rejected Feishu submission finishes its receipt card and remains retryable', async t => {
  const { bridge, settle } = await progressFixture(t, 'receipt-rejected')
  bridge.deps.orchestrator.forceSend = async () => { throw new Error('connection preparation failed') }
  const inbound = {
    ...message('receipt-rejected'),
    message: { ...message('receipt-rejected').message, root_id: 'root-receipt-rejected' }
  }
  const before = transport.replies.length
  await assert.rejects(transport.handler(inbound), /connection preparation failed/)
  await settle()
  assert.equal(bridge.deps.threadStore.hasHandledInbound('receipt-rejected'), false)
  const failed = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.match(progressStatus(failed), /未完成/)
  assert.match(JSON.stringify(failed), /connection preparation failed/)
  assert.equal(transport.replies.length, before + 1)
  assert.equal(bridge.progressCards.size, 0)
  assert.equal(bridge.finishingCards.size, 0)
})

test('failure before turn_started finishes even a receipt card whose creation is still pending', async t => {
  const { bridge, sessionId, settle, event } = await progressFixture(t, 'receipt-fast-failure')
  const create = bridge.client.cardkit.v1.card.create
  let releaseCreate
  bridge.client.cardkit.v1.card.create = request => new Promise(resolve => {
    releaseCreate = async () => resolve(await create(request))
  })
  const before = transport.replies.length
  bridge.downloadAttachments = async () => []
  bridge.deps.orchestrator.forceSend = async () => {
    event('error', { message: 'Antigravity session/new 超时' }, 'failed')
    event('turn_completed', {}, 'failed')
  }
  try {
    await transport.handler({
      ...message('receipt-fast-failure'),
      message: { ...message('receipt-fast-failure').message, root_id: 'root-receipt-fast-failure' }
    })
    await settle()
    const progress = [...bridge.finishingCards][0]
    assert.equal(progress.sessionId, sessionId)
    assert.equal(progress.messageId, undefined)
    await releaseCreate()
    await settle()
    const failed = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
    assert.match(progressStatus(failed), /未完成/)
    assert.match(JSON.stringify(failed), /session\/new 超时/)
    assert.equal(transport.replies.length, before + 1)
    assert.equal(bridge.finishingCards.size, 0)
  } finally { await releaseCreate?.() }
})

test('compact assistant cards retain native reasoning selections without uploading icons', async t => {
  const { session, bridge, event, settle, advance } = await progressFixture(t, 'compact-icons', { privateAssistant: true })
  const uploadsBefore = transport.iconUploads?.length || 0
  event('turn_started')
  await settle()
  const initial = JSON.parse(transport.cardCreates.at(-1).data.data)
  assert.equal(initial.body.elements[1].text.content, 'codex')
  assert.equal(transport.iconUploads?.length || 0, uploadsBefore)
  for (const [config, label] of [
    [{ agentId: 'codex', model: 'gpt-5', effort: 'xhigh' }, 'codex · gpt-5 · 极高'],
    [{ agentId: 'kimi', model: 'kimi-k2', kimiThinking: 'adaptive', effort: 'high' }, 'kimi · kimi-k2 · adaptive'],
    [{ agentId: 'zcode', zcodeModelSelection: { modelId: 'gpt-5', options: { reasoningLevel: 'off' } }, effort: 'high' }, 'zcode · gpt-5 · 关闭']
  ]) {
    session.config = config
    await advance(1000)
    assert.ok(transport.cardUpdates.at(-1).data.card.data.includes(label))
  }
  event('approval_request', {
    requestId: 'compact-confirm', kind: 'question', method: 'item/tool/requestUserInput',
    params: { questions: [{ id: 'q', question: '继续执行？' }] }
  }, 'pending')
  await advance(1000)
  const waiting = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.ok(progressStatus(waiting).includes('等待你的确认'))
  assert.ok(progressStatus(waiting).includes("color='orange'"))
  await bridge.start({ force: true })
  await settle()
  event('turn_completed', {}, 'failed')
  await advance(1000)
  const failed = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.match(progressStatus(failed), /未完成/)
  assert.ok(progressStatus(failed).includes("color='red'"))
  assert.equal(progressButton(failed), undefined)
  assert.equal(failed.body.elements.find(element => element.tag === 'collapsible_panel').expanded, false)
  event('turn_started')
  await settle()
  assert.equal(transport.iconUploads?.length || 0, uploadsBefore, 'reconnecting and later turns need no icon uploads')
})

test('accepted Feishu additions close only the old card and continue in a new card', async t => {
  const { sessionId, bridge, event, settle, advance } = await progressFixture(t, 'card-continued')
  let interrupts = 0
  bridge.deps.orchestrator.interrupt = () => { interrupts++ }
  event('turn_started', { turnId: 'provider-turn' })
  event('reasoning', { id: 'before', text: '补充前的思考记录' })
  await settle()
  const previous = bridge.progressCards.get(sessionId)
  const previousCard = previous.cardId
  const oldButton = progressButton(JSON.parse(transport.cardCreates.at(-1).data.data))
  const repliesBefore = transport.replies.length
  event('user_message', { source: 'feishu', text: '未接受的新输入' })
  event('user_message', { source: 'mcp', text: '内部追加', appendedToTurn: true })
  await settle()
  assert.equal(bridge.progressCards.get(sessionId), previous, 'only an accepted Feishu addition rotates the card')
  await advance(1000)
  event('user_message', { source: 'feishu', text: '补充要求', appendedToTurn: true })
  await settle()
  const next = bridge.progressCards.get(sessionId)
  assert.notEqual(next.replyUuid, previous.replyUuid)
  assert.equal(next.turnId, 'provider-turn', 'the new card keeps the active provider turn')
  assert.equal(next.startedAt, Date.now(), 'the new card resets elapsed time')
  assert.equal(interrupts, 0, 'changing the progress card does not stop the provider')
  assert.equal(transport.replies.length, repliesBefore + 1, 'the previous card sends no extra final answer')
  const stopped = JSON.parse(transport.cardUpdates.findLast(request => request.path.card_id === previousCard).data.card.data)
  assert.ok(progressStatus(stopped).includes('已中断'))
  assert.ok(JSON.stringify(stopped).includes('补充前的思考记录'))
  assert.equal(progressButton(stopped), undefined)
  assert.equal((await transport.cardHandler({
    messageId: 'bot-reply', chatId: 'chat-1', operator: { openId: 'user-1' },
    action: { tag: 'button', value: oldButton.behaviors[0].value }
  })).toast.type, 'error', 'the previous button cannot stop the continued conversation')
  event('reasoning', { id: 'after', text: '补充后的思考记录' })
  await advance(1000)
  const continued = JSON.parse(transport.cardUpdates.findLast(request => request.path.card_id === next.cardId).data.card.data)
  assert.ok(JSON.stringify(continued).includes('补充后的思考记录'))
  assert.ok(!JSON.stringify(continued).includes('补充前的思考记录'))
  const frozen = JSON.parse(transport.cardUpdates.findLast(request => request.path.card_id === previousCard).data.card.data)
  assert.ok(!JSON.stringify(frozen).includes('补充后的思考记录'))
  event('turn_completed', {}, 'success')
  await settle()
  assert.equal(transport.replies.length, repliesBefore + 2, 'only the latest card sends the completed turn answer')
  assert.equal(bridge.finishingCards.size, 0)
})

test('answering an async question preserves the running card, elapsed time and earlier history', async t => {
  const { sessionId, bridge, event, settle, advance } = await progressFixture(t, 'question-history')
  event('turn_started', { turnId: 'provider-turn' })
  event('agent_message', { id: 'first', phase: 'commentary', text: '答复前已核对任务状态。' }, 'success')
  await settle()
  const previous = bridge.progressCards.get(sessionId)
  const createdBefore = transport.cardCreates.length
  await advance(4000)
  event('user_message', { source: 'feishu', text: '回答 Agent 提问：继续', appendedToTurn: true, asyncQuestion: true })
  event('agent_message', { id: 'second', phase: 'commentary', text: '收到答复，继续查询已有数据。' }, 'success')
  await advance(1000)
  assert.equal(bridge.progressCards.get(sessionId), previous, 'a question answer must not supersede the running card')
  assert.equal(transport.cardCreates.length, createdBefore, 'answering does not create a second process card')
  const running = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.equal(running.body.elements[0].columns[1].elements[0].text.content, '5 秒', 'elapsed time continues from the original turn')
  assert.equal(running.body.elements[2].text.content, '收到答复，继续查询已有数据。')
  const history = running.body.elements.find(element => element.tag === 'collapsible_panel')
  assert.ok(history.header.title.content.includes('思考记录 · 2条'))
  assert.equal(history.elements[0].content, '答复前已核对任务状态。\n\n---\n\n收到答复，继续查询已有数据。')
  assert.equal(history.expanded, false)
  event('turn_completed', {}, 'success')
  await settle()
  const completed = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.equal(completed.body.elements.find(element => element.tag === 'collapsible_panel').elements[0].content, history.elements[0].content,
    'both process entries remain available after completion')
})

test('continued cards wait for the previous card message before appearing', async t => {
  const { bridge, sessionId, event, settle, advance } = await progressFixture(t, 'card-continued-order')
  const createdBefore = transport.cardCreates.length
  let acceptPrevious
  transport.replyHook = request => new Promise(resolve => {
    acceptPrevious = () => {
      transport.replies.push(request)
      resolve({ data: { message_id: 'previous-card-message' } })
    }
  })
  event('turn_started', { turnId: 'provider-turn' })
  await settle()
  const previous = bridge.progressCards.get(sessionId)
  event('user_message', { source: 'feishu', text: '补充要求', appendedToTurn: true })
  await advance(1000)
  assert.equal(transport.cardCreates.length, createdBefore + 1, 'the new card cannot overtake an unfinished send')
  transport.replyHook = undefined
  acceptPrevious()
  await settle()
  await advance(1000)
  assert.equal(previous.messageId, 'previous-card-message')
  assert.equal(transport.cardCreates.length, createdBefore + 2)
  assert.ok(bridge.progressCards.get(sessionId).messageId, 'the new card is sent after its predecessor')
})

test('assistant private final replies retry without rewriting the folded card or replaying answers', async t => {
  const { sessionId, session, bridge, event, settle, advance, direct, setAnswer } = await progressFixture(t, 'assistant-final-retry', { privateAssistant: true })
  event('turn_started')
  event('reasoning', { id: 'r', text: '正在核对任务状态。' })
  const answer = '# 任务进展\n\n- **已完成**：飞书回复\n\n' + '保留完整回答。'.repeat(600)
  setAnswer(answer)
  event('agent_message', { id: 'final', text: answer }, 'success')
  await settle()
  const create = bridge.client.im.v1.message.create
  const attempts = []
  bridge.client.im.v1.message.create = async request => {
    attempts.push(request.data.uuid)
    if (attempts.length === 1) throw new Error('temporary send failure')
    return create(request)
  }
  event('turn_completed', {}, 'success')
  await settle()
  const completed = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.equal(completed.body.elements.find(element => element.tag === 'collapsible_panel').expanded, false)
  assert.ok(JSON.stringify(completed).includes('正在核对任务状态。'))
  assert.ok(!JSON.stringify(completed).includes('保留完整回答。'))
  assert.equal(bridge.finishingCards.size, 1, 'the failed answer stays pending after the card completes')
  bridge.deps.threadStore.remove(sessionId)
  session.assistantEndReason = 'new'
  const updates = transport.cardUpdates.length
  await advance(5000)
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0], attempts[1], 'retries share one final-message UUID')
  assert.equal(transport.cardUpdates.length, updates, 'a final-message retry does not rewrite the completed card')
  const reply = direct.at(-1)
  assert.equal(reply.params.receive_id_type, 'chat_id')
  assert.equal(reply.data.msg_type, 'post')
  assert.equal(JSON.parse(reply.data.content).zh_cn.content[0][0].text, answer, 'Markdown answers are not clipped to card limits')
  assert.equal(bridge.deps.threadStore.bySession(sessionId), undefined, 'a /new switch cannot replace the snapshotted reply target')
  assert.equal(bridge.finishingCards.size, 0)
  const sent = direct.length
  await bridge.start({ force: true })
  await advance(5000)
  assert.equal(direct.length, sent, 'reconnect does not resend a delivered answer')
})

test('the interrupt button stops only its bound active turn and remains safe during CardKit failures', async (t) => {
  const { sessionId, session, bridge, event, settle, advance } = await progressFixture(t, 'card-interrupt')
  let interrupts = 0
  let stopFailure = false
  bridge.deps.orchestrator.interrupt = (id) => {
    assert.equal(id, sessionId)
    if (stopFailure) throw new Error('interrupt transport unavailable')
    interrupts++
    session.status = 'cancelling'
    for (const requestId of ['question-1', 'approval-1']) event('approval_request', { requestId, kind: 'question' }, 'cancelled')
  }
  event('turn_started')
  await settle()
  const initial = JSON.parse(transport.cardCreates.at(-1).data.data)
  const button = progressButton(initial)
  assert.equal(button.tag, 'button', 'the stop control remains available outside the history panel')
  assert.equal(button.type, 'danger')
  assert.equal(button.size, 'tiny')
  assert.equal(button.disabled, false)
  const click = {
    messageId: 'bot-reply', chatId: 'chat-1', operator: { openId: 'user-1' },
    action: { tag: 'button', value: button.behaviors[0].value }
  }
  for (const invalid of [
    { ...click, messageId: 'another-message' },
    { ...click, chatId: 'another-chat' },
    { ...click, action: { ...click.action, value: { ...click.action.value, progressId: 'older-turn' } } },
    { ...click, action: { ...click.action, value: { ...click.action.value, sessionId: 'another-session' } } }
  ]) assert.equal((await transport.cardHandler(invalid)).toast.type, 'error')
  for (const status of ['idle', 'completed', 'error', 'archived']) {
    session.status = status
    assert.equal((await transport.cardHandler(click)).toast.type, 'error')
  }
  session.status = 'running'
  session.handoffId = 'unactivated-tool-session'
  assert.equal((await transport.cardHandler(click)).toast.type, 'error')
  delete session.handoffId
  stopFailure = true
  assert.equal((await transport.cardHandler(click)).toast.type, 'error', 'an interrupt failure is visible and retryable')
  assert.equal(interrupts, 0)
  stopFailure = false

  // A provider may report its formal turn ID after the card was already sent.
  event('turn_started', { turnId: 'provider-turn' })
  session.status = 'awaiting-approval'
  bridge.pending.set(sessionId + '/question-1', { sessionId, requestId: 'question-1' })
  bridge.pendingApprovals.set(sessionId + '/approval-1', { sessionId, requestId: 'approval-1' })
  bridge.deps.threadStore.patch(sessionId, { pendingRequestId: 'question-1' })
  transport.cardSettingsHook = () => ({ code: 99991400, msg: 'temporary service failure' })
  const ack = await transport.cardHandler(click)
  assert.equal(ack.toast.type, 'info')
  assert.equal(ack.card, undefined, 'the callback must not overwrite a streaming CardKit entity')
  assert.equal(interrupts, 1, 'stopping the session does not wait for CardKit')
  await settle()
  await transport.cardHandler(click)
  assert.equal(interrupts, 1, 'duplicate deliveries do not repeat the interrupt')
  assert.equal([...bridge.pending.values()].some(request => request.sessionId === sessionId), false)
  assert.equal([...bridge.pendingApprovals.values()].some(request => request.sessionId === sessionId), false)
  assert.equal(bridge.deps.threadStore.bySession(sessionId).pendingRequestId, undefined)

  transport.cardSettingsHook = undefined
  await advance(5000)
  const stopping = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.equal(stopping.config.streaming_mode, false, 'streaming closes before the button state changes')
  assert.equal(progressButton(stopping).disabled, true)
  assert.equal(progressButton(stopping).text.content, '中断中')
  assert.ok(progressStatus(stopping).includes('正在中断'))
  assert.ok(progressStatus(stopping).includes("color='orange'"))
  const closedSequence = transport.cardSettings.at(-1).data.sequence
  assert.ok(transport.cardUpdates.at(-1).data.sequence > closedSequence)
  event('reasoning', { id: 'late', text: '中断前已产生的输出' })
  await advance(1000)
  assert.equal(progressButton(JSON.parse(transport.cardUpdates.at(-1).data.card.data)).disabled, true)
  event('turn_completed', {}, 'cancelled')
  await settle()
  const stopped = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.ok(progressStatus(stopped).includes('已中断'))
  assert.ok(progressStatus(stopped).includes("color='grey'"))
  assert.equal(progressButton(stopped), undefined)
  assert.ok(JSON.stringify(stopped).includes('中断前已产生的输出'))

  session.status = 'queued'
  event('turn_started', { turnId: 'next-turn' })
  await settle()
  assert.equal((await transport.cardHandler(click)).toast.type, 'error', 'an old card cannot stop the next turn')
  assert.equal(interrupts, 1)
  const next = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  await transport.cardHandler({ ...click, action: { ...click.action, value: progressButton(next).behaviors[0].value } })
  assert.equal(interrupts, 2, 'the current card also stops a session with queued messages')
})

test('interrupting invalidates queued approvals and late approval delivery results', async (t) => {
  const { sessionId, session, bridge, event, settle } = await progressFixture(t, 'card-interrupt-approval')
  bridge.deps.orchestrator.interrupt = () => { session.status = 'cancelling' }
  for (const inFlight of [false, true]) {
    session.status = 'running'
    event('turn_started')
    await settle()
    const card = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
    let release
    if (inFlight) transport.replyHook = () => new Promise((resolve) => { release = resolve })
    else bridge.enqueuePush(sessionId, () => new Promise((resolve) => { release = resolve }))
    await settle()
    const attemptsBefore = transport.cardReplyAttempts
    event('approval_request', {
      requestId: `question-${inFlight}`, kind: 'question', method: 'item/tool/requestUserInput',
      params: { questions: [{ id: 'q', question: '继续执行？' }] }
    }, 'pending')
    await settle()
    try {
      await transport.cardHandler({
        messageId: 'bot-reply', chatId: 'chat-1',
        action: { tag: 'button', value: progressButton(card).behaviors[0].value }
      })
      event('turn_completed', {}, 'cancelled')
    } finally {
      release?.({ data: { message_id: 'late-approval', thread_id: 'thread-1' } })
      transport.replyHook = undefined
    }
    await settle()
    assert.equal(transport.cardReplyAttempts, attemptsBefore + Number(inFlight), 'an approval still queued at interruption must not be sent')
    assert.equal(bridge.pending.has(sessionId), false)
    assert.equal(bridge.deps.threadStore.bySession(sessionId).pendingRequestId, undefined, 'a late reply must not restore the cancelled request')
  }
})

test('connection reinitialization preserves the card, elapsed time, sequence and offline output', async (t) => {
  const fixture = await progressFixture(t, 'card-reconnect')
  const { bridge, event, settle, advance, sessionId } = fixture
  const repliesBefore = transport.replies.length
  const createsBefore = transport.cardCreates?.length || 0
  event('turn_started', { threadId: 'thread-reconnect' })
  await settle()
  const first = transport.cardUpdates.at(-1)
  event('turn_started', { turnId: 'turn-reconnect', threadId: 'thread-reconnect' })
  await settle()
  const previousWs = transport.clients.at(-1)
  previousWs.options.onReconnecting()
  event('reasoning', { id: 'offline', text: '断线期间继续产生的思考' })
  await advance(2000)
  await bridge.start({ force: true })
  await settle()
  previousWs.options.onError(new Error('obsolete connection'))
  await advance(1000)
  const resumed = transport.cardUpdates.at(-1)
  assert.equal(bridge.getStatus().connected, true, 'old callbacks cannot change the new connection')
  assert.equal(transport.cardCreates.length, createsBefore + 1)
  assert.equal(transport.replies.length, repliesBefore + 1)
  assert.equal(resumed.path.card_id, first.path.card_id)
  assert.ok(resumed.data.sequence > first.data.sequence)
  assert.ok(resumed.data.card.data.includes('断线期间继续产生的思考'))
  assert.ok(resumed.data.card.data.includes('3 秒'), 'restart preserves the original start time')
  const logs = transport.logs.filter((entry) => entry.sessionId === sessionId)
  const resumedLog = logs.find((entry) => entry.kind === 'feishu_progress_resumed' && entry.data.cardId === first.path.card_id)
  assert.equal(resumedLog.data.turnId, 'turn-reconnect', 'the formal start event fills in the missing turn ID')
  assert.equal(resumedLog.data.processId, process.pid)
  assert.equal(resumedLog.data.replyUuid, transport.replies.at(-1).data.uuid)
  assert.ok(resumed.data.sequence > resumedLog.data.sequence, 'card updates advance after the recorded reconnect state')
})

test('a blocked message send cannot block progress card ticks or completion', async (t) => {
  const { bridge, event, settle, advance, sessionId } = await progressFixture(t, 'card-independent')
  event('turn_started')
  await settle()
  const before = transport.cardUpdates.length
  let release
  transport.replyHook = request => {
    if (request.data.msg_type === 'text') return new Promise((resolve) => { release = resolve })
    transport.replies.push(request)
    return { data: { message_id: 'independent-final' } }
  }
  const sending = bridge.sendToSession(sessionId, 'caption', [], Date.now())
  await settle()
  try {
    assert.equal(typeof release, 'function', 'the ordinary reply is still in flight')
    await advance(2000)
    assert.ok(transport.cardUpdates.length >= before + 2)
    event('turn_completed', {}, 'success')
    await settle()
    const completed = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
    assert.ok(progressStatus(completed).includes('已完成'))
    assert.equal(completed.body.elements.find(element => element.tag === 'collapsible_panel').expanded, false)
  } finally {
    release?.({ data: { message_id: 'caption-message' } })
    await sending
  }
})

test('a hung CardKit request times out, logs metadata and recovers without replaying late results', async (t) => {
  const { event, settle, advance, sessionId } = await progressFixture(t, 'card-timeout')
  event('turn_started')
  await settle()
  let resolveLate
  transport.cardUpdateHook = () => new Promise((resolve) => { resolveLate = resolve })
  event('reasoning', { id: 'private', text: 'private-prompt-and-token' })
  await advance(1000)
  const pending = transport.cardUpdates.at(-1)
  await advance(15_000)
  const logs = () => transport.logs.filter((entry) => entry.sessionId === sessionId)
  const failure = logs().find((entry) => entry.kind === 'feishu_progress_request_failed')
  assert.equal(failure.data.failureKind, 'timeout')
  assert.equal(failure.data.operation, 'update_card')
  assert.equal(failure.data.durationMs, 15_000)
  assert.equal(failure.data.cardId, pending.path.card_id)
  transport.cardUpdateHook = undefined
  await advance(5000)
  const recovered = transport.cardUpdates.at(-1)
  assert.ok(recovered.data.sequence > pending.data.sequence)
  assert.equal(recovered.path.card_id, pending.path.card_id)
  assert.ok(logs().some((entry) => entry.kind === 'feishu_progress_recovered'))
  assert.ok(!JSON.stringify(logs()).includes('private-prompt-and-token'))
  const count = transport.cardUpdates.length
  resolveLate({})
  await settle()
  assert.equal(transport.cardUpdates.length, count, 'a late response cannot restart the expired worker')
})

test('a failed card completion cannot block final messages or mix newer turns on reconnect', async (t) => {
  const { bridge, event, settle, advance, setAnswer } = await progressFixture(t, 'card-final-retry')
  event('turn_started', { turnId: 'first' })
  await settle()
  const firstCardId = transport.cardUpdates.at(-1).path.card_id
  await advance(2000)
  transport.clients.at(-1).options.onReconnecting()
  transport.cardUpdateHook = (request) => request.path.card_id === firstCardId
    ? { code: 99991400, msg: 'temporary service failure' } : {}
  event('turn_completed', {}, 'success')
  await settle()
  const firstReply = transport.replies.at(-1)
  assert.equal(firstReply.data.msg_type, 'post')
  assert.ok(firstReply.data.content.includes('第一轮的最终回复'), 'the answer does not wait for a CardKit retry')
  setAnswer('第二轮的回复')
  event('turn_started', { turnId: 'second' })
  await settle()
  transport.cardUpdateHook = undefined
  await bridge.start({ force: true })
  await settle()
  await advance(5000)
  const firstFinal = transport.cardUpdates.filter((request) => request.path.card_id === firstCardId).at(-1)
  assert.ok(!firstFinal.data.card.data.includes('第一轮的最终回复'))
  assert.ok(!firstFinal.data.card.data.includes('第二轮的回复'))
  assert.ok(firstFinal.data.card.data.includes('2 秒'))
  assert.equal(JSON.parse(firstFinal.data.card.data).config.streaming_mode, false)
  assert.equal(transport.replies.filter(request => request.data.uuid === firstReply.data.uuid).length, 1,
    'card retries do not send the final answer again')
  assert.equal(transport.cardSettings.filter((request) => request.path.card_id === firstCardId).length, 1,
    'successful stream closure is preserved across retries')
})

test('retrying a failed card send reuses the created card entity', async (t) => {
  const { event, settle, advance } = await progressFixture(t, 'card-send-retry')
  const createsBefore = transport.cardCreates?.length || 0
  transport.failReplyOnce = true
  event('turn_started')
  await settle()
  const cardId = `card-${transport.cardCreates.length}`
  await advance(5000)
  assert.equal(transport.cardCreates.length, createsBefore + 1)
  assert.equal(JSON.parse(transport.replies.at(-1).data.content).data.card_id, cardId)
  assert.equal(transport.cardUpdates.at(-1).path.card_id, cardId)
})

test('a card send receipt survives a deadline and same-Bot reconnect without rebinding', async (t) => {
  const { bridge, event, settle, advance, sessionId } = await progressFixture(t, 'card-late-receipt')
  let resolveSend
  let sends = 0
  transport.replyHook = () => { sends++; return new Promise(resolve => { resolveSend = resolve }) }
  event('turn_started')
  await settle()
  await advance(15_000)
  await bridge.start({ force: true })
  resolveSend({ data: { message_id: 'accepted-before-reconnect', thread_id: 'thread-1' } })
  await settle()
  await advance(5000)
  assert.equal(sends, 1, 'the accepted card entity must not be bound twice')
  assert.equal(bridge.progressCards.get(sessionId).messageId, 'accepted-before-reconnect')
  assert.ok(transport.cardUpdates.some(request => request.path.card_id === bridge.progressCards.get(sessionId).cardId))
})

test('stopping the Bot discards late card receipts', async (t) => {
  const { bridge, event, settle, sessionId } = await progressFixture(t, 'card-stopped-receipt')
  let resolveSend
  transport.replyHook = () => new Promise(resolve => { resolveSend = resolve })
  event('turn_started')
  await settle()
  const progress = bridge.progressCards.get(sessionId)
  await bridge.stop()
  resolveSend({ data: { message_id: 'obsolete-receipt', thread_id: 'thread-1' } })
  await settle()
  assert.equal(progress.messageId, undefined)
  assert.equal(bridge.progressCards.size, 0)
})

test('a permanent card binding rejection stops retries and sends the failed turn result once', async (t) => {
  const { bridge, event, settle, advance, sessionId } = await progressFixture(t, 'card-permanent')
  let sends = 0
  transport.replyHook = request => {
    if (request.data.msg_type === 'interactive') {
      sends++
      throw Object.assign(new Error('HTTP 400'), { response: {
        status: 400, data: { code: 230099, msg: 'Failed to create card content, ext=ErrCode: 200780; ErrMsg: card binding biz count over limit;' }
      } })
    }
    transport.replies.push(request)
    return { data: { message_id: 'fallback-final' } }
  }
  event('turn_started')
  await settle()
  await advance(120_000)
  assert.equal(sends, 1)
  assert.equal(bridge.progressCards.get(sessionId).timer, undefined)
  event('error', { message: '保留本轮失败原因' }, 'failed')
  event('turn_completed', {}, 'failed')
  await settle()
  const fallback = transport.replies.at(-1)
  assert.equal(fallback.data.msg_type, 'post')
  assert.ok(fallback.data.content.includes('保留本轮失败原因'))
  const count = transport.replies.length
  await bridge.start({ force: true })
  await advance(60_000)
  assert.equal(transport.replies.length, count)
})

test('transient CardKit failures have a finite retry budget and keep the original final result', async (t) => {
  const { bridge, event, settle, advance, setAnswer } = await progressFixture(t, 'card-retry-limit')
  const repliesBefore = transport.replies.length
  event('turn_started')
  await settle()
  const cardId = transport.cardUpdates.at(-1).path.card_id
  let failures = 0
  transport.cardUpdateHook = request => {
    if (request.path.card_id !== cardId) return {}
    failures++
    throw Object.assign(new Error('DNS unavailable'), { code: 'ENOTFOUND' })
  }
  event('turn_completed', {}, 'success')
  await settle()
  setAnswer('第二轮的内容不应出现在第一轮兜底回复')
  event('turn_started')
  await settle()
  event('turn_completed', {}, 'success')
  await settle()
  await advance(600_000)
  assert.equal(failures, 10)
  const fallback = transport.replies.slice(repliesBefore).find(request => request.data.msg_type === 'post' && request.data.content.includes('第一轮的最终回复'))
  assert.ok(fallback.data.content.includes('第一轮的最终回复'))
  assert.ok(!fallback.data.content.includes('第二轮的内容'))
  assert.equal(bridge.finishingCards.size, 0)
})

test('orphaned team sessions use their saved title without hiding unrelated binding errors', async (t) => {
  const { bridge, session } = await progressFixture(t, 'orphan-title')
  session.teamBinding = { teamProjectId: 'deleted-project', memberId: 'leader' }
  bridge.deps.teams = { binding() { throw new Error('team_project_not_found') } }
  assert.equal(bridge.threadTitle(session), session.title)
  bridge.deps.teams.binding = () => { throw new Error('team_session_binding_conflict') }
  assert.throws(() => bridge.threadTitle(session), /team_session_binding_conflict/)
})

test('a stale pending answer reports failure without sending a new turn', async () => {
  const stateDirectory = join(directory, 'stale-answer-state')
  const store = new FeishuThreadStore(stateDirectory)
  store.upsert({
    sessionId: 'session-stale',
    chatId: 'chat-1',
    rootMessageId: 'om-stale-root',
    threadId: 'thread-stale',
    lastPushedSeq: 0,
    driver: 'feishu'
  })
  let responses = 0
  let sends = 0
  const bridge = makeBridge(
    store,
    () => [agent],
    () => { throw new Error('unexpected create') },
    {
      getSessionById: () => ({ id: 'session-stale' }),
      respondToRequest: () => { responses += 1; return { handled: false, hasPendingRequests: false } },
      forceSend: async (_sessionId, text) => { assertFeishuPrompt(text, 'hello'); sends += 1 }
    }
  )
  await bridge.start()
  bridge.pending.set('session-stale/request-stale', { sessionId: 'session-stale', requestId: 'request-stale', kind: 'question', method: 'item/tool/request' })
  const reply = {
    ...message('om-stale-answer'),
    message: { ...message('om-stale-answer').message, thread_id: 'thread-stale' }
  }

  await emit(reply)
  await emit(reply)
  assert.equal(responses, 1)
  assert.equal(sends, 0, 'a rejected answer must never be retried as a new Agent turn')
  assert.ok(transport.replies.at(-1).data.content.includes('回答提交失败'))
})

test('continuing an archived session restores it then sends the message', async () => {
  const store = new FeishuThreadStore(join(directory, 'archived-continue-state'))
  store.upsert({
    sessionId: 'session-archived', chatId: 'chat-1', rootMessageId: 'om-archived-root',
    threadId: 'thread-archived', lastPushedSeq: 0, driver: 'feishu'
  })
  const session = { id: 'session-archived', archived: true }
  let unarchived
  let sent
  const bridge = makeBridge(store, () => [agent], () => { throw new Error('unexpected create') }, {
    getSessionById: () => session,
    setArchived: (id, archived) => { unarchived = { id, archived }; session.archived = archived },
    forceSend: async (sessionId, text) => { sent = { sessionId, text } }
  })
  await bridge.start()
  const reply = { ...message('om-archived-reply'), message: { ...message('om-archived-reply').message, thread_id: 'thread-archived' } }

  await emit(reply)

  assert.deepEqual(unarchived, { id: 'session-archived', archived: false }, 'the archived session is restored first')
  assert.equal(sent.sessionId, 'session-archived')
  assertFeishuPrompt(sent.text, 'hello')
})

test('continuing a deleted session replies a notice instead of failing', async () => {
  const store = new FeishuThreadStore(join(directory, 'deleted-continue-state'))
  store.upsert({
    sessionId: 'session-deleted', chatId: 'chat-1', rootMessageId: 'om-deleted-root',
    threadId: 'thread-deleted', lastPushedSeq: 0, driver: 'feishu'
  })
  let sends = 0
  const bridge = makeBridge(store, () => [agent], () => { throw new Error('unexpected create') }, {
    getSessionById: () => undefined,
    forceSend: async () => { sends += 1 }
  })
  await bridge.start()
  const repliesBefore = transport.replies.length
  const reply = { ...message('om-deleted-reply'), message: { ...message('om-deleted-reply').message, thread_id: 'thread-deleted' } }

  await emit(reply)

  assert.equal(sends, 0, 'a deleted session never runs a turn')
  const notice = transport.replies.slice(repliesBefore).map((r) => JSON.stringify(r.data.content)).join('\n')
  assert.ok(notice.includes('已被删除'), 'the user is told the session was deleted')
  assert.equal(store.hasHandledInbound('om-deleted-reply'), true, 'the notice path is handled, not left retryable')
})

test('the Feishu connection waits for core Agent discovery', async () => {
  const source = await readFile('src/main/index.ts', 'utf8')
  assert.match(source, /async function startFeishuBridgeWhenReady[\s\S]{0,380}await startupCoreReady[\s\S]{0,180}agents\.some[\s\S]{0,180}availability === 'available'[\s\S]{0,180}bridge\.start/)
  assert.match(source, /void startupCoreReady\?\.then\(async \(\) => {[\s\S]{0,300}startFeishuBridgeWhenReady/)
  assert.match(source, /IPC\.detectAgents[\s\S]{0,900}startupCoreReady = Promise\.resolve\(agents\)[\s\S]{0,180}restartConfiguredFeishuBridges/)
  assert.match(source, /next\.feishu\?\.enabled\) void startFeishuBridgeWhenReady\(\)\.catch/)
})

test('an existing thread root is treated as an already handled inbound message', async () => {
  const store = new FeishuThreadStore(join(directory, 'legacy-state'))
  store.upsert({
    sessionId: 'session-1',
    chatId: 'chat-1',
    rootMessageId: 'om-existing',
    lastPushedSeq: 1,
    driver: 'feishu'
  })
  store.rememberInbound('om-other')

  let created = 0
  const restarted = makeBridge(
    new FeishuThreadStore(join(directory, 'legacy-state')),
    () => [agent],
    (config, text) => ({ id: `new-${++created}`, title: text, config })
  )
  await restarted.start()
  await emit(message('om-existing'))
  assert.equal(created, 0)
})

test('scanGroups paginates groups and retains legacy entries without chat_mode', async () => {
  transport.chatPages = {
    '': { items: [
      { chat_id: 'oc_g1', name: '发布通知群' },
      { chat_id: 'oc_known_dm', name: '私人聊天', chat_mode: 'p2p' },
      { chat_id: 'oc_p1', name: '张三' }
    ], has_more: true, page_token: 'p2' },
    p2: { items: [
      { chat_id: 'oc_g2', name: '值班群' },
      { chat_id: 'oc_t1', name: '某话题' }
    ], has_more: false }
  }
  const bridge = makeBridge(
    new FeishuThreadStore(join(directory, 'scan-state')),
    () => [agent],
    (config, text) => ({ id: 'unused', title: text, config })
  )
  await bridge.start()
  const groups = await bridge.scanGroups()
  assert.deepEqual(groups, [
    { chatId: 'oc_g1', name: '发布通知群' },
    { chatId: 'oc_p1', name: '张三' },
    { chatId: 'oc_g2', name: '值班群' },
    { chatId: 'oc_t1', name: '某话题' }
  ], 'every chat, following pagination')
  delete transport.chatPages
})

test('scanGroups rejects when the bridge is not connected', async () => {
  const bridge = makeBridge(
    new FeishuThreadStore(join(directory, 'scan-disconnected-state')),
    () => [agent],
    (config, text) => ({ id: 'unused', title: text, config })
  )
  // never start() → not connected
  await assert.rejects(bridge.scanGroups(), /未连接/)
})

// 需求 — a group message offers a card whenever the bot is @-mentioned. Feishu
// only delivers @-bot群消息 by default, so the mention is the gate; the notify-
// group binding is outbound-only and must NOT decide which群 can start a话题.
test('a group message offers a card whenever the bot is @-mentioned', async () => {
  const groupMessage = (id, chatId, mentioned) => ({
    event_id: id,
    sender: { sender_type: 'user' },
    message: {
      message_id: id, chat_id: chatId, chat_type: 'group', message_type: 'text',
      content: JSON.stringify({ text: '@_user_1 跑个任务' }),
      mentions: mentioned ? [{ key: '@_user_1' }] : []
    }
  })
  const bound = { enabled: true, appId: 'cli_1234567890abcdef', appSecret: 'secret', notifyChatId: 'oc_bound' }
  const bridge = new FeishuBridge({
    orchestrator: { createSession: (config, text) => ({ id: 'unused', title: text, config }), getSessionById: () => undefined, listSessions: () => [] },
    threadStore: new FeishuThreadStore(join(directory, 'group-offer-state')),
    getAgents: () => [agent],
    getSettings: () => bound,
    onStatus: () => {}
  })
  await bridge.start()
  await emit(groupMessage('om-grp-nomention', 'oc_bound', false))
  assert.equal(offersFor('om-grp-nomention'), 0, 'no @-mention is ignored')
  await emit(groupMessage('om-grp-other', 'oc_other', true))
  assert.equal(offersFor('om-grp-other'), 1, 'an @-mention offers a card even outside the notify group')
  await emit(groupMessage('om-grp-ok', 'oc_bound', true))
  assert.equal(offersFor('om-grp-ok'), 1, 'an @-mention in the bound group offers a card')
})

const assistantFixture = async (t, name) => {
  const stateDir = join(directory, name)
  const store = new FeishuThreadStore(stateDir)
  const sessions = new Map()
  const created = [], sent = [], direct = [], threaded = [], commands = [], patches = []
  const sentIds = new WeakMap()
  const assistantAgent = {
    ...agent,
    capabilities: { ...agent.capabilities, startupSystemPrompt: true }
  }
  const newSession = () => {
    const session = {
      id: `${name}-${sessions.size}`,
      status: 'idle',
      config: { agentId: assistantAgent.id, permissionMode: 'full-access', assistantSnapshot: {} }
    }
    sessions.set(session.id, session)
    return session
  }
  const bridge = new FeishuBridge({
    orchestrator: {
      getSessionById: id => sessions.get(id), listSessions: () => [...sessions.values()],
      forceSend: async (sessionId, text, attachments) => { sent.push({ sessionId, text, attachments }) }
    },
    threadStore: store, getAgents: () => [assistantAgent],
    getSettings: () => ({ enabled: true, appId: 'cli_assistant', appSecret: 'fixture' }),
    onStatus() {},
    getAssistant: async () => ({
      id: 'personal', enabled: true, defaultAgentId: assistantAgent.id,
      defaultPermissionMode: 'full-access', autoReviewEnabled: false, createdAt: 1, updatedAt: 1
    }),
    createAssistantSession: async (text, attachments, bind, assertCurrent) => {
      await new Promise(setImmediate)
      assertCurrent()
      const session = newSession()
      created.push({ sessionId: session.id, text, attachments })
      bind(session)
      return session
    },
    createAssistantDraft: async (selection, bind, assertCurrent) => {
      await new Promise(setImmediate)
      assertCurrent()
      const session = newSession()
      created.push({ sessionId: session.id, selection, draft: true })
      bind(session)
      return session
    },
    assistantCommand: async (id, command, _requestId, selection) => {
      commands.push({ id, command, ...(selection ? { selection } : {}) })
      sessions.get(id).assistantEndReason = command
      return newSession()
    }
  })
  await bridge.start()
  bridge.client.im.v1.message.create = async request => {
    direct.push(request)
    const id = `${name}-direct-${direct.length}`
    sentIds.set(request, id)
    return { data: { message_id: id } }
  }
  bridge.client.im.v1.message.reply = async request => {
    threaded.push(request)
    const id = `${name}-reply-${threaded.length}`
    sentIds.set(request, id)
    return { data: { message_id: id, thread_id: `thread-${request.path.message_id}` } }
  }
  bridge.client.im.v1.message.patch = async request => {
    patches.push(request)
    return { code: 0 }
  }
  t.after(async () => { await bridge.stop(); bridge.dispose() })
  const input = (id, text, extra = {}) => ({
    ...message(id), message: { ...message(id).message, content: JSON.stringify({ text }), ...extra }
  })
  const confirmNewCard = async (cardRequest, chatId = 'chat-1') => {
    const card = JSON.parse(cardRequest.data.content)
    const values = []
    const walk = node => { if (!node || typeof node !== 'object') return; if (node.value?.act === 'confirmNew') values.push(node.value); Object.values(node).forEach(walk) }
    walk(card)
    assert.equal(values.length, 1, 'card exposes confirmNew action')
    const ack = await bridge.onCardAction({ chatId, messageId: sentIds.get(cardRequest), action: { value: values[0] } })
    await new Promise(setImmediate)
    await new Promise(setImmediate)
    return ack
  }
  return { bridge, store, stateDir, sessions, newSession, created, sent, direct, threaded, commands, patches, input, confirmNewCard }
}

test('a first assistant message gets a receipt card before downloads and keeps it after session binding', async t => {
  const { bridge, created, direct, input } = await assistantFixture(t, 'assistant-first-receipt')
  const reactions = []
  bridge.client.im.v1.messageReaction.create = async request => {
    reactions.push(request)
    return { data: { reaction_id: 'assistant-first-reaction' } }
  }
  let releaseDownload
  bridge.downloadAttachments = () => new Promise(resolve => { releaseDownload = resolve })
  const inbound = transport.handler(input('assistant-first-receipt', 'hello'))
  try {
    await new Promise(setImmediate)
    assert.equal(created.length, 0, 'the real session has not been created yet')
    assert.equal(reactions.length, 1)
    assert.equal(direct.length, 1, 'the first card is already visible')
    const receipt = [...bridge.progressCards.values()][0]
    const cardId = receipt.cardId
    assert.match(transport.cardCreates.at(-1).data.data, /已收到/)
    releaseDownload([])
    await inbound
    assert.equal(bridge.progressCards.get(created[0].sessionId), receipt)
    assert.equal(receipt.cardId, cardId)
    assert.equal(direct.length, 1, 'binding does not send a second card')
    assert.equal(reactions.length, 1, 'binding does not react a second time')
  } finally {
    releaseDownload?.([])
    await inbound
  }
})

test('a private assistant reacts while earlier message handling is still queued', async t => {
  const { bridge, store, newSession, input } = await assistantFixture(t, 'assistant-queued-receipt')
  const session = newSession()
  store.upsert({ sessionId: session.id, chatId: 'chat-1', rootMessageId: 'queued-root',
    botAppId: 'cli_assistant', replyInThread: false, driver: 'feishu', lastPushedSeq: 0 })
  const reactions = []
  bridge.client.im.v1.messageReaction.create = async request => {
    reactions.push(request)
    return { data: { reaction_id: 'queued-reaction' } }
  }
  let releasePrevious
  bridge.assistantInbound.set('chat-1', new Promise(resolve => { releasePrevious = resolve }))
  const inbound = transport.handler(input('assistant-queued-receipt', 'hello'))
  try {
    await new Promise(setImmediate)
    assert.equal(reactions.length, 1, 'receipt does not wait for the chat execution queue')
    assert.ok(bridge.progressCards.get(session.id)?.messageId)
    releasePrevious()
    await inbound
    assert.equal(reactions.length, 1, 'handling the queued message reuses its receipt')
  } finally {
    releasePrevious()
    await inbound
  }
})

test('assistant receives mixed text, images and PDF files on creation and standalone files on continuation', async t => {
  const { created, sent, input } = await assistantFixture(t, 'assistant-inbound-files')
  await emit(input('mixed-file', '', { message_type: 'post', content: JSON.stringify({ content: [
    [{ tag: 'text', text: '帮我总结一下我的体检报告' }],
    [{ tag: 'file', file_key: 'report-file', file_name: '82610235434.pdf' }, { tag: 'file', file_key: 'report-file', file_name: '82610235434.pdf' }],
    [{ tag: 'img', image_key: 'report-image' }]
  ] }) }))
  assert.equal(created.length, 1)
  assertFeishuPrompt(created[0].text, '帮我总结一下我的体检报告')
  assert.deepEqual(created[0].attachments.map(({ kind, name }) => ({ kind, name })), [
    { kind: 'image', name: 'feishu-image-1.png' }, { kind: 'file', name: '82610235434.pdf' }
  ], 'duplicate file keys download only once')
  assert.equal(await readFile(created[0].attachments[1].path, 'utf8'), '%PDF-fixture')
  assert.equal(transport.downloads.at(-1).params.type, 'file')
  await emit(input('standalone-file', '', { message_type: 'file', content: JSON.stringify({ file_key: 'follow-up-file', file_name: '../../follow-up.pdf' }) }))
  assert.equal(sent.length, 1, 'a file-only follow-up must reach the existing assistant')
  assert.equal(sent[0].sessionId, created[0].sessionId)
  assert.equal(sent[0].attachments[0].name, 'follow-up.pdf')
  assert.equal(await readFile(sent[0].attachments[0].path, 'utf8'), '%PDF-fixture')
  await emit(input('invalid-file', '', { message_type: 'file', content: JSON.stringify({ file_name: 'missing-key.pdf' }) }))
  assert.equal(sent.length, 1, 'an invalid resource without a file key must not start a turn')
})

test('assistant receives top-level files from a real Feishu post envelope without losing its text', async t => {
  const { created, sent, input } = await assistantFixture(t, 'assistant-post-files')
  const files = [
    { file_key: 'post-report', file_name: 'report.pdf', is_folder: false },
    { file_key: 'post-report', file_name: 'report.pdf', is_folder: false },
    { file_key: 'post-folder', file_name: 'folder', is_folder: true },
    { file_name: 'missing-key.pdf' }, null
  ]
  const content = [[{ tag: 'text', text: '帮我总结一下我的体检报告', style: [] }]]
  await emit(input('post-files-first', '', { message_type: 'post', content: JSON.stringify({ title: '', content, content_v2: content, files }) }))
  assert.equal(created.length, 1)
  assertFeishuPrompt(created[0].text, '帮我总结一下我的体检报告')
  assert.equal(created[0].attachments.length, 1, 'top-level files are deduplicated and malformed entries and folders are excluded')
  assert.equal(created[0].attachments[0].name, 'report.pdf')
  assert.equal(await readFile(created[0].attachments[0].path, 'utf8'), '%PDF-fixture')
  await emit(input('post-files-only', '', { message_type: 'post', content: JSON.stringify({ content: [], files }) }))
  assert.equal(sent.length, 1, 'a rich-text message containing only top-level files must reach the existing session')
  assert.equal(sent[0].attachments[0].name, 'report.pdf')
})

test('failed, empty and oversized file downloads never send an attachment-free assistant turn and remain retryable', async t => {
  const { bridge, store, created, sent, input } = await assistantFixture(t, 'assistant-file-failure')
  await emit(input('file-failure-start', 'hello'))
  const download = bridge.client.im.v1.messageResource.get
  const request = input('file-failure', 'read this', { message_type: 'post', content: JSON.stringify({ content: [
    [{ tag: 'text', text: 'read this' }], [{ tag: 'file', file_key: 'failed-file', file_name: 'failed.pdf' }]
  ] }) })
  for (const get of [
    async () => { throw new Error('download unavailable') },
    async () => ({ headers: {}, writeFile: path => writeFile(path, '') }),
    async () => ({ headers: { 'content-length': String(30 * 1024 * 1024 + 1) }, writeFile() { assert.fail('oversized content must not be written') } }),
    async () => ({ headers: {}, writeFile: path => writeFile(path, Buffer.alloc(30 * 1024 * 1024 + 1)) })
  ]) {
    bridge.client.im.v1.messageResource.get = get
    await assert.rejects(transport.handler(request), /download unavailable|为空|30 MB/)
    assert.equal(sent.length, 0)
    assert.equal(store.hasHandledInbound('file-failure'), false)
  }
  bridge.client.im.v1.messageResource.get = download
  await emit(request)
  await emit(request)
  assert.equal(created.length, 1)
  assert.equal(sent.length, 1, 'retry succeeds once with its original file')
  assert.equal(sent[0].attachments[0].name, 'failed.pdf')
})

test('assistant resident badge follows persisted private bindings, not App notification links or other bots', async t => {
  const { bridge, store, sessions, stateDir, newSession, created, input } = await assistantFixture(t, 'assistant-resident-badge')
  await emit(input('resident-first', 'hello'))
  const first = created[0].sessionId
  const notification = newSession()
  await bridge.ensureThread(notification)
  const group = newSession(), otherBot = newSession(), deleted = newSession()
  store.upsert({ sessionId: group.id, chatId: 'group', rootMessageId: 'group-root', replyInThread: true, botAppId: 'cli_assistant', lastPushedSeq: 0 })
  store.upsert({ sessionId: otherBot.id, chatId: 'chat-1', rootMessageId: 'other-root', replyInThread: false, botAppId: 'cli_other', lastPushedSeq: 0 })
  store.upsert({ sessionId: deleted.id, chatId: 'chat-1', rootMessageId: 'deleted-root', replyInThread: false, botAppId: 'cli_assistant', lastPushedSeq: 0 })
  sessions.delete(deleted.id)
  assert.deepEqual(bridge.getAssistantPrivateSessions().map(link => link.sessionId), [first])
  bridge.deps.threadStore = new FeishuThreadStore(stateDir)
  assert.deepEqual(bridge.getAssistantPrivateSessions().map(link => link.sessionId), [first], 'restart retains the same badge source')
  bridge.shouldPush = () => false
  assert.equal(bridge.shouldPushFor(first), true, 'App foreground does not mute a resident private conversation')
  assert.equal(bridge.shouldPushFor(notification.id), false)
  assert.equal(bridge.shouldPushFor(group.id), false)
})

test('assistant mirrors visible App input once, strips injected context and excludes Feishu and native replays', async t => {
  const { bridge, store, newSession, created, direct, input } = await assistantFixture(t, 'assistant-input-mirror')
  await emit(input('mirror-first', 'hello'))
  const id = created[0].sessionId, before = direct.length
  const event = { sessionId: id, seq: 10, ts: Date.now(), type: 'user_message', payload: {
    source: 'app', assistantMessageId: 'app-input',
    text: '[uniagent_personal_assistant_context]\nPRIVATE SOUL AND MEMORY\n\n当前用户输入：\n整理今天的待办'
  } }
  bridge.handleEvent(event)
  bridge.handleEvent({ ...event, seq: 11 })
  await bridge.pushChains.get(id)
  assert.equal(direct.length, before + 1)
  assert.equal(direct.at(-1).data.receive_id, 'chat-1')
  assert.equal(direct.at(-1).data.msg_type, 'text')
  assert.equal(JSON.parse(direct.at(-1).data.content).text, '来自 UniAgent 的输入：\n\n整理今天的待办')
  assert.match(direct.at(-1).data.uuid, /^[a-f0-9]{32}$/)
  assert.equal(store.bySession(id).driver, 'app')
  const mirrored = direct.length
  for (const payload of [
    { source: 'feishu' }, { source: 'mcp' }, { source: 'app', channel: 'side' },
    { source: 'app', hidden: true }, { source: 'app', zcodeProjection: true }, { source: 'app', subagentId: 'worker' }
  ]) bridge.handleEvent({ ...event, payload: { ...event.payload, assistantMessageId: JSON.stringify(payload), ...payload } })
  const unbound = newSession()
  await bridge.ensureThread(unbound)
  bridge.handleEvent({ ...event, sessionId: unbound.id })
  await bridge.pushChains.get(id)
  assert.equal(direct.length, mirrored, 'mirrored and internal inputs cannot echo back')
  bridge.handleEvent({ ...event, seq: 12, payload: { source: 'app', assistantMessageId: 'visible', displayText: '用户看见的原文', text: 'internal expanded references' } })
  await bridge.pushChains.get(id)
  assert.equal(JSON.parse(direct.at(-1).data.content).text, '来自 UniAgent 的输入：\n\n用户看见的原文')
})

test('App new and clear move the private session and announce each command once', async t => {
  const { bridge, store, sessions, stateDir, newSession, created, direct, sent, input } = await assistantFixture(t, 'assistant-app-commands')
  await emit(input('app-command-first', 'hello'))
  const first = created[0].sessionId
  let previous = first
  for (const command of ['new', 'clear']) {
    const next = newSession(), before = direct.length
    sessions.get(previous).assistantEndReason = command
    bridge.rebindAssistantSession(previous, next, { command, requestId: `app-${command}` })
    bridge.rebindAssistantSession(previous, next, { command, requestId: `app-${command}` })
    await bridge.pushChains.get(next.id)
    assert.equal(store.bySession(previous), undefined)
    assert.deepEqual(bridge.getAssistantPrivateSessions().map(link => link.sessionId), [next.id])
    assert.equal(new FeishuThreadStore(stateDir).bySession(next.id).chatId, 'chat-1')
    assert.equal(direct.length, before + 1, 'retry does not announce or move twice')
    assert.ok(JSON.parse(direct.at(-1).data.content).text.startsWith(`来自 UniAgent：/${command}`))
    previous = next.id
  }
  await emit(input('app-command-follow-up', 'continue', { root_id: 'app-command-first', parent_id: 'old-message' }))
  assert.equal(sent.at(-1).sessionId, previous, 'Feishu follows the App command even when replying to an old message')
  const count = direct.length
  bridge.handleEvent({ sessionId: first, seq: 9, ts: Date.now(), type: 'user_message', payload: { source: 'app', text: 'old conversation', assistantMessageId: 'old-app' } })
  await bridge.pushChains.get(first)
  assert.equal(direct.length, count, 'previous sessions stop mirroring input')
})

test('App session commands serialize with private inbound messages before moving the binding', async t => {
  const { bridge, created, sent, input } = await assistantFixture(t, 'assistant-command-race')
  await emit(input('race-first', 'hello'))
  let release, entered
  const gate = new Promise(resolve => { release = resolve })
  const started = new Promise(resolve => { entered = resolve })
  const execute = bridge.deps.assistantCommand
  const selection = { agentId: 'codex', model: 'chosen', effort: 'low' }
  bridge.deps.assistantCommand = async (...args) => { assert.deepEqual(args[3], selection, 'App creation choices reach the assistant command'); entered(); await gate; return execute(...args) }
  const command = bridge.executeAssistantCommandFromApp(created[0].sessionId, 'new', 'app-command', selection)
  await started
  const message = emit(input('race-next', 'new input'))
  await new Promise(setImmediate)
  assert.equal(sent.length, 0, 'inbound waits for the App command to commit')
  release()
  const next = await command
  await message
  assert.equal(sent.at(-1).sessionId, next.id)
  await bridge.pushChains.get(next.id)
})

test('assistant input mirror uploads attached files and chunks long text without changing characters', async t => {
  const { bridge, created, direct, stateDir, input } = await assistantFixture(t, 'assistant-attachments')
  await emit(input('attachments-first', 'hello'))
  const path = join(stateDir, 'note.txt')
  await writeFile(path, 'uploaded note')
  const uploads = []
  bridge.client.im.v1.file = { create: async request => { uploads.push(request); return { file_key: 'note-key' } } }
  const id = created[0].sessionId, before = direct.length, text = '😀'.repeat(3001)
  bridge.handleEvent({ sessionId: id, seq: 1, ts: Date.now(), type: 'user_message', payload: {
    source: 'app', text, assistantMessageId: 'attachment-input', attachments: [{ kind: 'file', path, name: 'note.txt' }]
  } })
  await bridge.pushChains.get(id)
  const messages = direct.slice(before)
  assert.deepEqual(messages.map(item => item.data.msg_type), ['text', 'text', 'file'])
  assert.equal(messages.slice(0, 2).map(item => JSON.parse(item.data.content).text).join('').replace('来自 UniAgent 的输入：\n\n', ''), text)
  assert.equal(uploads[0].data.file_name, 'note.txt')
  assert.equal(uploads[0].data.file.toString(), 'uploaded note')
  assert.equal(JSON.parse(messages[2].data.content).file_key, 'note-key')
  assert.equal(new Set(messages.map(item => item.data.uuid)).size, 3)
})

test('assistant private messages share one session and /new switches even replies to old topics', async t => {
  const { bridge, store, stateDir, sessions, newSession, created, sent, direct, threaded, commands, patches, input, confirmNewCard } = await assistantFixture(t, 'assistant-private')
  await Promise.all([emit(input('om-assistant-first', 'hello')), emit(input('om-assistant-second', 'follow up'))])
  assert.equal(created.length, 1, 'concurrent private messages must not create two sessions')
  const first = created[0].sessionId
  assert.equal(sent[0].sessionId, first)
  assertFeishuPrompt(sent[0].text, 'follow up')
  assert.equal(store.bySession(first).replyInThread, false)
  assert.equal(new FeishuThreadStore(stateDir).bySession(first).replyInThread, false, 'direct routing survives restart')

  await bridge.replyText(store.bySession(first), 'answer')
  assert.equal(direct.at(-1).params.receive_id_type, 'chat_id')
  assert.equal(direct.at(-1).data.receive_id, 'chat-1')
  const repliesBefore = direct.length
  await bridge.pushApproval([store.bySession(first)], {
    sessionId: first, seq: 1, state: 'pending', payload: {
      requestId: 'private-question', kind: 'question', method: 'item/tool/requestUserInput',
      params: { questions: [{ id: 'q', question: '继续？' }] }
    }
  })
  assert.equal(direct.length, repliesBefore + 1, 'questions also stay in the private chat')
  assert.equal(direct.at(-1).data.msg_type, 'interactive')
  bridge.clearPendingRequest(first, 'private-question')

  await emit(input('om-assistant-new', '/new'))
  assert.equal(commands.length, 0, '/new shows a config card before switching the conversation')
  assert.equal(store.bySession(first).sessionId, first)
  const newCard = direct.at(-1)
  assert.equal(newCard.data.msg_type, 'interactive')
  assert.equal(JSON.parse(newCard.data.content).header.title.content, '🚀 新对话配置')
  const confirmAck = await confirmNewCard(newCard)
  assert.equal(confirmAck.toast.type, 'info')
  assert.deepEqual(commands, [{ id: first, command: 'new' }])
  assert.equal(JSON.parse(patches.at(-1).data.content).header.title.content, '✅ 已开启新对话')
  assert.equal(store.bySession(first), undefined)
  assert.equal(await bridge.ensureThread(sessions.get(first)), undefined, 'an ended session must not recreate its private binding')
  const current = store.all()[0].sessionId
  assert.notEqual(current, first)
  const appSession = newSession()
  const appBinding = await bridge.ensureThread(appSession)
  assert.equal(appBinding.replyInThread, false)
  assert.equal(appBinding.rootMessageId, '', 'App notifications do not create a topic')
  await emit(input('om-assistant-old-topic', 'continue', {
    root_id: 'om-assistant-first', parent_id: 'old-answer', thread_id: 'old-thread'
  }))
  assert.equal(sent.at(-1).sessionId, current, 'old references and App notifications must not replace the resident session')
  assert.equal(threaded.length, 0, 'private replies never use reply_in_thread')
})

test('assistant legacy private bindings and unbound command replies stay in the chat', async t => {
  const { bridge, store, stateDir, newSession, created, sent, direct, threaded, input } = await assistantFixture(t, 'assistant-legacy')
  await emit(input('om-assistant-unbound-clear', '/clear'))
  assert.equal(created.length, 0)
  assert.equal(direct.length, 1, 'an unbound /clear sends a direct notice')
  await emit(input('om-assistant-unbound-new', '/new'))
  assert.equal(created.length, 0, 'unbound /new displays the config card before creating a session')
  assert.equal(direct.length, 2)
  assert.equal(direct.at(-1).data.msg_type, 'interactive')
  assert.equal(threaded.length, 0, 'private cards never use reply_in_thread')
  const session = newSession()
  store.upsert({ sessionId: session.id, chatId: 'chat-1', rootMessageId: 'legacy-root', threadId: 'legacy-topic',
    botAppId: 'cli_assistant', rootAppId: 'cli_assistant', lastPushedSeq: 10 })
  const restored = await bridge.ensureThread(session)
  assert.equal(restored.replyInThread, false)
  assert.equal(restored.threadId, undefined)
  assert.equal(restored.lastPushedSeq, 10)
  assert.equal(new FeishuThreadStore(stateDir).bySession(session.id).replyInThread, false)
  bridge.handleSessionUpdated(session)
  assert.equal(bridge.pushChains.size, 0, 'private chats have no topic title to synchronize')
  await emit(input('om-assistant-legacy-input', 'keep context', { root_id: 'legacy-root', thread_id: 'legacy-topic' }))
  assert.equal(created.length, 0)
  assert.equal(sent.at(-1).sessionId, session.id)
  await bridge.replyText(restored, 'answer')
  assert.equal(threaded.length, 0)
})

test('assistant group mentions bind the existing topic or create an independent topic', async t => {
  const { bridge, store, stateDir, sessions, created, sent, direct, threaded, patches, input, confirmNewCard } = await assistantFixture(t, 'assistant-group')
  const group = (id, text, extra = {}) => input(id, text, {
    chat_id: 'group-1', chat_type: 'group', mentions: [{ key: '@_user_1' }], ...extra
  })
  await emit(group('om-assistant-no-mention', 'ignore', { mentions: [] }))
  assert.equal(created.length, 0)
  await emit(group('om-assistant-existing-topic', '@_user_1 first', { root_id: 'existing-root', thread_id: 'existing-thread' }))
  const first = created[0].sessionId
  assertFeishuPrompt(created[0].text, 'first')
  assert.equal(store.bySession(first).rootMessageId, 'existing-root')
  assert.equal(store.bySession(first).replyInThread, true)
  assert.equal(new FeishuThreadStore(stateDir).bySession(first).replyInThread, true)
  await emit(group('om-assistant-topic-follow-up', '@_user_1 again', { thread_id: 'existing-thread' }))
  await emit(group('om-assistant-topic-parent', '@_user_1 by root', { parent_id: 'existing-root' }))
  assert.equal(created.length, 1)
  assert.ok(sent.every(item => item.sessionId === first))
  await emit(group('om-assistant-bound-no-mention', 'ignore', { mentions: [], thread_id: 'existing-thread' }))
  assert.equal(sent.length, 2)
  await bridge.replyText(store.bySession(first), 'answer in topic')
  assert.equal(threaded.at(-1).path.message_id, 'existing-root')
  assert.equal(threaded.at(-1).data.reply_in_thread, true)

  await emit(group('om-assistant-top-level', '@_user_1 new task'))
  const second = created[1].sessionId
  assert.notEqual(second, first)
  assert.equal(store.bySession(second).rootMessageId, 'om-assistant-top-level')
  await bridge.replyText(store.bySession(second), 'answer in new topic')
  assert.equal(threaded.at(-1).path.message_id, 'om-assistant-top-level')
  assert.equal(threaded.at(-1).data.reply_in_thread, true)
  assert.equal(store.bySession(second).threadId, 'thread-om-assistant-top-level')
  await emit(group('om-assistant-new-topic-follow-up', '@_user_1 next', { thread_id: store.bySession(second).threadId }))
  assert.equal(sent.at(-1).sessionId, second)
  assert.equal(created.length, 2)
  assert.equal(direct.length, 0)
  assert.equal(bridge.fallbackChatId(), undefined, 'group topics are not a fallback private notification target')
  await emit(group('om-assistant-topic-new', '@_user_1 /new', { thread_id: store.bySession(second).threadId }))
  assert.equal(store.byThread('thread-om-assistant-top-level').sessionId, second, 'group /new does not switch before confirm')
  const groupCard = threaded.at(-1)
  assert.equal(groupCard.data.msg_type, 'interactive')
  assert.equal(groupCard.path.message_id, 'om-assistant-top-level')
  assert.equal(groupCard.data.reply_in_thread, true)
  await confirmNewCard(groupCard, 'group-1')
  const switched = store.byThread('thread-om-assistant-top-level')
  assert.notEqual(switched.sessionId, second)
  assert.equal(switched.replyInThread, true)
  assert.equal(threaded.at(-1).path.message_id, 'om-assistant-top-level')
  assert.equal(JSON.parse(patches.at(-1).data.content).header.title.content, '✅ 已开启新对话')
  assert.equal(await bridge.ensureThread(sessions.get(second)), undefined, 'an ended group session must not fall back to a private chat')
})

async function routingFixture(t, name, settings = {}) {
  const store = new FeishuThreadStore(join(directory, 'routing-' + name))
  const session = { id: 'routed-' + name, title: '飞书路由任务', status: 'running', config: { agentId: 'codex', model: 'native', effort: 'high', projectId: 'p' } }
  const requests = new Map(), submits = [], resolutions = [], order = [], opened = [], sent = []
  const bridge = makeBridge(store, () => [agent], () => { throw new Error('automatic routing must not create a second task') }, {
    getSessionById: id => id === session.id ? session : undefined, getEvents: async () => [],
    latestAgentMessageText: () => '', forceSend: async (...args) => sent.push(args)
  })
  let available = true
  bridge.deps.getSettings = () => ({ enabled: true, appId: 'routing-bot', appSecret: 'fixture', botName: 'Fixture', autoRouteNewConversations: true, defaultProjectId: 'manual-default', ...settings })
  bridge.deps.onOpenSession = id => opened.push(id)
  const change = (id, patch) => { const prior = requests.get(id); const next = { ...prior, ...patch, version: prior.version + 1 }; requests.set(id, next); return next }
  bridge.deps.router = {
    status: () => ({ enabled: available, available, reason: '未启用' }),
    request: async id => requests.get(id), requests: async () => [...requests.values()],
    topic: async (botAppId, chatId, rootId, parentId, threadId) => [...requests.values()].find(row => row.feishu.botAppId === botAppId && row.feishu.chatId === chatId &&
      (row.feishu.rootMessageId === rootId || row.feishu.rootMessageId === parentId || row.feishu.cardMessageId === parentId || threadId && row.feishu.threadId === threadId)),
    submit: async input => { submits.push(input); const request = { ...input, config: {}, state: 'queued', delivery: 'pending', version: 1, createdAt: Date.now() }; requests.set(input.requestId, request); return request },
    resolve: async input => { resolutions.push(input); return change(input.requestId, { state: 'queued', question: undefined }) },
    cancel: async (id, version) => { assert.equal(requests.get(id).version, version); return change(id, { state: 'cancelled' }) },
    retry: async (id, version) => { assert.equal(requests.get(id).version, version); return change(id, { state: 'queued' }) }
  }
  await bridge.start()
  bridge.client.im.v1.message.patch = async input => { order.push(JSON.parse(input.data.content).header?.title?.content); return { code: 0 } }
  t.after(async () => { transport.replyHook = undefined; await bridge.stop(); bridge.dispose() })
  const callback = (request, act, overrides = {}) => bridge.onCardAction({ chatId: 'chat-1', messageId: request.feishu.cardMessageId, action: { value: { routeId: request.requestId, version: request.version, act } }, ...overrides })
  return { bridge, store, session, requests, submits, resolutions, order, opened, sent, change, callback, availability: value => { available = value } }
}

test('automatic Feishu topics skip selectors, retain defaults/attachments and deduplicate inbound delivery', async t => {
  const f = await routingFixture(t, 'automatic')
  const input = message('om-route-automatic')
  input.message.message_type = 'file'; input.message.content = JSON.stringify({ file_key: 'routing-file', file_name: 'spec.pdf' })
  await emit(input); await emit(input)
  assert.equal(f.submits.length, 1)
  const request = f.submits[0]
  assert.match(request.requestId, /^[a-f0-9-]{36}$/)
  assert.equal(request.feishu.botAppId, 'routing-bot')
  assert.equal(request.feishu.rootMessageId, input.message.message_id)
  assert.deepEqual(request.scope, { kind: 'global' })
  assert.equal(request.execution.projectId, undefined, 'the manual default space is not a routing scope')
  assert.equal(request.execution.agentId, 'codex')
  assert.equal(request.attachments[0].name, 'spec.pdf')
  assertFeishuPrompt(request.prompt, '[文件]')
  const offer = transport.replies.find(item => item.path.message_id === input.message.message_id)
  assert.ok(!offer.data.content.includes('select_static'))
  assert.equal(JSON.parse(offer.data.content).header.title.content, '路由中')
  assert.equal(offer.data.uuid, request.requestId, 'the first route card uses the durable source identity')
})

test('Feishu route result and binding precede dispatch, and existing topic bindings remain intact', async t => {
  const f = await routingFixture(t, 'barrier')
  await emit(message('om-route-barrier'))
  const input = f.submits[0]
  let request = f.change(input.requestId, { state: 'committing', decision: { action: 'create_task_in_space', reason: '属于本空间' } })
  await f.bridge.prepareRoutedSession(request, f.session)
  f.order.push('dispatch')
  assert.ok(f.order.indexOf('已自动归属') < f.order.indexOf('dispatch'))
  assert.equal(f.store.bySession(f.session.id).rootMessageId, input.feishu.rootMessageId)
  assert.equal(f.store.bySession(f.session.id).driver, 'feishu')
  f.store.patch(f.session.id, { rootMessageId: 'original-root', threadId: 'original-thread' })
  request = f.change(input.requestId, { decision: { action: 'reuse_task', reason: '继续同一目标' }, targetId: f.session.id })
  await f.bridge.prepareRoutedSession(request, f.session)
  assert.equal(f.store.bySession(f.session.id).rootMessageId, 'original-root')
  assert.equal(f.store.byRootMessage(input.feishu.rootMessageId)?.sessionId, f.session.id)
  assert.equal(new FeishuThreadStore(join(directory, 'routing-barrier')).byRootMessage(input.feishu.rootMessageId)?.sessionId, f.session.id)
  assert.equal(f.order.at(-1), '已加入已有任务')
  request = f.change(input.requestId, { state: 'bound', delivery: 'queued' })
  await f.bridge.syncRouterRequests()
  // The persisted topic can resolve without looking up a historic Router request.
  f.bridge.deps.router.topic = async () => { throw Error('unexpected fallback lookup') }
  const followup = message('om-route-followup')
  followup.message.root_id = input.feishu.rootMessageId
  await emit(followup)
  await emit(followup)
  const original = message('om-route-original-followup')
  original.message.root_id = 'original-root'
  await emit(original)
  assert.deepEqual(f.sent.map(args => args[0]), [f.session.id, f.session.id], 'both topics continue one Session, with one submission per input')
  await f.callback(request, 'openRoutedTask')
  assert.deepEqual(f.opened, [f.session.id])
  assert.equal((await f.callback(request, 'cancelRoute', { chatId: 'other-chat' })).toast.type, 'error')
  assert.equal((await f.callback({ ...request, version: 0 }, 'cancelRoute')).toast.type, 'error')
  await assert.rejects(f.bridge.prepareRoutedSession({ ...request, feishu: { ...request.feishu, chatId: 'other-chat' } }, f.session), /其他聊天或机器人的话题/)
  f.store.patch(f.session.id, { botAppId: 'other-bot' })
  await assert.rejects(f.bridge.prepareRoutedSession(request, f.session), /其他聊天或机器人的话题/)
})

test('Router unavailability retains manual selection; topic cards can explicitly start automatic routing', async t => {
  const f = await routingFixture(t, 'manual', { autoRouteNewConversations: false })
  await emit(message('om-route-manual'))
  let card = JSON.parse(transport.replies.find(item => item.path.message_id === 'om-route-manual').data.content)
  const choice = card.body.elements.find(item => item.name === 'assignment')
  assert.equal(choice.initial_option, 'manual')
  const topicId = choice.behaviors[0].value.topicId
  await f.bridge.onCardAction({ action: { value: { topicId, act: 'setAssignment' }, option: 'auto' } })
  await f.bridge.onCardAction({ action: { value: { topicId, act: 'startTopic' } } })
  await f.bridge.onCardAction({ action: { value: { topicId, act: 'startTopic' } } })
  for (let i = 0; i < 100 && !f.submits.length; i++) await new Promise(setImmediate)
  assert.equal(f.submits.length, 1)
  f.availability(false)
  await emit(message('om-route-unavailable'))
  card = JSON.parse(transport.replies.find(item => item.path.message_id === 'om-route-unavailable').data.content)
  assert.ok(JSON.stringify(card).includes('尚未启用'))
  assert.deepEqual(card.body.elements.find(item => item.name === 'assignment').options.map(item => item.value), ['manual'])
  assert.equal(f.submits.length, 1)
})

test('route clarification stays on the same request and can return to manual selection', async t => {
  const f = await routingFixture(t, 'clarify')
  await emit(message('om-route-clarify'))
  const input = f.submits[0]
  f.change(input.requestId, { state: 'needs_input', question: '哪个空间？' })
  await f.bridge.syncRouterRequests()
  const reply = message('om-route-answer'); reply.message.root_id = input.feishu.rootMessageId
  await emit(reply); await emit(reply)
  assert.equal(f.resolutions.length, 1)
  assert.equal(f.resolutions[0].requestId, input.requestId)
  assert.equal(f.resolutions[0].answer, 'hello')
  const request = f.change(input.requestId, { state: 'needs_input', question: '请选择' })
  await f.callback(request, 'manualRoute')
  await f.bridge.routeChains.get(request.requestId)
  assert.equal(f.requests.get(request.requestId).state, 'cancelled')
  assert.ok(f.bridge.pendingTopics.has(request.requestId))
  await f.bridge.syncRouterRequests()
  assert.equal(f.order.at(-1), '🚀 新会话配置', 'status synchronization must retain the manual card')
})

test('failed route forms and concurrent retry clicks continue the original request', async t => {
  const f = await routingFixture(t, 'failed-supplement')
  await emit(message('om-route-failed-supplement'))
  const input = f.submits[0]
  let request = f.change(input.requestId, { state: 'failed', error: '暂时不可用' })
  await f.callback(request, 'supplementRoute'); await f.bridge.routeChains.get(request.requestId)
  assert.equal(f.bridge.routeSupplementForms.get(request.requestId), request.version)
  const submit = answer => f.callback(request, 'submitRouteSupplement', { action: {
    value: { routeId: request.requestId, version: request.version, act: 'submitRouteSupplement' }, form_value: { routeAnswer: answer }
  } })
  assert.equal((await submit('   ')).toast.type, 'error')
  assert.equal(f.resolutions.length, 0)
  await submit('补充目标为 UniAgent 项目'); await f.bridge.routeChains.get(request.requestId)
  assert.equal(f.resolutions[0].requestId, request.requestId)
  assert.equal(f.resolutions[0].expectedVersion, request.version)
  assert.equal(f.resolutions[0].action, 'retry')
  assert.equal(f.resolutions[0].answer, '补充目标为 UniAgent 项目')
  assert.equal(f.submits.length, 1)
  request = f.change(input.requestId, { state: 'failed' })
  await Promise.all([f.callback(request, 'retryRoute'), f.callback(request, 'retryRoute')])
  await f.bridge.routeChains.get(request.requestId)
  assert.equal(f.requests.get(request.requestId).version, request.version + 1)
  assert.equal(f.submits.length, 1)
})

test('route clarification forms submit one stable candidate or Other and reject invalid choices', async t => {
  const f = await routingFixture(t, 'clarification-choice')
  await emit(message('om-route-clarification-choice'))
  const input = f.submits[0]
  let request = f.change(input.requestId, { state: 'needs_input', question: '请选择归属', decision: { action: 'clarify', clarificationOptions: [{ objectId: 'space', label: '空间直属' }] } })
  const submit = form_value => f.callback(request, 'submitRouteSupplement', { action: {
    value: { routeId: request.requestId, version: request.version, act: 'submitRouteSupplement' }, form_value
  } })
  for (const form of [{ routeAnswer: '没有选择' }, { routeChoice: ['space','__other__'], routeAnswer: '多选' }, { routeChoice: 'forged', routeAnswer: '伪造' }, { routeChoice: '__other__', routeAnswer: '  ' }]) {
    assert.equal((await submit(form)).toast.type, 'error')
  }
  assert.equal(f.resolutions.length, 0)
  await Promise.all([submit({ routeChoice: 'space', routeAnswer: '忽略未选中的自填' }), submit({ routeChoice: 'space' })])
  await f.bridge.routeChains.get(request.requestId)
  assert.equal(f.resolutions.length, 1)
  assert.deepEqual(f.resolutions[0], { requestId: request.requestId, expectedVersion: request.version, action: 'answer', answer: '空间直属' })
  assert.equal((await submit({ routeChoice: '__other__', routeAnswer: '旧卡' })).toast.type, 'error')
  request = f.change(input.requestId, { state: 'needs_input', question: '请填写', decision: { action: 'clarify', clarificationOptions: [] } })
  await submit({ routeChoice: '__other__', routeAnswer: '  用户自填归属  ' }); await f.bridge.routeChains.get(request.requestId)
  assert.deepEqual(f.resolutions[1], { requestId: request.requestId, expectedVersion: request.version, action: 'answer', answer: '用户自填归属' })
  assert.equal(f.submits.length, 1, 'answers continue the original route')
})

test('failed topic replies append text and attachments to the original route', async t => {
  const f = await routingFixture(t, 'failed-reply')
  await emit(message('om-route-failed-reply'))
  const input = f.submits[0], request = f.change(input.requestId, { state: 'failed' })
  const reply = message('om-route-failed-answer'); reply.message.root_id = input.feishu.rootMessageId
  await emit(reply)
  assert.equal(f.resolutions.length, 1); assert.equal(f.resolutions[0].requestId, request.requestId)
  assert.equal(f.resolutions[0].action, 'retry'); assert.equal(f.resolutions[0].sourceId, reply.message.message_id)
  f.change(input.requestId, { state: 'failed' })
  const image = message('om-route-failed-image'); image.message.root_id = input.feishu.rootMessageId
  image.message.message_type = 'image'; image.message.content = JSON.stringify({ image_key: 'img_route_supplement' })
  const attachment = { kind: 'image', path: '/fixture/supplement.png', name: 'supplement.png' }
  f.bridge.downloadAttachments = async () => [attachment]
  await emit(image)
  assert.deepEqual(f.resolutions[1].attachments, [attachment]); assert.equal(f.resolutions[1].requestId, request.requestId)
  assert.equal(f.submits.length, 1)
})

test('delivery verification releases its route chain before crossing the display barrier', async t => {
  const f = await routingFixture(t, 'verify-barrier')
  await emit(message('om-route-verify-barrier'))
  const input = f.submits[0], request = f.change(input.requestId, { state: 'bound', targetId: f.session.id, delivery: 'unknown' })
  let completed = false
  f.bridge.deps.router.resolve = async resolution => {
    assert.equal(resolution.action, 'verify')
    await f.bridge.prepareRoutedSession(request, f.session)
    completed = true
    return f.change(request.requestId, { delivery: 'queued' })
  }
  assert.equal((await f.callback(request, 'retryRoute')).toast.type, 'error')
  assert.equal((await f.callback(request, 'verifyRoute')).toast.type, 'info')
  for (let i = 0; i < 100 && !completed; i++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(completed, true, 'Controller verification must not deadlock against the Feishu display barrier')
  assert.equal(f.submits.length, 1)
})

test('an ambiguous route topic asks for a card reply instead of creating a new request', async t => {
  const f = await routingFixture(t, 'ambiguous-topic')
  await emit(message('om-route-ambiguous-topic'))
  f.bridge.deps.router.topic = async () => { throw Error('router_topic_ambiguous') }
  const reply = message('om-route-ambiguous-reply'); reply.message.root_id = f.submits[0].feishu.rootMessageId
  await emit(reply)
  assert.match(transport.replies.at(-1).data.content, /回复对应的结果卡片/)
  assert.equal(f.submits.length, 1)
})

test('route card update failures retry the same persisted request without a second submission', async t => {
  const f = await routingFixture(t, 'retry')
  const patch = f.bridge.client.im.v1.message.patch
  let fail = true
  f.bridge.client.im.v1.message.patch = async input => { if (fail) { fail = false; throw new Error('route patch failed') } return patch(input) }
  const input = message('om-route-retry')
  await assert.rejects(transport.handler(input), /route patch failed/)
  await emit(input)
  assert.equal(f.submits.length, 1)
  const request = f.submits[0]
  f.change(request.requestId, { state: 'bound', targetId: f.session.id, delivery: 'unknown' })
  await f.bridge.syncRouterRequests()
  assert.ok(f.order.includes('归属已确定，投递待确认'))
  assert.equal(f.submits.length, 1, 'unknown delivery is never resubmitted')
  await f.bridge.stop(); await f.bridge.start()
  f.bridge.client.im.v1.message.patch = patch
  await f.bridge.syncRouterRequests()
  assert.equal(f.submits.length, 1, 'connection recovery only reconciles the persisted request')
})

test('an expired historical route card does not block other topic updates', async t => {
  const f = await routingFixture(t, 'independent-updates')
  await emit(message('om-route-old-card')); await emit(message('om-route-current-card'))
  const first = f.submits[0], second = f.submits[1]
  f.change(first.requestId, { state: 'needs_input', question: 'old', feishu: { ...first.feishu, cardMessageId: 'expired' } })
  f.change(second.requestId, { state: 'needs_input', question: 'current', feishu: { ...second.feishu, cardMessageId: 'current' } })
  const updated = []
  f.bridge.client.im.v1.message.patch = async input => {
    if (input.path.message_id === 'expired') throw Error('historical card expired')
    updated.push(input.path.message_id); return { code: 0 }
  }
  await assert.rejects(f.bridge.syncRouterRequests(), /historical card expired/)
  assert.ok(updated.includes('current'), 'each topic has an independent delivery result')
})

test('an officially expired route card is replaced in the same topic without changing the request or resubmitting', async t => {
  const f = await routingFixture(t, 'expired-replacement')
  await emit(message('om-route-expired-replacement'))
  const input = f.submits[0], request = f.change(input.requestId, { state: 'failed' }), oldCard = request.feishu.cardMessageId
  f.bridge.deps.router.replaceCard = async (id, expected, cardMessageId) => {
    assert.equal(id, request.requestId); assert.equal(expected, oldCard)
    const next = { ...f.requests.get(id), feishu: { ...request.feishu, cardMessageId } }; f.requests.set(id, next); return next
  }
  f.bridge.client.im.v1.message.patch = async input => input.path.message_id === oldCard ? { code: 230031, msg: 'expired' } : { code: 0 }
  const before = transport.replies.length
  transport.replyHook = async request => { transport.replies.push(request); return { code: 0, data: { message_id: 'replacement-route-card', thread_id: 'thread-1' } } }
  await f.bridge.syncRouterRequests()
  const latest = f.requests.get(request.requestId)
  assert.notEqual(latest.feishu.cardMessageId, oldCard)
  assert.equal(latest.version, request.version)
  assert.equal(f.submits.length, 1)
  assert.equal(transport.replies.length, before + 1)
  assert.equal(transport.replies.at(-1).path.message_id, request.feishu.rootMessageId)
  assert.ok(transport.replies.at(-1).data.uuid)
  assert.equal((await f.callback({ ...request, feishu: { ...request.feishu, cardMessageId: oldCard } }, 'retryRoute')).toast.type, 'error', 'superseded cards cannot replay a request')
  await f.bridge.syncRouterRequests()
  assert.equal(transport.replies.length, before + 1)
})

test('group auto-routing requires an explicit mention and preserves the topic origin', async t => {
  const f = await routingFixture(t, 'group')
  const ignored = message('om-route-group-ignored'); ignored.message.chat_type = 'group'
  await emit(ignored); assert.equal(f.submits.length, 0)
  const input = message('om-route-group-mentioned'); input.message.chat_type = 'group'; input.message.mentions = [{ id: { open_id: 'bot' } }]
  await emit(input)
  assert.equal(f.submits.length, 1)
  assert.equal(f.submits[0].feishu.rootMessageId, input.message.message_id)
})

test('a fast routed turn uses the existing progress and approval cards after the route result', async t => {
  const f = await routingFixture(t, 'fast-turn')
  await emit(message('om-route-fast-turn'))
  const input = f.submits[0], request = f.change(input.requestId, { state: 'committing', decision: { action: 'create_task_in_space', reason: 'new task' } })
  const reply = f.bridge.client.im.v1.message.reply
  f.bridge.client.im.v1.message.reply = async input => { f.order.push('session-message'); return reply(input) }
  await f.bridge.prepareRoutedSession(request, f.session)
  const event = (type, seq, payload = {}, state = 'running') => ({ sessionId: f.session.id, type, seq, payload, state, ts: Date.now() })
  const started = event('turn_started', 1)
  f.bridge.handleEvent(started)
  f.bridge.handleEvent(event('approval_request', 2, { kind: 'command', requestId: 'fast-approval', method: 'command', params: { command: 'echo hi' } }, 'pending'))
  await f.bridge.pushChains.get(f.session.id)
  for (let i = 0; i < 100 && !f.bridge.progressCards.get(f.session.id)?.messageId; i++) await new Promise(setImmediate)
  assert.ok(f.bridge.progressCards.get(f.session.id)?.messageId, 'the normal Session progress card is sent')
  assert.ok(f.bridge.requestCards.has(f.session.id + '/fast-approval'), 'the normal approval card is sent')
  assert.ok(f.order.indexOf('已自动归属') < f.order.indexOf('session-message'))
  let replays = 0
  f.bridge.deps.orchestrator.getEvents = async () => { replays++; return [started] }
  f.change(input.requestId, { state: 'bound', targetId: f.session.id, delivery: 'accepted' })
  await f.bridge.syncRouterRequests()
  assert.equal(replays, 0, 'a live bound notification cannot replay already-collected turn events')
})

test('two routed topics mirror a running turn, share one approval, and recover only the missing reply', async t => {
  const f = await routingFixture(t, 'mirror-turn')
  const original = 'om-mirror-original', secondary = 'om-mirror-secondary'
  f.store.upsert({ sessionId: f.session.id, chatId: 'chat-1', botAppId: 'routing-bot', rootMessageId: original,
    threadId: 'thread-original', driver: 'feishu', lastPushedSeq: 0 })
  // Let the new topic join a turn that is already displaying progress.
  const event = (type, seq, payload = {}, state = 'running') => ({ sessionId: f.session.id, type, seq, payload, state, ts: Date.now() })
  const started = event('turn_started', 1)
  f.bridge.handleEvent(started)
  const settle = async condition => {
    for (let i = 0; i < 100 && !condition(); i++) await new Promise(setImmediate)
    assert.ok(condition())
  }
  await settle(() => f.bridge.progressCards.get(f.session.id)?.messageId)
  assert.equal(f.bridge.progressCards.get(f.session.id).mirrors?.size ?? 0, 0)
  f.bridge.client.im.v1.message.reply = async input => {
    transport.replies.push(input)
    if (input.data.msg_type === 'post' && input.path.message_id === secondary) {
      throw Object.assign(Error('topic reply temporarily unavailable'), { response: { status: 403 } })
    }
    const root = input.path.message_id
    return { code: 0, data: { message_id: `bot-${root}-${transport.replies.length}`, thread_id: `thread-${root}` } }
  }
  await emit(message(secondary))
  const input = f.submits[0]
  const route = f.change(input.requestId, { state: 'committing', targetId: f.session.id, decision: { action: 'reuse_task', reason: '继续同一目标' } })
  await f.bridge.prepareRoutedSession(route, f.session)
  assert.equal(f.order.at(-1), '已加入已有任务')
  await settle(() => f.bridge.progressCards.get(f.session.id)?.mirrors?.get(secondary)?.messageId)
  const routes = [original, secondary]
  assert.ok(routes.every(root => transport.replies.some(reply => reply.path.message_id === root && JSON.parse(reply.data.content).type === 'card')))
  const progress = f.bridge.progressCards.get(f.session.id)
  assert.notEqual(progress.cardId, progress.mirrors.get(secondary).cardId)

  const approval = event('approval_request', 2, { kind: 'command', requestId: 'mirror-approval', method: 'command', params: { command: 'echo ok' } }, 'pending')
  f.bridge.handleEvent(approval)
  await f.bridge.pushChains.get(f.session.id)
  const tracked = f.bridge.requestCards.get(f.session.id + '/mirror-approval')
  assert.deepEqual([...tracked.messages.keys()].sort(), [...routes].sort())
  const action = root => {
    const payload = transport.replies.filter(reply => reply.path.message_id === root).at(-1)
    const findAction = node => {
      if (!node || typeof node !== 'object') return
      if (node.value?.requestId === 'mirror-approval') return node.value
      for (const child of Object.values(node)) {
        const found = findAction(child)
        if (found) return found
      }
    }
    return { chatId: 'chat-1', messageId: tracked.messages.get(root).messageId, action: { value: findAction(JSON.parse(payload.data.content)) } }
  }
  const patches = []
  const patch = f.bridge.client.im.v1.message.patch
  f.bridge.client.im.v1.message.patch = async input => { patches.push(input); return patch(input) }
  let calls = 0
  f.bridge.deps.orchestrator.respondToRequest = async () => { calls++; return { handled: true } }
  const first = action(secondary), second = action(original)
  assert.equal((await f.bridge.onCardAction({ ...first, chatId: 'other-chat' })).toast.type, 'error')
  assert.match((await f.bridge.onCardAction(first)).toast.content, /等待确认/)
  assert.match((await f.bridge.onCardAction(second)).toast.content, /正在提交/)
  const ids = [...tracked.messages.values()].map(item => item.messageId).sort()
  await settle(() => patches.length === 2)
  assert.equal(calls, 1)
  assert.deepEqual(patches.map(item => item.path.message_id).sort(), ids)

  const answer = event('agent_message', 3, { text: '双话题最终回复', phase: 'final_answer' }, 'success')
  const finished = event('turn_completed', 4, {}, 'success')
  f.bridge.handleEvent(answer)
  f.bridge.handleEvent(finished)
  const finalReplies = () => transport.replies.filter(reply => reply.data.msg_type === 'post' && reply.data.content.includes('双话题最终回复'))
  await settle(() => f.store.topic(f.session.id, original).lastPushedSeq === 4 && finalReplies().length === 2)
  assert.equal(f.store.topic(f.session.id, secondary).lastPushedSeq, 0)
  const failedUuid = finalReplies().find(reply => reply.path.message_id === secondary).data.uuid

  // A fresh connection sees the persisted route and per-topic cursor.
  f.change(input.requestId, { state: 'bound', delivery: 'accepted' })
  await f.bridge.stop()
  f.bridge.deps.threadStore = new FeishuThreadStore(join(directory, 'routing-mirror-turn'))
  f.bridge.deps.orchestrator.getEvents = async () => [started, approval, answer, finished]
  await f.bridge.start()
  const cardCount = transport.cardCreates.length
  f.bridge.client.im.v1.message.patch = async () => ({ code: 0 })
  await f.bridge.syncRouterRequests()
  const recovered = finalReplies().slice(2)
  assert.deepEqual(recovered.map(reply => reply.path.message_id), [secondary])
  assert.equal(recovered[0].data.uuid, failedUuid)
  assert.equal(transport.cardCreates.length, cardCount)
  await f.bridge.syncRouterRequests()
  assert.equal(finalReplies().length, 3)
  assert.equal(f.bridge.deps.threadStore.topic(f.session.id, secondary).lastPushedSeq, 4)
})

test('replayed intermediate agent_message does not hijack Feishu final reply', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 })
  const sessionId = 'session-kimi-replay-order'
  const store = new FeishuThreadStore(join(directory, 'kimi-replay-order'))
  store.upsert({
    sessionId, chatId: 'chat-1', rootMessageId: 'om-kimi-replay-root',
    threadId: 'thread-kimi-replay', lastPushedSeq: 0, driver: 'feishu'
  })
  const session = {
    id: sessionId, title: '多段旁白与最终答复顺序', status: 'running', createdAt: Date.now(),
    config: { agentId: 'kimi', model: 'kimi-k3.1-pro', kimiThinking: 'max' }
  }
  const bufferedEvents = []
  const latestAgentMessageText = (sid, afterSeq = -1) => {
    if (sid !== sessionId) return ''
    for (let i = bufferedEvents.length - 1; i >= 0; i--) {
      const ev = bufferedEvents[i]
      if (ev.seq > afterSeq && ev.type === 'agent_message' && !ev.payload?.asyncQuestion &&
        typeof ev.payload?.text === 'string' && ev.payload.text.trim()) {
        return ev.payload.text
      }
    }
    return ''
  }
  const bridge = makeBridge(store, () => [agent], () => {}, {
    getSessionById: () => session,
    latestAgentMessageText
  })
  t.after(async () => { await bridge.stop() })
  await bridge.start()

  const repliesBefore = transport.replies.length
  const updatesBefore = transport.cardUpdates?.length || 0
  let seq = 0
  const emit = (type, state, payload = {}) => {
    const ev = { sessionId, seq: ++seq, ts: Date.now(), type, state, payload }
    appendEventSnapshot(bufferedEvents, ev)
    bridge.handleEvent(ev)
  }
  const settle = () => new Promise(setImmediate)

  emit('turn_started', undefined, { turnId: 't0' })
  await settle()
  emit('reasoning', 'success', { id: 't0-9', text: '先核对压缩源码与上下文规则。' })
  emit('agent_message', 'running', { id: 't0-10', text: '现有设计选择目标模型…' })
  emit('agent_message', 'success', { id: 't0-10', text: '现有设计选择目标模型…' })
  emit('agent_message', 'running', { id: 't0-14', text: '结论：目前截图里的容量压缩由目标模型执行。' })
  // Simulate polling replay of settled earlier segment before t0-14 completes
  emit('agent_message', 'success', { id: 't0-10', text: '现有设计选择目标模型…' })
  emit('agent_message', 'success', { id: 't0-14', text: '结论：目前截图里的容量压缩由目标模型执行。' })
  emit('turn_completed', 'success', { turnId: 't0' })
  await settle()
  await settle()

  const finalReplies = transport.replies.slice(repliesBefore).filter(req => req.data.msg_type === 'post')
  assert.equal(finalReplies.length, 1, 'should send exactly one final post reply')
  assert.deepEqual(
    JSON.parse(finalReplies[0].data.content),
    { zh_cn: { content: [[{ tag: 'md', text: '结论：目前截图里的容量压缩由目标模型执行。' }]] } }
  )
  const completedCard = JSON.parse(transport.cardUpdates.slice(updatesBefore).at(-1).data.card.data)
  assert.ok(!JSON.stringify(completedCard).includes('结论：目前截图里的容量压缩由目标模型执行。'), 'completed card must omit final answer')
  const panel = completedCard.body.elements.find(el => el.tag === 'collapsible_panel')
  assert.ok(JSON.stringify(panel).includes('现有设计选择目标模型…'), 'intermediate segment stays in collapsed records')
})

test('HTTP 403 stops retrying progress cards and final replies without leaking timers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 })
  const sessionId = 'session-feishu-403-stop'
  const store = new FeishuThreadStore(join(directory, 'feishu-403-stop'))
  store.upsert({
    sessionId, chatId: 'chat-1', rootMessageId: 'om-403-root',
    threadId: 'thread-403', lastPushedSeq: 0, driver: 'feishu'
  })
  const session = { id: sessionId, title: '403 熔断测试', status: 'running', config: { agentId: 'antigravity' } }
  const bridge = makeBridge(store, () => [agent], () => {}, {
    getSessionById: () => session,
    latestAgentMessageText: () => '最终回复正文'
  })
  t.after(async () => { await bridge.stop() })
  await bridge.start()

  const http403 = (requestId) => Object.assign(new Error('Request failed with status code 403'), {
    name: 'AxiosError',
    code: 'ERR_BAD_REQUEST',
    response: { status: 403, headers: { 'x-tt-logid': requestId } }
  })
  let createCalls = 0
  let replyCalls = 0
  bridge.client.cardkit.v1.card.create = async () => { createCalls++; throw http403('req-card-403') }
  bridge.client.im.v1.message.reply = async () => { replyCalls++; throw http403('req-reply-403') }

  const logsBefore = (transport.logs || []).length
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(setImmediate) }

  bridge.handleEvent({ sessionId, seq: 1, ts: Date.now(), type: 'turn_started', state: 'running', payload: { turnId: 't-403' } })
  await settle()
  bridge.handleEvent({ sessionId, seq: 2, ts: Date.now(), type: 'agent_message', state: 'success', payload: { id: 'a-403', text: '最终回复正文' } })
  bridge.handleEvent({ sessionId, seq: 3, ts: Date.now(), type: 'turn_completed', state: 'success', payload: { turnId: 't-403' } })
  await settle()

  for (let i = 0; i < 30; i++) {
    t.mock.timers.tick(10_000)
    await settle()
  }

  assert.equal(createCalls, 1, 'progress card stops immediately on HTTP 403')
  assert.equal(replyCalls, 1, 'final reply stops immediately on HTTP 403')
  assert.equal(bridge.progressCards.size, 0, 'no active progress card remains after 403 circuit break')
  assert.equal(bridge.finishingCards.size, 0, 'no finishing progress card or timer leaks after 403')

  const logs = (transport.logs || []).slice(logsBefore).filter(entry => entry.sessionId === sessionId)
  const cardDisabled = logs.find(entry => entry.kind === 'feishu_progress_disabled')
  assert.equal(cardDisabled?.data?.reason, 'permanent_rejection')
  const finalFailed = logs.find(entry => entry.kind === 'feishu_feishu_final_reply_failed')
  assert.equal(finalFailed?.data?.httpStatus, 403)
  assert.equal(finalFailed?.data?.retryStopped, true)
  assert.equal(finalFailed?.data?.retryInMs, undefined)
  const finalDisabled = logs.find(entry => entry.kind === 'feishu_final_reply_disabled')
  assert.equal(finalDisabled?.data?.reason, 'permanent_rejection')
})

test('transient final reply failures stop after PROGRESS_MAX_FAILURES instead of retrying forever', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 })
  const sessionId = 'session-feishu-503-cap'
  const store = new FeishuThreadStore(join(directory, 'feishu-503-cap'))
  store.upsert({
    sessionId, chatId: 'chat-1', rootMessageId: 'om-503-root',
    threadId: 'thread-503', lastPushedSeq: 0, driver: 'feishu'
  })
  const session = { id: sessionId, title: '503 上限测试', status: 'running', config: { agentId: 'antigravity' } }
  const bridge = makeBridge(store, () => [agent], () => {}, {
    getSessionById: () => session,
    latestAgentMessageText: () => '最终回复正文'
  })
  t.after(async () => { await bridge.stop() })
  await bridge.start()

  const origReply = bridge.client.im.v1.message.reply
  let postAttempts = 0
  bridge.client.im.v1.message.reply = async (req) => {
    if (req?.data?.msg_type === 'post') {
      postAttempts++
      throw Object.assign(new Error('Service Unavailable'), {
        name: 'AxiosError',
        code: 'ERR_BAD_RESPONSE',
        response: { status: 503, headers: { 'x-tt-logid': `req-503-${postAttempts}` } }
      })
    }
    return origReply(req)
  }

  const logsBefore = (transport.logs || []).length
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(setImmediate) }

  bridge.handleEvent({ sessionId, seq: 1, ts: Date.now(), type: 'turn_started', state: 'running', payload: { turnId: 't-503' } })
  await settle()
  bridge.handleEvent({ sessionId, seq: 2, ts: Date.now(), type: 'agent_message', state: 'success', payload: { id: 'a-503', text: '最终回复正文' } })
  bridge.handleEvent({ sessionId, seq: 3, ts: Date.now(), type: 'turn_completed', state: 'success', payload: { turnId: 't-503' } })
  await settle()

  for (let i = 0; i < 120; i++) {
    t.mock.timers.tick(10_000)
    await settle()
  }

  assert.equal(postAttempts, 10, 'transient final reply retries stop at PROGRESS_MAX_FAILURES')
  assert.equal(bridge.finishingCards.size, 0, 'finishing card is removed after hitting retry limit')
  const logs = (transport.logs || []).slice(logsBefore).filter(entry => entry.sessionId === sessionId)
  const finalFailures = logs.filter(entry => entry.kind === 'feishu_feishu_final_reply_failed')
  assert.equal(finalFailures.length, 10)
  assert.equal(finalFailures.at(-1)?.data?.failureCount, 10)
  assert.equal(finalFailures.at(-1)?.data?.retryStopped, true)
  assert.equal(finalFailures.at(-1)?.data?.retryInMs, undefined)
  const finalDisabled = logs.find(entry => entry.kind === 'feishu_final_reply_disabled')
  assert.equal(finalDisabled?.data?.reason, 'retry_limit')
})

test('ensureThread preserves HTTP 403 metadata and team push circuit-breaks until reconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 })
  const leaderId = 's-team-403-leader'
  const store = new FeishuThreadStore(join(directory, 'team-403-state'))
  const project = {
    id: 'tp-403', runId: 1, name: '团队 403 测试', status: 'running', phase: '执行',
    summary: '', goal: 'Test', activeMs: 1000,
    team: { leaderMemberId: 'leader', members: [{ id: 'leader', role: { name: 'Leader' } }] },
    memberSessions: { leader: leaderId }, assignments: [], interactions: []
  }
  const leaderSession = { id: leaderId, title: '团队 403 测试', status: 'running', config: { agentId: 'antigravity' }, teamBinding: { teamProjectId: project.id, isLeader: true } }
  const logs = []
  let activeProjects = []
  const bridge = new FeishuBridge({
    orchestrator: { getSessionById: id => id === leaderId ? leaderSession : undefined, listSessions: () => [leaderSession], latestUserMessageText: () => '' },
    teams: { catalog: () => ({ projects: activeProjects }), binding: () => ({ p: project, leader: true }) },
    threadStore: store,
    getAgents: () => [agent],
    getSettings: () => ({ enabled: true, appId: 'cli_1234567890abcdef', appSecret: 'secret', notifyChatId: 'chat-team-1', notifyOnlyWhenLocked: false }),
    onStatus: () => {},
    onLog: (sessionId, kind, data) => logs.push({ sessionId, kind, data })
  })
  bridges.add(bridge)
  t.after(async () => { await bridge.stop() })
  await bridge.start()

  let createCalls = 0
  let failWith403 = true
  bridge.client.im.v1.message.create = async () => {
    createCalls++
    if (failWith403) {
      throw Object.assign(new Error('Request failed with status code 403'), {
        name: 'AxiosError',
        code: 'ERR_BAD_REQUEST',
        response: { status: 403, headers: { 'x-tt-logid': 'team-403-req' } }
      })
    }
    return { data: { message_id: 'om-team-root-ok', thread_id: 'omt-team-ok' } }
  }
  activeProjects = [project]

  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(setImmediate) }

  // First team change hits 403 while creating the root thread.
  bridge.handleTeamChanged()
  await settle()
  // Subsequent periodic activeMs updates must NOT hammer Feishu after 403 circuit-break.
  for (let i = 0; i < 5; i++) {
    project.activeMs += 5000
    t.mock.timers.tick(5000)
    bridge.handleTeamChanged()
    await settle()
  }

  assert.equal(createCalls, 1, 'team push circuit-breaks immediately on HTTP 403')
  const pushFail = logs.find(entry => entry.sessionId === leaderId && entry.kind === 'feishu_feishu_push_failed')
  assert.ok(pushFail, 'team push failure is logged')
  assert.equal(pushFail.data.httpStatus, 403, 'original HTTP 403 status is preserved through ensureThread')
  assert.equal(pushFail.data.failureKind, 'http', 'failureKind is http instead of application')
  assert.equal(pushFail.data.requestId, 'team-403-req', 'requestId is preserved')
  assert.equal(pushFail.data.retryStopped, true, 'retryStopped is recorded for 403')

  // After network recovery / WS reconnect, team push resets and succeeds.
  failWith403 = false
  bridge.connectionReady('connection_reconnected')
  await settle()
  assert.equal(createCalls, 2, 'reconnecting resets team push circuit breaker')
  assert.equal(store.bySession(leaderId)?.rootMessageId, 'om-team-root-ok')
})

test('team push applies exponential backoff and stops after PROGRESS_MAX_FAILURES on transient errors', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 })
  const leaderId = 's-team-503-leader'
  const store = new FeishuThreadStore(join(directory, 'team-503-state'))
  const project = {
    id: 'tp-503', runId: 1, name: '团队 503 退避测试', status: 'running', phase: '执行',
    summary: '', goal: 'Test', activeMs: 1000,
    team: { leaderMemberId: 'leader', members: [{ id: 'leader', role: { name: 'Leader' } }] },
    memberSessions: { leader: leaderId }, assignments: [], interactions: []
  }
  const leaderSession = { id: leaderId, title: '团队 503 退避测试', status: 'running', config: { agentId: 'antigravity' }, teamBinding: { teamProjectId: project.id, isLeader: true } }
  const logs = []
  let activeProjects = []
  const bridge = new FeishuBridge({
    orchestrator: { getSessionById: id => id === leaderId ? leaderSession : undefined, listSessions: () => [leaderSession], latestUserMessageText: () => '' },
    teams: { catalog: () => ({ projects: activeProjects }), binding: () => ({ p: project, leader: true }) },
    threadStore: store,
    getAgents: () => [agent],
    getSettings: () => ({ enabled: true, appId: 'cli_1234567890abcdef', appSecret: 'secret', notifyChatId: 'chat-team-2', notifyOnlyWhenLocked: false }),
    onStatus: () => {},
    onLog: (sessionId, kind, data) => logs.push({ sessionId, kind, data })
  })
  bridges.add(bridge)
  t.after(async () => { await bridge.stop() })
  await bridge.start()

  let createCalls = 0
  bridge.client.im.v1.message.create = async () => {
    createCalls++
    throw Object.assign(new Error('Service Unavailable'), {
      name: 'AxiosError',
      code: 'ERR_BAD_RESPONSE',
      response: { status: 503, headers: { 'x-tt-logid': `team-503-${createCalls}` } }
    })
  }
  activeProjects = [project]

  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(setImmediate) }

  // 1st attempt fails (retryInMs = 5000).
  bridge.handleTeamChanged()
  await settle()
  assert.equal(createCalls, 1)

  // Immediate trigger before 5s backoff elapses is skipped.
  project.activeMs += 1000
  t.mock.timers.tick(1000)
  bridge.handleTeamChanged()
  await settle()
  assert.equal(createCalls, 1, 'team push skips retry before backoff window expires')

  // Advance across many 5s ticks; should cap at PROGRESS_MAX_FAILURES (10).
  for (let i = 0; i < 150; i++) {
    project.activeMs += 5000
    t.mock.timers.tick(5000)
    bridge.handleTeamChanged()
    await settle()
  }

  assert.equal(createCalls, 10, 'transient team push retries cap at PROGRESS_MAX_FAILURES')
  const failures = logs.filter(entry => entry.sessionId === leaderId && entry.kind === 'feishu_feishu_push_failed')
  assert.equal(failures.length, 10)
  assert.equal(failures.at(-1)?.data?.httpStatus, 503)
  assert.equal(failures.at(-1)?.data?.failureCount, 10)
  assert.equal(failures.at(-1)?.data?.retryStopped, true)
  assert.equal(failures.at(-1)?.data?.retryInMs, undefined)
})

async function teamProgressFixture(t, name) {
  const fixture = await progressFixture(t, name)
  const project = {
    id: `tp-${name}`, runId: 1, name, status: 'running', phase: '执行', summary: '', goal: 'Goal', activeMs: 1000,
    team: { leaderMemberId: 'leader', members: [{ id: 'leader', role: { name: 'Leader' } }, { id: 'worker', role: { name: 'Worker' } }] },
    memberSessions: { leader: fixture.sessionId }, assignments: [], interactions: [], inbox: []
  }
  fixture.session.teamBinding = { teamProjectId: project.id, isLeader: true }
  fixture.bridge.deps.teams = {
    binding: () => ({ p: project, leader: true }),
    catalog: () => ({ projects: [project] })
  }
  // The team card push has its own coverage; keep it out of these card-lifecycle assertions.
  fixture.bridge.pushTeamProject = async () => true
  const flush = async () => { for (let i = 0; i < 6; i++) await fixture.settle() }
  return { ...fixture, project, flush }
}

const progressPreview = (card) => card.body.elements.find(element => element.element_id === 'progress_preview')

test('a settled team run closes the Leader card instead of waiting for the team', async t => {
  const { bridge, sessionId, event, flush, advance, project } = await teamProgressFixture(t, 'team-no-pending')
  // Delivered history: a succeeded assignment without a review must not keep the card open.
  project.assignments = [{ id: 'a-1', runId: 1, memberId: 'worker', title: '已交付', status: 'succeeded', endedAt: Date.now() - 5000 }]
  event('turn_started', { turnId: 'leader-1' })
  await flush()
  event('agent_message', { id: 'answer-1', text: '本轮团队协调已完成。' }, 'success')
  event('turn_completed', { turnId: 'leader-1' }, 'success')
  await flush()
  await advance(1000)
  await flush()
  assert.equal(bridge.progressCards.size, 0, 'a settled team run must not stay in progressCards')
  assert.equal(bridge.progressCards.has(sessionId), false)
  const card = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.ok(progressStatus(card).includes('已完成'), progressStatus(card))
  assert.ok(progressStatus(card).includes("color='green'"))
  assert.equal(card.config.streaming_mode, false)
  assert.equal(transport.replies.at(-1)?.data?.msg_type, 'post', 'the final reply still reaches Feishu')
})

test('a delivering team inbox item keeps the Leader card waiting for the team and settles when idle', async t => {
  const { bridge, session, sessionId, event, flush, advance, project, setAnswer } = await teamProgressFixture(t, 'team-delivering')
  project.inbox = [{ id: 'inbox-1', runId: 1, state: 'delivering', text: '组员正在投递消息' }]
  setAnswer('等待组员交付。')
  event('turn_started', { turnId: 'leader-1' })
  await flush()
  event('agent_message', { id: 'answer-1', text: '等待组员交付。' }, 'success')
  event('turn_completed', { turnId: 'leader-1' }, 'success')
  await flush()
  await advance(1000)
  await flush()
  const progress = bridge.progressCards.get(sessionId)
  assert.ok(progress, 'a message still being delivered keeps the card open')
  assert.equal(progress.teamWaiting, true)
  assert.equal(progress.teamRunId, 1)
  assert.equal(progress.final, undefined)
  const waitingCard = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.ok(progressStatus(waitingCard).includes('等待团队推进'), progressStatus(waitingCard))
  assert.ok(progressStatus(waitingCard).includes("color='orange'"))

  // Same-tick wakeup race: if tick() queues a wakeup immediately after syncRuntime(),
  // the deferred microtask check must not prematurely close the waiting card.
  session.status = 'idle'
  project.status = 'waiting_user'
  project.inbox = [
    { id: 'inbox-1', runId: 1, state: 'consumed', text: '组员已交付' },
    { id: 'inbox-prog', runId: 1, kind: 'progress', state: 'pending', text: '历史进度' }
  ]
  bridge.handleTeamChanged()
  project.inbox.push({ id: 'inbox-wakeup', runId: 1, kind: 'wakeup', state: 'pending', text: 'all_idle_wakeup' })
  await flush()
  await advance(1000)
  await flush()
  assert.equal(bridge.progressCards.get(sessionId)?.teamWaiting, true, 'a synchronous wakeup queued in the same tick keeps the card waiting')

  // Once the wakeup is also consumed and only historical progress remains, the waiting card settles and delivers the reply.
  const repliesBefore = transport.replies.length
  project.inbox = [
    { id: 'inbox-1', runId: 1, state: 'consumed', text: '组员已交付' },
    { id: 'inbox-prog', runId: 1, kind: 'progress', state: 'pending', text: '历史进度' },
    { id: 'inbox-wakeup', runId: 1, kind: 'wakeup', state: 'consumed', text: 'all_idle_wakeup' }
  ]
  bridge.handleTeamChanged()
  await flush()
  await advance(1000)
  await flush()
  assert.equal(bridge.progressCards.has(sessionId), false, 'an idle waiting_user team with no pending work closes the waiting card')
  const doneCard = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.ok(progressStatus(doneCard).includes('已完成'), progressStatus(doneCard))
  assert.ok(progressStatus(doneCard).includes("color='green'"))
  assert.equal(doneCard.config.streaming_mode, false)
  const postReply = transport.replies.slice(repliesBefore).find(reply => reply.data?.msg_type === 'post')
  assert.ok(postReply, 'the final Leader reply is delivered to Feishu after settling')
  assert.match(postReply.data.content, /等待组员交付。/)
})

test('a quota-exhausted Leader turn closes the card as failed and keeps the credits notice', async t => {
  const { bridge, sessionId, event, flush, advance, project } = await teamProgressFixture(t, 'team-quota')
  project.assignments = [{ id: 'a-1', runId: 1, memberId: 'worker', title: '未完成', status: 'running' }]
  event('turn_started', { turnId: 'leader-1' })
  await flush()
  event('agent_message', { id: 'quota', text: '⚠ Your AI credits balance is too low to continue.' }, 'success')
  event('turn_completed', { stopReason: 'quota_exhausted' }, 'failed')
  await flush()
  await advance(1000)
  await flush()
  assert.equal(bridge.progressCards.has(sessionId), false, 'a quota failure must not wait for the team')
  const card = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.ok(progressStatus(card).includes('执行未完成'), progressStatus(card))
  assert.ok(progressStatus(card).includes("color='red'"))
  assert.equal(card.config.streaming_mode, false)
  const preview = progressPreview(card)
  assert.match(preview.text.content, /额度已耗尽，本轮执行被终止。/)
  assert.match(preview.text.content, /Your AI credits balance is too low to continue/)
})

test('a failed team run closes a waiting Leader card with the team error', async t => {
  const { bridge, sessionId, event, flush, advance, project } = await teamProgressFixture(t, 'team-failed')
  project.assignments = [{ id: 'a-1', runId: 1, memberId: 'worker', title: '进行中', status: 'running' }]
  event('turn_started', { turnId: 'leader-1' })
  await flush()
  event('agent_message', { id: 'answer-1', text: '等待组员交付。' }, 'success')
  event('turn_completed', { turnId: 'leader-1' }, 'success')
  await flush()
  assert.equal(bridge.progressCards.get(sessionId)?.teamWaiting, true)
  project.status = 'failed'
  project.error = '额度已耗尽，本轮执行被终止。'
  bridge.handleTeamChanged()
  await flush()
  await advance(1000)
  await flush()
  assert.equal(bridge.progressCards.has(sessionId), false, 'a failed team run must clear the waiting card')
  const card = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.ok(progressStatus(card).includes('执行未完成'), progressStatus(card))
  assert.ok(progressStatus(card).includes("color='red'"))
  assert.equal(progressPreview(card).text.content, '额度已耗尽，本轮执行被终止。')
})

test('a new team run closes the stale waiting Leader card', async t => {
  const { bridge, sessionId, event, flush, advance, project } = await teamProgressFixture(t, 'team-run-advanced')
  project.assignments = [{ id: 'a-1', runId: 1, memberId: 'worker', title: '进行中', status: 'running' }]
  event('turn_started', { turnId: 'leader-1' })
  await flush()
  event('agent_message', { id: 'answer-1', text: '等待组员交付。' }, 'success')
  event('turn_completed', { turnId: 'leader-1' }, 'success')
  await flush()
  const progress = bridge.progressCards.get(sessionId)
  assert.equal(progress?.teamWaiting, true)
  assert.equal(progress.teamRunId, 1)
  project.runId = 2
  bridge.handleTeamChanged()
  await flush()
  await advance(1000)
  await flush()
  assert.equal(bridge.progressCards.has(sessionId), false, 'a new team run must not leave the stale card behind')
  const card = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.ok(progressStatus(card).includes('已中断'), progressStatus(card))
  assert.equal(progressPreview(card).text.content, '团队已进入新一轮执行，本张进度卡片已结束。')
})

test('failed progress preview sanitizes Markdown images and clips overly long text', async t => {
  const { bridge, sessionId, event, flush, advance, setAnswer } = await teamProgressFixture(t, 'team-failed-sanitize')
  const longDetail = `详情 ![现场截图](/Users/me/secret.png) ${'x'.repeat(4500)}`
  setAnswer(longDetail)
  event('turn_started', { turnId: 'leader-1' })
  await flush()
  event('agent_message', { id: 'msg-1', text: longDetail }, 'success')
  event('turn_completed', { stopReason: 'quota_exhausted' }, 'failed')
  await flush()
  await advance(1000)
  await flush()
  assert.equal(bridge.progressCards.has(sessionId), false)
  const card = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.ok(progressStatus(card).includes('执行未完成'), progressStatus(card))
  const preview = progressPreview(card).text.content
  assert.ok(preview.includes('🖼️ 现场截图'), 'Markdown image should be converted to safe label')
  assert.equal(preview.includes('/Users/me/secret.png'), false, 'local image path must never reach CardKit')
  assert.ok(preview.length <= 4000, `preview length ${preview.length} must stay within CardKit clip limit`)
})

test('failed turn without prior output does not concatenate internal __start__ placeholder', async t => {
  const { bridge, sessionId, event, flush, advance, setAnswer } = await teamProgressFixture(t, 'team-failed-no-placeholder')
  setAnswer('')
  event('turn_started', { turnId: 'leader-1' })
  await flush()
  assert.equal(bridge.progressCards.get(sessionId)?.segments.has('__start__'), true)
  event('turn_completed', { stopReason: 'quota_exhausted' }, 'failed')
  await flush()
  await advance(1000)
  await flush()
  assert.equal(bridge.progressCards.has(sessionId), false)
  const card = JSON.parse(transport.cardUpdates.at(-1).data.card.data)
  assert.ok(progressStatus(card).includes('执行未完成'), progressStatus(card))
  assert.equal(progressPreview(card).text.content, '额度已耗尽，本轮执行被终止。')
})

test('mirrored team topics sync teamWaiting and settle together when the team run fails', async t => {
  const { bridge, sessionId, event, flush, advance, project } = await teamProgressFixture(t, 'team-mirror-sync')
  const mirrorRoot = 'root-team-mirror-secondary'
  bridge.deps.threadStore.addTopic({
    sessionId, chatId: 'chat-2', rootMessageId: mirrorRoot, botAppId: bridge.clientAppId, lastPushedSeq: 0, driver: 'feishu'
  })
  project.assignments = [{ id: 'a-1', runId: 1, memberId: 'worker', title: '进行中', status: 'running' }]
  event('turn_started', { turnId: 'leader-1' })
  await flush()
  await advance(1000)
  await flush()
  const progress = bridge.progressCards.get(sessionId)
  const mirror = progress?.mirrors?.get(mirrorRoot)
  assert.ok(progress?.cardId && mirror?.cardId, 'both primary and mirror progress cards are active')
  assert.notEqual(progress.cardId, mirror.cardId)

  event('agent_message', { id: 'answer-1', text: '等待组员交付。' }, 'success')
  event('turn_completed', { turnId: 'leader-1' }, 'success')
  await flush()
  await advance(1000)
  await flush()
  assert.equal(progress.teamWaiting, true)
  assert.equal(mirror.teamWaiting, true)
  assert.equal(mirror.teamRunId, 1)
  const mirrorWaitingCard = JSON.parse(transport.cardUpdates.filter(u => u.path.card_id === mirror.cardId).at(-1).data.card.data)
  assert.ok(progressStatus(mirrorWaitingCard).includes('等待团队推进'), progressStatus(mirrorWaitingCard))

  project.status = 'failed'
  project.error = '额度已耗尽，本轮执行被终止。'
  bridge.handleTeamChanged()
  await flush()
  await advance(1000)
  await flush()
  assert.equal(bridge.progressCards.size, 0)
  assert.equal(bridge.mirroredCards.size, 0)
  const primaryFailedCard = JSON.parse(transport.cardUpdates.filter(u => u.path.card_id === progress.cardId).at(-1).data.card.data)
  const mirrorFailedCard = JSON.parse(transport.cardUpdates.filter(u => u.path.card_id === mirror.cardId).at(-1).data.card.data)
  for (const failedCard of [primaryFailedCard, mirrorFailedCard]) {
    assert.ok(progressStatus(failedCard).includes('执行未完成'), progressStatus(failedCard))
    assert.ok(progressStatus(failedCard).includes("color='red'"))
    assert.equal(failedCard.config.streaming_mode, false)
    assert.equal(progressPreview(failedCard).text.content, '额度已耗尽，本轮执行被终止。')
  }
})
