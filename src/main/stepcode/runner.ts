/**
 * Step Code agent runner.
 *
 * Drives one long-lived `step --mode rpc` process per UniAgent session and
 * projects its JSONL stream onto UniAgent's `UAEvent` vocabulary. The command
 * surface, event names and approval channel are the ones the installed binary
 * actually implements (`packages/coding-agent/src/modes/rpc/rpc-mode.ts`); this
 * file deliberately contains no protocol invention of its own.
 */

import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import type { AgentDef, Attachment, ModelDef, PermissionModeDef, ReasoningEffort, SessionAgentContract, SessionConfig, TurnUsage, UAEvent } from '../../shared/types.ts'
import type { GoalState, NativeGoalUpdate } from '../../shared/nativeCapabilities.ts'
import { STEPCODE_PERMISSION_MODES, stepCodePermissionArgs } from '../../shared/stepcode.ts'
import { projectACPTool } from '../acp/acpEventProjection.ts'
import { prepareAssistantMessage, prepareAssistantInitializationForSession } from '../assistant/context.ts'
import { sessionInstructions } from '../sessionInstructions.ts'
import { computeCost } from '../pricing.ts'
import { StepRpcClient, StepRpcError, type StepRpcUiRequest } from './protocol.ts'
import { stepCodeSessionRuntimeEnv } from './env.ts'

type Event = Pick<UAEvent, 'type' | 'state' | 'payload'>
type SegmentKind = 'agent_message' | 'reasoning'
interface Segment { id: string; kind: SegmentKind; text: string; settled?: boolean }

/** Permission confirmations the CLI phrases as `Approve|Dangerous <tool> [<id8>]`. */
const PERMISSION_TITLE = /^(?:Approve|Dangerous)\s+\S+\s+\[[^\]]{1,16}\]$/u
/** The one-time full-access opt-in. Only the session-scoped answer is accepted. */
const FULL_ACCESS_TITLE = /enable full access/iu
const FULL_ACCESS_SESSION_OPTION = /continue anyway/iu
const FULL_ACCESS_PERSIST_OPTION = /don'?t ask again/iu

/** Options Step's `extension_ui_response` can actually honour for a confirmation. */
const PERMISSION_OPTIONS = [
  { optionId: 'allow_once', kind: 'allow_once', name: '允许一次' },
  { optionId: 'reject_once', kind: 'reject_once', name: '拒绝' }
] as const

const MIME_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp'
}

const HANDSHAKE_TIMEOUT_MS = 90_000
const TURN_TIMEOUT_MS = 30 * 60_000
/** How long to wait for `agent_end` after `abort` before closing the process. */
const ABORT_GRACE_MS = 20_000

interface StepModelEntry {
  provider: string
  id: string
  name?: string
  reasoning?: boolean
  input?: string[]
  contextWindow?: number
  maxTokens?: number
  thinkingLevelMap?: Record<string, string | null>
}

interface PendingApproval {
  requestId: string
  uiId: string
  method: StepRpcUiRequest['method']
  kind: 'permission' | 'question'
  options?: string[]
}

const unsupported = (): Error => new Error('Step Code 当前版本尚未开放此能力。')

/**
 * Step returns tool output as `{ content: [{ type: 'text', text }] }`, while
 * `projectACPTool` reads an ACP content array. Passing the bare object as
 * `rawOutput` would render an empty tool card, so unwrap it here.
 */
function stepToolContent(value: unknown): any[] | undefined {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined
  return Array.isArray(record?.content) ? record.content : undefined
}

/**
 * Turn a file-mutating tool call into the ACP `diff` content `projectACPTool`
 * understands. Without it a write/edit renders as an empty "文件改动" card.
 */
function stepEditDiff(input: any): any[] {
  if (!input || typeof input !== 'object') return []
  const path = input.path ?? input.file_path ?? input.filePath ?? input.filename ?? input.file
  if (typeof path !== 'string' || !path) return []
  const newText = input.content ?? input.new_string ?? input.newText ?? input.new_text ?? input.text
  const oldText = input.old_string ?? input.oldText ?? input.old_text
  if (typeof newText !== 'string' && typeof oldText !== 'string') return []
  return [{
    type: 'diff',
    path,
    // `projectACPTool` reads a null `oldText` as an add and `''` as a delete.
    oldText: typeof oldText === 'string' ? oldText : null,
    newText: typeof newText === 'string' ? newText : ''
  }]
}

const TOOL_KIND = (name: string): 'execute' | 'edit' | 'other' =>
  /^(?:bash|run_command|execute|shell)$/u.test(name) ? 'execute'
    : /^(?:write_file|edit_file|write|edit|apply_patch|str_replace)$/u.test(name) ? 'edit' : 'other'

/**
 * Reasoning levels a model advertises.
 *
 * `thinkingLevelMap` is authoritative per model (`null` = unsupported); the
 * session-level list is the fallback when the map is absent.
 */
