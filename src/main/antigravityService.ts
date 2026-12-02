import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, open, readdir, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { ACPConnection, ACPRemoteError, ACPTimeoutError } from './acp/acpConnection.ts'
import { acpOption, acpSelectValues, projectACPContract } from './acp/acpProvider.ts'
import { findAgentExecutable } from './agentSetupProcess.ts'
import { nativeCredentialEnv } from './agentSetupCredentials.ts'
import { discoverAntigravityHistoryRoots } from './antigravityHistory.ts'
import { redactSecretText } from './secretTextRedaction.ts'
import { ANTIGRAVITY_BIN, ANTIGRAVITY_SESSION_START_TIMEOUT_MS } from '../shared/antigravity.ts'
import type { AgentCommandMeta, AgentDef, SessionAgentContract } from '../shared/types.ts'

const execFileP = promisify(execFile)
const MAX_PROBE_LOG_BYTES = 64 * 1024
const MAX_DIAGNOSTIC_EVIDENCE = 3

export interface AntigravityProbeDiagnostic {
  tag: string
  hint: string
  evidence: string[]
}

type AntigravityProbeError = Error & { probeDiagnostic?: AntigravityProbeDiagnostic }

function redactProbeText(value: string, probeRoot?: string): string {
  let result = probeRoot ? value.replaceAll(probeRoot, '<probe-dir>') : value
  result = redactSecretText(result)
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]')
    .replace(/([?&](?:key|token|access_token|id_token|refresh_token|code|secret|auth|sig|signature)=)[^&#\s"']+/gi, '$1[redacted]')
  return result.replace(/\s+/g, ' ').trim()
}

function unwrapProbeLogMessage(raw: string): string {
  let text = raw.replace(/^[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+[^\]]+\]\s*/, '').trim()
  const aicode = text.match(/^AICode request for [^\s]+ failed \((.+)\);\s*falling back\b/i)
  if (aicode) text = aicode[1].trim()
  let prev = ''
  while (text !== prev) {
    prev = text
    text = text
      .replace(/^Cache\([^)]*\):\s*Singleflight refresh failed:\s*/i, '')
      .replace(/^Failed to refresh cache in background:\s*/i, '')
      .replace(/^Failed to read telemetry setting from server,\s*defaulting to disabled:\s*/i, '')
      .replace(/^Not reloading plugin MCP servers:\s*cannot get the signed-in user:\s*/i, '')
      .replace(/^failed to (?:get load code assist response|get model config|make AI Code FetchConfig request|refresh G1 credits):\s*/i, '')
      .replace(/^Failed to poll [^:]+:\s*/i, '')
      .replace(/^error getting token source:\s*/i, '')
      .trim()
  }
  return text
}

