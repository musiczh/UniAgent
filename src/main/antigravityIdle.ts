import { execFile } from 'node:child_process'
import { request } from 'node:http'
import { promisify } from 'node:util'
import type { ACPConnection } from './acp/acpConnection.ts'
import { sameProcessIdentity, type ProcessIdentity } from './acp/acpProcessLifecycle.ts'

const exec = promisify(execFile)
const SERVICE_PATH = '/exa.language_server_pb.LanguageServerService/'
type Endpoint = { process: ProcessIdentity; port: number }
type IdleResult = 'idle' | 'waiting' | 'unavailable'

async function servicePorts(connection: ACPConnection): Promise<Endpoint[]> {
  const processes = await connection.serviceProcesses()
  if (!processes.length || processes.length > 32) return []
  // An ACP worker runs the same executable as its parent. Do not send a session
  // id to arbitrary tool/MCP HTTP servers which happen to be descendants.
  const { stdout } = await exec('/bin/ps', ['-p', processes.map(value => value.pid).join(','), '-o', 'pid=,comm='],
    {encoding:'utf8',timeout:1500,maxBuffer:64 * 1024,env:{LC_ALL:'C'}})
  const commands = new Map(stdout.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line)
    return match ? [[Number(match[1]),match[2]] as const] : []
  }))
  const rootCommand = commands.get(processes[0].pid)
  if (!rootCommand) return []
  const candidates = processes.filter(value => commands.get(value.pid) === rootCommand)
  let sockets: string
  try {
    sockets = (await exec(process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof',
      ['-nP','-a','-p',candidates.map(value => value.pid).join(','),'-iTCP','-sTCP:LISTEN','-Fpn'],
      {encoding:'utf8',timeout:1500,maxBuffer:64 * 1024})).stdout
  } catch { return [] }
  let owner: ProcessIdentity | undefined
  const endpoints: Endpoint[] = []
  for (const line of sockets.split('\n')) {
    if (/^p\d+$/.test(line)) owner = candidates.find(value => value.pid === Number(line.slice(1)))
    const match = /^n127\.0\.0\.1:(\d+)$/.exec(line)
    if (owner && match && Number(match[1]) <= 65535 && Number(match[1]) > 0) endpoints.push({process:owner,port:Number(match[1])})
  }
  return endpoints.length <= 8 ? endpoints : []
}

function queryNative(endpoint: Endpoint, method: string, input: object, signal: AbortSignal, timeoutMs: number, maxBytes: number): Promise<unknown> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(undefined); return }
    const body = JSON.stringify(input)
    const req = request({
      hostname:'127.0.0.1',port:endpoint.port,path:SERVICE_PATH + method,method:'POST',
      headers:{'content-type':'application/json','connect-protocol-version':'1','content-length':Buffer.byteLength(body)},
      signal:AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]),
      agent:false
    }, res => {
      if (res.statusCode !== 200) { res.destroy(); resolve(undefined); return }
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > maxBytes) { res.destroy(); resolve(undefined) }
        else chunks.push(chunk)
      })
      res.on('error', () => resolve(undefined))
      res.on('aborted', () => resolve(undefined))
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
        catch { resolve(undefined) }
      })
    })
    req.on('error', () => resolve(undefined))
    req.end(body)
  })
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

async function queryIdle(endpoint: Endpoint, sessionId: string, seconds: number, signal: AbortSignal): Promise<IdleResult> {
  const result = await queryNative(endpoint, 'WaitForConversationFullyIdle', {
    conversationId: sessionId, inactivityTimeoutSeconds: seconds, stabilizationDurationSeconds: 1, returnOnExecutorError: true
  }, signal, (seconds + 5) * 1000, 4096)
  // Proto JSON omits the default false field: {} is the verified idle response.
  if (!record(result) || Object.keys(result).some(key => key !== 'timedOut') ||
    result.timedOut !== undefined && typeof result.timedOut !== 'boolean') return 'unavailable'
  return result.timedOut === true ? 'waiting' : 'idle'
}

const QUOTA_ERROR_REASONS = new Set(['QUOTA_EXHAUSTED', 'INSUFFICIENT_G1_CREDITS_BALANCE'])

function isQuotaErrorDetail(detail: unknown): boolean {
  if (typeof detail !== 'string') return false
  try {
    const value: unknown = JSON.parse(detail)
    return record(value) && value['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo' &&
      typeof value.reason === 'string' && QUOTA_ERROR_REASONS.has(value.reason)
  } catch { return false }
}

/** Read-only native RPC, verified on agy 1.5.12; this is not an ACP capability. */
export class AntigravityIdleClient {
  private constructor(private connection: ACPConnection, private sessionId: string, private endpoint: Endpoint) {}

  static async connect(connection: ACPConnection, sessionId: string, signal: AbortSignal): Promise<AntigravityIdleClient | undefined> {
    try {
      for (const endpoint of await servicePorts(connection)) {
        if (signal.aborted) return
        const result = await queryIdle(endpoint,sessionId,1,signal)
        if (result !== 'unavailable') return new AntigravityIdleClient(connection,sessionId,endpoint)
      }
    } catch { /* Unknown ownership or unavailable process inspection: keep ACP fallback. */ }
  }

  private async ownsEndpoint(): Promise<boolean> {
    return (await servicePorts(this.connection)).some(value =>
      value.port === this.endpoint.port && sameProcessIdentity(value.process, this.endpoint.process))
  }

  async hasQuotaFailure(promptStartedAt: number, signal: AbortSignal): Promise<boolean> {
    try {
      if (signal.aborted || !await this.ownsEndpoint()) return false
      const metadata = await queryNative(this.endpoint, 'GetConversationMetadata', { conversationId: this.sessionId },
        signal, 2000, 64 * 1024)
      const numSteps = record(metadata) ? metadata.numSteps : undefined
      if (typeof numSteps !== 'number' || !Number.isSafeInteger(numSteps) || numSteps < 1 || numSteps > 0xffffffff) return false
      // Read only the tail. An older matching error may be from a previous prompt.
      const result = await queryNative(this.endpoint, 'GetCascadeTrajectorySteps', {
        cascadeId: this.sessionId, stepOffset: numSteps - 1, disableRehydration: true
      }, signal, 2000, 64 * 1024)
      if (!record(result) || !Array.isArray(result.steps) || result.steps.length !== 1) return false
      const [step] = result.steps
      if (step?.type !== 'CORTEX_STEP_TYPE_ERROR_MESSAGE' || step.status !== 'CORTEX_STEP_STATUS_DONE') return false
      const createdAt = step.metadata?.createdAt
      if (typeof createdAt !== 'string' || !(Date.parse(createdAt) >= promptStartedAt)) return false
      const error = step.errorMessage?.error
      return error?.errorCode === 429 && Array.isArray(error.rpcErrorDetails) && error.rpcErrorDetails.some(isQuotaErrorDetail) &&
        !signal.aborted && await this.ownsEndpoint() && !signal.aborted
    } catch { return false }
  }

  async wait(signal: AbortSignal): Promise<IdleResult> {
    try {
      // Recheck both immutable process identity and socket ownership. Never use
      // a cached port after worker exit, PID reuse, or a connection replacement.
      if (signal.aborted || !await this.ownsEndpoint()) return 'unavailable'
      const result = await queryIdle(this.endpoint,this.sessionId,30,signal)
      // A worker can exit while the parent ACP process remains alive.
      if (signal.aborted || result === 'unavailable' || !await this.ownsEndpoint()) return 'unavailable'
      return result
    } catch { return 'unavailable' }
  }
}
