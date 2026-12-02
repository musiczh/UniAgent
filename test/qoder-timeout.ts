import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'
import { build } from 'esbuild'

let delay = 45_000
let workerStarted: (worker: FixtureWorker) => void
class FixtureWorker extends EventEmitter {
  closed = false
  constructor(_path: unknown, readonly launch: any) { super(); workerStarted(this) }
  postMessage({ id, method }: { id?: string; method: string }) {
    if (method === 'close') { this.closed = true; queueMicrotask(() => this.emit('exit', 0)); return }
    const value = method === 'initialize' ? { capabilities: ['goal_v1'], commands: [], skills: [] }
      : method === 'auth' ? true : method === 'models' ? [{ value: 'qfmodel', displayName: 'Flash' }]
        : method === 'plugins.list' ? [] : method === 'mcp' ? { mcpServers: [] } : { remaining: 42 }
    const reply = () => { if (!this.closed) this.emit('message', { id, value }) }
    if (method === 'initialize') setTimeout(reply, delay)
    else queueMicrotask(reply)
  }
  async terminate() { this.closed = true; return 0 }
}

const stubs = {
  'node:worker_threads': 'export const Worker = globalThis.FixtureWorker; export const parentPort = null; export const workerData = {}',
  './agentSetupCredentials': 'export const nativeCredentialEnv = () => ({}); export const loadNativeCredentials = async () => {}',
  './agentSetupProcess.ts': 'export const findAgentExecutable = async () => process.execPath'
}
const bundle = await build({
  stdin: { contents: `export { configureQoderRegionProvider, detectAgents } from './src/main/agents.ts';
    export { QoderSdkClient, qoderLaunch, qoderOperation } from './src/main/qoderSdk.ts';
    export { discoverQoderNativeSnapshot } from './src/main/qoderNativeCapabilities.ts';`, resolveDir: process.cwd() },
  bundle: true, write: false, format: 'cjs', platform: 'node', packages: 'external',
  define: { 'import.meta.url': JSON.stringify(pathToFileURL(resolve('src/main/sdkWorkerClient.ts')).href) },
  plugins: [{ name: 'qoder-worker-fixture', setup(builder) {
    builder.onResolve({ filter: /.*/ }, args => {
      const path = args.path === './agentSetupCredentials.ts' ? './agentSetupCredentials' : args.path
      return Object.hasOwn(stubs, path) ? { path, namespace: 'fixture' } : undefined
    })
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: stubs[args.path], loader: 'js' }))
  } }]
})
const context = vm.createContext({ module: { exports: {} }, require: createRequire(import.meta.url),
  process, console, Buffer, URL, AbortController, TextEncoder, FixtureWorker,
  setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args), clearTimeout: (timer: NodeJS.Timeout) => clearTimeout(timer) })
Object.defineProperty(context, 'Date', { get: () => globalThis.Date })
context.exports = context.module.exports
vm.runInContext(bundle.outputFiles[0].text, context)
const api = context.module.exports

