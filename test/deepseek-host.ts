import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, writeFile, readFile, rm } from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { DeepSeekHostClient, DeepSeekHostError } from '../src/main/deepseekHostClient.ts'
import { DeepSeekHostService } from '../src/main/deepseekHostService.ts'
import { flushACPProcessRecords, inspectACPProcess, prepareACPConnections } from '../src/main/acp/acpProcessLifecycle.ts'

async function waitForFile(file: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(file)) return readFile(file, 'utf8')
    await delay(20)
  }
  throw new Error(`fixture file never appeared: ${file}`)
}

// Simulates a UniAgent main process that owns one Host and then dies (or keeps running) so the
// next startup has to prove it reclaims only abandoned private groups.
if (process.argv[2] === 'deepseek-owner-fixture') {
  const mode = process.argv[3], acpDirectory = process.argv[4], fixtureBin = process.argv[5], homeBase = process.argv[6]
  await prepareACPConnections(acpDirectory)
  if (mode === 'recover') {
    await flushACPProcessRecords()
    process.exit(0)
  }
  const home = join(homeBase, `owner-home-${process.pid}`)
  if (mode === 'dynamic') {
    await mkdir(home, { recursive: true, mode: 0o700 })
    await writeFile(join(home, 'fixture-dynamic-child'), 'enabled')
  }
  const host = new DeepSeekHostService({ bin: fixtureBin, home, cwd: homeBase, timeoutMs: 10_000 })
  await host.start()
  let dynamicPid: number | undefined
  if (mode === 'dynamic') {
    dynamicPid = JSON.parse(await waitForFile(join(home, 'fixture-dynamic-child.json'), 10_000)).pid
    // MCP servers are forked long after startup, so only an explicit refresh can record them.
    await host.refreshTrackedProcesses()
  }
  await flushACPProcessRecords()
  const file = (await readdir(acpDirectory)).find(name => name.startsWith(`${process.pid}-`) && name.endsWith('.json'))
  assert.ok(file, 'the owned Host record must exist before the owner can crash')
  const record = JSON.parse(await readFile(join(acpDirectory, file), 'utf8'))
  const info = JSON.parse(await readFile(join(home, 'fixture-process.json'), 'utf8'))
  const payload = JSON.stringify({ record, file: join(acpDirectory, file), hostPid: info.pid, childPid: info.childPid, dynamicPid })
  await new Promise<void>(resolve => process.stdout.write(`DSH_FIXTURE ${payload}\n`, () => resolve()))
  if (mode === 'crash' || mode === 'dynamic') process.exit(0)
  await new Promise<void>(resolve => process.stdin.once('data', () => resolve()))
  await host.stop()
  await flushACPProcessRecords()
  process.exit(0)
}