function isProbeNoiseMessage(message: string, authSucceeded: boolean): boolean {
  if (!message) return true
  if (authSucceeded && /You are not logged into Antigravity/i.test(message)) return true
  return /failed to get cs path:|Failed to read conversations directory|admin controls not applicable|failed to generate summary for .* while reconciling|\[RemoteControl\]|Continuous pprof|Migration \[/i.test(message)
}

export function summarizeAntigravityProbeLogs(
  files: Array<{ name: string; content: string }>,
  probeRoot?: string
): AntigravityProbeDiagnostic | undefined {
  const workerFiles = files.filter(file => /^acp-worker-/i.test(file.name))
  const frontFiles = files.filter(file => /^acp-front-/i.test(file.name))
  const ordered = [...workerFiles, ...frontFiles, ...files.filter(file => !/^acp-(?:worker|front)-/i.test(file.name))]
  const workerText = workerFiles.map(file => file.content).join('\n')
  const frontText = frontFiles.map(file => file.content).join('\n')
  const authSucceeded = /ChainedAuth:\s*authenticated|OAuth:\s*authenticated successfully/i.test(workerText)
  const candidates: Array<{ level: string; message: string }> = []
  const seen = new Set<string>()
  for (const file of ordered) {
    for (const rawLine of file.content.split(/\r?\n/)) {
      const level = rawLine[0]
      if (level !== 'E' && level !== 'W' && level !== 'F') continue
      const message = unwrapProbeLogMessage(rawLine)
      if (isProbeNoiseMessage(message, authSucceeded)) continue
      const sanitized = redactProbeText(message, probeRoot).slice(0, 240)
      if (!sanitized || seen.has(sanitized)) continue
      seen.add(sanitized)
      candidates.push({ level, message: sanitized })
    }
  }

  const pickEvidence = (matcher?: RegExp): string[] => {
    const matched = matcher ? candidates.filter(item => matcher.test(item.message)) : candidates
    const orderedMatches = [...matched, ...candidates.filter(item => !matched.includes(item))]
    return orderedMatches.slice(0, MAX_DIAGNOSTIC_EVIDENCE).map(item => item.message)
  }

  const regionMatch = candidates.find(item => /PERMISSION_DENIED|location is not eligible|Detected location:/i.test(item.message))
  if (regionMatch) {
    const location = regionMatch.message.match(/Detected location:\s*([A-Z]{2})\b/i)?.[1]?.toUpperCase()
    return {
      tag: '地区受限',
      hint: location
        ? `当前网络出口地区（${location}）不支持 Antigravity 服务，请切换代理节点后重试`
        : '当前网络出口地区不支持 Antigravity 服务，请切换代理节点后重试',
      evidence: pickEvidence(/PERMISSION_DENIED|location is not eligible|Detected location:/i)
    }
  }

  const authPattern = /UNAUTHENTICATED|\bcode 401\b|invalid authentication credentials|invalid_grant|oauth2.*token|keyring.*(?:error|fail|denied)|You are not logged into Antigravity/i
  if (candidates.some(item => authPattern.test(item.message))) {
    return {
      tag: '认证异常',
      hint: 'Antigravity 登录态无效或无法读取本机凭据，请检查系统 Keychain 授权或重新登录后重试',
      evidence: pickEvidence(authPattern)
    }
  }

  const timeoutPattern = /i\/o timeout|context deadline exceeded|TLS handshake timeout|Client\.Timeout exceeded/i
  if (candidates.some(item => timeoutPattern.test(item.message))) {
    return {
      tag: '网络连接超时',
      hint: '连接 Google 接口超时，请检查代理或网络链路后重试',
      evidence: pickEvidence(timeoutPattern)
    }
  }

  const networkPattern = /connection refused|no such host|connection reset|unexpected EOF|\bEOF\b|tls:|x509:|certificate|can't assign requested address|network is unreachable|host is down|proxyconnect/i
  if (candidates.some(item => networkPattern.test(item.message))) {
    return {
      tag: '网络连接失败',
      hint: '无法连接 Google 接口，请检查代理、DNS 或证书配置后重试',
      evidence: pickEvidence(networkPattern)
    }
  }

  const quotaPattern = /\bcode 429\b|RESOURCE_EXHAUSTED|RATE_LIMIT_EXCEEDED|INSUFFICIENT_G1_CREDITS_BALANCE/i
  if (candidates.some(item => quotaPattern.test(item.message))) {
    return {
      tag: '限流或额度异常',
      hint: 'Antigravity 服务端限流或额度不足，请稍后重试',
      evidence: pickEvidence(quotaPattern)
    }
  }

  const upstreamPattern = /\bcode 50[0234]\b|\bINTERNAL\b|\bUNAVAILABLE\b/i
  if (candidates.some(item => upstreamPattern.test(item.message))) {
    return {
      tag: '上游服务异常',
      hint: 'Antigravity 上游服务暂时不可用，请稍后重试',
      evidence: pickEvidence(upstreamPattern)
    }
  }

  const errorCandidates = candidates.filter(item => item.level === 'E' || item.level === 'F')
  if (errorCandidates.length) {
    return {
      tag: '后端初始化异常',
      hint: 'Antigravity 后台进程记录了初始化错误，请查看下方底层日志',
      evidence: errorCandidates.slice(0, MAX_DIAGNOSTIC_EVIDENCE).map(item => item.message)
    }
  }

  if (authSucceeded && !/Advertising available models/i.test(workerText)) {
    return {
      tag: '等待远端响应超时',
      hint: '已完成本机认证，等待 Google 接口返回模型配置无响应，请检查代理或网络链路后重试',
      evidence: []
    }
  }
  if (/ACP Request received:\s*session\/new/i.test(workerText) && !authSucceeded) {
    return {
      tag: '等待本机认证超时',
      hint: 'ACP 后台进程已启动，但读取本机登录态或初始化未完成，请检查系统 Keychain 授权后重试',
      evidence: []
    }
  }
  if (/front:\s*session\/new/i.test(frontText) && !/worker \d+ ready/i.test(frontText)) {
    return {
      tag: '后台进程未就绪',
      hint: 'ACP 路由进程未能拉起 worker，请检查本机 agy 程序与权限后重试',
      evidence: []
    }
  }
  return undefined
}

async function readTail(path: string, maxBytes = MAX_PROBE_LOG_BYTES): Promise<string> {
  const handle = await open(path, 'r')
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, maxBytes)
    if (length <= 0) return ''
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, Math.max(0, size - length))
    return buffer.toString('utf8')
  } finally {
    await handle.close()
  }
}