for (const region of ['cn', 'global']) {
  const bin = region === 'cn' ? '/fixture/qoderclicn' : '/fixture/qodercli'
  const agent = { id: 'qoder', bin }
  for (const operation of ['detection', 'account', 'capabilities', 'session']) {
    test(`Qoder ${region} ${operation} accepts initialization after 45 seconds`, async t => {
      let started!: (worker: FixtureWorker) => void
      const starting = new Promise<FixtureWorker>(resolve => { started = resolve })
      workerStarted = started
      delay = 45_000
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
      api.configureQoderRegionProvider(() => region)
      const sessionClient = operation === 'session'
        ? new api.QoderSdkClient(api.qoderLaunch(bin, { agentId: 'qoder', workdir: '/fixture', permissionMode: 'full-access' }, 'instructions', { uniagent: { command: 'host-server' } }))
        : undefined
      try {
        const pending = operation === 'detection' ? api.detectAgents('all', 'qoder')
          : operation === 'account' ? api.qoderOperation(bin, 'usage')
          : operation === 'capabilities' ? api.discoverQoderNativeSnapshot(agent, '/fixture')
          : sessionClient!.ready
        const worker = await starting
        t.mock.timers.tick(45_000)
        const result = await pending
        assert.equal(worker.launch.workerData.initializeTimeoutMs, 60_000, 'the daemon receives the same 60-second initialization budget')
        if (sessionClient) {
          assert.equal(worker.closed, false, 'active sessions stay open after initialization completes')
          await sessionClient.close()
        }
        assert.equal(worker.closed, true, 'completed probes and closed sessions close their SDK worker')
        if (operation === 'detection') {
          assert.equal(result[0].installed, true)
          assert.notEqual(result[0].lifecycle?.detectionStatus, 'failed', 'initialization beyond 30 seconds must remain usable')
          assert.equal(result[0].models[0].id, 'qfmodel')
        } else if (operation === 'account') assert.equal(result.remaining, 42)
        else if (operation === 'capabilities') assert.equal(result.actions.goal, true)
        else assert.deepEqual(result.capabilities, ['goal_v1'])
      } finally {
        await sessionClient?.close()
      }
    })
  }
  test(`Qoder ${region} still times out and closes its worker at 60 seconds`, async t => {
    const starting = new Promise<FixtureWorker>(resolve => { workerStarted = resolve })
    delay = 90_000
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const pending = api.qoderOperation(bin, 'usage')
    const rejected = assert.rejects(pending, /Qoder SDK initialize 超时/)
    const worker = await starting
    t.mock.timers.tick(59_999)
    assert.equal(worker.closed, false, 'a slow initialization keeps its full budget')
    t.mock.timers.tick(1)
    await rejected
    assert.equal(worker.closed, true, 'the timeout retains SDK cleanup')
  })
  test(`Qoder ${region} preserves explicit initializeTimeoutMs override`, async t => {
    const starting = new Promise<FixtureWorker>(resolve => { workerStarted = resolve })
    delay = 45_000
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const client = new api.QoderSdkClient({ region, options: { pathToQoderCLIExecutable: bin, cwd: '/fixture' }, initializeTimeoutMs: 20_000 })
    const rejected = assert.rejects(client.ready, /Qoder SDK initialize 超时/)
    const worker = await starting
    assert.equal(worker.launch.workerData.initializeTimeoutMs, 20_000)
    t.mock.timers.tick(19_999)
    assert.equal(worker.closed, false)
    t.mock.timers.tick(1)
    await rejected
    assert.equal(worker.closed, true)
  })
  test(`Qoder ${region} normalizes invalid and fractional initializeTimeoutMs`, async t => {
    for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const starting = new Promise<FixtureWorker>(resolve => { workerStarted = resolve })
      delay = 90_000
      t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
      const client = new api.QoderSdkClient({ region, options: { pathToQoderCLIExecutable: bin, cwd: '/fixture' }, initializeTimeoutMs: invalid })
      const rejected = assert.rejects(client.ready, /Qoder SDK initialize 超时/)
      const worker = await starting
      assert.equal(worker.launch.workerData.initializeTimeoutMs, 60_000)
      t.mock.timers.tick(59_999)
      assert.equal(worker.closed, false)
      t.mock.timers.tick(1)
      await rejected
      assert.equal(worker.closed, true)
      t.mock.timers.reset()
    }
    const starting = new Promise<FixtureWorker>(resolve => { workerStarted = resolve })
    delay = 5_000
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    const client = new api.QoderSdkClient({ region, options: { pathToQoderCLIExecutable: bin, cwd: '/fixture' }, initializeTimeoutMs: 1500.5 })
    const rejected = assert.rejects(client.ready, /Qoder SDK initialize 超时/)
    const worker = await starting
    assert.equal(worker.launch.workerData.initializeTimeoutMs, 1501)
    t.mock.timers.tick(1500)
    assert.equal(worker.closed, false)
    t.mock.timers.tick(1)
    await rejected
    assert.equal(worker.closed, true)
  })
}
