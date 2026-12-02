import assert from 'node:assert/strict'
import DOMPurify from 'dompurify'
import { mkdtemp, mkdir, readFile, writeFile, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { CapabilitySyncService } from '../src/main/capability-sync/service.ts'
import { parseNativeConfig, stringifyNativeConfig, discoverProvider } from '../src/main/capability-sync/provider.ts'
import { projectQoderByok, validateQoderByok } from '../src/main/qoderByok.ts'
import { projectQoderHistory } from '../src/main/qoderHistory.ts'
import { computeContext } from '../src/renderer/contextWindow.ts'
import { getAgentToolDetail, listAgentToolInventories } from '../src/main/agentToolInventory.ts'
import { writeForkTarget } from '../src/main/forkContext.ts'
import { listCapabilityInventories } from '../src/main/capability-sync/inventory.ts'
import { qoderHistoryForkPoints } from '../src/main/historyFork.ts'
import { EventStream } from '../src/renderer/components/EventStream.tsx'

Object.assign(DOMPurify, { sanitize: (html: string) => html })

const native = { enabledPlugins: { demo: true }, mcpServers: { demo: { type: 'http', url: 'https://example.com/mcp', headers: { 'X-Api-Key': 'fixture-secret' } } } }
const canonical = parseNativeConfig(JSON.stringify(native))
assert.deepEqual(JSON.parse(stringifyNativeConfig(canonical, 'settings.json')), native)
assert.throws(() => parseNativeConfig('{"mcpServers": []}'), /invalid_mcp_schema/)
assert.throws(() => validateQoderByok({ id: 'x', name: 'x', baseUrl: 'file:///tmp', protocol: 'openai', apiKey: 'x', models: ['m'] }), /URL/)
assert.throws(() => validateQoderByok({ id: 'x', name: 'x', baseUrl: 'https://example.com', protocol: 'openai', models: ['m'] }), /API Key/)
assert.deepEqual(projectQoderByok([{ providerId: 'p', displayName: 'P', baseUrl: 'https://example.com', protocol: 'anthropic', apiKey: 'must-not-project', models: [{ id: 'm' }] }]),
  [{ id: 'p', name: 'P', baseUrl: 'https://example.com', protocol: 'anthropic', kind: 'provider', models: ['m'] }])
const transcript = projectQoderHistory([{ type: 'user', uuid: 'u', timestamp: '2026-11-09T00:00:00Z', message: { content: 'question' } },
  { type: 'assistant', uuid: 'a', timestamp: '2026-11-09T00:00:01Z', message: { content: [{ type: 'text', text: 'answer' }] } }], 'native')
assert.deepEqual(transcript.map(event => [event.type, event.payload.nativeMessageId]), [['user_message', 'u'], ['agent_message', 'a'], ['turn_completed', undefined]])
assert.equal(transcript[0].ts, Date.parse('2026-11-09T00:00:00Z'))
assert.equal(transcript[2].ts, Date.parse('2026-11-09T00:00:01Z'))
const live = transcript.map(event => ({ ...event, seq: event.seq + 100, payload: { ...event.payload, nativeMessageId: 'stream-envelope' } }))
assert.deepEqual(qoderHistoryForkPoints(live, transcript), [{ eventSeq: 101, kind: 'message', nativeId: 'a' }])
assert.deepEqual(qoderHistoryForkPoints(live, [...transcript, { ...transcript[1], payload: { ...transcript[1].payload, nativeMessageId: 'another' } }]), [], 'ambiguous repeated replies cannot invent a native boundary')
assert.deepEqual(qoderHistoryForkPoints(transcript, [...transcript, { ...transcript[1], payload: { ...transcript[1].payload, nativeMessageId: 'another' } }]), [{ eventSeq: 1, kind: 'message', nativeId: 'a' }])

const multiQoder = projectQoderHistory([
  { type: 'user', uuid: 'u1', timestamp: '2026-11-09T00:00:00Z', message: { content: 'first' } },
  { type: 'assistant', uuid: 'a1', timestamp: '2026-11-09T00:00:01Z', message: { content: [{ type: 'thinking', thinking: 'think' }, { type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'pwd' } }] } },
  { type: 'user', uuid: 'u1-res', timestamp: '2026-11-09T00:00:02Z', message: { content: [{ type: 'tool_result', tool_use_id: 'bash-1', content: '/repo', is_error: false }] } },
  { type: 'assistant', uuid: 'a2', timestamp: '2026-11-09T00:00:04Z', message: { content: [{ type: 'text', text: 'first done' }] } },
  { type: 'user', uuid: 'u2', timestamp: '2026-11-09T00:01:00Z', message: { content: 'second' } },
  { type: 'assistant', uuid: 'a3', timestamp: '2026-11-09T00:01:02Z', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'second done' }] } },
  { type: 'result', subtype: 'success', is_error: false, timestamp: '2026-11-09T00:01:03Z' },
  { type: 'user', uuid: 'u3', timestamp: '2026-11-09T00:02:00Z', message: { content: 'third fail' } },
  { type: 'assistant', uuid: 'a4', timestamp: '2026-11-09T00:02:01Z', message: { content: [{ type: 'text', text: 'partial' }] } },
  { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom', timestamp: '2026-11-09T00:02:02Z' }
], 'native-multi')
assert.deepEqual(multiQoder.filter(e => e.type === 'turn_completed').map(e => [e.state, e.ts]), [
  ['success', Date.parse('2026-11-09T00:00:04Z')],
  ['success', Date.parse('2026-11-09T00:01:03Z')],
  ['failed', Date.parse('2026-11-09T00:02:02Z')]
], 'Qoder history closes completed and failed turns with accurate timestamps')
const qoderMarkup = renderToStaticMarkup(createElement(EventStream, { sessionId: 'qoder-restored', status: 'idle', events: multiQoder }))
assert.equal((qoderMarkup.match(/processed-fold closed/g) || []).length, 1, 'Qoder turn with thinking/tool work collapses after restore')
assert.equal((qoderMarkup.match(/processed-fold open/g) || []).length, 0, '中断/报错回合也默认折叠，不再强制展开过程')
assert.match(qoderMarkup, /turn-interrupted-body kind-error is-partial/,
  'failed turn explains the interruption in the reply body (终态错误提升到正文，不再单独成折叠步骤)')
