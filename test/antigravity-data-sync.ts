import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import DOMPurify from 'dompurify'
import { mkdtemp, mkdir, readFile, rename, symlink, utimes, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { parseAntigravityQuota } from '../src/main/antigravityQuota.ts'
import { projectAntigravityUsage } from '../src/main/acp/acpEventProjection.ts'
import { readAntigravityHistory, projectAntigravityTranscript } from '../src/main/antigravityHistoryWorker.ts'
import { discoverAntigravityHistoryRoots } from '../src/main/antigravityHistory.ts'
import { listAgentToolInventories, getAgentToolDetail, manageAgentToolInventory } from '../src/main/agentToolInventory.ts'
import { CapabilitySyncService } from '../src/main/capability-sync/service.ts'
import { managedInventoryId } from '../src/main/capability-sync/inventory.ts'
import { discoverProvider } from '../src/main/capability-sync/provider.ts'
import { EventStream, TurnStatusBar } from '../src/renderer/components/EventStream.tsx'
import { renderEventStream } from './regression/render-event-stream.mjs'
import { computeContext } from '../src/renderer/contextWindow.ts'

Object.assign(DOMPurify, { sanitize: (html: string) => html })

const quota = parseAntigravityQuota({ command: { data: { groups: [
  { name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0, reset_time: '2026-11-18T10:00:00Z' }, { window: 'weekly', remaining_fraction: 1 }] },
  { name: 'Claude and GPT models', buckets: [{ window: '5h', remaining_fraction: .1234 }, { window: 'weekly', remaining_fraction: Infinity }] },
  { name: 'Argon', buckets: [{ window: 'weekly', remaining_fraction: .738 }] }
] } } }, 100)
assert.equal(quota.windows?.length, 4)
assert.deepEqual(quota.windows?.map(win => win.usedPercent), [100, 0, 87.7, 26.2])
assert.equal(quota.windows?.[0].resetsAt, Date.parse('2026-11-18T10:00:00Z'))
assert.throws(() => parseAntigravityQuota('{'), SyntaxError)
assert.throws(() => parseAntigravityQuota({ command: { data: { groups: [] } } }), /可用额度/)
assert.equal(projectAntigravityUsage({ input_tokens: 10, cache_read_tokens: 20, output_tokens: 5, thinking_tokens: 2 }).totalTokens, 35)
assert.equal(projectAntigravityUsage({ input_tokens: -1, output_tokens: 1 }).usageIsIncomplete, true)
assert.equal(projectAntigravityUsage({ input_tokens: 1, cache_read_tokens: Infinity, output_tokens: 1 }).usageIsIncomplete, true)
const projected = projectAntigravityTranscript([
  {type:'PLANNER_RESPONSE',step_index:0,tool_calls:[{id:'cmd',name:'run_command',args:{CommandLine:'printf proof'}}]},
  {type:'GENERIC',step_index:1,content:'unassociated output'}
], 'fallback-proof')
const command = projected.events.find(event => event.type === 'command_exec')!
assert.equal(command.payload.command,'printf proof')
assert.equal(command.payload.output,'', 'unassociated GENERIC must not be assigned to a tool')
assert.equal(command.state,undefined,'an invocation alone cannot prove tool completion')
assert.equal(command.payload.statusUnknown,true)
assert.ok(projected.events.some(event => event.payload.historyIncomplete))
assert.equal(projected.events.some(event => event.type === 'turn_completed'), false, 'tool invocation without a final reply must not be marked completed')

