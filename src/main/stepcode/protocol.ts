/**
 * Step Code RPC transport (`step --mode rpc`).
 *
 * The wire format is strict JSONL: one JSON object per line, records separated by
 * `\n` only. Node's `readline` is deliberately NOT used — it also splits on
 * U+2028/U+2029, which are legal inside JSON strings and appear in real agent
 * output (and in this codebase's own Chinese copy), so using it would corrupt
 * records rather than read them.
 *
 * Commands go to stdin as `{ id?, type, ... }`; responses come back as
 * `{ id, type: 'response', command, success, data? | error? }` and everything
 * else on stdout is a streamed session event or an `extension_ui_request`.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'

export interface StepRpcUiRequest {
  type: 'extension_ui_request'
  id: string
  method: 'select' | 'confirm' | 'input' | 'editor' | 'notify' | 'setStatus' | 'setWidget' | 'setTitle' | 'set_editor_text'
  title?: string
  message?: string
  options?: string[]
  placeholder?: string
  prefill?: string
  notifyType?: 'info' | 'warning' | 'error'
  statusKey?: string
  statusText?: string
  widgetKey?: string
  widgetLines?: string[]
  widgetPlacement?: 'aboveEditor' | 'belowEditor'
  text?: string
  timeout?: number
}

export interface StepRpcResponse {
  id?: string
  type: 'response'
  command: string
  success: boolean
  data?: any
  error?: string
}

/**
 * LF-only JSONL decoder.
 *
 * A `\r` immediately before the `\n` is stripped so CRLF hosts still work; every
 * other character is preserved. Incomplete trailing bytes are held until the
 * next chunk (or `flush`), which is what keeps multi-byte UTF-8 sequences intact.
 */
export class StepJsonlDecoder {
  private readonly decoder = new StringDecoder('utf8')
  private buffer = ''

  push(chunk: Buffer | string): string[] {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    const lines: string[] = []
    for (;;) {
      const index = this.buffer.indexOf('\n')
      if (index === -1) break
      const line = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 1)
      const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line
      if (trimmed.length) lines.push(trimmed)
    }
    return lines
  }

  /** Emit whatever is left when the stream ends without a trailing newline. */
  flush(): string[] {
    const rest = this.buffer + this.decoder.end()
    this.buffer = ''
    const trimmed = rest.endsWith('\r') ? rest.slice(0, -1) : rest
    return trimmed.length ? [trimmed] : []
  }
}

/** Serialize one record. Framing is LF-only, by contract. */
export function serializeStepRpcCommand(command: Record<string, unknown>): string {
  return `${JSON.stringify(command)}\n`
}

export interface StepRpcClientOptions {
  bin: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  /** Called for every non-response, non-UI record. */
  onEvent?: (event: Record<string, any>) => void
  /** Called for every `extension_ui_request`; the host decides whether to answer. */
  onUiRequest?: (request: StepRpcUiRequest) => void
  onStderr?: (chunk: string) => void
  onExit?: (code: number | null, signal: NodeJS.Signals | null) => void
  requestTimeoutMs?: number
}

interface PendingRequest {
  resolve: (response: StepRpcResponse) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
  command: string
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000

/** True when a failure means the command never reached the agent. */
export class StepRpcError extends Error {
  readonly command: string
  constructor(command: string, message: string) {
    super(message)
    this.name = 'StepRpcError'
    this.command = command
  }
}

/**
 * A single long-lived `step --mode rpc` child process.
 *
 * Requests are correlated by `id`; responses without an id (protocol errors) are
 * surfaced to `onEvent` so the runner can report them instead of dropping them.
 */
export class StepRpcClient extends EventEmitter {
  private child?: ChildProcessWithoutNullStreams
  private readonly pending = new Map<string, PendingRequest>()
  private readonly decoder = new StepJsonlDecoder()
  private stderr = ''
  private closed = false
  /** A spawn that never produced a process; `close()` must not wait on it. */
  private spawnFailed = false
  private closeFlight?: Promise<void>
  private sequence = 0
  private readonly requestTimeoutMs: number

  constructor(private readonly options: StepRpcClientOptions) {
    super()
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  }

  get isAlive(): boolean {
    return !!this.child && this.child.exitCode === null && this.child.signalCode === null && !this.closed
  }

  get stderrTail(): string {
    return this.stderr
  }

