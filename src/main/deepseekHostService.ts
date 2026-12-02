import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, readlink, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DeepSeekHostClient, DeepSeekHostError } from './deepseekHostClient.ts'
import {
  awaitACPStartup, forgetACPProcesses, inspectACPProcess, inspectACPProcessGroup,
  rememberACPProcesses, sameProcessIdentity, signalACPProcess, stopACPProcessGroup, type ProcessIdentity
} from './acp/acpProcessLifecycle.ts'

export interface DeepSeekHostOptions {
  bin: string
  home: string
  cwd: string
  timeoutMs?: number
  nodeBin?: string
  patchFile?: string
  /** Explicit model settings only; no credentials are inherited from the App. */
  modelEnvironment?: Pick<NodeJS.ProcessEnv, 'DEEPSEEK_API_KEY' | 'DEEPSEEK_BASE_URL'>
}

/** One spawn generation. Identity, group and closing state never leak into a later start(). */
interface HostProcess {
  child: ChildProcess
  exit: Promise<void>
  identity?: ProcessIdentity
  processes: ProcessIdentity[]
  groupExtinct: boolean
  /** The kernel identity was read and rejected: never signal a guessed process group. */
  groupUnverified?: boolean
  closing?: Promise<void>
}

type LegacyProcess = { identity: ProcessIdentity; command: string }

/** One atomic snapshot: identity and command come from the same `ps` row, so a reused PID cannot slip in. */
function listProcesses(): Promise<LegacyProcess[]> {
  return new Promise((resolve, reject) => {
    execFile('/bin/ps', ['-axo', 'pid=,ppid=,uid=,pgid=,lstart=,command='], {
      encoding: 'utf8', env: { LC_ALL: 'C' }, maxBuffer: 16 * 1024 * 1024, timeout: 2_000
    }, (error, stdout) => {
      if (error) { reject(new Error('无法枚举本地进程', { cause: error })); return }
      const processes: LegacyProcess[] = []
      for (const line of stdout.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(line)
        if (!match) continue
        const [pid, ppid, uid, pgid] = match.slice(1, 5).map(Number)
        if (![pid, ppid, uid, pgid].every(Number.isSafeInteger) || pid <= 0 || ppid < 0 || uid < 0 || pgid <= 0) continue
        processes.push({
          identity: { pid, ppid, uid, pgid, startTime: `${match[5]} ${match[6]} ${match[7]} ${match[8]} ${match[9]}` },
          command: match[10]
        })
      }
      resolve(processes)
    })
  })
}

/** Reads the kernel working directory; an unreadable cwd must never authorise a signal. */
function readProcessCwd(pid: number): Promise<string | undefined> {
  if (process.platform === 'darwin') {
    return new Promise(resolve => {
      execFile('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
        encoding: 'utf8', env: { LC_ALL: 'C' }, maxBuffer: 64 * 1024, timeout: 2_000
      }, (error, stdout) => {
        if (error) { resolve(undefined); return }
        const line = stdout.split('\n').find(value => value.startsWith('n'))
        resolve(line ? line.slice(1) : undefined)
      })
    })
  }
  return readlink(`/proc/${pid}/cwd`).then(value => value, () => undefined)
}

async function isLive(identity: ProcessIdentity, uid: number | undefined): Promise<boolean> {
  const inspected = await inspectACPProcess(identity.pid)
  return inspected.ok && !!inspected.process && inspected.process.uid === uid && sameProcessIdentity(identity, inspected.process)
}

async function waitUntilGone(identity: ProcessIdentity, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  do {
    const inspected = await inspectACPProcess(identity.pid)
    if (inspected.ok && (!inspected.process || !sameProcessIdentity(identity, inspected.process))) return true
    await delay(50)
  } while (Date.now() < deadline)
  return false
}

