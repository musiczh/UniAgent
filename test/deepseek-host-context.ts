import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { bindDeepSeekHostContext, registerDeepSeekHostContext, deepseekHostContextPlugin } from '../src/main/deepseekHostContext.ts'
import { DeepSeekHostError, type DeepSeekHostClient } from '../src/main/deepseekHostClient.ts'
import { ROUTER_SYSTEM_PROMPT } from '../src/shared/router.ts'

// Real processes prove the parent-death watchdog: the owner spawns a Host and exits, so only the
// Host's own ppid check can release its session.lock and MCP children.
if (process.argv[2] === 'watchdog-owner') {
  const directory = process.argv[3], mode = process.argv[4]
  const host = spawn(process.execPath, [fileURLToPath(import.meta.url), 'watchdog-host', directory, mode], {
    detached: true, stdio: 'ignore', env: { ...process.env, UNIAGENT_HOST_OWNER_PID: String(process.pid) }
  })
  host.unref()
  await new Promise<void>(resolve => process.stdout.write(JSON.stringify({ hostPid: host.pid }) + '\n', () => resolve()))
  // The orphan mode dies before the plugin loads, so the Host sees ppid 1 on its first apply.
  if (mode === 'orphan') process.exit(0)
  const deadline = Date.now() + 15_000
  while (!existsSync(join(directory, 'host-ready'))) {
    if (Date.now() > deadline) throw new Error('watchdog host never became ready')
    await delay(50)
  }
  process.exit(0)
}
if (process.argv[2] === 'watchdog-host') {
  const directory = process.argv[3], mode = process.argv[4]
  const marker = join(directory, 'sigterm-marker')
  process.on('SIGTERM', () => { writeFileSync(marker, 'sigterm'); process.exit(0) })
  if (mode === 'orphan') {
    const deadline = Date.now() + 15_000
    while (process.ppid !== 1) {
      if (Date.now() > deadline) throw new Error('owner did not exit before the plugin loaded')
      await delay(20)
    }
  }
  const plugin = await import('data:text/javascript;base64,' + Buffer.from(deepseekHostContextPlugin).toString('base64'))
  let dispose: (() => void) | undefined
  await plugin.apply({
    loader: { import: async () => ({}) },
    commands: { register: () => {} },
    on: (event: string, listener: () => void) => { if (event === 'dispose') dispose = listener }
  }, { directory })
  writeFileSync(join(directory, 'host-ready'), 'ready')
  if (mode === 'dispose') setTimeout(() => dispose?.(), 600).unref?.()
  setInterval(() => {}, 1000)
  // Fixture processes must never fall through into the test body below.
  await new Promise(() => {})
}