assert.match(qoderMarkup, /执行错误[\s\S]*boom/, 'the terminal error message stays visible outside the fold')
assert.match(qoderMarkup, /partial/, 'the partial reply is kept above the interruption reason')

const unfinishedQoder = projectQoderHistory([
  { type: 'user', uuid: 'uo1', timestamp: '2026-11-09T00:03:00Z', message: { content: 'pending tool' } },
  { type: 'assistant', uuid: 'ao1', timestamp: '2026-11-09T00:03:01Z', message: { content: [{ type: 'text', text: 'running' }, { type: 'tool_use', id: 'bash-open', name: 'Bash', input: { command: 'sleep 1' } }] } }
], 'native-unfinished')
assert.equal(unfinishedQoder.some(e => e.type === 'turn_completed'), false, 'unresolved tool_use without result must not emit turn_completed')

const trailingToolQoder = projectQoderHistory([
  { type: 'user', uuid: 'ut1', timestamp: '2026-11-09T00:04:00Z', message: { content: 'narration then tool' } },
  { type: 'assistant', uuid: 'at1', timestamp: '2026-11-09T00:04:01Z', message: { content: [{ type: 'text', text: 'step' }, { type: 'tool_use', id: 'bash-tail', name: 'Bash', input: { command: 'ls' } }] } },
  { type: 'user', uuid: 'ut1-res', timestamp: '2026-11-09T00:04:02Z', message: { content: [{ type: 'tool_result', tool_use_id: 'bash-tail', content: 'ok', is_error: false }] } }
], 'native-trailing')
assert.equal(trailingToolQoder.some(e => e.type === 'turn_completed'), false, 'narration + tool without final reply must stay open')
const context = computeContext([{ sessionId: 's', seq: 0, ts: 0, type: 'system_notice', payload: { kind: 'usage', usage: { inputTokens: 0, outputTokens: 0, contextUsedPercentage: 21.5 } } }])
assert.equal(context.used, 0)
assert.equal(context.usedPercentage, 21.5)