/** Signals only an identity that was re-verified immediately before the signal. */
async function signalLegacy(identity: ProcessIdentity, signal: NodeJS.Signals): Promise<boolean> {
  return signalACPProcess(identity, await inspectACPProcess(identity.pid), signal)
}

/** A process we still observe but cannot signal must block the replacement instead of leaking it. */
async function signalLegacyOrFail(identity: ProcessIdentity, uid: number | undefined, signal: NodeJS.Signals): Promise<void> {
  if (await signalLegacy(identity, signal)) return
  if (await isLive(identity, uid)) throw new DeepSeekHostError('shutdown-incomplete')
}

async function terminateLegacyOrphan(identity: ProcessIdentity, uid: number | undefined, children: ProcessIdentity[]): Promise<void> {
  // Never signal the inherited group: it also contains the crashed App's other processes.
  if (await isLive(identity, uid)) {
    await signalLegacyOrFail(identity, uid, 'SIGTERM')
    if (!await waitUntilGone(identity, 3_000)) {
      await signalLegacyOrFail(identity, uid, 'SIGKILL')
      if (!await waitUntilGone(identity, 2_000)) throw new DeepSeekHostError('shutdown-incomplete')
    }
  }
  for (const child of children) {
    const current = await inspectACPProcess(child.pid)
    if (!current.ok || !current.process || current.process.uid !== uid || !sameProcessIdentity(child, current.process)) continue
    // Orphaned MCP servers are reparented to init once their Host is gone.
    if (current.process.ppid !== 1 && current.process.ppid !== identity.pid) continue
    await signalLegacyOrFail(child, uid, 'SIGTERM')
    if (!await waitUntilGone(child, 3_000)) {
      await signalLegacyOrFail(child, uid, 'SIGKILL')
      if (!await waitUntilGone(child, 2_000)) throw new DeepSeekHostError('shutdown-incomplete')
    }
  }
}

/** Reclaims `dsh web` processes left by a version that never wrote an acp-processes record. */
async function reclaimLegacyOrphans(patchFile: string, cwd: string): Promise<void> {
  const uid = process.getuid?.()
  // The launcher always appends these exact arguments, so a strict suffix is the whole signature.
  const suffix = ` web --patch ${patchFile} --no-open --host 127.0.0.1 --port 0`
  const expectedCwd = await realpath(cwd).catch(() => cwd)
  let processes: LegacyProcess[]
  try { processes = await listProcesses() } catch { return }
  for (const entry of processes) {
    const { identity, command } = entry
    // A live UniAgent instance keeps its Host as a direct child, so only reparented hosts are orphans.
    if (identity.ppid !== 1 || identity.uid !== uid || identity.pid === process.pid) continue
    const trimmed = command.trimEnd()
    if (!trimmed.endsWith(suffix)) continue
    const head = trimmed.slice(0, trimmed.length - suffix.length)
    // `node -e <code>` can reproduce the suffix text without being our Host.
    if (/(?:^|\s)(?:-e|--eval|-p|--print)(?:\s|$)/.test(head)) continue
    // A different working directory is a different instance: never signal it.
    if (await readProcessCwd(identity.pid) !== expectedCwd) continue
    const children = processes
      .filter(item => item.identity.ppid === identity.pid && item.identity.uid === uid)
      .map(item => item.identity)
    await terminateLegacyOrphan(identity, uid, children)
  }
}