// Multi-turn & multi-step transcript closure + real historical timestamps (no Date.now() duration leak)
const multiTurn = projectAntigravityTranscript([
  { type: 'USER_INPUT', step_index: 0, created_at: '2026-11-20T09:00:00Z', content: '<USER_REQUEST>first turn</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-20T09:00:05Z', thinking: 'thinking 1', content: 'first reply' },
  { type: 'USER_INPUT', step_index: 2, created_at: '2026-11-20T09:41:31Z', content: '<USER_REQUEST>second turn</USER_REQUEST>' },
  {
    type: 'PLANNER_RESPONSE', step_index: 3, created_at: '2026-11-20T09:41:32Z', thinking: 'step 1 thinking',
    tool_calls: [{ id: 'cmd-1', name: 'run_command', args: { CommandLine: 'ls' } }, { id: 'read-1', name: 'read_file', args: { Path: '/a' } }]
  },
  { type: 'PLANNER_RESPONSE', step_index: 4, created_at: '2026-11-20T09:53:42Z', content: '正在写入更新…' },
  {
    type: 'PLANNER_RESPONSE', step_index: 5, created_at: '2026-11-20T09:53:52Z', thinking: 'step 2 thinking',
    tool_calls: [{ id: 'cmd-2', name: 'run_command', args: { CommandLine: 'echo ok' } }]
  },
  { type: 'PLANNER_RESPONSE', step_index: 6, created_at: '2026-11-20T09:54:33Z', thinking: 'done', content: 'second final reply' }
], 'multi-turn-proof')
const completedTurns = multiTurn.events.filter(event => event.type === 'turn_completed')
assert.equal(completedTurns.length, 2, 'each completed transcript turn must emit turn_completed')
assert.deepEqual(completedTurns.map(event => [event.state, event.ts]), [
  ['success', Date.parse('2026-11-20T09:00:05Z')],
  ['success', Date.parse('2026-11-20T09:54:33Z')]
], 'turn_completed must retain the native end timestamp')
const fallbackNotice = multiTurn.events.find(event => event.payload.historyIncomplete)!
assert.equal(fallbackNotice.ts, Date.parse('2026-11-20T09:54:33Z'), 'fallback warning must anchor to the transcript tail timestamp, not Date.now()')
const multiTurnMarkup = renderToStaticMarkup(createElement(EventStream, { sessionId: 'agy-ssr', status: 'idle', events: multiTurn.events }))
assert.equal((multiTurnMarkup.match(/processed-fold closed/g) || []).length, 2, 'completed Antigravity transcript turns default to collapsed')
assert.match(multiTurnMarkup, /已处理 13m 2s/, 'collapsed fold displays historical duration instead of elapsed restart hours')
const timerMarkup = renderToStaticMarkup(createElement(TurnStatusBar, { events: multiTurn.events, status: 'idle' }))
assert.match(timerMarkup, />13m 2s</, 'timer capsule displays historical turn duration instead of hours until restart')

// Unfinished turn ending with tool_calls after narration must stay open so trailing tools are never dropped
const unfinished = projectAntigravityTranscript([
  { type: 'USER_INPUT', step_index: 0, created_at: '2026-11-20T10:00:00Z', content: '<USER_REQUEST>open turn</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-20T10:00:05Z', content: '正在执行命令…' },
  { type: 'PLANNER_RESPONSE', step_index: 2, created_at: '2026-11-20T10:00:10Z', tool_calls: [{ id: 'open-cmd', name: 'run_command', args: { CommandLine: 'pwd' } }] }
], 'unfinished-proof')
assert.equal(unfinished.events.some(event => event.type === 'turn_completed'), false, 'turn ending with pending tool_calls must remain incomplete')
// 原生投影依旧不伪造 turn_completed；恢复后的空闲会话按“意外中断”默认折叠，
// 中断原因进入正文，过程内容仍可在折叠条展开后完整查看。
const unfinishedMarkup = renderToStaticMarkup(createElement(EventStream, { sessionId: 'agy-open', status: 'idle', events: unfinished.events }))
assert.match(unfinishedMarkup, /processed-fold closed/, 'unfinished restored transcript turn folds by default')
assert.doesNotMatch(unfinishedMarkup, /processed-fold open/)
assert.match(unfinishedMarkup, /turn-interrupted-body kind-unexpected/, 'restored unfinished turn explains why it stopped')
assert.match(unfinishedMarkup, /意外中断/)
const unfinishedDom = await renderEventStream(unfinished.events, 'idle', 'agy-open-dom', {
  inspect: `(async()=>{
    const tick=()=>new Promise(r=>setTimeout(r,160));
    const head=document.querySelector('.processed-head');
    const closed=!!document.querySelector('.processed-fold.closed');
    head?.click(); await tick();
    return {
      closed,
      opened: !!document.querySelector('.processed-fold.open'),
      text: document.querySelector('.processed-body')?.textContent || '',
      body: document.querySelector('.turn-interrupted-body')?.textContent || '',
      errors: window.__fixtureErrors
    };
  })()`
})
assert.equal(unfinishedDom.closed, true)
assert.equal(unfinishedDom.opened, true, 'the fold still expands on click')
assert.match(unfinishedDom.text, /正在执行命令…/, 'expanding the fold shows the interrupted narration')
assert.match(unfinishedDom.text, /命令/, 'expanding the fold shows the interrupted command call')
assert.match(unfinishedDom.body, /意外中断/)
assert.deepEqual(unfinishedDom.errors, [])