  start(): void {
    if (this.child) return
    const child = spawn(this.options.bin, this.options.args, {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string | Buffer) => this.consume(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string | Buffer) => {
      // Keep a bounded tail for diagnostics; never echo credentials because the
      // agent never receives one on its command line.
      this.stderr = (this.stderr + String(chunk)).slice(-8192)
      this.options.onStderr?.(String(chunk))
    })
    // A dead child makes `stdin.write` raise EPIPE asynchronously. Without a
    // listener that becomes an unhandled 'error' event and takes the whole main
    // process down, so it must be absorbed here — `close`/`error` report it.
    child.stdin.on('error', () => { /* surfaced through the child error/close path */ })
    child.once('error', error => {
      // A spawn failure (ENOENT/EACCES) never produces 'close'; mark the child
      // dead so `isAlive` is false and `close()` returns immediately instead of
      // waiting out the graceful timeout.
      this.spawnFailed = true
      this.child = undefined
      this.fail(new StepRpcError('spawn', `Step Code 进程无法启动：${error.message}`))
      this.options.onExit?.(null, null)
      this.emit('exit', null, null)
    })
    child.once('close', (code, signal) => {
      for (const line of this.decoder.flush()) this.dispatch(line)
      this.fail(new StepRpcError('exit', this.exitMessage(code, signal)))
      this.options.onExit?.(code, signal)
      this.emit('exit', code, signal)
    })
  }

  private exitMessage(code: number | null, signal: NodeJS.Signals | null): string {
    const tail = this.stderr.trim().split('\n').filter(Boolean).slice(-3).join('\n')
    const status = signal ? `信号 ${signal}` : `退出码 ${code ?? 'unknown'}`
    return `Step Code 进程已退出（${status}）${tail ? `：${tail}` : ''}`
  }

  private consume(chunk: string | Buffer): void {
    for (const line of this.decoder.push(chunk)) this.dispatch(line)
  }

  private dispatch(line: string): void {
    let message: Record<string, any>
    try { message = JSON.parse(line) } catch { return }
    if (!message || typeof message !== 'object') return
    if (message.type === 'response') {
      const id = typeof message.id === 'string' ? message.id : undefined
      const pending = id ? this.pending.get(id) : undefined
      if (pending && id) {
        this.pending.delete(id)
        clearTimeout(pending.timer)
        pending.resolve(message as StepRpcResponse)
        return
      }
      // A response nobody awaits still carries information (e.g. a parse error).
      this.options.onEvent?.(message)
      return
    }
    if (message.type === 'extension_ui_request') {
      this.options.onUiRequest?.(message as StepRpcUiRequest)
      return
    }
    this.options.onEvent?.(message)
  }

  /** Send a command and await its response data. */
  async request<T = any>(command: Record<string, any>, timeoutMs = this.requestTimeoutMs): Promise<T> {
    if (!this.isAlive) throw new StepRpcError(String(command.type ?? 'unknown'), 'Step Code 进程不可用')
    const id = `ua-${process.pid}-${++this.sequence}`
    const payload = serializeStepRpcCommand({ ...command, id })
    const response = await new Promise<StepRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new StepRpcError(String(command.type ?? 'unknown'), `Step Code 未在 ${Math.round(timeoutMs / 1000)} 秒内响应 ${command.type}`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer, command: String(command.type ?? 'unknown') })
      try { this.child!.stdin.write(payload) }
      catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new StepRpcError(String(command.type ?? 'unknown'), `Step Code 命令发送失败：${error instanceof Error ? error.message : String(error)}`))
      }
    })
    if (response.success === false) throw new StepRpcError(response.command || String(command.type ?? 'unknown'), response.error || 'Step Code 命令失败')
    return response.data as T
  }

  /** Fire-and-forget write (UI answers, queue control) without awaiting a response. */
  send(command: Record<string, any>): void {
    if (!this.isAlive) return
    try { this.child!.stdin.write(serializeStepRpcCommand(command)) } catch { /* the exit path reports it */ }
  }

  private fail(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      this.pending.delete(id)
      pending.reject(error)
    }
  }

  /**
   * Close in the order the protocol expects: stdin EOF lets the agent dispose its
   * session, then SIGTERM, then SIGKILL. Resolves once the child is gone.
   */
  close(timeoutMs = 5_000): Promise<void> {
    if (this.closeFlight) return this.closeFlight
    this.closed = true
    const child = this.child
    // A spawn that never produced a process has nothing to wait for; the
    // graceful/SIGTERM/SIGKILL ladder would otherwise burn its full timeout.
    if (!child || this.spawnFailed) { this.child = undefined; return Promise.resolve() }
    this.closeFlight = (async () => {
      this.fail(new StepRpcError('close', 'Step Code 连接已关闭'))
      const exited = new Promise<void>(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) { resolve(); return }
        child.once('close', () => resolve())
      })
      try { child.stdin.end() } catch { /* already gone */ }
      const graceful = await Promise.race([exited.then(() => true), delay(timeoutMs).then(() => false)])
      if (!graceful) {
        try { child.kill('SIGTERM') } catch { /* already gone */ }
        const terminated = await Promise.race([exited.then(() => true), delay(1_500).then(() => false)])
        if (!terminated) {
          try { child.kill('SIGKILL') } catch { /* already gone */ }
          await Promise.race([exited, delay(1_500)])
        }
      }
      this.child = undefined
    })()
    return this.closeFlight
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    // Closing must never keep the app alive on its own.
    timer.unref?.()
  })
}