async function readAntigravityProbeDiagnostic(logDir: string, probeRoot: string): Promise<AntigravityProbeDiagnostic | undefined> {
  const entries = await readdir(logDir).catch(() => [])
  const logNames = entries.filter(name => name.endsWith('.log')).sort().slice(-6)
  if (!logNames.length) return undefined
  const files = (await Promise.all(logNames.map(async name => {
    try { return { name, content: await readTail(join(logDir, name)) } }
    catch { return undefined }
  }))).filter((item): item is { name: string; content: string } => !!item && item.content.length > 0)
  return files.length ? summarizeAntigravityProbeLogs(files, probeRoot) : undefined
}

export function antigravityRuntimeEnv(): NodeJS.ProcessEnv { return nativeCredentialEnv('antigravity') }
export async function probeAntigravity(bin: string, env: NodeJS.ProcessEnv = process.env): Promise<SessionAgentContract> {
  const root = await mkdtemp(join(tmpdir(), 'uniagent-antigravity-probe-'))
  const home = env.HOME || homedir()
  const native = join(home, '.gemini')
  for (const candidate of await discoverAntigravityHistoryRoots(home)) {
    try {
      await mkdir(dirname(join(root, 'gemini', 'data/settings.json')), { recursive: true, mode: 0o700 })
      await cp(join(candidate, 'settings.json'), join(root, 'gemini', 'data/settings.json'))
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { await rm(root, { recursive: true, force: true }); throw error }
    }
  }
  try {
    await mkdir(dirname(join(root, 'gemini', 'config/config.json')), { recursive: true, mode: 0o700 })
    await cp(join(native, 'config/config.json'), join(root, 'gemini', 'config/config.json'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { await rm(root, { recursive: true, force: true }); throw error }
  }
  const connection = new ACPConnection({ bin, args: ['acp', '--process-per-session', '--disable-telemetry',
    '--gemini-dir', join(root, 'gemini'), '--app-data-dir', 'data'],
    cwd: root, env, providerLabel: 'Antigravity', recoveryScope: 'antigravity' })
  let sessionId: string | undefined
  let advertisedCommands: string[] = []
  let advertisedCommandDetails: AgentCommandMeta[] = []
  let failure: unknown
  const onNotification = (message: any) => {
    const update = message?.method === 'session/update' ? message?.params?.update : undefined
    if (update?.sessionUpdate !== 'available_commands_update' || !Array.isArray(update.availableCommands)) return
    const byName = new Map<string, AgentCommandMeta>()
    for (const item of update.availableCommands) {
      const name = typeof item?.name === 'string' ? item.name.replace(/^\/+/, '').trim() : ''
      if (!name) continue
      const description = typeof item?.description === 'string' && item.description.trim()
        ? item.description.trim().replace(/\s+/g, ' ').slice(0, 400)
        : undefined
      if (!byName.has(name) || (!byName.get(name)?.description && description)) {
        byName.set(name, { name, ...(description ? { description } : {}) })
      }
    }
    advertisedCommandDetails = [...byName.values()]
    advertisedCommands = advertisedCommandDetails.map(item => item.name)
  }
  connection.on('notification', onNotification)
  try {
    const initialize = await connection.initialize()
    if (env.GEMINI_API_KEY) await connection.request('authenticate', { methodId: 'gemini-api-key' })
    const config = { agentId: 'antigravity', workdir: root, permissionMode: 'full-access' as const }
    const response = await connection.request('session/new', { cwd: root, mcpServers: [] }, ANTIGRAVITY_SESSION_START_TIMEOUT_MS)
    sessionId = response?.sessionId
    if (!sessionId) throw new Error('Antigravity 未返回会话标识')
    const contract = projectACPContract('antigravity', initialize, response, config, advertisedCommands, undefined, advertisedCommandDetails)
    if (!contract.models.length) throw new Error('Antigravity 未提供可用模型')
    const models = []
    for (const model of contract.models) {
      const selected = model.id === contract.currentModelId ? response : await connection.request('session/set_config_option', { sessionId, configId: acpOption(response, 'model')?.id, value: model.id })
      const levels = acpSelectValues(acpOption(selected, 'thought_level')?.options).map(option => option.value)
      const projected = projectACPContract('antigravity', initialize, selected, config, advertisedCommands, undefined, advertisedCommandDetails).models.find(candidate => candidate.id === model.id)
      if (acpOption(selected, 'model')?.currentValue !== model.id) throw new Error('Antigravity 未确认模型切换')
      models.push(projected || { ...model, efforts: [] })
      if (levels.length && !projected) throw new Error('Antigravity 模型目录未确认所选模型')
    }
    return {
      ...contract,
      models,
      commands: [...advertisedCommands],
      ...(advertisedCommandDetails.length ? { commandDetails: advertisedCommandDetails.map(item => ({ ...item })) } : {})
    }
  } catch (error) {
    failure = error
    throw error
  } finally {
    connection.off('notification', onNotification)
    if (sessionId) await connection.request('session/close', { sessionId }, 2000).catch(() => {})
    try {
      await connection.closeAndWait()
    } finally {
      if (failure !== undefined) {
        const diagnostic = await readAntigravityProbeDiagnostic(join(root, 'gemini', 'data', 'log'), root).catch(() => undefined)
        if (diagnostic && failure instanceof Error) (failure as AntigravityProbeError).probeDiagnostic = diagnostic
      }
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }
}

export async function latestAntigravityVersion(request: typeof fetch = fetch): Promise<string> {
  const platform = process.platform === 'darwin' ? 'darwin' : process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : undefined
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'amd64' : undefined
  if (!platform || !arch) throw new Error('Antigravity 不支持当前平台')
  const response = await request(`https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${platform}_${arch}.json`, { signal: AbortSignal.timeout(20_000), redirect: 'error' })
  if (!response.ok) throw new Error('Antigravity 官方版本清单读取失败')
  const manifest = await response.json()
  if (typeof manifest?.version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(manifest.version)) throw new Error('Antigravity 官方版本清单无效')
  return manifest.version
}

export async function detectAntigravity(agent: AgentDef, env: NodeJS.ProcessEnv = process.env): Promise<AgentDef> {
  let bin: string | undefined, version: string | undefined
  const runtimeEnv = { ...env, ...antigravityRuntimeEnv() }
  try {
    bin = await findAgentExecutable(agent.bin || ANTIGRAVITY_BIN, env)
    if (!bin) return { ...agent, installed: false }
    version = (await execFileP(bin, ['--version'], { env, timeout: 8000, maxBuffer: 65536 })).stdout.trim()
    const contract = await probeAntigravity(bin, runtimeEnv)
    const { models, currentModelId, currentPermissionMode: _permission, ...capabilities } = contract
    return { ...agent, bin, version, installed: true, authenticationRequired: false, incompatible: false,
      models, defaultModel: currentModelId, capabilities: { ...agent.capabilities, ...capabilities, modelSelect: models.length > 0, reasoningEffort: models.some(model => model.efforts.length > 0) } }
  } catch (error) {
    const needsAuth = error instanceof ACPRemoteError && /authentication required|unauthenticated|not authenticated|login required|invalid.*api.?key/i.test(error.remoteMessage || '')
    let detail = error instanceof Error ? error.message : String(error ?? '')
    const diagnostic = error instanceof Error ? (error as AntigravityProbeError).probeDiagnostic : undefined
    const method = error instanceof ACPTimeoutError ? error.method : detail.match(/\bACP (\S+)/)?.[1]
    const stage = ({ initialize: '协议握手', authenticate: '验证登录', 'session/new': '创建会话', 'session/set_config_option': '读取模型参数' } as Record<string, string>)[method || ''] || 'Antigravity 检测'
    const elapsed = error instanceof ACPTimeoutError && error.timeoutMs !== undefined ? `已等待 ${error.timeoutMs / 1000} 秒` : ''
    const summary = `${stage}${error instanceof ACPTimeoutError ? '超时' : '失败'}${diagnostic?.tag ? `（${diagnostic.tag}）` : ''}${elapsed ? ` · ${elapsed}` : ''}`
    if (elapsed) detail += `（${elapsed}）`
    if (diagnostic?.hint) detail += `\n可能原因：${diagnostic.hint}`
    if (diagnostic?.evidence.length) detail += `\n底层日志：\n${diagnostic.evidence.map(line => `- ${line}`).join('\n')}`
    for (const [key, value] of Object.entries(runtimeEnv)) {
      if (value && /key|token|secret|password|cookie|authorization/i.test(key)) detail = detail.replaceAll(value, '[redacted]')
    }
    detail = redactSecretText(detail)
      .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]')
      .trim()
      .slice(0, 2000) || summary
    const message = needsAuth ? `请登录 Antigravity 或配置 Gemini API Key。${detail}` : summary
    return { ...agent, ...(bin ? { bin } : {}), installed: !!bin, version, authenticationRequired: needsAuth, incompatible: !needsAuth, unavailableReason: message,
      ...(!needsAuth ? { lifecycle: { availability: 'unhealthy', auth: 'unknown', health: 'unhealthy', updateStatus: 'idle', currentVersion: version,
        checkedAt: Date.now(), detectionStatus: 'failed', detectionError: detail, detectionErrorSummary: summary } as const } : {}) }
  }
}

export async function authenticateAntigravity(bin: string, account: 'personal' | 'enterprise', env: NodeJS.ProcessEnv, signal: AbortSignal, output: (chunk: string) => void): Promise<void> {
  signal.throwIfAborted()
  const connection = new ACPConnection({ bin, args: ['acp', '--process-per-session'], env,
    providerLabel: 'Antigravity', recoveryScope: 'antigravity-auth', onDiagnostic: output })
  const abort = () => connection.close()
  signal.addEventListener('abort', abort, { once: true })
  try {
    const initialize = await connection.initialize()
    signal.throwIfAborted()
    const methodId = account === 'enterprise' ? 'oauth-business' : 'oauth-personal'
    if (!initialize.authMethods?.some(method => method.id === methodId)) throw new Error('当前 Antigravity 程序不支持所选登录方式')
    await connection.request('authenticate', { methodId }, 300_000)
    signal.throwIfAborted()
  } finally {
    signal.removeEventListener('abort', abort)
    await connection.closeAndWait()
  }
}