const root = await mkdtemp(join(tmpdir(), 'ua-host-context-'))
try {
  await mkdir(join(root, 'uniagent-context'))
  const plugin = await import('data:text/javascript;base64,' + Buffer.from(deepseekHostContextPlugin).toString('base64'))
  let handler: any, busy = false, fail = false
  const mounts: any[] = [], disposals: any[] = []
  const prompts: any[] = []
  await plugin.apply({ loader: { import: async (name: string) => { assert.equal(name, '@deepseek-ai/dsh-mcp-client'); return {} } }, commands: { register: (definition: any) => { handler = definition.handler } } }, {
    directory: join(root, 'uniagent-context')
  })
  const agent = { session: { id: '../../native/path' },
    runMaintenance: async (callback: any) => { if (busy) throw new Error('busy'); return callback() },
    ctx: { plugin: (_module: any, config: any) => {
      if (_module.name === 'uniagent-session-policy') _module.apply({
        systemPrompt: { section: (value: any) => prompts.push(value) },
        tools: { guard: () => { throw new Error('Router must retain all native tools') } },
        on: () => { throw new Error('Router must not filter the model tool assembly') }
      })
      mounts.push(config)
      const fiber = { dispose: async () => { disposals.push(config) } }
      return Object.assign(fail ? Promise.reject(new Error('startup failed')) : Promise.resolve(fiber), fiber)
    } }
  }
  const client = { call: async (_method: string, args: any) => {
    assert.equal(args.agentId, agent.session.id)
    assert.equal(args.line, '/uniagent-bind-context')
    return { result: await handler({ agent, rawInput: '' }) }
  } } as unknown as DeepSeekHostClient
  registerDeepSeekHostContext(client, root, id => [{ name: 'uniagent', command: '/node', args: ['server.js'], env: [{ name: 'UNIAGENT_CALLER_SESSION', value: id }] }])
  await bindDeepSeekHostContext(client, agent.session.id, 'local-one', root)
  assert.equal(mounts[0].env.UNIAGENT_CALLER_SESSION, 'local-one')
  assert.equal(mounts[0].failOnStartupError, true)
  await bindDeepSeekHostContext(client, agent.session.id, 'local-one', root)
  assert.equal(mounts.length, 1, 'same context does not create duplicate MCP tools')
  await bindDeepSeekHostContext(client, agent.session.id, 'local-two', root)
  assert.equal(disposals.length, 1, 'old caller scope is disposed before rebinding')
  assert.equal(mounts[1].env.UNIAGENT_CALLER_SESSION, 'local-two')
  busy = true
  await bindDeepSeekHostContext(client, agent.session.id, 'local-two', root)
  assert.equal(mounts.length, 2, 'unchanged context succeeds while native agent is busy without entering maintenance')
  await assert.rejects(bindDeepSeekHostContext(client, agent.session.id, 'local-three', root), /busy/)
  assert.equal(mounts.length, 2, 'running native agents cannot rebind tools')
  ;(agent as any).status = 'running'
  await assert.rejects(
    bindDeepSeekHostContext(client, agent.session.id, 'local-three', root),
    error => error instanceof DeepSeekHostError && error.code === 'session/agent-busy',
    'real Host running status reports typed session/agent-busy instead of opaque gateway/internal'
  )
  ;(agent as any).status = 'idle'
  const originalMaintenance = agent.runMaintenance
  agent.runMaintenance = async () => { throw new Error('agent "native" already has active work') }
  await assert.rejects(
    bindDeepSeekHostContext(client, agent.session.id, 'local-three', root),
    error => error instanceof DeepSeekHostError && error.code === 'session/agent-busy',
    'micro-race already-active maintenance error maps to typed session/agent-busy'
  )
  agent.runMaintenance = originalMaintenance
  delete (agent as any).status
  busy = false; fail = true
  await assert.rejects(bindDeepSeekHostContext(client, agent.session.id, 'local-three', root), /startup failed/)
  assert.equal(disposals.length, 3, 'both previous and failed partial mounts are cleaned up')
  fail = false
  await bindDeepSeekHostContext(client, agent.session.id, 'local-three', root)
  assert.equal(mounts.length, 4, 'failed activation does not masquerade as a bound context')
  assert.equal((await handler({ agent, rawInput: 'arbitrary-command' })).kind, 'error')
  registerDeepSeekHostContext(client, root, () => [
    { name: 'uniagent-router', command: '/node', args: ['router.cjs'], env: [] },
    { name: 'uniagent', command: '/node', args: ['server.cjs'], env: [] }
  ])
  await bindDeepSeekHostContext(client, agent.session.id, 'router-session', root)
  assert.equal(prompts.length, 1, 'Router instructions are injected alongside normal UniAgent MCP')
  assert.deepEqual(prompts[0], { name: 'uniagent-session', text: ROUTER_SYSTEM_PROMPT, order: 10210, interpolate: false }, 'the Host installs the current Router policy as a system section without intercepting native tools')
  assert.match(prompts[0].text, /正常工具、MCP 和 Skills 只读查找/)
  assert.match(prompts[0].text, /业务排查、实施和对外操作交给目标任务/)
  assert.match(prompts[0].text, /router_assign_task/)
  assert.deepEqual(mounts.slice(-2).map(mount => mount.serverName), ['uniagent-router', 'uniagent'])
  await bindDeepSeekHostContext(client, agent.session.id, 'router-session', root, undefined, '固定规则与 USER.md 初始快照')
  assert.equal(prompts.at(-1).text, '固定规则与 USER.md 初始快照')
  const promptCount = prompts.length
  await bindDeepSeekHostContext(client, agent.session.id, 'router-session', root, undefined, '固定规则与 USER.md 初始快照')
  assert.equal(prompts.length, promptCount, 'unchanged system snapshots do not remount sections')
  await bindDeepSeekHostContext(client, agent.session.id, 'router-session', root, undefined, '压缩重建后的 USER.md 快照')
  assert.equal(prompts.at(-1).text, '压缩重建后的 USER.md 快照')
  await assert.rejects(readFile(join(root, 'path.json')), { code: 'ENOENT' })

  // MCP servers only start on the first bind, so a successful bind must refresh recorded children.
  let refreshes = 0
  const boundServers = () => [{ name: 'uniagent', command: '/node', args: ['server.js'], env: [] }]
  registerDeepSeekHostContext(client, root, boundServers, () => { refreshes++ })
  await bindDeepSeekHostContext(client, agent.session.id, 'refresh-one', root)
  assert.equal(refreshes, 1, 'a successful bind refreshes the tracked MCP children')
  fail = true
  await assert.rejects(bindDeepSeekHostContext(client, agent.session.id, 'refresh-two', root), /startup failed/)
  assert.equal(refreshes, 1, 'a failed bind never refreshes the tracked children')
  fail = false
  registerDeepSeekHostContext(client, root, boundServers, async () => { throw new Error('refresh failed') })
  assert.equal(await bindDeepSeekHostContext(client, agent.session.id, 'refresh-three', root), true, 'a failing refresh never blocks a mounted context')

  // Parent-death watchdog: only a Host that observed its own owner at startup may self-terminate.
  const fixture = fileURLToPath(import.meta.url)
  const isAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
  const waitFor = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) { if (predicate()) return true; await delay(50) }
    return predicate()
  }
  const spawnOwner = (directory: string, mode: string) => {
    const child = spawn(process.execPath, [fixture, 'watchdog-owner', directory, mode], { stdio: ['ignore', 'pipe', 'pipe'] })
    const exit = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)))
    let stdout = ''
    const host = new Promise<number>((resolve, reject) => {
      child.stdout.on('data', chunk => {
        stdout += chunk
        const line = stdout.split('\n')[0]
        if (line) resolve(JSON.parse(line).hostPid)
      })
      child.once('error', reject)
      child.once('close', () => { if (!stdout.trim()) reject(new Error('owner fixture exited before reporting its Host')) })
    })
    return { child, exit, host }
  }
  const watched: number[] = []
  try {
    const crashedRoot = join(root, 'watchdog-crashed')
    await mkdir(crashedRoot)
    const crashed = spawnOwner(crashedRoot, 'plain')
    const orphanPid = await crashed.host
    watched.push(orphanPid)
    assert.equal(await waitFor(() => existsSync(join(crashedRoot, 'host-ready')), 15_000), true, 'the Host applies the context plugin in a real process')
    assert.equal(await crashed.exit, 0, 'the owner exits while its Host keeps running')
    assert.equal(await waitFor(() => existsSync(join(crashedRoot, 'sigterm-marker')), 5_000), true, 'the orphaned Host signals itself once its owner is gone')
    assert.equal(await readFile(join(crashedRoot, 'sigterm-marker'), 'utf8'), 'sigterm', 'the watchdog reuses the native SIGTERM shutdown path')
    assert.equal(await waitFor(() => !isAlive(orphanPid), 3_000), true, 'the Host exits instead of holding the session lock forever')

    // The owner died before the plugin loaded, so the Host only ever sees ppid 1.
    const earlyRoot = join(root, 'watchdog-early-orphan')
    await mkdir(earlyRoot)
    const early = spawnOwner(earlyRoot, 'orphan')
    const earlyPid = await early.host
    watched.push(earlyPid)
    assert.equal(await early.exit, 0, 'the owner dies before the plugin loads')
    assert.equal(await waitFor(() => existsSync(join(earlyRoot, 'sigterm-marker')), 5_000), true, 'a Host orphaned before plugin load still self-terminates')
    assert.equal(await waitFor(() => !isAlive(earlyPid), 3_000), true, 'the early orphan exits without waiting for a watchdog tick')

    const mismatchRoot = join(root, 'watchdog-mismatch')
    await mkdir(mismatchRoot)
    const mismatched = spawn(process.execPath, [fixture, 'watchdog-host', mismatchRoot, 'plain'], {
      stdio: 'ignore', env: { ...process.env, UNIAGENT_HOST_OWNER_PID: String(process.ppid) }
    })
    watched.push(mismatched.pid!)
    const mismatchedExit = new Promise<void>(resolve => mismatched.once('exit', () => resolve()))
    assert.equal(await waitFor(() => existsSync(join(mismatchRoot, 'host-ready')), 15_000), true)
    await delay(1_600)
    assert.equal(existsSync(join(mismatchRoot, 'sigterm-marker')), false, 'a mismatched owner pid never triggers self-termination')
    assert.equal(isAlive(mismatched.pid!), true, 'the Host keeps serving when the guard never armed')
    mismatched.kill('SIGKILL')
    await mismatchedExit

    const disposeRoot = join(root, 'watchdog-dispose')
    await mkdir(disposeRoot)
    const disposed = spawnOwner(disposeRoot, 'dispose')
    const disposedPid = await disposed.host
    watched.push(disposedPid)
    assert.equal(await waitFor(() => existsSync(join(disposeRoot, 'host-ready')), 15_000), true)
    assert.equal(await disposed.exit, 0)
    await delay(2_000)
    assert.equal(existsSync(join(disposeRoot, 'sigterm-marker')), false, 'disposing the plugin clears the parent-death timer')
    assert.equal(isAlive(disposedPid), true, 'a disposed Host is never self-terminated')
  } finally {
    for (const pid of watched) { try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ } }
  }
  console.log('DeepSeek Host context: exact caller, idempotence, rebind cleanup, busy and failed activation, MCP refresh hook and parent-death watchdog (including pre-load orphan) passed')
} finally { await rm(root, { recursive: true, force: true }) }