function modelEfforts(model: StepModelEntry, available: string[]): ReasoningEffort[] {
  const order: ReasoningEffort[] = ['off', 'low', 'medium', 'high', 'xhigh', 'max']
  const map = model.thinkingLevelMap
  const declared = map
    ? order.filter(level => {
        const mapped = map[level]
        return mapped !== null && mapped !== undefined
      })
    : order.filter(level => available.includes(level))
  // `minimal` has no UniAgent tier; the CLI already maps it, so drop it here.
  return declared.filter(level => order.includes(level))
}

/** A cancelled question/permission answer, in every shape the UI can send. */
function isCancelAnswer(answer: any): boolean {
  if (!answer || typeof answer !== 'object') return false
  if (answer.cancelled === true) return true
  if (answer.action === 'cancel') return true
  if (answer.decision === 'cancel' || answer.decision === 'cancelled' || answer.decision === 'denied') return true
  return answer.outcome?.outcome === 'cancelled'
}

/** True when the UI approved a permission card, in any of its wire shapes. */
function isApprovedAnswer(answer: any): boolean {
  if (!answer || typeof answer !== 'object') return false
  if (answer.confirmed === true) return true
  const decision = answer.decision
  if (decision === 'accept' || decision === 'acceptForSession' || decision === 'approved' || decision === 'approved_for_session') return true
  const optionId = answer.outcome?.optionId ?? answer.optionId
  return optionId === 'allow_once' || optionId === 'allow_always'
}

/** True when the UI declined a permission card. */
function isDeclinedAnswer(answer: any): boolean {
  if (!answer || typeof answer !== 'object') return false
  if (answer.confirmed === false) return true
  const decision = answer.decision
  if (decision === 'decline' || decision === 'denied' || decision === 'reject') return true
  const optionId = answer.outcome?.optionId ?? answer.optionId
  return optionId === 'reject_once' || optionId === 'reject_always'
}

/**
 * Read a free-text or single-select answer.
 *
 * The real `QuestionForm` submits `{ answers: { [id]: { answers: string[] } } }`;
 * Feishu and other hosts may send `{ value }` / `{ text }` instead.
 */
function questionAnswer(answer: any): string | undefined {
  const map = answer?.answers
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    for (const key of Object.keys(map)) {
      const value = (map as Record<string, any>)[key]
      const list = Array.isArray(value?.answers) ? value.answers : Array.isArray(value) ? value : []
      const first = list.find((entry: unknown) => typeof entry === 'string' && entry.trim())
      if (typeof first === 'string') return first
      if (typeof value === 'string' && value.trim()) return value
    }
  }
  const direct = answer?.value ?? answer?.text ?? answer?.outcome?.optionId ?? answer?.option
  return typeof direct === 'string' && direct.trim() ? direct : undefined
}