// Simulates legacy `dsh web` orphans (no process record, reparented to init), a live twin and
// look-alike decoys that must never be reclaimed.
if (process.argv[2] === 'deepseek-legacy-fixture') {
  const mode = process.argv[3], directory = process.argv[4], patchFile = process.argv[5]
  const fixturePath = process.argv[6], workdir = process.argv[7]
  const launcher = join(directory, 'dsh.js')
  await writeFile(launcher, `require(${JSON.stringify(fixturePath)})\n`)
  let child: ChildProcess
  let info: { pid: number; childPid?: number }
  if (mode === 'decoy-eval') {
    // A plain `node -e` whose code ends with the exact Host suffix must never be reclaimed.
    child = spawn(process.execPath,
      ['-e', `setInterval(() => {}, 1000) // web --patch ${patchFile} --no-open --host 127.0.0.1 --port 0`],
      { detached: true, stdio: 'ignore', cwd: workdir })
    info = { pid: child.pid! }
  } else {
    const home = join(directory, `${mode}-home`)
    const cwd = mode === 'decoy-cwd' ? join(directory, 'decoy-cwd') : workdir
    await mkdir(home, { recursive: true, mode: 0o700 })
    await mkdir(cwd, { recursive: true, mode: 0o700 })
    // `decoy-extra` appends trailing arguments, so only a strict suffix match may reclaim a Host.
    const args = [launcher, 'web', '--patch', patchFile, '--no-open', '--host', '127.0.0.1', '--port', '0',
      ...(mode === 'decoy-extra' ? ['--log-level', 'debug'] : [])]
    child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', cwd, env: { ...process.env, DSH_HOME: home } })
    info = JSON.parse(await waitForFile(join(home, 'fixture-process.json'), 15_000))
  }
  await new Promise<void>(resolve => process.stdout.write(JSON.stringify({ hostPid: info.pid, childPid: info.childPid }) + '\n', () => resolve()))
  if (mode === 'twin') {
    await new Promise<void>(resolve => process.stdin.once('data', () => resolve()))
    try { process.kill(-info.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
  }
  process.exit(0)
}

const calls: any[] = []
let responseMode = 'ok'
const server = createServer(async (req, res) => {
  if (req.url === '/?token=test-secret') {
    res.writeHead(303, { 'Set-Cookie': 'dsh=auth-secret; HttpOnly', Location: '/' }); res.end(); return
  }
  assert.equal(req.headers.cookie, 'dsh=auth-secret')
  let data = ''; for await (const part of req) data += part
  const body = JSON.parse(data); calls.push(body)
  res.setHeader('Content-Type', 'application/json')
  if (responseMode === 'occupied') res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId,
    result: { ok: false, error: { code: 'session/writer-held', message: 'sensitive host details', details: { token: 'secret' } } } }))
  else if (responseMode === 'malformed') res.end(JSON.stringify({ type: 'server-response', rpcId: 'wrong', result: { ok: true } }))
  else if (responseMode === 'redirect') { res.writeHead(302, { Location: '/redirect-secret' }); res.end() }
  else if (responseMode === 'image-rejected') res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId,
    result: { ok: false, error: { code: 'session/attachment-invalid', message: 'secret-model-detail', details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES', token: 'secret' } } } }))
  else res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { items: [] } } }))
})
const ws = new WebSocketServer({ server, path: '/api/remote.mux' })
let cancelled = 0
ws.on('connection', (socket, request) => {
  assert.equal(request.headers.cookie, 'dsh=auth-secret')
  socket.on('message', data => {
    const request = JSON.parse(data.toString())
    if (request.type === 'cancel') { cancelled++; return }
    if (request.endpoint === 'session/bad') { socket.send('not-json'); return }
    if (request.endpoint === 'session/held') {
      socket.send(JSON.stringify({ type: 'error', streamId: request.streamId, error: { code: 'session/writer-held', message: 'secret', details: {} } })); return
    }
    socket.send(JSON.stringify({ type: 'item', streamId: request.streamId, value: { type: 'baseline', endpoint: request.endpoint } }))
    if (request.endpoint === 'session/finite') socket.send(JSON.stringify({ type: 'end', streamId: request.streamId }))
  })
})
server.listen(0, '127.0.0.1'); await once(server, 'listening')
const address = server.address() as { port: number }
let client: DeepSeekHostClient | undefined
const root = await mkdtemp(join(tmpdir(), 'ua-host-test-'))
const hosts: DeepSeekHostService[] = []
async function alive(pid: number): Promise<boolean> {
  const inspected = await inspectACPProcess(pid)
  return inspected.ok && !!inspected.process
}
async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await delay(25)
  }
  return predicate()
}
try {
  for (const url of ['file:///tmp/a', 'http://example.com/?token=x', 'http://127.0.0.1:123/a?token=x', 'http://127.0.0.1:123/?token=x&next=bad']) {
    await assert.rejects(DeepSeekHostClient.connect(url), /invalid-launch-url/)
  }
  client = await DeepSeekHostClient.connect(`http://127.0.0.1:${address.port}/?token=test-secret`)
  assert.deepEqual(await client.call('session/list', { _request: {} }), { items: [] })
  assert.deepEqual(calls[0].payload, { args: { _request: {} } })
  assert.equal(calls[0].method, 'session/list')
  await assert.rejects(client.call('../escape'), /invalid-endpoint/)
  responseMode = 'occupied'
  const before = calls.length
  await assert.rejects(client.call('session/prompt', { request: { sessionId: 'same' } }), error => {
    assert(error instanceof DeepSeekHostError)
    assert.equal(error.code, 'session/writer-held')
    assert(!String(error).includes('sensitive'))
    return true
  })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(calls.length, before + 1, 'lock conflict is one rejected call, never a retry or queue')
  responseMode = 'malformed'; await assert.rejects(client.call('session/list'), /invalid-response/)
  responseMode = 'redirect'; await assert.rejects(client.call('session/list'), /transport-failed/)
  responseMode = 'image-rejected'
  await assert.rejects(client.call('session/prompt'), error => {
    assert(error instanceof DeepSeekHostError)
    assert.equal(error.code, 'session/attachment-invalid')
    assert.match(error.message, /模型不支持图片输入/)
    assert.doesNotMatch(error.message, /secret/)
    return true
  })
  responseMode = 'ok'
  const first = client.stream<any>('session/control')
  const second = client.stream<any>('session/finite')
  assert.equal((await first.next()).value.endpoint, 'session/control')
  assert.equal((await second.next()).value.endpoint, 'session/finite')
  assert.equal((await second.next()).done, true)
  await first.return(undefined)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(cancelled, 1, 'breaking the stream cancels its logical stream')
  await assert.rejects(client.stream('session/held').next(), /正在被其他应用使用/)
  const abort = new AbortController()
  const watching = client.stream('session/control', {}, abort.signal)
  await watching.next(); const pending = watching.next(); abort.abort()
  await assert.rejects(pending, /cancelled/)
  const lost = client.stream<any>('session/control')
  await lost.next()
  const disconnected = assert.rejects(lost.next(), /stream-closed|stream-transport-failed/)
  for (const socket of ws.clients) socket.terminate()
  await disconnected
  const reconnected = client.stream<any>('session/control')
  assert.equal((await reconnected.next()).value.endpoint, 'session/control', 'a new logical stream reconnects after the carrier closes')
  await reconnected.return(undefined)
  assert.deepEqual(await client.call('session/list'), { items: [] }, 'transport recovery retains the same authenticated Host')
  await assert.rejects(client.stream('session/bad').next(), /invalid-stream-frame/)
  client.close()
  await assert.rejects(client.call('session/list'), /closed/)
  assert(!JSON.stringify(client).includes('secret'), 'client serialization cannot expose authentication')

  const bin = join(root, 'dsh')
  await writeFile(bin, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${resolve('test/fixtures/fake-deepseek-host.cjs')}' "$@"\n`, { mode: 0o700 })
  const makeHost = (name: string, timeoutMs = 2_000) => {
    const host = new DeepSeekHostService({ bin, home: join(root, name), cwd: root, timeoutMs, patchFile: join(root, 'owned-patch.json') }); hosts.push(host); return host
  }
  const host = makeHost('healthy')
  const protectedHost = new DeepSeekHostService({ bin, home: join(root, 'secret-home'), cwd: root,
    modelEnvironment: { DEEPSEEK_API_KEY: 'explicit-secret' } })
  assert(!JSON.stringify(protectedHost).includes('explicit-secret'))
  const [a, b] = await Promise.all([host.start(), host.start()]); assert.equal(a, b, 'startup coalesces')
  const processInfo = JSON.parse(await readFile(join(root, 'healthy/fixture-process.json'), 'utf8'))
  assert.equal(processInfo.home, join(root, 'healthy'))
  assert.equal(processInfo.keyInherited, false)
  assert.equal(processInfo.nodeOptionsInherited, false)
  assert.equal(processInfo.ownerPid, String(process.pid), 'the Host learns its owning App pid through its private env only')
  assert.deepEqual(processInfo.args, ['web', '--patch', join(root, 'owned-patch.json'), '--no-open', '--host', '127.0.0.1', '--port', '0'], 'profile precedes launcher overlays and app arguments')
  const hostIdentity = await inspectACPProcess(processInfo.pid)
  assert.ok(hostIdentity.ok && hostIdentity.process, 'the spawned Host identity is verifiable')
  assert.equal(hostIdentity.process.ppid, process.pid)
  assert.equal(hostIdentity.process.pgid, processInfo.pid, 'the Host leads its own private process group')
  assert.equal(await alive(processInfo.childPid), true, 'the fake MCP descendant runs inside that group')
  await host.stop(); await assert.rejects(a.call('session/list'), /closed/)
  assert.throws(() => process.kill(processInfo.pid, 0), /ESRCH/, 'owned child has been reaped')
  assert.equal(await alive(processInfo.childPid), false, 'stop() reaps the whole private group, not only the Host')
  const restarted = await host.start(); assert.notEqual(restarted, a); await host.stop()
  await assert.rejects(makeHost('exit').start(), /startup-exited/)
  await assert.rejects(makeHost('timeout', 150).start(), /startup-timeout/)
  await assert.rejects(makeHost('bad-baseline').start(), /invalid-session-baseline/)
  const cancelledHost = makeHost('cancelled')
  const starting = cancelledHost.start(); const rejected = assert.rejects(starting, /start-cancelled|startup-exited/)
  await cancelledHost.stop(); await rejected

  // The last asynchronous capture must never publish a client that stop() already closed.
  const childProcess = createRequire(import.meta.url)('node:child_process') as typeof import('node:child_process')
  const execute = childProcess.execFile
  let scans = 0
  let reachedCapture!: () => void
  const capturing = new Promise<void>(resolve => { reachedCapture = resolve })
  let releaseCapture!: () => void
  const released = new Promise<void>(resolve => { releaseCapture = resolve })
  childProcess.execFile = function (file: string, ...args: any[]) {
    // Only the post-baseline group scan is held; PID checks and legacy enumeration stay live.
    const groupScan = file === '/bin/ps' && Array.isArray(args[0]) &&
      args[0].join(' ') === '-axo pid=,ppid=,uid=,pgid=,lstart='
    if (!groupScan) return Reflect.apply(execute, childProcess, [file, ...args])
    scans++
    if (scans !== 2) return Reflect.apply(execute, childProcess, [file, ...args])
    reachedCapture()
    void released.then(() => Reflect.apply(execute, childProcess, [file, ...args]))
    return {} as any
  } as typeof childProcess.execFile
  syncBuiltinESMExports()
  const racing = makeHost('race')
  try {
    const racingStart = racing.start()
    await capturing
    const stopping = racing.stop()
    releaseCapture()
    await stopping
    await assert.rejects(racingStart, /start-cancelled/, 'a stop() during the final capture cancels the launch')
  } finally {
    childProcess.execFile = execute
    syncBuiltinESMExports()
    releaseCapture()
  }
  const revived = await racing.start()
  assert.deepEqual(await revived.call('session/list', { _request: {} }), { items: [] }, 'a cancelled launch never caches a closed client')
  await racing.stop()

  // A failed group shutdown must not look successful, or the next start() runs two Hosts at once.
  const stuck = makeHost('stuck')
  await stuck.start()
  const stuckInfo = JSON.parse(await readFile(join(root, 'stuck/fixture-process.json'), 'utf8'))
  const kill = process.kill
  process.kill = function (pid: number, signal?: NodeJS.Signals | number) {
    if (typeof pid === 'number' && pid < 0 && signal !== 0) throw Object.assign(new Error('fixture EPERM'), { code: 'EPERM' })
    return Reflect.apply(kill, process, [pid, signal])
  } as typeof process.kill
  try {
    await assert.rejects(stuck.stop(), /shutdown-incomplete/, 'a failed group shutdown must not resolve stop()')
    assert.equal(await alive(stuckInfo.pid), true, 'the failed shutdown leaves the old Host alive')
    await assert.rejects(stuck.start(), /shutdown-incomplete/, 'start() refuses to add a second Host while the old one lives')
    assert.equal(JSON.parse(await readFile(join(root, 'stuck/fixture-process.json'), 'utf8')).pid, stuckInfo.pid, 'no second Host was spawned in the same home')
  } finally { process.kill = kill }
  const revivedStuck = await stuck.start()
  assert.deepEqual(await revivedStuck.call('session/list', { _request: {} }), { items: [] }, 'the retried start closes the old Host before serving')
  assert.equal(await alive(stuckInfo.pid), false, 'the old Host is gone before a replacement starts')
  await stuck.stop()

  const acpDirectory = join(root, 'acp-processes')
  const fixture = fileURLToPath(import.meta.url)
  const owner = (mode: string) => {
    const child = spawn(process.execPath, [fixture, 'deepseek-owner-fixture', mode, acpDirectory, bin, root], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    const ready = new Promise<any>((resolve, reject) => {
      child.stdout.on('data', chunk => {
        stdout += chunk
        const line = stdout.split('\n').find(value => value.startsWith('DSH_FIXTURE '))
        if (line) resolve(JSON.parse(line.slice(12)))
      })
      child.stderr.on('data', chunk => { stderr += chunk })
      child.once('error', reject)
      child.once('exit', code => { if (code !== 0) reject(new Error(`owner fixture exited with ${code}: ${stderr}`)) })
    })
    const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)))
    return { child, ready, exited }
  }

  // MCP servers forked after startup must still be reclaimed when the Host dies first.
  const dynamic = await (await owner('dynamic')).ready
  assert.equal(await alive(dynamic.hostPid), true)
  assert.equal(await alive(dynamic.dynamicPid), true)
  assert.equal(dynamic.record.processes.some((entry: any) => entry.pid === dynamic.dynamicPid), true, 'a dynamically forked MCP child is recorded by refreshTrackedProcesses()')
  process.kill(dynamic.hostPid, 'SIGKILL')
  assert.equal(await waitFor(async () => !await alive(dynamic.hostPid), 5_000), true)
  assert.equal(await alive(dynamic.dynamicPid), true, 'the MCP child outlives its Host')
  const recovery = owner('recover')
  assert.equal(await recovery.exited, 0)
  assert.equal(await waitFor(async () => !await alive(dynamic.dynamicPid), 5_000), true, 'startup reclaims MCP children whose Host already died')
  assert.equal(await alive(dynamic.childPid), false)
  assert.equal(existsSync(dynamic.file), false, 'the reclaimed record is deleted')

  // A version without process records left a reparented `dsh web` holding session.lock.
  const legacyDirectory = join(root, 'legacy')
  const spacedPatch = join(legacyDirectory, 'legacy home', 'owned-patch.json')
  await mkdir(dirname(spacedPatch), { recursive: true })
  const launchLegacy = async (mode: string) => {
    const child = spawn(process.execPath, [fixture, 'deepseek-legacy-fixture', mode, legacyDirectory, spacedPatch,
      resolve('test/fixtures/fake-deepseek-host.cjs'), root], { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    const info = await new Promise<any>((resolve, reject) => {
      child.stdout.on('data', chunk => {
        stdout += chunk
        const line = stdout.split('\n').find(value => value.trim().startsWith('{'))
        if (line) resolve(JSON.parse(line))
      })
      child.stderr.on('data', chunk => { stderr += chunk })
      child.once('error', reject)
      child.once('exit', code => { if (code !== 0) reject(new Error(`legacy fixture exited with ${code}: ${stderr}`)) })
    })
    const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)))
    return { child, exited, hostPid: info.hostPid as number, childPid: info.childPid as number }
  }
  const reparented = async (pid: number): Promise<boolean> => {
    const inspected = await inspectACPProcess(pid)
    return inspected.ok && !!inspected.process && inspected.process.ppid === 1
  }
  const legacyOrphan = await launchLegacy('orphan')
  const legacyTwin = await launchLegacy('twin')
  const decoyCwd = await launchLegacy('decoy-cwd')
  const decoyEval = await launchLegacy('decoy-eval')
  const decoyExtra = await launchLegacy('decoy-extra')
  assert.equal(await waitFor(() => reparented(legacyOrphan.hostPid), 10_000), true, 'the legacy Host is reparented to init')
  assert.equal(await waitFor(() => reparented(decoyCwd.hostPid), 10_000), true)
  assert.equal(await waitFor(() => reparented(decoyEval.hostPid), 10_000), true)
  assert.equal(await waitFor(() => reparented(decoyExtra.hostPid), 10_000), true)
  const reclaiming = new DeepSeekHostService({ bin, home: join(root, 'legacy-reclaim'), cwd: root, timeoutMs: 5_000, patchFile: spacedPatch })
  hosts.push(reclaiming)
  try {
    await reclaiming.start()
    assert.equal(await alive(legacyOrphan.hostPid), false, 'a reparented legacy Host is reclaimed before the new Host starts')
    assert.equal(await alive(legacyOrphan.childPid), false, 'its MCP children are reclaimed too')
    assert.equal(await alive(legacyTwin.hostPid), true, 'a live second instance is never touched')
    assert.equal(await alive(legacyTwin.childPid), true)
    assert.equal(await alive(decoyCwd.hostPid), true, 'the same arguments in another working directory are never touched')
    assert.equal(await alive(decoyCwd.childPid), true)
    assert.equal(await alive(decoyEval.hostPid), true, 'a node -e process reproducing the suffix is never touched')
    assert.equal(await alive(decoyExtra.hostPid), true, 'a Host with extra trailing arguments is never touched')
    assert.equal(await alive(decoyExtra.childPid), true)
  } finally {
    await reclaiming.stop().catch(() => undefined)
    for (const pid of [decoyCwd.hostPid, decoyCwd.childPid, decoyEval.hostPid, decoyExtra.hostPid, decoyExtra.childPid]) {
      try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
    }
  }
  legacyTwin.child.stdin.end('quit')
  await legacyTwin.exited
  assert.equal(await alive(legacyTwin.hostPid), false)
  assert.equal(await alive(legacyTwin.childPid), false)

  // An unkillable legacy orphan must block the replacement instead of running two Hosts.
  const blockedOrphan = await launchLegacy('blocked')
  assert.equal(await waitFor(() => reparented(blockedOrphan.hostPid), 10_000), true)
  const blockedHost = new DeepSeekHostService({ bin, home: join(root, 'reclaim-blocked'), cwd: root, timeoutMs: 5_000, patchFile: spacedPatch })
  hosts.push(blockedHost)
  const orphanKill = process.kill
  process.kill = function (pid: number, signal?: NodeJS.Signals | number) {
    if (pid === blockedOrphan.hostPid && signal !== 0) throw Object.assign(new Error('fixture EPERM'), { code: 'EPERM' })
    return Reflect.apply(orphanKill, process, [pid, signal])
  } as typeof process.kill
  try {
    await assert.rejects(blockedHost.start(), /shutdown-incomplete/, 'an unkillable legacy orphan must block the replacement Host')
  } finally { process.kill = orphanKill }
  assert.equal(existsSync(join(root, 'reclaim-blocked/fixture-process.json')), false, 'no replacement Host was spawned while the orphan held the lock')
  assert.equal(await alive(blockedOrphan.hostPid), true)
  const recoveredBlocked = await blockedHost.start()
  assert.deepEqual(await recoveredBlocked.call('session/list', { _request: {} }), { items: [] }, 'the retry reclaims the legacy orphan and starts normally')
  assert.equal(await waitFor(async () => !await alive(blockedOrphan.hostPid), 5_000), true)
  assert.equal(await alive(blockedOrphan.childPid), false)
  await blockedHost.stop()

  // A Host that dies unexpectedly still owns surviving children: start() must not bypass them.
  const lingering = makeHost('lingering')
  await lingering.start()
  const lingeringInfo = JSON.parse(await readFile(join(root, 'lingering/fixture-process.json'), 'utf8'))
  const groupKill = process.kill
  process.kill = function (pid: number, signal?: NodeJS.Signals | number) {
    // The Host is already gone, so its surviving child is signalled directly, not via the group.
    if (signal !== 0 && (pid === lingeringInfo.childPid || (typeof pid === 'number' && pid < 0))) {
      throw Object.assign(new Error('fixture EPERM'), { code: 'EPERM' })
    }
    return Reflect.apply(groupKill, process, [pid, signal])
  } as typeof process.kill
  try {
    process.kill(lingeringInfo.pid, 'SIGKILL')
    assert.equal(await waitFor(async () => !await alive(lingeringInfo.pid), 5_000), true)
    assert.equal(await alive(lingeringInfo.childPid), true, 'the MCP child survives its Host')
    await assert.rejects(lingering.start(), /shutdown-incomplete/, 'start() retries the leftover cleanup instead of starting a second Host')
    assert.equal(JSON.parse(await readFile(join(root, 'lingering/fixture-process.json'), 'utf8')).pid, lingeringInfo.pid, 'no second Host was spawned')
  } finally { process.kill = groupKill }
  const revivedLingering = await lingering.start()
  assert.deepEqual(await revivedLingering.call('session/list', { _request: {} }), { items: [] }, 'the retry cleans the surviving children and starts')
  assert.equal(await alive(lingeringInfo.childPid), false, 'the surviving MCP child is cleaned before a replacement starts')
  await lingering.stop()

  // A crashed owner leaves its Host (and its MCP children) holding session.lock, so the next
  // startup must reclaim that verified private group while a live second instance keeps its own.
  const live = owner('hold')
  const holder = await live.ready
  const crashed = owner('crash')
  const orphan = await crashed.ready
  await crashed.exited
  assert.equal(await alive(orphan.hostPid), true, 'the crashed owner leaves its Host and MCP child running')
  assert.equal(await alive(orphan.childPid), true)
  assert.equal(await alive(holder.hostPid), true)
  await prepareACPConnections(acpDirectory)
  assert.equal(await alive(orphan.hostPid), false, 'startup reclaims the orphaned Host group before any new Host starts')
  assert.equal(await alive(orphan.childPid), false, 'the whole private group is reclaimed, not only the Host')
  assert.equal(existsSync(orphan.file), false, 'the reclaimed record is deleted')
  assert.equal(await alive(holder.hostPid), true, 'a live second UniAgent instance keeps its own processes')
  assert.equal(await alive(holder.childPid), true)
  assert.equal(existsSync(holder.file), true)
  const recovered = makeHost('recovered')
  await recovered.start()
  const recoveredInfo = JSON.parse(await readFile(join(root, 'recovered/fixture-process.json'), 'utf8'))
  const recordFile = join(acpDirectory, `${process.pid}-${recoveredInfo.pid}.json`)
  await flushACPProcessRecords()
  assert.equal(JSON.parse(await readFile(recordFile, 'utf8')).provider, 'deepseek', 'owned Host groups are recorded under the deepseek scope')
  await recovered.stop()
  await flushACPProcessRecords()
  assert.equal(existsSync(recordFile), false, 'stopping the Host deletes its process record')
  assert.equal(await alive(recoveredInfo.pid), false)
  assert.equal(await alive(recoveredInfo.childPid), false)
  live.child.stdin.end('quit')
  await live.exited
  assert.equal(await alive(holder.hostPid), false)
  assert.equal(await alive(holder.childPid), false)
  assert.equal(existsSync(holder.file), false)
  console.log('DeepSeek Host: authentication, RPC correlation, streams, lock rejection, private process group, crash recovery, launch race, dynamic MCP tracking, legacy orphan reclaim (with decoys), reclaim blocking and unexpected-exit cleanup passed')
} finally {
  client?.close()
  await Promise.all(hosts.map(host => host.stop().catch(() => undefined)))
  for (const socket of ws.clients) socket.terminate()
  await new Promise<void>(resolve => ws.close(() => resolve()))
  // A failed assertion must surface instead of hanging on a keep-alive socket.
  server.closeAllConnections?.()
  await new Promise<void>(resolve => server.close(() => resolve()))
  await rm(root, { recursive: true, force: true })
}