/** Keyless installation gate. Uses a synthetic home and never opens user history. */
export async function probeDeepSeekHost(bin: string, nodeBin?: string): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'uniagent-host-probe-'))
  const host = new DeepSeekHostService({ bin, home: join(directory, 'home'), cwd: directory, nodeBin })
  try {
    const client = await host.start()
    const catalog = await client.call<{ groups: unknown[] }>('session/modelCatalog')
    if (!Array.isArray(catalog?.groups)) throw new DeepSeekHostError('invalid-model-catalog')
    const account = await client.call<{ status: string }>('account/getState')
    if (account?.status !== 'signed-out') throw new DeepSeekHostError('invalid-account-baseline')
    const stream = client.stream<{ type: string }>('session/control', {}, AbortSignal.timeout(10_000))
    try {
      if ((await stream.next()).value?.type !== 'baseline') throw new DeepSeekHostError('invalid-control-baseline')
    } finally { await stream.return(undefined) }
  } finally {
    await host.stop()
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

/** Only owns its spawned process handle. It never discovers or adopts external PIDs. */
export class DeepSeekHostService {
  #options: DeepSeekHostOptions
  #proc?: HostProcess
  #client?: DeepSeekHostClient
  #starting?: Promise<DeepSeekHostClient>
  #stopping?: Promise<void>
  #generation = 0

  constructor(options: DeepSeekHostOptions) {
    if (![options.bin, options.home, options.cwd, ...(options.nodeBin ? [options.nodeBin] : []), ...(options.patchFile ? [options.patchFile] : [])].every(isAbsolute)) throw new DeepSeekHostError('invalid-host-path')
    this.#options = { ...options, modelEnvironment: options.modelEnvironment ? {
      DEEPSEEK_API_KEY: options.modelEnvironment.DEEPSEEK_API_KEY,
      DEEPSEEK_BASE_URL: options.modelEnvironment.DEEPSEEK_BASE_URL
    } : undefined }
  }

  start(): Promise<DeepSeekHostClient> {
    if (this.#stopping) return this.#stopping.then(() => this.start())
    if (this.#client) return Promise.resolve(this.#client)
    if (this.#starting) return this.#starting
    const generation = ++this.#generation
    const flight = this.launch(generation).finally(() => { if (this.#starting === flight) this.#starting = undefined })
    this.#starting = flight
    return flight
  }

  stop(): Promise<void> {
    if (this.#stopping) return this.#stopping
    ++this.#generation
    this.#client?.close(); this.#client = undefined
    const flight = (async () => {
      // Terminating the current generation first makes a stuck launch reject immediately.
      await this.releaseProcess()
      await this.#starting?.catch(() => undefined)
      // A launch still inspecting its child can publish a process after the first pass.
      await this.releaseProcess()
    })().finally(() => { if (this.#stopping === flight) this.#stopping = undefined })
    this.#stopping = flight
    return flight
  }

  /** Records MCP servers forked after startup, so a crash can still reclaim them. */
  async refreshTrackedProcesses(): Promise<void> {
    const proc = this.#proc
    if (!proc || proc.closing || !proc.identity || proc.groupExtinct) return
    await this.captureProcesses(proc).catch(() => undefined)
  }

  private async releaseProcess(): Promise<void> {
    const proc = this.#proc
    if (!proc) return
    await this.terminate(proc)
    if (this.#proc === proc) this.#proc = undefined
  }

  private async launch(generation: number): Promise<DeepSeekHostClient> {
    const { bin, home, cwd } = this.#options
    const timeoutMs = this.#options.timeoutMs ?? 30_000
    await Promise.all([mkdir(home, { recursive: true, mode: 0o700 }), mkdir(cwd, { recursive: true, mode: 0o700 })])
    if (generation !== this.#generation) throw new DeepSeekHostError('start-cancelled')
    // A failed shutdown keeps a live process: never run a second Host against the same home.
    if (this.#proc) {
      const stale = this.#proc
      await this.terminate(stale)
      if (this.#proc === stale) this.#proc = undefined
      if (generation !== this.#generation) throw new DeepSeekHostError('start-cancelled')
    }
    if (process.platform !== 'win32') {
      // Reclaim the previous crash's process groups before this owner records a new one.
      await awaitACPStartup('deepseek')
      if (generation !== this.#generation) throw new DeepSeekHostError('start-cancelled')
      // Versions without process records left `dsh web` orphans that still hold session.lock.
      if (this.#options.patchFile) {
        // A legacy orphan we cannot close keeps session.lock, so the replacement must not start.
        await reclaimLegacyOrphans(this.#options.patchFile, cwd)
        if (generation !== this.#generation) throw new DeepSeekHostError('start-cancelled')
      }
    }
    const env: NodeJS.ProcessEnv = Object.fromEntries(
      ['PATH', 'SystemRoot', 'LANG', 'LC_ALL', 'TZ', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']
        .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])
    )
    // A private process HOME also prevents default shared Skills/env discovery in the user's home.
    Object.assign(env, { HOME: home, USERPROFILE: home, DSH_HOME: home, DSH_TELEMETRY_MODE: 'DISABLED',
      XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'),
      ...this.#options.modelEnvironment })
    if (this.#options.nodeBin) env.PATH = this.#options.nodeBin + delimiter + (env.PATH || '')
    // The watchdog reads the owner from this private env only; it is never written to patch.json.
    if (process.platform !== 'win32') env.UNIAGENT_HOST_OWNER_PID = String(process.pid)
    const child = spawn(bin, ['web', ...(this.#options.patchFile ? ['--patch', this.#options.patchFile] : []), '--no-open', '--host', '127.0.0.1', '--port', '0'], {
      cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32'
    })
    const proc: HostProcess = {
      child, processes: [], groupExtinct: false,
      exit: new Promise<void>(resolve => { child.once('exit', () => resolve()); child.once('error', () => resolve()) })
    }
    this.#proc = proc
    let client: DeepSeekHostClient | undefined
    const url = new Promise<string>((resolve, reject) => {
      let pending = ''
      const timer = setTimeout(() => finish(new DeepSeekHostError('startup-timeout')), timeoutMs)
      const exit = () => finish(new DeepSeekHostError('startup-exited'))
      const finish = (error?: Error, value?: string) => {
        clearTimeout(timer)
        child.stdout?.off('data', read)
        child.off('exit', exit); child.off('error', exit)
        pending = ''
        if (error) reject(error); else resolve(value!)
      }
      const read = (chunk: Buffer) => {
        pending = (pending + chunk.toString()).slice(-16_384)
        const match = pending.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]+)\s/)
        if (match) finish(undefined, match[1])
      }
      child.stdout?.on('data', read)
      child.once('exit', exit); child.once('error', exit)
      // Consume without forwarding secret-bearing boot output to logs or the renderer.
      child.stderr?.on('data', () => undefined)
    })
    // Identity verification below can win the race with an immediate exit; that rejection is expected.
    void url.catch(() => undefined)
    child.once('exit', () => {
      client?.close()
      if (this.#proc === proc) this.#client = undefined
      if (proc.identity && !proc.closing) {
        // An unexpected exit still owns its group. Keep the generation until that group is
        // confirmed clean, so a later start() cannot bypass the surviving MCP children.
        void this.terminate(proc).then(
          () => { if (this.#proc === proc) this.#proc = undefined },
          () => undefined
        )
        return
      }
      if (!proc.closing && this.#proc === proc) this.#proc = undefined
    })
    try {
      if (process.platform !== 'win32' && child.pid) {
        const inspected = await inspectACPProcess(child.pid)
        if (inspected.ok && inspected.process) {
          const identity = inspected.process
          if (identity.ppid !== process.pid || identity.uid !== process.getuid?.() || identity.pgid !== child.pid) {
            proc.groupUnverified = true
            throw new DeepSeekHostError('host-process-identity-mismatch')
          }
          proc.identity = identity
          await this.captureProcesses(proc)
        } else if (!inspected.ok && child.exitCode === null && child.signalCode === null) {
          // An unverified live child must never be signalled by a guessed process group.
          proc.groupUnverified = true
          throw new DeepSeekHostError('host-process-identity-mismatch')
        }
        // A child that already exited is reported by the startup promise as startup-exited.
      }
      const origin = await url
      client = await DeepSeekHostClient.connect(origin, timeoutMs)
      const baseline = await client.call<{ items: unknown[] }>('session/list', { _request: {} })
      if (!baseline || !Array.isArray(baseline.items)) throw new DeepSeekHostError('invalid-session-baseline')
      // MCP servers forked during startup are captured once the baseline is confirmed.
      await this.captureProcesses(proc)
      // No await may separate this check from publishing #client: stop() closes the client here.
      if (generation !== this.#generation || this.#proc !== proc || proc.closing ||
        child.exitCode !== null || child.signalCode !== null) throw new DeepSeekHostError('start-cancelled')
      this.#client = client
      return client
    } catch (error) {
      client?.close()
      const cleaned = await this.terminate(proc).then(() => true, () => false)
      if (cleaned && this.#proc === proc) this.#proc = undefined
      throw error
    }
  }

  /** Records every same-user member of this private group so a crash can reclaim them later. */
  private async captureProcesses(proc: HostProcess): Promise<void> {
    if (proc.closing || !proc.identity || proc.groupExtinct) return
    await this.refreshProcesses(proc)
    if (proc.identity && !proc.groupExtinct) rememberACPProcesses(proc.identity, proc.processes, 'deepseek')
  }

  private async refreshProcesses(proc: HostProcess): Promise<void> {
    const identity = proc.identity
    if (!identity || proc.groupExtinct) return
    const group = await inspectACPProcessGroup(identity.pgid)
    const root = group.find(entry => entry.pid === identity.pid)
    if (root && !sameProcessIdentity(root, identity)) throw new DeepSeekHostError('host-process-identity-mismatch')
    if (!group.length) { proc.groupExtinct = true; return }
    if (!root && !group.some(entry => proc.processes.some(known => sameProcessIdentity(entry, known)))) throw new DeepSeekHostError('host-process-identity-mismatch')
    const known = new Map(proc.processes.map(entry => [entry.pid, entry]))
    for (const entry of group) if (entry.uid === identity.uid && entry.pid !== process.pid) known.set(entry.pid, entry)
    proc.processes = [...known.values()]
  }

  /** Idempotent while closing; a failed close clears the state so a later stop()/start() retries. */
  private terminate(proc?: HostProcess): Promise<void> {
    if (!proc) return Promise.resolve()
    if (!proc.closing) {
      const closing = this.closeProcess(proc).finally(() => { if (proc.closing === closing) proc.closing = undefined })
      proc.closing = closing
    }
    return proc.closing
  }

  private async closeProcess(proc: HostProcess): Promise<void> {
    const { child } = proc
    if (process.platform === 'win32') {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 3_000)
        child.once('exit', () => { clearTimeout(timer); resolve() })
        child.kill('SIGTERM')
      })
      return
    }
    const identity = proc.identity
    if (identity) {
      // Children forked just before shutdown are added while the group identity still proves ownership.
      await this.refreshProcesses(proc).catch(() => undefined)
      try {
        await stopACPProcessGroup(identity, proc.processes)
      } catch (error) {
        // Keep the verified record so the next startup retries this same private group.
        await Promise.race([proc.exit, delay(3_000)])
        throw Object.assign(new DeepSeekHostError('shutdown-incomplete'), { cause: error })
      }
      await proc.exit
      forgetACPProcesses(identity)
      return
    }
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    // Only a launch cancelled before its identity check may signal the group it just created; a
    // rejected identity falls back to the owned handle so no unrelated group is ever signalled.
    const signalGroup = (signal: NodeJS.Signals): void => {
      if (!proc.groupUnverified) {
        try { process.kill(-child.pid!, signal); return } catch { /* fall back to the owned handle */ }
      }
      try { child.kill(signal) } catch { /* already gone */ }
    }
    signalGroup('SIGTERM')
    if (!await Promise.race([proc.exit.then(() => true), delay(3_000).then(() => false)])) {
      signalGroup('SIGKILL')
      await proc.exit
    }
  }
}