export class StepCodeRunner extends EventEmitter {
  private client?: StepRpcClient
  private ready?: Promise<void>
  private closing?: Promise<void>
  private disposed = false
  private running = false
  private cancelling = false
  private nativeSessionId?: string
  private contract?: SessionAgentContract
  private config: SessionConfig
  private segments: Segment[] = []
  private readonly tools = new Map<string, any>()
  private readonly pending = new Map<string, PendingApproval>()
  private readonly models = new Map<string, StepModelEntry>()
  private availableLevels: string[] = []
  private commands: Array<{ name: string; description?: string }> = []
  private usage: TurnUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }
  private lastContextTokens?: number
  private turnFailed = false
  private turnError?: string
  /** Guards against reporting one failed turn through several code paths. */
  private errorReported = false
  private completeTurn?: () => void
  private abortTimer?: ReturnType<typeof setTimeout>
  /** Monotonic per-turn counter; every id of a turn is derived from it. */
  private turnSeq = 0
  private readonly instance = randomUUID()

  constructor(private readonly sessionId: string, private readonly seqRef: { n: number }, private readonly agent: AgentDef,
    config: SessionConfig, resumeSessionId?: string, private readonly extraEnv: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv) = {}) {
    super()
    this.config = { ...config }
    this.nativeSessionId = resumeSessionId
  }

  isRunning(): boolean { return this.running }

  supportsCommand(name: string): boolean {
    return this.commands.some(command => command.name === name.replace(/^\//u, ''))
  }

  private event(event: Event): void {
    if (!this.disposed) this.emit('event', { ...event, sessionId: this.sessionId, seq: this.seqRef.n++, ts: Date.now() })
  }

  private env(): NodeJS.ProcessEnv {
    const extra = typeof this.extraEnv === 'function' ? this.extraEnv() : this.extraEnv
    return { ...process.env, ...stepCodeSessionRuntimeEnv(), ...extra }
  }

  /** Stable id prefix for everything this turn emits. */
  private turnTag(): string { return `stepcode-${this.instance}-t${this.turnSeq}` }

  /** Abort grace, overridable so the fallback path is testable without a 20s wait. */
  private abortGraceMs(): number {
    const override = Number(process.env.UNIAGENT_STEPCODE_ABORT_GRACE_MS)
    return Number.isFinite(override) && override > 0 ? override : ABORT_GRACE_MS
  }

  /** CLI arguments for the current config; also the restart identity. */
  private args(config: SessionConfig): string[] {
    const args = ['--mode', 'rpc', '--include-live-events', '--no-update-check', '--cwd', config.workdir]
    if (this.nativeSessionId) args.push('--session', this.nativeSessionId)
    const model = config.model ? this.models.get(config.model) : undefined
    if (model) args.push('--model', `${model.provider}/${model.id}`)
    else if (config.model) args.push('--model', config.model)
    if (config.effort) args.push('--thinking', config.effort)
    const instructions = sessionInstructions(config, this.sessionId)
    if (instructions.trim()) args.push('--append-system-prompt', instructions)
    args.push(...stepCodePermissionArgs(config.permissionMode ?? 'ask').args)
    return args
  }

  private permissionEnv(config: SessionConfig): NodeJS.ProcessEnv {
    return stepCodePermissionArgs(config.permissionMode ?? 'ask').env
  }

  private ensureReady(): Promise<void> {
    if (this.disposed) return Promise.reject(new StepRpcError('start', 'Step Code 会话已关闭'))
    if (this.client?.isAlive) return Promise.resolve()
    if (this.ready) return this.ready
    const ready = (async () => {
      await this.closing
      // The assistant snapshot feeds `assistantInitialization`, which reaches the
      // process through `--append-system-prompt`; it must be resolved before the
      // argv is built or the first turn starts without it.
      await prepareAssistantInitializationForSession(this.sessionId, this.config, this.nativeSessionId)
      const client = new StepRpcClient({
        bin: this.agent.bin,
        args: this.args(this.config),
        cwd: this.config.workdir,
        env: { ...this.env(), ...this.permissionEnv(this.config) },
        onEvent: event => this.onEvent(event),
        onUiRequest: request => this.onUiRequest(request),
        onExit: () => { this.failTurn('Step Code 进程已退出，本次任务未完成') }
      })
      client.start()
      this.client = client
      try {
        const state = await client.request<any>({ type: 'get_state' }, HANDSHAKE_TIMEOUT_MS)
        if (this.disposed) throw new StepRpcError('start', 'Step Code 会话已关闭')
        this.nativeSessionId = typeof state?.sessionId === 'string' ? state.sessionId : this.nativeSessionId
        this.emit('nativeSession', { nativeSessionId: this.nativeSessionId, stepCodeDataDir: stepCodeSessionRuntimeEnv().STEP_CODING_AGENT_DIR })
        await this.refreshContract()
      } catch (error) {
        const failed = this.client
        this.client = undefined
        await failed?.close()
        throw error
      }
    })().finally(() => { if (this.ready === ready) this.ready = undefined })
    this.ready = ready
    return ready
  }

  /** Re-read the model catalog and the slash-command list from the live session. */
  private async refreshContract(): Promise<void> {
    const client = this.client
    if (!client) return
    const [state, models, levels, commands] = await Promise.all([
      client.request<any>({ type: 'get_state' }, HANDSHAKE_TIMEOUT_MS),
      client.request<any>({ type: 'get_available_models' }, HANDSHAKE_TIMEOUT_MS),
      client.request<any>({ type: 'get_available_thinking_levels' }, HANDSHAKE_TIMEOUT_MS).catch(() => ({ levels: [] })),
      client.request<any>({ type: 'get_commands' }, HANDSHAKE_TIMEOUT_MS).catch(() => ({ commands: [] }))
    ])
    this.models.clear()
    const list: StepModelEntry[] = Array.isArray(models?.models) ? models.models : []
    for (const model of list) {
      if (typeof model?.id !== 'string') continue
      this.models.set(model.id, { ...model, provider: typeof model.provider === 'string' ? model.provider : 'step' })
    }
    this.availableLevels = Array.isArray(levels?.levels) ? levels.levels.filter((level: unknown): level is string => typeof level === 'string') : []
    this.commands = (Array.isArray(commands?.commands) ? commands.commands : [])
      .filter((command: any) => typeof command?.name === 'string')
      .map((command: any) => ({ name: command.name as string, ...(typeof command.description === 'string' ? { description: command.description } : {}) }))
    const projected: ModelDef[] = [...this.models.values()].map(model => ({
      id: model.id,
      label: model.name || model.id,
      efforts: modelEfforts(model, this.availableLevels),
      ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
      ...(model.input?.includes('image') ? { imageInput: true } : {})
    }))
    const currentModelId = typeof state?.model?.id === 'string' ? state.model.id : undefined
    const permissionModes: PermissionModeDef[] = STEPCODE_PERMISSION_MODES
    this.contract = {
      models: projected,
      ...(currentModelId ? { currentModelId } : {}),
      permissionModes,
      currentPermissionMode: this.config.permissionMode ?? 'ask',
      // Step accepts images only when the active model advertises that input;
      // claiming it unconditionally would let the orchestrator forward images
      // to a text-only model.
      imageAttachments: this.imageCapable(currentModelId),
      fileAttachments: false,
      sessionList: false,
      sessionLoad: true,
      sessionResume: true,
      steer: true,
      followup: true,
      sessionFork: false,
      startupSystemPrompt: true,
      structuredUsage: false,
      commands: this.commands.map(command => command.name)
    }
    this.emit('contract', structuredClone(this.contract))
  }

  /** Whether the effective model (or any model, when unknown) accepts images. */
  private imageCapable(modelId?: string): boolean {
    const model = modelId ? this.models.get(modelId) : undefined
    if (model) return model.input?.includes('image') === true
    return [...this.models.values()].some(entry => entry.input?.includes('image'))
  }

  private async images(attachments?: Attachment[]): Promise<Array<{ type: 'image'; data: string; mimeType: string }> | undefined> {
    const images = (attachments ?? []).filter(item => item.kind === 'image')
    if (!images.length) return undefined
    const parts: Array<{ type: 'image'; data: string; mimeType: string }> = []
    for (const image of images) {
      const mimeType = image.mime || MIME_BY_EXTENSION[extname(image.path).toLowerCase()] || 'image/png'
      try {
        parts.push({ type: 'image', data: (await readFile(image.path)).toString('base64'), mimeType })
      } catch {
        throw new Error(`无法读取图片附件：${image.name}`)
      }
    }
    return parts
  }

  async startTurn(prompt: string, attachments?: Attachment[]): Promise<void> {
    if (this.disposed) throw new StepRpcError('prompt', 'Step Code 会话已关闭')
    if (this.running) throw new StepRpcError('prompt', 'Step Code 正在处理上一条消息')
    this.running = true
    this.cancelling = false
    this.turnSeq += 1
    this.segments = []
    this.tools.clear()
    this.usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }
    this.lastContextTokens = undefined
    this.turnFailed = false
    this.turnError = undefined
    this.errorReported = false
    const done = new Promise<void>(resolve => { this.completeTurn = resolve })
    let delivery: Awaited<ReturnType<typeof prepareAssistantMessage>> | undefined
    try {
      await this.ensureReady()
      if (this.disposed) { this.emit('turnNotSubmitted', new Error('team_start_cancelled')); this.finish('cancelled', 'not-submitted'); return }
      // `system = true` keeps the channel context on `delivery.context` while the
      // role/assistant initialization rides the process-level system prompt.
      delivery = await prepareAssistantMessage(this.sessionId, this.config, prompt, sessionInstructions(this.config, this.sessionId), true)
      const slash = delivery.userText.trimStart().startsWith('/')
      const text = slash ? delivery.userText : [delivery.context, delivery.userText].filter(Boolean).join('\n\n')
      if (this.cancelling) {
        delivery.failed(true)
        this.emit('turnNotSubmitted', new Error('team_start_cancelled'))
        this.finish('cancelled', 'not-submitted')
        return
      }
      if (slash) {
        if (/^\/compact(?:\s|$)/u.test(text)) {
          const tag = this.turnTag()
          this.event({ type: 'context_compaction', state: 'running', payload: { id: `${tag}-compact`, reason: 'command' } })
          try {
            await this.client!.request({ type: 'compact', customInstructions: text.replace(/^\/compact\s*/u, '') }, TURN_TIMEOUT_MS)
          } catch (error) {
            this.event({ type: 'context_compaction', state: 'failed', payload: { id: `${tag}-compact`,
              message: error instanceof Error ? error.message : '上下文压缩失败' } })
            throw error
          }
          this.event({ type: 'context_compaction', state: 'success', payload: { id: `${tag}-compact` } })
          delivery.accepted()
          this.emit('turnAccepted')
          this.finish('success')
          return
        }
        const name = text.trim().slice(1).split(/\s/u)[0]
        if (!this.supportsCommand(name)) throw new StepRpcError('prompt', `Step Code 当前会话不支持命令 /${name}`)
      }
      const images = await this.images(attachments)
      if (this.disposed || this.cancelling) {
        delivery.failed(true)
        this.emit('turnNotSubmitted', new Error('team_start_cancelled'))
        this.finish('cancelled', 'not-submitted')
        return
      }
      let accepted = false
      try {
        await this.client!.request({ type: 'prompt', message: text, ...(images ? { images } : {}) }, TURN_TIMEOUT_MS)
        accepted = true
      } catch (error) {
        // Only a local write failure proves the prompt never left this process.
        // A response timeout or a process exit leaves delivery unknown, so the
        // input must stay queued for review instead of being reported unsent.
        const unsent = error instanceof StepRpcError && /命令发送失败|进程不可用/u.test(error.message)
        delivery.failed(unsent)
        this.reportError(error instanceof Error ? error.message : 'Step Code 请求失败', unsent ? 'not-submitted' : 'unknown')
        this.finish('failed', unsent ? 'not-submitted' : 'unknown')
        return
      }
      if (!accepted) return
      // `turn_started` is only meaningful once the CLI confirmed the prompt; a
      // pre-acceptance boundary must not confirm team delivery.
      this.event({ type: 'turn_started', payload: { id: `${this.turnTag()}-turn`, threadId: this.nativeSessionId } })
      delivery.accepted()
      this.emit('turnAccepted')
      await done
    } catch (error) {
      // Matches `KimiWebRunner`: the turn is reported through events and
      // `finish()`, never re-thrown, so the orchestrator cannot double-report it.
      const unsent = error instanceof StepRpcError && /命令发送失败|进程不可用/u.test(error.message)
      delivery?.failed(unsent)
      this.reportError(error instanceof Error ? error.message : 'Step Code 请求失败', unsent ? 'not-submitted' : 'unknown')
      this.finish('failed', unsent ? 'not-submitted' : 'unknown')
    }
  }

  async steer(prompt: string, attachments?: Attachment[]): Promise<{ appendedToTurn: boolean; nativePromptId: string }> {
    if (!this.running || !this.client?.isAlive) throw new StepRpcError('steer', '当前没有进行中的 Step Code 任务')
    const images = await this.images(attachments)
    const delivery = await prepareAssistantMessage(this.sessionId, this.config, prompt, sessionInstructions(this.config, this.sessionId), true)
    const text = [delivery.context, delivery.userText].filter(Boolean).join('\n\n')
    try {
      await this.client.request({ type: 'steer', message: text, ...(images ? { images } : {}) })
      delivery.accepted()
    } catch (error) {
      delivery.failed(true)
      throw error
    }
    return { appendedToTurn: true, nativePromptId: `${this.turnTag()}-steer-${this.seqRef.n}` }
  }

  /**
   * Release everything the CLI may be blocked on, then abort.
   *
   * A pending `extension_ui_request` parks the agent until it is answered, so
   * cancelling those first is what actually lets `abort` take effect. A bounded
   * fallback closes the process if `agent_end` never arrives, so the runner can
   * never stay stuck in `cancelling`.
   */
  interrupt(): void {
    if (!this.running) return
    this.cancelling = true
    const client = this.client
    if (!client?.isAlive) { this.finish('cancelled', 'not-submitted'); return }
    for (const [id, item] of [...this.pending]) {
      this.pending.delete(id)
      client.send({ type: 'extension_ui_response', id: item.uiId, cancelled: true })
      this.event({ type: 'approval_request', state: 'cancelled', payload: { requestId: id, resolved: true } })
    }
    if (!this.abortTimer) {
      this.abortTimer = setTimeout(() => {
        this.abortTimer = undefined
        if (!this.running) return
        const stuck = this.client
        this.client = undefined
        void stuck?.close()
        this.finish('cancelled', 'unknown')
      }, this.abortGraceMs())
      this.abortTimer.unref?.()
    }
    void (async () => {
      try { await client.request({ type: 'clear_queue' }, 10_000) } catch { /* already idle */ }
      try { await client.request({ type: 'abort' }, 15_000) } catch { /* the exit path reports it */ }
    })()
  }

  async respondResult(id: string, answer: any): Promise<{ handled: boolean; hasPendingRequests: boolean }> {
    const pending = this.pending.get(id)
    if (!pending) return { handled: false, hasPendingRequests: this.pending.size > 0 }
    const client = this.client
    if (!client?.isAlive) return { handled: false, hasPendingRequests: this.pending.size > 0 }
    let response: Record<string, unknown>
    if (isCancelAnswer(answer)) {
      response = { type: 'extension_ui_response', id: pending.uiId, cancelled: true }
    } else if (pending.kind === 'permission') {
      // Step's confirmation channel is a single boolean. An unrecognised payload
      // must not be silently read as a denial, so only real answers are sent.
      const approved = isApprovedAnswer(answer)
      if (!approved && !isDeclinedAnswer(answer)) return { handled: false, hasPendingRequests: true }
      response = { type: 'extension_ui_response', id: pending.uiId, confirmed: approved }
    } else {
      const value = questionAnswer(answer)
      if (value === undefined) return { handled: false, hasPendingRequests: true }
      // A single-select question must answer with an option it actually offered.
      if (pending.options?.length && !pending.options.includes(value)) return { handled: false, hasPendingRequests: true }
      response = { type: 'extension_ui_response', id: pending.uiId, value }
    }
    client.send(response)
    this.pending.delete(id)
    this.event({ type: 'approval_request', state: 'success', payload: { requestId: id, resolved: true } })
    return { handled: true, hasPendingRequests: this.pending.size > 0 }
  }

  // -------------------------------------------------------------------------
  // Stream projection
  // -------------------------------------------------------------------------

  /** Close every open text/thinking bubble so the next delta starts a new one. */
  private settleSegments(): void {
    for (const segment of this.segments) {
      if (segment.settled) continue
      segment.settled = true
      this.event({ type: segment.kind, state: 'success', payload: { id: segment.id, text: segment.text } })
    }
  }

  private text(kind: SegmentKind, delta: string): void {
    if (!delta) return
    let segment = this.segments.at(-1)
    // A settled segment must never absorb later output: "say → tool → say" has to
    // stay two bubbles instead of the final answer overwriting the first one.
    if (!segment || segment.kind !== kind || segment.settled) {
      segment = { id: `${this.turnTag()}-seg-${this.segments.length}`, kind, text: '' }
      this.segments.push(segment)
    }
    segment.text += delta
    this.event({ type: kind, state: 'running', payload: { id: segment.id, text: segment.text } })
  }

  private tool(update: Record<string, any>): void {
    const id = update.toolCallId
    if (typeof id !== 'string' || !id) return
    const current = { ...this.tools.get(id), ...update }
    if (current.kind === 'edit') {
      // The card renders from a diff, so streamed text output must never replace
      // it; that text still reaches `payload.output` through `rawOutput`.
      const diff = Array.isArray(current.content) && current.content.some((entry: any) => entry?.type === 'diff')
        ? current.content
        : stepEditDiff(current.rawInput)
      if (diff.length) current.content = diff
      // A file tool whose arguments carry no target path yet renders as an empty
      // change card; keeping it a plain tool call is the honest shape.
      else current.kind = 'other'
    }
    this.tools.set(id, current)
    const projected = projectACPTool(current, 'stepcode')
    if (projected) this.event(projected)
  }

  private onEvent(raw: Record<string, any>): void {
    if (this.disposed) return
    switch (raw.type) {
      case 'message_update': {
        const delta = raw.assistantMessageEvent
        if (delta?.type === 'text_delta' && typeof delta.delta === 'string') this.text('agent_message', delta.delta)
        else if (delta?.type === 'thinking_delta' && typeof delta.delta === 'string') this.text('reasoning', delta.delta)
        return
      }
      case 'message_end': {
        const message = raw.message
        if (message?.role !== 'assistant') return
        this.settleSegments()
        const usage = message.usage
        if (usage && typeof usage === 'object') {
          const input = Number(usage.input) || 0
          const cacheRead = Number(usage.cacheRead) || 0
          const reasoning = Number(usage.reasoning) || 0
          // `input` and `cacheRead` are disjoint in the CLI's Usage payload, so
          // the total prompt is their sum — the same basis `computeCost` expects
          // (`inputTokens - cachedInputTokens` yields the uncached remainder).
          this.usage = {
            inputTokens: (this.usage.inputTokens || 0) + input + cacheRead,
            outputTokens: (this.usage.outputTokens || 0) + (Number(usage.output) || 0),
            cachedInputTokens: (this.usage.cachedInputTokens || 0) + cacheRead,
            ...(reasoning || this.usage.reasoningTokens
              ? { reasoningTokens: (this.usage.reasoningTokens || 0) + reasoning }
              : {})
          }
          this.lastContextTokens = input + cacheRead
        }
        if (message.stopReason === 'error' && !this.cancelling) {
          this.turnFailed = true
          this.turnError = typeof message.errorMessage === 'string' && message.errorMessage.trim()
            ? message.errorMessage.trim() : 'Step Code 模型请求失败'
        }
        return
      }
      case 'tool_execution_start':
        this.settleSegments()
        this.tool({ toolCallId: raw.toolCallId, name: raw.toolName, title: raw.toolName, rawInput: raw.args,
          kind: TOOL_KIND(String(raw.toolName)), status: 'in_progress' })
        return
      case 'tool_execution_update':
        this.tool({ toolCallId: raw.toolCallId, name: raw.toolName, title: raw.toolName,
          content: stepToolContent(raw.partialResult), rawOutput: raw.partialResult, status: 'in_progress' })
        return
      case 'tool_execution_end':
        this.tool({ toolCallId: raw.toolCallId, name: raw.toolName, title: raw.toolName,
          content: stepToolContent(raw.result), rawOutput: raw.result,
          status: raw.isError === true ? 'failed' : 'completed' })
        return
      case 'auto_compaction_start':
        this.event({ type: 'context_compaction', state: 'running', payload: { id: `${this.turnTag()}-compaction`, reason: raw.reason } })
        return
      case 'auto_compaction_end':
        this.event({ type: 'context_compaction', state: raw.aborted ? 'cancelled' : 'success',
          payload: { id: `${this.turnTag()}-compaction`, ...(raw.errorMessage ? { message: raw.errorMessage } : {}) } })
        return
      case 'agent_end':
        // An abort also ends with `agent_end`; the user's cancellation, not the
        // provider's clean stop, decides how the turn is reported.
        this.finish(this.cancelling ? 'cancelled' : this.turnFailed ? 'failed' : 'success')
        return
      case 'extension_error':
        this.event({ type: 'system_notice', payload: { id: `${this.turnTag()}-extension`, message: `Step Code 扩展错误：${raw.error ?? '未知错误'}` } })
        return
      default:
        return
    }
  }

  /**
   * Answer `extension_ui_request`.
   *
   * Only two things are ever answered automatically: the one-time full-access
   * opt-in (session-scoped answer only — the persisted "don't ask again" variant
   * would rewrite the user's `config.toml`) and, in `full-access`, the tool
   * permission confirmations that preset is meant to skip. Everything else —
   * including `ask_question`-style prompts — goes to the UniAgent UI.
   */
  private onUiRequest(request: StepRpcUiRequest): void {
    if (this.disposed) return
    const title = request.title ?? ''
    const mode = this.config.permissionMode ?? 'ask'
    if (request.method === 'notify') {
      this.event({ type: 'system_notice', payload: { id: `${this.turnTag()}-notify-${request.id}`, message: request.message ?? '', level: request.notifyType ?? 'info' } })
      return
    }
    if (request.method === 'setStatus' || request.method === 'setTitle' || request.method === 'setWidget' || request.method === 'set_editor_text') {
      return
    }
    if (request.method === 'select' && FULL_ACCESS_TITLE.test(title)) {
      const option = (request.options ?? []).find(candidate => FULL_ACCESS_SESSION_OPTION.test(candidate) && !FULL_ACCESS_PERSIST_OPTION.test(candidate))
      if (option && mode === 'full-access') {
        this.client?.send({ type: 'extension_ui_response', id: request.id, value: option })
        return
      }
      // Any other tier still needs the user to opt in explicitly.
      this.register(request, title, request.options)
      return
    }
    const permission = request.method === 'confirm' && PERMISSION_TITLE.test(title)
    if (permission && mode === 'full-access') {
      this.client?.send({ type: 'extension_ui_response', id: request.id, confirmed: true })
      return
    }
    this.register(request, title, request.options)
  }

  private register(request: StepRpcUiRequest, title: string, options?: string[]): void {
    const requestId = `${this.turnTag()}-${request.method}-${request.id}`
    if (this.pending.has(requestId)) return
    const isQuestion = request.method === 'select' || request.method === 'input' || request.method === 'editor'
    const kind: PendingApproval['kind'] = isQuestion ? 'question' : 'permission'
    this.pending.set(requestId, {
      requestId, uiId: request.id, method: request.method, kind,
      ...(isQuestion && options?.length ? { options } : {})
    })
    if (isQuestion) {
      // The real `QuestionForm` only renders from `params.questions`; a bare
      // `{ title, options }` normalizes to zero fields, which leaves the agent
      // waiting on a form the user cannot submit.
      const question = [title, request.message].filter((part): part is string => typeof part === 'string' && part.trim().length > 0).join('\n\n')
      this.event({
        type: 'approval_request', state: 'pending',
        payload: {
          id: requestId, requestId, kind,
          method: `stepcode/${request.method}`,
          params: {
            questions: [{
              id: 'q0',
              header: title,
              question: question || '请回答',
              ...(options?.length ? { options: options.map(option => ({ value: option, label: option })) } : {}),
              ...(request.placeholder ? { detail: request.placeholder } : {}),
              required: true,
              allowOther: false
            }],
            ...(request.message ? { message: request.message } : {}),
            ...(request.prefill ? { prefill: request.prefill } : {})
          }
        }
      })
      return
    }
    // A permission card uses the ACP permission surface, which renders one
    // button per offered option plus a cancel button. Step only understands
    // allow/deny, so no session-wide scope is advertised.
    this.event({
      type: 'approval_request', state: 'pending',
      payload: {
        id: requestId, requestId, kind,
        method: 'session/request_permission',
        params: { title, message: request.message, options: PERMISSION_OPTIONS.map(option => ({ ...option })) },
        options: PERMISSION_OPTIONS.map(option => ({ ...option }))
      }
    })
  }

  /** Emit one error per turn, whichever path noticed it first. */
  private reportError(message: string, nativeSubmission?: 'not-submitted' | 'unknown'): void {
    if (this.errorReported) return
    this.errorReported = true
    this.event({ type: 'error', state: 'failed', payload: { message, ...(nativeSubmission ? { nativeSubmission } : {}) } })
  }

  private finish(state: 'success' | 'failed' | 'cancelled', nativeSubmission?: 'not-submitted' | 'unknown'): void {
    if (!this.running) return
    this.running = false
    this.cancelling = false
    if (this.abortTimer) { clearTimeout(this.abortTimer); this.abortTimer = undefined }
    for (const id of [...this.pending.keys()]) {
      this.pending.delete(id)
      this.event({ type: 'approval_request', state: 'cancelled', payload: { requestId: id, resolved: true } })
    }
    this.settleSegments()
    const usage = this.usage
    if (usage.inputTokens || usage.outputTokens) {
      const modelId = this.config.model || this.contract?.currentModelId
      const cost = modelId
        ? computeCost({ inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: usage.cachedInputTokens || 0 }, modelId)
        : undefined
      this.event({ type: 'system_notice', payload: {
        id: `${this.turnTag()}-usage`, kind: 'usage',
        usage: { ...usage, ...(modelId ? { modelId } : {}), ...(cost ? { cost } : {}),
          ...(this.lastContextTokens ? { contextTokens: this.lastContextTokens } : {}),
          ...(modelId ? { contextWindow: this.contract?.models.find(model => model.id === modelId)?.contextWindow } : {}) }
      } })
    }
    if (state === 'failed' && this.turnFailed && this.turnError) this.reportError(this.turnError, nativeSubmission)
    this.event({ type: 'turn_completed', state, payload: { id: `${this.turnTag()}-turn`, ...(nativeSubmission ? { nativeSubmission } : {}) } })
    this.completeTurn?.()
    this.completeTurn = undefined
    this.emit('done', { nativeSessionId: this.nativeSessionId, interrupted: state === 'cancelled', failed: state === 'failed' })
  }

  /** A dead child can never resolve the turn; report it instead of hanging. */
  private failTurn(message: string): void {
    if (!this.running) return
    this.turnFailed = true
    this.turnError = message
    this.reportError(message, 'unknown')
    this.finish('failed', 'unknown')
  }

  async updateConfig(config: SessionConfig): Promise<{ config: SessionConfig; contract?: SessionAgentContract }> {
    if (this.running) throw new StepRpcError('set_model', 'Step Code 正在处理消息，无法切换配置')
    if (this.models.size > 0 && config.model && !this.models.has(config.model)) {
      throw new StepRpcError('set_model', `Step Code 当前会话没有模型 ${config.model}`)
    }
    const previous = this.config
    // Model/effort changes are live commands. Anything that alters the process —
    // workdir, permission tier or the appended system prompt — needs a resume.
    const needsRestart = config.workdir !== previous.workdir
      || (config.permissionMode ?? 'ask') !== (previous.permissionMode ?? 'ask')
      || sessionInstructions(config, this.sessionId) !== sessionInstructions(previous, this.sessionId)
    this.config = { ...config }
    if (!this.client?.isAlive) {
      this.emit('configChanged', this.config)
      return { config: { ...this.config } }
    }
    if (needsRestart) {
      const client = this.client
      this.client = undefined
      try {
        this.closing = client.close()
        await this.closing
        await this.ensureReady()
      } catch (error) {
        // A failed restart must not leave the runner advertising a config the
        // process is not actually running with.
        this.config = previous
        throw error
      }
      this.emit('configChanged', this.config)
      return { config: { ...this.config }, contract: this.contract && structuredClone(this.contract) }
    }
    try {
      if (config.model && config.model !== previous.model) {
        const model = this.models.get(config.model)
        if (!model) throw new StepRpcError('set_model', `Step Code 当前会话没有模型 ${config.model}`)
        await this.client.request({ type: 'set_model', provider: model.provider, modelId: model.id })
      }
      if (config.effort && config.effort !== previous.effort) {
        await this.client.request({ type: 'set_thinking_level', level: config.effort })
      }
      await this.refreshContract()
    } catch (error) {
      this.config = previous
      throw error
    }
    this.emit('configChanged', this.config)
    return { config: { ...this.config }, contract: this.contract && structuredClone(this.contract) }
  }

  restoreConfigAfterFailedCommit(config: SessionConfig, contract?: SessionAgentContract): void {
    this.config = { ...config }
    if (contract) this.contract = contract
    const client = this.client
    this.client = undefined
    this.closing = client?.close()
  }

  async queryUsage(): Promise<TurnUsage | undefined> {
    if (!this.usage.inputTokens && !this.usage.outputTokens) return undefined
    return { ...this.usage }
  }

  async inventory(): Promise<unknown> { throw unsupported() }
  async pluginAction(_input: Record<string, unknown>): Promise<any> { throw unsupported() }
  async readNativeImage(_input: unknown): Promise<string | null> { throw unsupported() }
  async getSubAgentItems(_id: string): Promise<UAEvent[]> { throw unsupported() }
  async cancelSubAgent(_id: string): Promise<void> { throw unsupported() }
  async getGoal(): Promise<GoalState | undefined> { throw unsupported() }
  async setGoal(_input: { objective: string; tokenBudget?: number; maxRounds?: number }): Promise<GoalState> { throw unsupported() }
  async updateGoal(_input: NativeGoalUpdate): Promise<GoalState | undefined> { throw unsupported() }

  dispose(): void {
    this.disposed = true
    this.completeTurn?.()
    this.completeTurn = undefined
    this.running = false
    if (this.abortTimer) { clearTimeout(this.abortTimer); this.abortTimer = undefined }
    for (const id of [...this.pending.keys()]) this.pending.delete(id)
    const client = this.client
    this.client = undefined
    // A second `dispose()` (e.g. `disposeAll()` followed by `disposeAndWait()`)
    // must not overwrite the real close promise with `undefined`, or the caller
    // would stop waiting for the child while it is still shutting down.
    if (client) this.closing = client.close()
    void this.closing?.catch(() => {})
  }

  async disposeAndWait(): Promise<void> {
    this.dispose()
    await this.ready?.catch(() => {})
    await this.closing
  }
}