// Transcript fallback aggregates every PLANNER_RESPONSE of a turn into one
// usage notice and exposes the last step's total as context occupancy.
const aggregated = projectAntigravityTranscript([
  { type: 'USER_INPUT', step_index: 0, created_at: '2026-11-20T11:00:00Z', content: '<USER_REQUEST>aggregate first</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-20T11:00:01Z', content: 'working', model: 'gemini-4-neon', input_tokens: 10, cache_read_tokens: 20, output_tokens: 5, thinking_tokens: 2 },
  { type: 'PLANNER_RESPONSE', step_index: 2, created_at: '2026-11-20T11:00:02Z', content: 'first final', model: 'gemini-4-neon', input_tokens: 5, output_tokens: 3 },
  { type: 'USER_INPUT', step_index: 3, created_at: '2026-11-20T11:01:00Z', content: '<USER_REQUEST>aggregate second</USER_REQUEST>' },
  { type: 'PLANNER_RESPONSE', step_index: 4, created_at: '2026-11-20T11:01:01Z', content: 'second final', model: 'gemini-4-neon', input_tokens: 7, cache_read_tokens: 3, output_tokens: 4 }
], 'aggregate-proof')
const aggregateUsage = aggregated.events.filter(event => event.payload.kind === 'usage')
assert.equal(aggregateUsage.length, 2, 'one usage notice per transcript turn')
assert.deepEqual(aggregateUsage.map(event => [event.payload.usage.inputTokens, event.payload.usage.outputTokens, event.payload.usage.cachedInputTokens]), [[35, 8, 20], [10, 4, 3]])
const aggregateContext = aggregated.events.filter(event => event.payload.kind === 'context')
assert.equal(aggregateContext.length, 1)
assert.equal(aggregateContext[0].payload.usage.contextTokens, 14, 'context is the last valid step total')
assert.equal(computeContext(aggregated.events).used, 14)
const aggregateCompletions = aggregated.events.filter(event => event.type === 'turn_completed')
assert.equal(aggregateCompletions.length, 2)
assert.ok(aggregateUsage[0].seq < aggregateCompletions[0].seq)
assert.ok(aggregateUsage[1].seq < aggregateCompletions[1].seq)
assert.ok(aggregateContext[0].seq < aggregateCompletions[1].seq)
assert.equal(aggregated.events.at(-1)?.payload.historyIncomplete, true, 'fallback warning remains last')
const aggregateMarkup = renderToStaticMarkup(createElement(EventStream, { sessionId: 'aggregate-proof', status: 'idle', events: aggregated.events }))
assert.match(aggregateMarkup, /aria-label="查看 Token 用量"/)
assert.match(aggregateMarkup, /本轮 · 输入 10 · 输出 4 · 命中缓存 3/)
const home = await mkdtemp(join(tmpdir(), 'ua-agy-data-'))
const oldHome = process.env.HOME, oldData = process.env.UNIAGENT_USER_DATA
process.env.HOME = home; process.env.UNIAGENT_USER_DATA = join(home, 'ua')
const roots = ['antigravity-cli', 'antigravity'].map(name => join(home, '.gemini', name))
const Database = createRequire(import.meta.url)('better-sqlite3')
const skill = async (path: string, name: string) => {
  await mkdir(path, { recursive: true }); await writeFile(join(path, 'SKILL.md'), `---\nname: ${name}\ndescription: proof\n---\nRead only.\n`, { mode: 0o600 })
}
const settle = async (service: CapabilitySyncService, id: string) => {
  const until = Date.now() + 10_000
  while (true) {
    const job = service.getJob(id)!
    if (['completed', 'failed_no_change', 'rolled_back', 'rollback_failed'].includes(job.state)) return job
    if (Date.now() > until) throw new Error('sync timeout')
    await new Promise(done => setTimeout(done, 15))
  }
}
try {
  const id = 'native-proof'
  for (let i = 0; i < roots.length; i++) {
    await mkdir(roots[i], { recursive: true })
    const db = new Database(join(roots[i], 'conversation_summaries.db'))
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER)')
    const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    insert.run(id, i ? 'new' : 'old', '', 2, `2026-11-18T0${i}:00:00Z`, JSON.stringify([pathToFileURL(join(home, 'space dir')).href]), null, 0)
    insert.run('child', 'child', '', 1, '2026-11-18T00:00:00Z', 'bad-json', id, 1)
    db.close()
    const logs = join(roots[i], 'brain', id, '.system_generated/logs')
    await mkdir(logs, { recursive: true })
    const rows = [
      { type: 'USER_INPUT', step_index: 0, created_at: '2026-11-18T00:00:00Z', content: '<USER_REQUEST>question</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-18T00:00:01Z', content: i ? 'short' : 'old answer', truncated_fields: i ? ['content'] : undefined, model: 'gemini', input_tokens: 10, cache_read_tokens: 20, output_tokens: 5, thinking_tokens: 2 }
    ]
    await writeFile(join(logs, 'transcript.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\ninvalid-line\n')
    await writeFile(join(logs, 'transcript_full.jsonl'), JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 99, content: 'wrong-row' }) + '\n' + JSON.stringify({ ...rows[1], content: 'complete answer' }))
  }
  const list = await readAntigravityHistory({ action: 'list', roots })
  assert.equal(list.length, 1); assert.equal(list[0].title, 'new'); assert.equal(list[0].cwd, join(home, 'space dir'))
  assert.equal(await readAntigravityHistory({ action: 'locate', roots, id }), roots[1])
  const history = await readAntigravityHistory({ action: 'load', roots, id })
  assert.deepEqual(history.events.filter((event: any) => ['user_message', 'agent_message'].includes(event.type)).map((event: any) => event.payload.text), ['question', 'complete answer'])
  await assert.rejects(readAntigravityHistory({ action: 'load', roots, id: '../escape' }), /无效/)
  await assert.rejects(readAntigravityHistory({ action: 'load', roots, id: 'child', parentId: 'wrong-parent' }), /不属于/)
  const { getNativeTokenUsage } = await import('../src/main/nativeTokenUsage.ts')
  const native = await getNativeTokenUsage({ period: 'day', start: '2026-11-18', end: '2026-11-18', now: '2026-11-18T04:00:00Z', timeZone: 'Asia/Shanghai' })
  assert.equal(native.toolBreakdown?.find(item => item.source === 'Antigravity')?.tokens, 35, 'cache is inclusive, thinking is not counted twice, duplicate roots count once')
  const desktopTranscript = join(roots[1], 'brain', id, '.system_generated/logs/transcript.jsonl')
  await rename(desktopTranscript, `${desktopTranscript}.bak`)
  const fallback = await readAntigravityHistory({ action: 'load', roots, id })
  assert.equal(fallback.events.find((event: any) => event.type === 'agent_message')?.payload.text, 'old answer')
  await assert.rejects(readAntigravityHistory({ action: 'load', roots: [roots[1]], id }), /轨迹尚未就绪/)
  await assert.rejects(readAntigravityHistory({ action: 'load', roots, id: 'missing' }), /原生历史尚未找到/)
  await skill(join(home, '.codex/skills/proof'), 'proof')
  await skill(join(home, '.gemini/antigravity-cli/skills/cli'), 'cli')
  await skill(join(home, '.gemini/skills/precedence'), 'precedence')
  await skill(join(home, '.gemini/antigravity-cli/builtin/skills/builtin'), 'builtin')
  await skill(join(home, '.agents/skills/shared'), 'shared')
  await skill(join(home, '.agents/skills/precedence'), 'precedence')
  await writeFile(join(home, '.agents/AGENTS.md'), '# Global rules\n', { mode: 0o600 })
  await symlink(join(home, '.agents/AGENTS.md'), join(home, '.gemini/GEMINI.md'))
  await mkdir(join(home, '.gemini/config'), { recursive: true })
  await writeFile(join(home, '.codex/config.toml'), 'model = "codex-only"\n[mcp_servers.proof]\ncommand = "node"\n', { mode: 0o600 })
  await writeFile(join(home, '.gemini/config/mcp_config.json'), '{"mcpServers":{},"keepNative":true}', { mode: 0o600 })
  const service = new CapabilitySyncService(home, join(home, 'ua/capability-sync'))
  const scan = await service.scan({ source: 'codex', target: 'antigravity' })
  assert.equal(scan.executionSupported, true)
  assert.equal(scan.items.find(item => item.id === 'preference:model')?.selectable, false)
  const plan = service.plan({ scanId: scan.id, mode: 'merge', cloneCategories: [], selections: ['skill:proof', 'mcp:proof'], resolutions: {} })
  assert.deepEqual(plan.blockedReasons, [], JSON.stringify(scan.items))
  const started = service.execute({ planId: plan.id, expectedSourceRevision: plan.sourceRevision, expectedTargetRevision: plan.targetRevision })
  const job = await settle(service, started.id)
  assert.equal(job.state, 'completed', JSON.stringify(job))
  const after = JSON.parse(await readFile(join(home, '.gemini/config/mcp_config.json'), 'utf8'))
  assert.equal(after.keepNative, true); assert.deepEqual(after.mcpServers.proof, { type: 'stdio', command: 'node' })
  const pluginPath = join(home, '.gemini/config/plugins/plugin-proof')
  await skill(join(pluginPath, 'skills/plugin-skill'), 'plugin-skill')
  await writeFile(join(pluginPath, 'plugin.json'), '{"name":"plugin-proof","version":"1.0.0"}')
  let enabled = true, removed = false
  const calls: string[][] = []
  const options = { home, agents: [{ id: 'antigravity', name: 'Antigravity', bin: '/agy', adapter: 'antigravity' as const, installed: true }],
    run: async (_bin: string, args: string[]) => {
      calls.push(args)
      if (args[1] === 'list') return JSON.stringify(removed ? [] : [{ name: 'plugin-proof', path: pluginPath, version: '1.0.0', enabled, skills: ['plugin-skill'] }])
      if (args[1] === 'disable') enabled = false
      if (args[1] === 'uninstall') removed = true
      return ''
    } }
  let inventory = (await listAgentToolInventories(options)).inventories[0]
  assert.ok(inventory.items.some(item => item.name === 'cli'))
  assert.equal(inventory.items.find(item => item.name === 'shared' && item.scope === 'shared')?.status, 'available', 'Antigravity discovers user-global ~/.agents/skills natively')
  assert.equal(inventory.items.find(item => item.name === 'precedence' && item.scope === 'agent')?.status, 'available', '~/.gemini skills stay active on name collisions')
  assert.equal(inventory.items.find(item => item.name === 'precedence' && item.scope === 'shared')?.status, 'shadowed', '~/.agents/skills is shadowed by ~/.gemini on name collisions')
  const linkedGeminiRule = inventory.items.find(item => item.kind === 'global-instructions' && item.name === 'GEMINI.md')
  assert.equal(linkedGeminiRule?.status, 'available', '~/.gemini/GEMINI.md symlink to ~/.agents/AGENTS.md must load cleanly')
  assert.equal(linkedGeminiRule?.linked, true)
  assert.equal(inventory.items.find(item => item.name === 'builtin')?.manageable, false)
  assert.equal(inventory.items.find(item => item.name === 'plugin-proof:plugin-skill')?.manageable, false)
  const mcp = inventory.items.find(item => item.kind === 'mcp' && item.name === 'proof')!
  assert.match((await getAgentToolDetail(mcp.id, options)).manifestText!, /node/)
  await assert.rejects(service.prepareInventorySelection({ source: 'antigravity', target: 'codex', selections: [mcp.id] }), /stale_plan/, 'identical entries do not create a second write')
  const plugin = inventory.items.find(item => item.kind === 'plugin')!
  await assert.rejects(manageAgentToolInventory({ agentId: 'antigravity', action: 'plugin-disable', id: plugin.id, expectedFingerprint: 'stale' }, options), /stale/)
  await manageAgentToolInventory({ agentId: 'antigravity', action: 'plugin-disable', id: plugin.id, expectedFingerprint: plugin.fingerprint }, options)
  assert.ok(calls.some(args => args.join(' ') === 'plugin disable plugin-proof'))
  inventory = (await listAgentToolInventories(options)).inventories[0]
  const disabled = inventory.items.find(item => item.kind === 'plugin')!
  await manageAgentToolInventory({ agentId: 'antigravity', action: 'plugin-uninstall', id: disabled.id, expectedFingerprint: disabled.fingerprint }, options)
  assert.ok(calls.some(args => args.join(' ') === 'plugin uninstall plugin-proof'))
  await writeFile(join(home, '.gemini/config/skills.json'), JSON.stringify({ entries: [{ path: join(home, '.agents/skills') }] }))
  inventory = (await listAgentToolInventories(options)).inventories[0]
  assert.equal(inventory.items.find(item => item.name === 'shared')?.manageable, false)
  assert.equal((await service.rollback(job.transactionId!)).state, 'rolled_back')
  assert.equal(await readFile(join(home, '.gemini/config/mcp_config.json'), 'utf8'), '{"mcpServers":{},"keepNative":true}')
  assert.equal((await discoverProvider('antigravity', home)).items.some(item => managedInventoryId('antigravity', item.id) === mcp.id), false)
  await writeFile(join(home, '.gemini/config/mcp_config.json'), '{"mcpServers":{"native":{"command":"node"}}}', { mode: 0o600 })
  const reverseItem = (await listAgentToolInventories(options)).inventories[0].items.find(item => item.name === 'native')!
  const reverse = await service.prepareInventorySelection({ source: 'antigravity', target: 'codex', selections: [reverseItem.id] })
  assert.deepEqual(reverse.selections, ['mcp:native'])
  const reversePlan = service.plan({ scanId: reverse.scan.id, mode: 'merge', cloneCategories: [], selections: reverse.selections, resolutions: {} })
  assert.deepEqual(reversePlan.blockedReasons, [])
  const reverseJob = service.execute({ planId: reversePlan.id, expectedSourceRevision: reversePlan.sourceRevision, expectedTargetRevision: reversePlan.targetRevision })
  assert.equal((await settle(service, reverseJob.id)).state, 'completed')
  assert.match(await readFile(join(home, '.codex/config.toml'), 'utf8'), /mcp_servers.native/)

  // Regression: synced newer summary in `antigravity` without a `.db` must never
  // override `antigravity-cli` where the actual `.db` store lives, nor overwrite
  // a real title with an empty title + preview.
  const multiHome = await mkdtemp(join(tmpdir(), 'ua-agy-multi-'))
  try {
    process.env.HOME = multiHome
    process.env.UNIAGENT_USER_DATA = join(multiHome, 'ua')
    const gemini = join(multiHome, '.gemini')
    const cliRoot = join(gemini, 'antigravity-cli')
    const desktopRoot = join(gemini, 'antigravity')
    const ideRoot = join(gemini, 'antigravity-ide')
    const betaRoot = join(gemini, 'antigravity-beta')
    const jetskiRoot = join(gemini, 'jetski')
    for (const dir of [cliRoot, desktopRoot, ideRoot, betaRoot, join(jetskiRoot, 'conversations'), join(gemini, 'config'), join(gemini, 'sandbox'), join(gemini, 'skills')]) {
      await mkdir(dir, { recursive: true })
    }
    const discovered = await discoverAntigravityHistoryRoots(multiHome)
    assert.deepEqual(discovered, [cliRoot, desktopRoot, ideRoot, betaRoot, jetskiRoot])
    assert.equal(discovered.some(dir => dir.endsWith('/config') || dir.endsWith('/sandbox') || dir.endsWith('/skills')), false)

    const splitId = 'split-summary-session'
    const cliDb = new Database(join(cliRoot, 'conversation_summaries.db'))
    cliDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER)')
    cliDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(splitId, 'Real Title', 'preview text', 7, '2026-11-18T11:43:07Z', JSON.stringify([pathToFileURL(join(multiHome, 'ws')).href]), null, 0)
    cliDb.close()
    const deskDb = new Database(join(desktopRoot, 'conversation_summaries.db'))
    deskDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER)')
    deskDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(splitId, '', 'preview text', 102, '2026-11-18T12:05:41Z', JSON.stringify([pathToFileURL(join(multiHome, 'ws')).href]), null, 0)
    deskDb.close()
    await mkdir(join(cliRoot, 'conversations'), { recursive: true })
    await writeFile(join(cliRoot, 'conversations', `${splitId}.db`), 'sqlite-placeholder')
    await mkdir(join(cliRoot, 'brain', splitId, '.system_generated/logs'), { recursive: true })
    await writeFile(join(cliRoot, 'brain', splitId, '.system_generated/logs/transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-18T12:00:00Z', content: 'cli store answer' }))
    await mkdir(join(desktopRoot, 'brain', splitId, '.system_generated/logs'), { recursive: true })
    await writeFile(join(desktopRoot, 'brain', splitId, '.system_generated/logs/transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-11-18T12:05:00Z', content: 'desktop fallback answer' }))

    assert.equal(await readAntigravityHistory({ action: 'locate', home: multiHome, id: splitId }), cliRoot)
    assert.deepEqual(await readAntigravityHistory({ action: 'locate-all', home: multiHome, id: splitId }), [cliRoot, desktopRoot])
    const listedSplit = (await readAntigravityHistory({ action: 'list', home: multiHome })).find((item: any) => item.id === splitId)!
    assert.equal(listedSplit.title, 'Real Title')
    assert.equal(listedSplit.updatedAt, Date.parse('2026-11-18T12:05:41Z'))
    const loadedSplit = await readAntigravityHistory({ action: 'load', home: multiHome, id: splitId })
    assert.equal(loadedSplit.events.find((event: any) => event.type === 'agent_message')?.payload.text, 'cli store answer')

    // Legacy `.pb` store in antigravity-ide & summary-less `.db` in custom dir
    const idePbId = 'ide-legacy-pb'
    await mkdir(join(ideRoot, 'conversations'), { recursive: true })
    await writeFile(join(ideRoot, 'conversations', `${idePbId}.pb`), 'legacy-pb')
    await mkdir(join(ideRoot, 'brain', idePbId, '.system_generated/logs'), { recursive: true })
    await writeFile(join(ideRoot, 'brain', idePbId, '.system_generated/logs/transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 0, created_at: '2026-11-18T02:00:00Z', model: 'gemini', input_tokens: 12, cache_read_tokens: 8, output_tokens: 4, thinking_tokens: 1, content: 'ide pb answer' }))
    assert.equal(await readAntigravityHistory({ action: 'locate', home: multiHome, id: idePbId }), ideRoot)

    const betaId = 'beta-no-summary'
    await mkdir(join(betaRoot, 'conversations'), { recursive: true })
    await writeFile(join(betaRoot, 'conversations', `${betaId}.db`), 'beta-db')
    await mkdir(join(betaRoot, 'brain', betaId, '.system_generated/logs'), { recursive: true })
    await writeFile(join(betaRoot, 'brain', betaId, '.system_generated/logs/transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 0, created_at: '2026-11-18T03:00:00Z', model: 'gemini', input_tokens: 20, cache_read_tokens: 10, output_tokens: 5, thinking_tokens: 2, content: 'beta db answer' }))
    // Also put a summary-only row for betaId in desktopRoot to test cwd fallback
    const deskDb2 = new Database(join(desktopRoot, 'conversation_summaries.db'))
    deskDb2.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(betaId, 'Beta Summary', '', 1, '2026-11-18T03:00:00Z', JSON.stringify([pathToFileURL(join(multiHome, 'beta-ws')).href]), null, 0)
    deskDb2.close()
    assert.equal(await readAntigravityHistory({ action: 'locate', home: multiHome, id: betaId }), betaRoot)
    const loadedBeta = await readAntigravityHistory({ action: 'load', home: multiHome, id: betaId })
    assert.equal(loadedBeta.events.find((event: any) => event.type === 'agent_message')?.payload.text, 'beta db answer')
    assert.equal(loadedBeta.cwd, join(multiHome, 'beta-ws'))

    // Dual `.db` stores: newer `.db` / `.db-wal` mtime wins
    const dualId = 'dual-db-session'
    await mkdir(join(desktopRoot, 'conversations'), { recursive: true })
    await writeFile(join(cliRoot, 'conversations', `${dualId}.db`), 'old-cli')
    await writeFile(join(desktopRoot, 'conversations', `${dualId}.db`), 'new-desk')
    await writeFile(join(desktopRoot, 'conversations', `${dualId}.db-wal`), 'new-wal')
    await utimes(join(cliRoot, 'conversations', `${dualId}.db`), new Date('2026-11-18T01:00:00Z'), new Date('2026-11-18T01:00:00Z'))
    await utimes(join(desktopRoot, 'conversations', `${dualId}.db`), new Date('2026-11-18T01:00:00Z'), new Date('2026-11-18T01:00:00Z'))
    await utimes(join(desktopRoot, 'conversations', `${dualId}.db-wal`), new Date('2026-11-18T05:00:00Z'), new Date('2026-11-18T05:00:00Z'))
    assert.equal(await readAntigravityHistory({ action: 'locate', home: multiHome, id: dualId }), desktopRoot)

    // Corrupt summary DB in one root + minimal legacy schema in another must not break discovery
    await writeFile(join(betaRoot, 'conversation_summaries.db'), 'not-a-sqlite-db')
    const legacyId = 'legacy-schema-session'
    const ideDb = new Database(join(ideRoot, 'conversation_summaries.db'))
    ideDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, last_modified_time TEXT)')
    ideDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)').run(legacyId, 'Legacy Schema Title', '2026-11-18T04:00:00Z')
    ideDb.close()
    const multiList = await readAntigravityHistory({ action: 'list', home: multiHome })
    assert.ok(multiList.some((item: any) => item.id === splitId))
    assert.equal(multiList.find((item: any) => item.id === legacyId)?.title, 'Legacy Schema Title')

    // Native token usage aggregates across antigravity-ide and custom beta dirs without double-counting splitId
    await mkdir(join(desktopRoot, 'brain', idePbId, '.system_generated/logs'), { recursive: true })
    await writeFile(join(desktopRoot, 'brain', idePbId, '.system_generated/logs/transcript.jsonl'),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 0, created_at: '2026-11-18T02:00:00Z', model: 'gemini', input_tokens: 12, cache_read_tokens: 8, output_tokens: 4, thinking_tokens: 1, content: 'dup' }))
    const multiUsage = await getNativeTokenUsage({ period: 'day', start: '2026-11-18', end: '2026-11-18', now: '2026-11-18T16:00:00Z', timeZone: 'Asia/Shanghai' })
    // idePbId (12+8+4=24) + betaId (20+10+5=35) = 59
    assert.equal(multiUsage.toolBreakdown?.find(item => item.source === 'Antigravity')?.tokens, 59)

    // Tool inventory: no duplicate shadowed builtin skills across CLI + Desktop; fallback to IDE builtin
    await skill(join(cliRoot, 'builtin/skills/shared-builtin'), 'shared-builtin')
    await skill(join(desktopRoot, 'builtin/skills/shared-builtin'), 'shared-builtin')
    await skill(join(desktopRoot, 'skills/desk-skill'), 'desk-skill')
    const multiOptions = { home: multiHome, agents: [{ id: 'antigravity', name: 'Antigravity', bin: '/agy', adapter: 'antigravity' as const, installed: true }], run: async () => '[]' }
    const multiInv = (await listAgentToolInventories(multiOptions)).inventories[0]
    assert.equal(multiInv.items.filter(item => item.name === 'shared-builtin').length, 1)
    assert.ok(multiInv.items.some(item => item.name === 'desk-skill'))
    await rm(join(cliRoot, 'builtin'), { recursive: true, force: true })
    await rm(join(desktopRoot, 'builtin'), { recursive: true, force: true })
    await skill(join(ideRoot, 'builtin/skills/ide-builtin'), 'ide-builtin')
    const ideInv = (await listAgentToolInventories(multiOptions)).inventories[0]
    assert.ok(ideInv.items.some(item => item.name === 'ide-builtin'))
  } finally {
    await rm(multiHome, { recursive: true, force: true })
  }
  console.log('Antigravity quota, transcript fallback, history dedup, native token totals, inventory, plugin commands and bidirectional atomic sync/rollback passed')
} finally {
  if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome
  if (oldData === undefined) delete process.env.UNIAGENT_USER_DATA; else process.env.UNIAGENT_USER_DATA = oldData
  await rm(home, { recursive: true, force: true })
}