const home = await mkdtemp(join(tmpdir(), 'uniagent-qoder-sync-'))
try {
  await mkdir(join(home, '.codex/skills/demo'), { recursive: true })
  await mkdir(join(home, '.qoder-cn/skills'), { recursive: true })
  await writeFile(join(home, '.codex/config.toml'), '[mcp_servers.demo]\ncommand = "node"\nargs = ["fixture.mjs"]\n', { mode: 0o600 })
  await writeFile(join(home, '.codex/skills/demo/SKILL.md'), '---\nname: demo\ndescription: fixture\n---\nRead files.\n', { mode: 0o600 })
  const before = JSON.stringify({ enabledPlugins: { 'keep-native': true }, mcpServers: { demo: { type: 'stdio', command: 'old', args: ['fixture.mjs'] } } })
  await writeFile(join(home, '.qoder-cn/settings.json'), before, { mode: 0o600 })
  assert.equal((await discoverProvider('qoder', home)).layoutKnown, true)
  const service = new CapabilitySyncService(home, join(home, '.uniagent-public/capability-sync'))
  const scan = await service.scan({ source: 'codex', target: 'qoder' })
  assert.equal(scan.executionSupported, true)
  const plan = service.plan({ scanId: scan.id, mode: 'merge', cloneCategories: [], selections: ['skill:demo', 'mcp:demo'], resolutions: { 'mcp:demo': 'source' } })
  assert.deepEqual(plan.blockedReasons, [], JSON.stringify(plan))
  const started = service.execute({ planId: plan.id, expectedSourceRevision: plan.sourceRevision, expectedTargetRevision: plan.targetRevision, ...(plan.requiresConfirmation ? { confirmation: { acknowledged: true } } : {}) })
  let job = started
  const end = Date.now() + 10_000
  while (!['completed', 'failed_no_change', 'rolled_back', 'rollback_failed'].includes(job.state) && Date.now() < end) {
    await new Promise(resolve => setTimeout(resolve, 20)); job = service.getJob(started.id)!
  }
  assert.equal(job.state, 'completed', JSON.stringify(job))
  const after = JSON.parse(await readFile(join(home, '.qoder-cn/settings.json'), 'utf8'))
  assert.deepEqual(after.enabledPlugins, { 'keep-native': true })
  assert.deepEqual(after.mcpServers.demo, { command: 'node', args: ['fixture.mjs'], type: 'stdio' })
  assert.equal(await readFile(join(home, '.qoder-cn/skills/demo/SKILL.md'), 'utf8'), await readFile(join(home, '.codex/skills/demo/SKILL.md'), 'utf8'))
  const rolled = await service.rollback(job.transactionId!)
  assert.equal(rolled.state, 'rolled_back')
  assert.equal(await readFile(join(home, '.qoder-cn/settings.json'), 'utf8'), before)
  await assert.rejects(access(join(home, '.qoder-cn/skills/demo')))
  await writeFile(join(home, '.codex/config.toml'), 'model = "codex-only"\n')
  await writeFile(join(home, '.qoder-cn/settings.json'), JSON.stringify({ model: 'qoder-only', mcpServers: { stream: { type: 'sse', url: 'https://example.com/events' } } }))
  const preferences = await service.scan({ source: 'codex', target: 'qoder' })
  assert.equal(preferences.items.find(item => item.id === 'preference:model')?.selectable, false, 'native model IDs cannot be copied between providers')
  const streamInventory = (await listCapabilityInventories(home, undefined, undefined, ['qoder'])).inventories[0]
  const stream = streamInventory.items.find(item => item.kind === 'mcp' && item.name === 'stream')!
  const removal = await service.planRemoval('qoder', [stream.id])
  assert.deepEqual(removal.blockedReasons, [], 'valid native SSE MCP can be removed even when it cannot be synchronized')
  await mkdir(join(home, '.qoder-cn/agents'))
  await writeFile(join(home, '.qoder-cn/agents/reader.md'), '---\nname: reader\ndescription: reader fixture\n---\nRead only.')
  await writeFile(join(home, '.qoder-cn/settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'local-fixture-only' }] }] } }))
  const plugin = join(home, '.qoder-cn/plugins/proof')
  await mkdir(join(plugin, '.qoder-plugin'), { recursive: true })
  await mkdir(join(plugin, 'skills/plugin-proof'), { recursive: true })
  await writeFile(join(plugin, '.qoder-plugin/plugin.json'), '{"name":"proof","version":"1.0.0"}')
  await writeFile(join(plugin, 'skills/plugin-proof/SKILL.md'), '---\nname: plugin-proof\ndescription: proof\n---\nRead only.')
  const inventory = await listAgentToolInventories({ home, agents: [{ id: 'qoder', name: 'Qoder CN', bin: '/qoderclicn', installed: true, adapter: 'qoder' }],
    qoderOperation: (async () => [{ id: 'proof@local', name: 'proof', path: plugin, version: '1.0.0', scope: 'user', enabled: true, canDisable: true, resources: {} }]) as any })
  const resources = inventory.inventories[0].items
  assert.ok(resources.some(item => item.kind === 'agent-profile' && item.name === 'reader'))
  assert.ok(resources.some(item => item.kind === 'hook' && item.name === 'PreToolUse'))
  assert.ok(resources.some(item => item.kind === 'skill' && item.name === 'plugin-proof' && item.scope === 'plugin' && !item.manageable))
  assert.equal(JSON.stringify(resources).includes('local-fixture-only'), false, 'hook commands do not cross the inventory bridge')
  await writeFile(join(home, '.qoder-cn/settings.json'), JSON.stringify({ mcpServers: { fixture: { command: 'node', args: [] } } }))
  const catalogOptions = { home, agents: [{ id: 'qoder', name: 'Qoder CN', bin: '/qoderclicn', installed: true, adapter: 'qoder' as const }],
    qoderOperation: (async (_bin: string, method: string) => method === 'plugins.list' ? [] : { mcpServers: [{ name: 'fixture', status: 'connected', serverInfo: { name: 'Fixture', version: '1' }, tools: [{ name: 'proof', description: 'read marker' }] }] }) as any }
  const catalogItem = (await listAgentToolInventories(catalogOptions)).inventories[0].items.find(item => item.kind === 'mcp' && item.name === 'fixture')!
  const catalogDetail = await getAgentToolDetail(catalogItem.id, catalogOptions, true)
  assert.equal(catalogDetail.mcp?.catalogSupported, true)
  assert.equal(catalogDetail.mcp?.catalog?.connectionStatus, 'connected')
  assert.deepEqual(catalogDetail.mcp?.catalog?.tools, [{ name: 'proof', title: undefined, description: 'read marker', parameters: [] }])
  await mkdir(join(home, '.agents/skills/shared-proof'), { recursive: true })
  await writeFile(join(home, '.agents/skills/shared-proof/SKILL.md'), '---\nname: shared-proof\ndescription: shared\n---\nRead only.')
  const scanShared = () => listCapabilityInventories(home, undefined, undefined, ['qoder'])
  assert.equal((await scanShared()).inventories[0].items.some(item => item.scope === 'shared' && item.name === 'shared-proof'), false)
  await writeFile(join(home, '.qoder-cn/settings.json'), '{"skills":{"loadFromAgentsDirectory":true}}')
  assert.ok((await scanShared()).inventories[0].items.some(item => item.scope === 'shared' && item.name === 'shared-proof'))
  const archive = join(home, 'archive'); await mkdir(archive)
  await writeFile(join(archive, 'context.json'), JSON.stringify({ messages: [{ role: 'user', content: 'question' }, { role: 'assistant', content: 'answer' }] }))
  const imported = await writeForkTarget({ home, archive, agentId: 'qoder', nativeId: 'fixture-import', cwd: home, model: 'auto' })
  const importedRows = (await readFile(imported, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(importedRows[0].message.content, 'question')
  assert.deepEqual(importedRows[1].message.content, [{ type: 'text', text: 'answer' }], 'Qoder resume requires assistant content blocks')
  const override = join(home, 'native-qoder')
  await mkdir(join(override, 'skills/override-proof'), { recursive: true })
  await writeFile(join(override, 'skills/override-proof/SKILL.md'), '---\nname: override-proof\ndescription: native path\n---\nRead only.')
  await writeFile(join(override, 'settings.json'), '{}')
  const previousRoot = process.env.QODERCN_CONFIG_DIR
  process.env.QODERCN_CONFIG_DIR = override
  try {
    const provider = await discoverProvider('qoder', home)
    assert.ok(provider.items.some(item => item.id === 'skill:override-proof'))
    const inventory = await scanShared()
    assert.ok(inventory.inventories[0].items.some(item => item.name === 'override-proof'))
    assert.equal(inventory.inventories[0].items.some(item => item.name === 'shared-proof'), false)
  } finally { if (previousRoot === undefined) delete process.env.QODERCN_CONFIG_DIR; else process.env.QODERCN_CONFIG_DIR = previousRoot }
} finally { await rm(home, { recursive: true, force: true }) }
console.log('Qoder JSON MCP sync, rollback, BYOK validation, history and context passed')
