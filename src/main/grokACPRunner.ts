import { prepareAssistantMessage, prepareAssistantInitializationForSession, reconcileAssistantText, serializeAssistantInput, type AssistantMessage } from './assistant/context'
import { sessionInstructions } from './sessionInstructions'
import { parseTeamEventPrompt } from '../shared/teamEventPrompt'
import { tagNotSubmitted } from './teamRuntime'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { cp, chmod, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { setTimeout as delay, setImmediate as nextEventLoop } from 'node:timers/promises'
import { createHash, randomUUID } from 'node:crypto'
import { ACPConnection, ACPRemoteError, ACPTimeoutError } from './acp/acpConnection.ts'
import { ACPRecoveryError } from './acp/acpProcessLifecycle.ts'
import { ACPHistoryProjection, acpContentText, projectACPSessionUsage, projectACPTool, projectGrokUsage, projectAntigravityUsage } from './acp/acpEventProjection.ts'
import { grokNativeHandshake, grokCapabilityAvailable, projectGrokContract, grokModelContextWindows } from './grokNativeCapabilities.ts'
import { GrokNativeControls } from './grokNativeControls.ts'
import { assertGrokPromptSize, materializeGrokHistoryImages } from './grokImages.ts'
import { saveGrokChildHistory, flushGrokChildHistory } from './grokChildHistory.ts'
import { normalizeQuestions, validateQuestionAnswer, validateGrokQuestionReply, type NormalizedField } from '../shared/questions.ts'
import { normalizeGrokSubagentNotification, mergeSubAgentSnapshot } from '../shared/subAgentLifecycle.ts'
import { buildTextPromptBlocks } from './acp/acpPromptBlocks.ts'
import { ACP_PERMISSION_MODES, KIMI_PERMISSION_MODES, MCODE_PERMISSION_MODES, acpLaunchArgs, acpOption, acpSelectValues, advertisedACPCapability, assertACPProviderConfig, antigravitySystemPromptSupported, mcodeSupportsExtension, projectACPContract, type ACPProvider } from './acp/acpProvider.ts'
import { antigravityMode, ANTIGRAVITY_IDLE_RECYCLE_MS, ANTIGRAVITY_SESSION_START_TIMEOUT_MS, isAntigravityQuotaNotice } from '../shared/antigravity.ts'
import { discoverAntigravityHistoryRoots, findAntigravitySessionRoots, hydrateAntigravityACPEvents, scanAntigravityTranscriptIncremental } from './antigravityHistory.ts'
import { diagnostics, runtimeDiagnosticSample } from './diagnostics.ts'
import {
  antigravityTranscriptPath,
  clearAntigravityTranscriptIncrementalRows,
  deserializeAntigravityTranscriptIncrementalState,
  readAntigravityTranscriptIncremental,
  serializeAntigravityTranscriptIncrementalState,
  summarizeAntigravityTranscriptSteps,
  type AntigravityTranscriptIncrementalResult,
  type AntigravityTranscriptIncrementalState
} from './antigravityTranscriptUsage.ts'
import { AntigravityIdleClient } from './antigravityIdle.ts'
import { MCODE_PERMISSION_VALUES, parseMCodeModelValue } from '../shared/mcode.ts'
import { mcodeContextLimit, readMCodeCatalogSync, writeMCodeContextLimit, type MCodeCatalog } from './mcodeCatalog.ts'
import { isKimiAuthorizationError, startKimiLogin, type KimiLoginState } from './kimiAuth.ts'
import { isProviderQuotaExceeded } from '../shared/providerErrors.ts'
import { nativeCredentialEnv } from './agentSetupCredentials.ts'
import { findAgentExecutable } from './agentSetupProcess.ts'
import { handoffMcpServers } from './handoff.ts'
import { computeCost } from './pricing.ts'
import { resolveAgentWorkspaceConfig } from './projectStore'
import type { ACPInitialize, ACPJsonRpcMessage } from './acp/acpTypes.ts'
import type { GoalState, NativeGoalUpdate } from '../shared/nativeCapabilities.ts'
import type { AgentDef, Attachment, GrokNativeContract, GrokNativeCapability, UASubAgent, SessionAgentContract, SessionConfig, SessionSummary, TurnUsage, UAEvent } from '../shared/types.ts'

export { loadKimiSessionEvents } from './kimiHistory.ts'

const execFileP = promisify(execFile)
const CANCEL_TIMEOUT_MS = 8_000
/** MiniMax Code never notifies goal progress, so the goal status is polled. */
const MCODE_GOAL_POLL_MS = 4_000
const STOP_REASONS = new Set(['end_turn','max_tokens','max_turn_requests','refusal','cancelled'])

/** True when the ACP error proves the prompt never reached the provider. */
function isACPNotSubmittedError(error: unknown): boolean {
  if ((error as { deliveryState?: unknown } | null)?.deliveryState === 'not-submitted') return true
  return error instanceof ACPRemoteError && typeof error.code === 'number' && [-32700, -32600, -32601, -32602].includes(error.code)
}
const nativeSessionOwners = new Map<string, ACPConnection>()
function claimNativeSession(provider: ACPProvider, bin: string, env: NodeJS.ProcessEnv, id: string, connection: ACPConnection): () => void {
  // Antigravity executable aliases must not permit a second load of the same
  // native conversation. Its CLI/IDE roots share conversation identifiers.
  const key = JSON.stringify([provider,provider === 'antigravity' ? '' : bin,...['HOME','KIMI_CODE_HOME','GROK_HOME','DSH_HOME'].map(name => env[name] || process.env[name]),id])
  const owner = nativeSessionOwners.get(key)
  if (owner && owner !== connection) throw new Error(`${provider}_runtime_already_owned: 此原生会话已有活动连接`)
  nativeSessionOwners.set(key,connection)
  const release = () => { if (nativeSessionOwners.get(key) === connection) nativeSessionOwners.delete(key) }
  connection.once('close',() => {
    if (provider === 'antigravity') void connection.closeAndWait().then(release, () => {})
    else release()
  })
  return release
}
export const GROK_PERMISSION_MODES = ACP_PERMISSION_MODES.map(mode => mode.id === 'full-access'
  ? { ...mode, label: '自动代批', hint: 'UniAgent 自动批准 Grok 发出的 ACP 工具审批；当前 ACP 未开放原生 Auto 审查切换，原生拒绝规则与必须交互的操作仍生效。' }
  : mode)
export interface GrokACPContract extends SessionAgentContract { contextWindow?: number; collaborationModes: Array<'default' | 'plan'> }
function record(value: unknown): value is Record<string, any> { return !!value && typeof value === 'object' && !Array.isArray(value) }
function validateACPInitialize(value: any, label: string): void {
  if (!record(value) || value.protocolVersion !== 1 || !record(value.agentCapabilities)) throw new Error(`${label} ACP 协议不兼容：需要 v1 和 agentCapabilities`)
}
function cloneContract(value?: GrokACPContract): GrokACPContract | undefined { return value && structuredClone(value) }
/** Decode the catalog model id behind a MiniMax Code model selection value. */
function mcodeModelIdOf(model: string | undefined): string | undefined {
  if (!model) return undefined
  return parseMCodeModelValue(model)?.modelId
}
const unsupported = (): Error => new Error('稳定 ACP 接入未开放此功能；请使用 Agent 原生客户端。')

function isAntigravitySessionReadError(error: unknown): boolean {
  if (!(error instanceof ACPRemoteError)) return false
  const text = [error.remoteMessage, typeof error.data === 'string' ? error.data : '', error.message].filter(Boolean).join(' ')
  return /failed to read session|session not found|conversation .* not found|load it with session\/load/i.test(text)
}

type GrokContextUsage = { contextTokens: number; contextWindow?: number }
const boundedTokenCount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

/**
 * Grok's prompt result `_meta` carries the LAST model call (inputTokens) next to
 * the turn's cumulative `_meta.usage`. Only the former is bounded context load;
 * the cumulative total routinely exceeds the window (2.4M tokens for 256k).
 */
function promptContextUsage(meta: unknown): GrokContextUsage | undefined {
  if (!record(meta)) return undefined
  const used = boundedTokenCount(meta.inputTokens) ?? boundedTokenCount(meta.totalTokens)
  if (used === undefined) return undefined
  const window = boundedTokenCount(meta.contextWindow)
  return { contextTokens: used, ...(window ? { contextWindow: window } : {}) }
}

/** `_x.ai/session/state` replays the CLI's persisted context signals on session/load. */
function stateContextUsage(value: unknown): GrokContextUsage | undefined {
  const envelope = record(value) && record(value.result) ? value.result : value
  const signals = record(envelope) && record(envelope.signals) ? envelope.signals : undefined
  if (!signals) return undefined
  const used = boundedTokenCount(signals.contextTokensUsed)
  if (used === undefined) return undefined
  const window = boundedTokenCount(signals.contextWindowTokens)
  return { contextTokens: used, ...(window ? { contextWindow: window } : {}) }
}

function grokContextEvent(id: string, usage: GrokContextUsage, modelId: string | undefined, ts: number): UAEvent {
  return {
    sessionId: '', seq: 0, ts, type: 'system_notice',
    payload: { id, kind: 'context', usage: { contextTokens: usage.contextTokens, ...(usage.contextWindow ? { contextWindow: usage.contextWindow } : {}), ...(modelId ? { modelId } : {}) } }
  }
}
type PendingRequest = { rpcId: number | string | null; connection: ACPConnection; turn: number; optionIds: Set<string>; kind: 'permission' | 'question' | 'elicitation'; fields?: NormalizedField[]; timer?: ReturnType<typeof setTimeout>; childId?: string }

/** Stable ACP for all providers; verified Grok extensions remain session-scoped. */
export class GrokACPRunner extends EventEmitter {
  private connection: ACPConnection | null = null
  private connectionEpoch = 0
  private ready?: Promise<void>
  private closing?: Promise<void>
  private nativeSessionId?: string
  private initializeResult?: ACPInitialize
  private response: Record<string, any> = {}
  private contract?: GrokACPContract
  /** MiniMax Code's own model catalog; the only source for per-model capabilities. */
  private mcodeCatalog?: MCodeCatalog
  private config: SessionConfig
  private turn = 0
  private activeTurn = 0
  private running = false
  private inputDelivery?: AssistantMessage
  private cancelling = false
  private disposed = false
  private includeMcp = true
  private replayingHistory = false
  private connecting = false
  private applyingConfig = false
  private openingUpdates: ACPJsonRpcMessage[] = []
  private textKind: 'agent' | 'thought' | 'user' | null = null
  private textMessageId?: string
  private messageTexts = new Map<string, { id: string; text: string }>()
  private backgroundUnconfirmed = false
  private antigravityIdle?: AntigravityIdleClient
  private antigravityConnectionAbort?: AbortController
  private antigravityIdleWatch?: AbortController
  private antigravityIdleRecycleTimer?: ReturnType<typeof setTimeout>
  private antigravityRecycleAfterTurn = false
  private antigravityPromptStartedAt?: number
  private releaseConnectionSession?: () => void
  private antigravityActivity = 0
  private antigravitySteer?: {
    turn: number
    request: Promise<any>
    acknowledge: () => void
    reject: (error: Error) => void
    /** A `[team_event]` steer must wait for its OWN RPC result before confirming. */
    requireConfirmation?: boolean
    written?: boolean
  }
  private antigravityUsageTurn?: number
  private antigravityRoot?: string
  private antigravitySessionKey?: string
  private antigravitySettledStep = -1
  private antigravityTurnStartStep = -1
  private antigravityIncremental?: AntigravityTranscriptIncrementalState
  private antigravityTurnAcpUsage?: {
    turn: number
    inputTokens: number
    outputTokens: number
    cachedInputTokens: number
    cacheCreationInputTokens: number
    totalTokens: number
    reasoningTokens?: number
    /** Every session/prompt reply in this turn carried complete usage. */
    complete: boolean
  }
  private antigravityTurnTranscriptUsage?: {
    turn: number
    inputTokens: number
    outputTokens: number
    cachedInputTokens: number
    cacheCreationInputTokens: number
    reasoningTokens?: number
    cost: number | null
    modelId?: string
    lastStepContextTokens?: number
  }
  private antigravityTurnHasAcpContext = false
  private antigravityTurnAcpContextTokens?: number
  private lastAntigravityUsage?: TurnUsage
  private stopping?: Promise<void>
  /** True once the provider prompt request was issued for the active turn. */
  private turnSubmitted = false
  /** True once a real remote agent signal accepted the current prompt delivery. */
  private promptAccepted = false
  /** True once the session/prompt RPC actually wrote bytes to the transport. */
  private promptWritten = false
  /** Team eventIds bound to the active prompt; their echo proves end-to-end receipt. */
  private activePromptMarkers: string[] = []
  private activePromptEchoText = ''
  private turnPromptIds = new Set<string>()
  private settledPromptIds = new Set<string>()
  private ignoredUpdates = new Set<string>()
  private text = ''
  private textId = ''
  private itemSerial = 0
  private commands: string[] = []
  private commandDetails: Array<{ name: string; description?: string }> = []
  private toolStateById = new Map<string, any>()
  private pending = new Map<string, PendingRequest>()
  private runtimeFingerprint?: string
  private promptTurnId?: number
  private goalWatcher?: ReturnType<typeof setInterval>
  private cancelTimer: ReturnType<typeof setTimeout> | null = null
  private authLoginUnsubscribes = new Set<() => void>()
  private readonly instanceId = randomUUID()
  private native?: GrokNativeContract
  private grokControls?: GrokNativeControls
  private goalState?: GoalState
  private goalUnknown = false
  private goalStateVerified = false
  private contextWindows: Record<string,number> = {}
  private controlExecution?: { turn: number; promise: Promise<any> }
  private controlAction = false
  private nativePromptId?: string
  private usageByPrompt = new Map<string, Partial<TurnUsage>>()
  private lastGrokContextKey?: string
  private children = new Map<string, UASubAgent>()
  private childHistory = new Map<string, ACPHistoryProjection>()
  private questionTools = new Set<string>()
  constructor(private readonly sessionId: string, private readonly seqRef: { n: number }, private readonly agent: AgentDef, config: SessionConfig, resumeSessionId?: string, private readonly extraEnv: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv) = {}, private readonly options: {
    antigravityIdleRecycleMs?: number
    readAntigravityTranscript?: (path: string, state?: AntigravityTranscriptIncrementalState) => Promise<AntigravityTranscriptIncrementalResult>
    /** Test seam; production locates roots through the Antigravity history worker. */
    findAntigravitySessionRoots?: (id: string, home?: string) => Promise<string[]>
  } = {}) {
    super(); this.config = { ...config, permissionMode: config.permissionMode || 'full-access' }; this.nativeSessionId = resumeSessionId
  }
  private get provider(): ACPProvider {
    // Explicit mapping: a fallback to 'grok' would silently apply Grok's
    // launch arguments, permission semantics and auth detection to a provider
    // that behaves differently.
    const adapter = this.agent.adapter
    if (adapter === 'deepseek') return 'deepseek'
    if (adapter === 'kimi') return 'kimi'
    if (adapter === 'mcode') return 'mcode'
    if (adapter === 'antigravity') return 'antigravity'
    return 'grok'
  }
  private get providerLabel(): string { return this.agent.name }
  private get eventPrefix(): string { return `${this.provider}-${this.instanceId}` }
  isRunning(): boolean { return this.running || !!this.controlExecution || this.goalState?.autonomous === true || this.goalUnknown }
  supportsCommand(name: string): boolean { return this.commands.includes(name.replace(/^\//,'')) }

  async startTurn(prompt: string, attachments?: Attachment[]): Promise<void> {
    if (this.disposed) { this.emit('turnNotSubmitted', new Error('acp_runner_disposed')); return }
    this.settleTurnPromptIds()
    this.turnSubmitted = false
    this.promptWritten = false
    this.promptAccepted = false
    this.activePromptMarkers = []
    this.activePromptEchoText = ''
    if (this.isRunning()) {
      // A native MiniMax Code goal owns the session until it settles; a
      // prompt sent on top of it would be rejected by the runtime anyway.
      if (this.goalWatcher) throw tagNotSubmitted(new Error('MiniMax Code 正在执行原生 Goal，请等待 Goal 结束或先清除 Goal'))
      this.emit('turnNotSubmitted', new Error('acp_runner_busy'))
      return
    }
    this.clearAntigravityIdleRecycle()
    this.antigravityRecycleAfterTurn = false
    this.antigravityPromptStartedAt = undefined
    this.running = true; this.cancelling = false; this.activeTurn = ++this.turn
    const turn = this.activeTurn; this.resetText(); this.backgroundUnconfirmed = false
    if (this.provider === 'antigravity') {
      this.antigravityTurnAcpUsage = undefined
      this.antigravityTurnTranscriptUsage = undefined
      this.antigravityTurnHasAcpContext = false
      this.antigravityTurnAcpContextTokens = undefined
    }
    if (this.provider !== 'antigravity') { this.toolStateById.clear(); this.messageTexts.clear() }
    let delivery: AssistantMessage | undefined, submitted = false
    try {
      await this.ensureReady()
      if (!this.ownsTurn(turn) || this.cancelling) {
        this.emit('turnNotSubmitted', new Error('team_start_cancelled'))
        if (this.ownsTurn(turn)) this.finish('cancelled', turn, false, undefined, 'not-submitted')
        return
      }
      if (this.goalState?.autonomous || this.goalUnknown) throw new Error('恢复的 Grok 目标仍在活动或状态未确认，请先核对并暂停目标')
      const slash = prompt.trimStart().startsWith('/')
      if (slash && attachments?.length) throw new Error('slash 命令不能与附件同时发送')
      delivery = await prepareAssistantMessage(this.sessionId, this.config, prompt, sessionInstructions(this.config, this.sessionId), this.provider === 'antigravity' && antigravitySystemPromptSupported(this.initializeResult))
      const effective = [delivery.context, delivery.text].filter(Boolean).join('\n\n')
      const blocks = await buildTextPromptBlocks(effective, attachments, { provider:this.provider, imageAttachments:this.contract?.imageAttachments === true, fileAttachments:this.contract?.fileAttachments === true,env:typeof this.extraEnv === 'function' ? this.extraEnv() : this.extraEnv })
      if (this.provider === 'grok') assertGrokPromptSize(blocks,this.nativeSessionId!)
      if (!this.ownsTurn(turn) || this.cancelling || !this.connection || !this.nativeSessionId) {
        delivery.failed(true)
        this.emit('turnNotSubmitted', new Error('team_start_cancelled'))
        if (this.ownsTurn(turn)) this.finish('cancelled', turn, false, undefined, 'not-submitted')
        return
      }
      const connection = this.connection
      const sessionId = this.nativeSessionId
      if (this.provider === 'antigravity') {
        await this.refreshAntigravityTurnBaseline()
        if (!this.ownsTurn(turn) || this.cancelling || this.connection !== connection || this.nativeSessionId !== sessionId) {
          delivery.failed(true)
          this.emit('turnNotSubmitted', new Error('team_start_cancelled'))
          if (this.ownsTurn(turn)) this.finish('cancelled', turn, false, undefined, 'not-submitted')
          return
        }
        this.antigravityTurnStartStep = this.antigravitySettledStep
        this.antigravityTurnHasAcpContext = false
        this.antigravityTurnAcpContextTokens = undefined
      }
      // Steering is only valid for a turn this process started through
      // `session/prompt`; a turn driven by the agent itself (for example a
      // native goal kickoff) is not steerable.
      this.promptTurnId = turn
      this.promptAccepted = false
      this.promptWritten = false
      this.activePromptMarkers = this.extractPromptMarkers(prompt)
      this.activePromptEchoText = ''
      this.inputDelivery = delivery
      const requestConnection = this.connection
      if (requestConnection instanceof ACPConnection) requestConnection.resetLastRequestWriteOutcome()
      if (this.provider === 'antigravity') this.antigravityPromptStartedAt = Date.now()
      const promptRequest = requestConnection.request('session/prompt', { sessionId: this.nativeSessionId, prompt: blocks }, 0)
      const wroteToTransport = !(requestConnection instanceof ACPConnection) || !requestConnection.didLastRequestFailBeforeWrite
      submitted = wroteToTransport
      this.turnSubmitted = wroteToTransport
      this.promptWritten = wroteToTransport
      if (wroteToTransport) this.emit('promptWritten')
      // Emit the per-turn boundary only after the provider request exists: the
      // turn is then attributable to this submission.
      this.emitEvent({ type:'turn_started',payload:{ id:`${this.eventPrefix}-turn-${turn}`,threadId:this.nativeSessionId } })
      if (this.provider === 'antigravity') {
        await this.consumeAntigravityPrompts(turn, promptRequest, delivery)
        return
      }
      const result = await promptRequest
      if (!this.ownsTurn(turn)) return
      if (!record(result) || !STOP_REASONS.has(result.stopReason)) throw new Error('session/prompt 返回了无效 stopReason')
      if (typeof result._meta?.promptId === 'string' && result._meta.promptId) this.turnPromptIds.add(result._meta.promptId)
      if (!(this.cancelling || result.stopReason === 'cancelled')) this.acceptPromptDelivery(turn)
      else { delivery?.accepted(); this.inputDelivery = undefined }
      this.promptTurnId = undefined
      if (this.native?.confirmed) {
        this.emitGrokUsage(result._meta?.promptId, result._meta?.usage)
        this.emitGrokPromptContext(result._meta)
      }
      this.finish(this.cancelling || result.stopReason === 'cancelled' ? 'cancelled' : 'success',turn,false,result.stopReason)
    } catch (error: any) {
      await this.handlePromptFailure(turn, error, delivery, submitted)
    }
  }

  private rememberSettledPromptId(promptId: unknown): void {
    if (typeof promptId !== 'string' || !promptId) return
    if (this.settledPromptIds.has(promptId)) return
    this.settledPromptIds.add(promptId)
    if (this.settledPromptIds.size > 512) this.settledPromptIds.delete(this.settledPromptIds.values().next().value!)
  }

  private settleTurnPromptIds(): void {
    for (const promptId of this.turnPromptIds) this.rememberSettledPromptId(promptId)
    this.turnPromptIds.clear()
  }

  private isSettledPromptId(promptId: unknown): boolean {
    return typeof promptId === 'string' && !!promptId && this.settledPromptIds.has(promptId)
  }

  private extractPromptMarkers(prompt: string): string[] {
    const parsed = parseTeamEventPrompt(prompt)
    if (parsed.kind !== 'parsed') return []
    return parsed.payload.deliveryToken ? [parsed.payload.deliveryToken] : []
  }

  /** Mark the in-flight prompt delivery accepted on a real remote-agent signal. */
  private acceptPromptDelivery(turn = this.promptTurnId): void {
    if (turn === undefined || this.promptTurnId !== turn || !this.ownsTurn(turn) || this.promptAccepted) return
    this.promptAccepted = true
    this.inputDelivery?.accepted()
    this.inputDelivery = undefined
    this.emit('turnAccepted')
  }

  private async handlePromptFailure(turn: number, error: any, delivery?: AssistantMessage, submitted = false): Promise<void> {
    const knownNotSubmitted = !submitted || (!this.promptAccepted && isACPNotSubmittedError(error))
    delivery?.failed(knownNotSubmitted)
    this.inputDelivery = undefined
    if (this.provider === 'antigravity') {
      this.clearAntigravitySteer(new ACPTimeoutError('Antigravity 插话已发送，但原回合已结束，送达归属未确认，请核对历史后继续'))
    }
    if (!this.ownsTurn(turn)) return
    this.promptTurnId = undefined
    if (knownNotSubmitted) {
      this.turnSubmitted = false
      this.emit('turnNotSubmitted', error)
    }
    if (this.cancelling) {
      if (this.provider === 'antigravity') await this.stopping
      else this.finish('cancelled', turn, false, undefined, knownNotSubmitted ? 'not-submitted' : undefined)
      return
    }
    const detail = error instanceof ACPRemoteError && typeof error.data === 'string' ? `${error.message}: ${error.data}` : error?.message || String(error)
    const authRequired = this.provider === 'kimi' ? isKimiAuthorizationError(detail) : /MISSING_CREDENTIAL|INVALID_CREDENTIAL|\b401\b|authentication|invalid.*api.?key/i.test(detail)
    const submission = knownNotSubmitted ? 'not-submitted' as const : undefined
    if (this.provider === 'kimi' && isProviderQuotaExceeded(detail)) this.emitEvent({
      type: 'error', state: 'failed', payload: {
        message: 'Kimi Code 额度已耗尽，请等待重置或检查套餐后重试。', detail,
        ...(submission ? { nativeSubmission: submission } : {})
      }
    })
    else if (authRequired && this.provider === 'kimi') this.emitKimiAuthError(error, submission)
    else this.emitEvent({ type: 'error', state: 'failed', payload: { message: `${this.providerLabel} ACP 运行失败：${detail}`, ...(authRequired ? { authRequired: true } : {}), ...(submission ? { nativeSubmission: submission } : {}) } })
    if (this.provider === 'antigravity') await this.failAntigravity(turn, authRequired, undefined, submission)
    else this.finish('failed', turn, authRequired, undefined, submission)
  }

  /** True when an Antigravity steer was actually written to the transport. */
  hasWrittenSteer(): boolean { return !!this.antigravitySteer?.written }

  /** Confirm the in-flight steer delivery once its owner-controlled proof arrived. */
  confirmSteerDelivery(): void {
    if (this.antigravitySteer?.written) this.antigravitySteer.acknowledge()
  }

  private clearAntigravitySteer(error?: Error): void {
    const pending = this.antigravitySteer
    if (!pending) return
    this.antigravitySteer = undefined
    if (error) pending.reject(error)
  }

  private emitAntigravityTurnUsage(turn: number, usages: any[], complete = true): void {
    if (!usages.length) return
    const projected = usages.map(raw => projectAntigravityUsage(raw))
    const sumDefined = (key: 'inputTokens' | 'outputTokens' | 'cachedInputTokens' | 'cacheCreationInputTokens' | 'totalTokens' | 'reasoningTokens'): number | undefined => {
      let total = 0
      let seen = false
      for (const item of projected) {
        const value = item[key]
        if (typeof value === 'number') {
          total += value
          seen = true
        }
      }
      return seen ? total : undefined
    }
    const incomplete = projected.some(item => item.usageIsIncomplete)
    const usage: Partial<TurnUsage> = projected.length === 1
      ? projected[0]
      : {
          inputTokens: sumDefined('inputTokens'),
          outputTokens: sumDefined('outputTokens'),
          cachedInputTokens: sumDefined('cachedInputTokens'),
          cacheCreationInputTokens: sumDefined('cacheCreationInputTokens'),
          totalTokens: sumDefined('totalTokens'),
          reasoningTokens: sumDefined('reasoningTokens'),
          ...(incomplete ? { usageIsIncomplete: true } : {})
        }
    const id = this.antigravityUsageTurn === turn
      ? `${this.eventPrefix}-usage-${turn}-${++this.itemSerial}`
      : `${this.eventPrefix}-usage-${turn}`
    this.antigravityUsageTurn = turn
    const modelId = this.contract?.currentModelId
    const cost = !usage.usageIsIncomplete
      ? computeCost({ inputTokens: usage.inputTokens!, outputTokens: usage.outputTokens!, cachedInputTokens: usage.cachedInputTokens! }, modelId)
      : undefined
    this.emitEvent({
      type: 'system_notice',
      payload: {
        id,
        kind: usage.usageIsIncomplete ? 'warning' : 'usage',
        ...(usage.usageIsIncomplete ? { text: 'Antigravity 本轮用量不完整。', nativeUsage: usage } : { usage: { ...usage, modelId, cost } })
      }
    })
    if (!usage.usageIsIncomplete && typeof usage.inputTokens === 'number' && typeof usage.outputTokens === 'number' && typeof usage.cachedInputTokens === 'number') {
      const totalTokens = typeof usage.totalTokens === 'number' ? usage.totalTokens : usage.inputTokens + usage.outputTokens
      this.antigravityTurnAcpUsage = {
        turn,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        cacheCreationInputTokens: usage.cacheCreationInputTokens ?? 0,
        totalTokens,
        ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
        complete
      }
      this.lastAntigravityUsage = {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        cacheCreationInputTokens: usage.cacheCreationInputTokens ?? 0,
        totalTokens,
        ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
        ...(modelId ? { modelId } : {}),
        cost: cost ?? null,
        ...(this.antigravityTurnHasAcpContext && typeof this.antigravityTurnAcpContextTokens === 'number'
          ? { contextTokens: this.antigravityTurnAcpContextTokens } : {})
      }
    }
  }

  private syncAntigravitySessionState(): boolean {
    if (this.provider !== 'antigravity') return false
    const key = `${this.nativeSessionId ?? ''}\0${this.antigravityRoot ?? ''}`
    if (key === this.antigravitySessionKey) return false
    this.antigravitySessionKey = key
    this.antigravitySettledStep = -1
    this.antigravityTurnStartStep = -1
    this.antigravityIncremental = undefined
    this.antigravityTurnAcpUsage = undefined
    this.antigravityTurnTranscriptUsage = undefined
    this.antigravityTurnHasAcpContext = false
    this.antigravityTurnAcpContextTokens = undefined
    return true
  }

  private async readAntigravityIncremental(canCommit: () => boolean, includeRows = true): Promise<AntigravityTranscriptIncrementalResult | undefined> {
    if (this.provider !== 'antigravity' || !this.nativeSessionId || !this.antigravityRoot) return undefined
    const path = antigravityTranscriptPath(this.antigravityRoot, this.nativeSessionId)
    if (!canCommit()) return undefined
    let size: number
    try { size = (await stat(path)).size }
    catch { return undefined }
    if (!canCommit()) return undefined
    const state = this.antigravityIncremental
    let result: AntigravityTranscriptIncrementalResult
    if (this.options.readAntigravityTranscript) {
      result = await this.options.readAntigravityTranscript(path, state)
      if (!canCommit()) return undefined
    } else if (size > 64 * 1024 && (!state || size < state.byteOffset || size - state.byteOffset > 64 * 1024)) {
      const scanned = await scanAntigravityTranscriptIncremental({
        root: this.antigravityRoot,
        id: this.nativeSessionId,
        state: serializeAntigravityTranscriptIncrementalState(state),
        includeRows
      })
      if (!canCommit()) return undefined
      const next = deserializeAntigravityTranscriptIncrementalState(scanned.state)
      if (!next) return undefined
      result = { state: next, rows: scanned.rows, added: scanned.added, maxStepIndex: scanned.maxStepIndex, grew: scanned.grew, reset: scanned.reset }
    } else {
      result = await readAntigravityTranscriptIncremental(path, state, { includeRows })
      if (!canCommit()) return undefined
    }
    this.antigravityIncremental = result.state
    return result
  }

  private resolveAntigravityCandidateRoots(id: string, home: string, preferredRoot?: string): Promise<string[]> {
    return candidateAntigravityRoots(id, home, {
      preferredRoot,
      sessionId: this.sessionId,
      locate: this.options.findAntigravitySessionRoots
    })
  }

  /**
   * The turn baseline only feeds best-effort usage reconciliation, so a failed
   * history read must never break the turn itself (matching the sibling backfill).
   */
  private async refreshAntigravityTurnBaseline(): Promise<void> {
    try {
      this.syncAntigravitySessionState()
      const result = await this.readAntigravityIncremental(() => this.provider === 'antigravity' && !this.disposed, false)
      if (!result) return
      this.antigravitySettledStep = result.reset ? result.maxStepIndex : Math.max(this.antigravitySettledStep, result.maxStepIndex)
      this.antigravityTurnStartStep = this.antigravitySettledStep
      this.antigravityIncremental = clearAntigravityTranscriptIncrementalRows(result.state, this.antigravitySettledStep)
    } catch (error) {
      diagnostics.record({
        category: 'app_runtime',
        level: 'warn',
        source: 'antigravity-history',
        agentId: 'antigravity',
        sessionId: this.sessionId,
        code: 'turn_baseline_read_failed',
        message: `Antigravity 回合基线读取失败，已跳过用量基线：${error instanceof Error ? error.message : String(error)}`,
        sample: runtimeDiagnosticSample(error, { nativeSessionId: this.nativeSessionId, root: this.antigravityRoot })
      })
    }
  }

  /**
   * Antigravity's ACP prompt result omits usage in several paths, and native
   * background work continues after it returns. The incremental transcript
   * cursor is the authoritative reconciliation source; a settlement always
   * runs before finish, even when the file did not grow.
   */
  private async backfillAntigravityTurnUsage(turn: number, canCommit: () => boolean = () => this.ownsTurn(turn)): Promise<void> {
    try {
      if (this.provider !== 'antigravity' || !this.nativeSessionId || !this.antigravityRoot || !canCommit()) return
      this.syncAntigravitySessionState()
      const read = await this.readAntigravityIncremental(canCommit)
      if (!read || !canCommit()) return
      const settled = read.reset ? -1 : this.antigravitySettledStep
      const turnStart = read.reset ? -1 : this.antigravityTurnStartStep
      const summary = summarizeAntigravityTranscriptSteps(read.rows, {
        afterStepIndex: turnStart,
        fallbackModel: this.contract?.currentModelId
      })
      const maxStepIndex = Math.max(settled, read.maxStepIndex, summary?.maxStepIndex ?? -1)
      const previousTranscript = this.antigravityTurnTranscriptUsage?.turn === turn ? this.antigravityTurnTranscriptUsage : undefined
      const transcript = summary ? {
        turn,
        inputTokens: (previousTranscript?.inputTokens ?? 0) + summary.inputTokens,
        outputTokens: (previousTranscript?.outputTokens ?? 0) + summary.outputTokens,
        cachedInputTokens: (previousTranscript?.cachedInputTokens ?? 0) + summary.cachedInputTokens,
        cacheCreationInputTokens: (previousTranscript?.cacheCreationInputTokens ?? 0) + summary.cacheCreationInputTokens,
        ...(previousTranscript?.reasoningTokens !== undefined || summary.reasoningTokens !== undefined
          ? { reasoningTokens: (previousTranscript?.reasoningTokens ?? 0) + (summary.reasoningTokens ?? 0) } : {}),
        cost: previousTranscript?.cost === null || summary.cost === null ? null : (previousTranscript?.cost ?? 0) + summary.cost,
        ...(summary.modelId || previousTranscript?.modelId ? { modelId: summary.modelId ?? previousTranscript?.modelId } : {}),
        ...(summary.lastStepContextTokens !== undefined || previousTranscript?.lastStepContextTokens !== undefined
          ? { lastStepContextTokens: summary.lastStepContextTokens ?? previousTranscript?.lastStepContextTokens } : {})
      } : previousTranscript
      if (transcript) this.antigravityTurnTranscriptUsage = transcript
      const modelId = transcript?.modelId ?? this.contract?.currentModelId
      const emitted = this.antigravityTurnAcpUsage?.turn === turn ? this.antigravityTurnAcpUsage : undefined
      if (transcript && canCommit()) {
        const deltaInput = Math.max(0, transcript.inputTokens - (emitted?.inputTokens ?? 0))
        const deltaOutput = Math.max(0, transcript.outputTokens - (emitted?.outputTokens ?? 0))
        const deltaCached = Math.min(deltaInput, Math.max(0, transcript.cachedInputTokens - (emitted?.cachedInputTokens ?? 0)))
        const deltaCacheWrite = Math.max(0, transcript.cacheCreationInputTokens - (emitted?.cacheCreationInputTokens ?? 0))
        const deltaReasoning = transcript.reasoningTokens === undefined && emitted?.reasoningTokens === undefined
          ? undefined : Math.max(0, (transcript.reasoningTokens ?? 0) - (emitted?.reasoningTokens ?? 0))
        if (deltaInput > 0 || deltaOutput > 0) {
          const totalTokens = deltaInput + deltaOutput
          const cost = computeCost({ inputTokens: deltaInput, outputTokens: deltaOutput, cachedInputTokens: deltaCached }, modelId)
          this.emitEvent({
            type: 'system_notice',
            payload: {
              id: `${this.eventPrefix}-usage-${turn}-${++this.itemSerial}`,
              kind: 'usage',
              usage: {
                inputTokens: deltaInput,
                outputTokens: deltaOutput,
                cachedInputTokens: deltaCached,
                cacheCreationInputTokens: deltaCacheWrite,
                totalTokens,
                ...(deltaReasoning !== undefined ? { reasoningTokens: deltaReasoning } : {}),
                ...(modelId ? { modelId } : {}),
                cost
              }
            }
          })
          const accumulated = {
            turn,
            inputTokens: (emitted?.inputTokens ?? 0) + deltaInput,
            outputTokens: (emitted?.outputTokens ?? 0) + deltaOutput,
            cachedInputTokens: (emitted?.cachedInputTokens ?? 0) + deltaCached,
            cacheCreationInputTokens: (emitted?.cacheCreationInputTokens ?? 0) + deltaCacheWrite,
            totalTokens: (emitted?.totalTokens ?? 0) + totalTokens,
            ...(emitted?.reasoningTokens !== undefined || deltaReasoning !== undefined
              ? { reasoningTokens: (emitted?.reasoningTokens ?? 0) + (deltaReasoning ?? 0) } : {}),
            complete: emitted?.complete ?? false
          }
          this.antigravityTurnAcpUsage = accumulated
          this.lastAntigravityUsage = {
            inputTokens: transcript.inputTokens,
            outputTokens: transcript.outputTokens,
            cachedInputTokens: transcript.cachedInputTokens,
            cacheCreationInputTokens: transcript.cacheCreationInputTokens,
            totalTokens: transcript.inputTokens + transcript.outputTokens,
            ...(transcript.reasoningTokens !== undefined ? { reasoningTokens: transcript.reasoningTokens } : {}),
            ...(modelId ? { modelId } : {}),
            cost: transcript.cost
          }
        }
      }
      if (transcript && typeof transcript.lastStepContextTokens === 'number' && transcript.lastStepContextTokens > 0 && canCommit()) {
        if (!this.antigravityTurnHasAcpContext) {
          this.emitEvent({
            type: 'system_notice',
            payload: {
              id: `${this.eventPrefix}-context-${turn}`,
              kind: 'context',
              usage: { contextTokens: transcript.lastStepContextTokens, ...(modelId ? { modelId } : {}) }
            }
          })
          this.antigravityTurnHasAcpContext = true
          this.antigravityTurnAcpContextTokens = transcript.lastStepContextTokens
        }
        if (this.lastAntigravityUsage) {
          this.lastAntigravityUsage = {
            ...this.lastAntigravityUsage,
            contextTokens: this.antigravityTurnHasAcpContext
              ? this.antigravityTurnAcpContextTokens ?? transcript.lastStepContextTokens
              : transcript.lastStepContextTokens
          }
        }
      }
      if (canCommit()) {
        this.antigravitySettledStep = maxStepIndex
        this.antigravityTurnStartStep = Math.max(turnStart, this.antigravitySettledStep)
        this.antigravityIncremental = clearAntigravityTranscriptIncrementalRows(read.state, this.antigravitySettledStep)
      }
    } catch {
      // Usage backfill is best-effort and must never break the turn lifecycle.
    }
  }

  private async consumeAntigravityPrompts(turn: number, promptRequest: Promise<any>, initialDelivery?: AssistantMessage): Promise<void> {
    const usages: any[] = []
    let promptCount = 0
    let missingUsageCount = 0
    let delivery = initialDelivery
    try {
      let result: any
      while (true) {
        result = await promptRequest
        if (!this.ownsTurn(turn)) return
        promptCount++
        if (!record(result) || result.usage === undefined) missingUsageCount++
        else usages.push(result.usage)
        const pendingSteer = this.antigravitySteer?.turn === turn ? this.antigravitySteer : undefined
        if (pendingSteer && pendingSteer.request !== promptRequest) {
          if (this.cancelling || !record(result) || result.stopReason !== 'end_turn') {
            this.antigravitySteer = undefined
            pendingSteer.reject(new ACPTimeoutError('Antigravity 插话已发送，但原回合已结束，送达归属未确认，请核对历史后继续'))
            break
          }
          this.acceptPromptDelivery(turn)
          delivery = undefined
          promptRequest = pendingSteer.request
          // A team-event steer is only confirmed by its own RPC result; keep the
          // pending handshake so the main turn's end_turn cannot accept it early.
          if (!pendingSteer.requireConfirmation) {
            this.antigravitySteer = undefined
            pendingSteer.acknowledge()
          }
          continue
        }
        break
      }
      if (this.cancelling) { this.promptTurnId = undefined; await this.stopping; return }
      if (!record(result) || !STOP_REASONS.has(result.stopReason)) throw new Error('session/prompt 返回了无效 stopReason')
      if (typeof result._meta?.promptId === 'string' && result._meta.promptId) this.turnPromptIds.add(result._meta.promptId)
      if (result.stopReason !== 'cancelled' && result.stopReason !== 'refusal') this.acceptPromptDelivery(turn)
      else { delivery?.accepted(); this.inputDelivery = undefined }
      this.promptTurnId = undefined
      delivery = undefined
      const usageComplete = promptCount > 0 && missingUsageCount === 0 && usages.length === promptCount &&
        usages.every(raw => !projectAntigravityUsage(raw).usageIsIncomplete)
      this.emitAntigravityTurnUsage(turn, usages, usageComplete)
      if (result.stopReason === 'end_turn' &&
        (this.antigravityIdle || this.backgroundUnconfirmed || this.hasAntigravityWork())) {
        this.settleText()
        this.markAntigravityBackground()
        this.watchAntigravityIdle()
        return
      }
      const stoppedEarly = ['refusal', 'max_tokens', 'max_turn_requests'].includes(result.stopReason)
      if (stoppedEarly) {
        this.emitEvent({ type: 'system_notice', payload: { kind: 'warning', text: `Antigravity 已停止本轮：${result.stopReason === 'refusal' ? 'Agent 拒绝继续' : result.stopReason === 'max_tokens' ? '达到 token 上限' : '达到模型请求次数上限'}。`, stopReason: result.stopReason } })
        await this.failAntigravity(turn, false, result.stopReason)
        return
      }
      if (result.stopReason === 'cancelled') {
        this.interrupt(); await this.stopping
        return
      }
      const connection = this.connection
      const canCommit = () => this.ownsTurn(turn) && !this.cancelling && this.connection === connection
      await this.backfillAntigravityTurnUsage(turn, canCommit)
      if (!canCommit()) return
      this.finish('success', turn, false, result.stopReason)
    } catch (error: any) {
      await this.handlePromptFailure(turn, error, delivery, true)
    }
  }
  interrupt(): void {
    this.clearAntigravityIdleRecycle()
    if (this.provider === 'antigravity' && this.running) {
      if (this.stopping) return
      this.cancelling = true
      this.antigravityIdleWatch?.abort()
      const turn = this.activeTurn
      this.stopping = this.stopAntigravity(turn).finally(() => { this.stopping = undefined })
      return
    }
    if (!this.running && !this.controlExecution) {
      if (this.goalState?.autonomous) void this.updateGoal({action:'pause'}).catch(error => this.nativeFailure('goal',error))
      return
    }
    const turn = this.activeTurn; this.cancelling = true
    if (!this.connection || !this.nativeSessionId || this.connecting) {
      this.closeConnection()
      if (!this.turnSubmitted) this.emit('turnNotSubmitted', new Error('team_start_cancelled'))
      this.finish('cancelled', turn, false, undefined, this.turnSubmitted ? undefined : 'not-submitted')
      return
    }
    try { this.connection.notify('session/cancel',{ sessionId:this.nativeSessionId }) } catch {
      this.closeConnection()
      if (!this.turnSubmitted) this.emit('turnNotSubmitted', new Error('team_start_cancelled'))
      this.finish('cancelled', turn, false, undefined, this.turnSubmitted ? undefined : 'not-submitted')
      return
    }
    this.retirePending('cancelled')
    if (this.goalWatcher) {
      // session/cancel only aborts ACP prompt turns; autonomous Goals need
      // the runtime's own pause operation before the local turn can end.
      this.stopWatchingMCodeGoal()
      void this.mcodeGoalRequest('mcode/session/goal/patch', { status: 'paused' }).then(result => {
        if (!this.ownsTurn(turn)) return
        const goal = this.projectMCodeGoal(result?.goal)
        if (goal?.autonomous) throw new Error('MiniMax Code 未确认 Goal 已暂停')
        this.emit('goalChanged', goal)
        this.finish('cancelled', turn)
      }).catch(error => {
        if (!this.ownsTurn(turn)) return
        this.closeConnection()
        this.emitEvent({ type: 'error', state: 'failed', payload: { message: `MiniMax Code Goal 停止未确认：${String(error)}` } })
        this.finish('failed', turn)
      })
      return
    }
    if (this.cancelTimer) clearTimeout(this.cancelTimer)
    this.cancelTimer = setTimeout(() => { if (this.activeTurn === turn && (this.running || this.controlExecution)) { this.goalUnknown = !!this.controlExecution; this.closeConnection(); if (!this.turnSubmitted) this.emit('turnNotSubmitted', new Error('team_start_cancelled')); this.finish('cancelled',turn,false,undefined,this.turnSubmitted ? undefined : 'not-submitted') } },CANCEL_TIMEOUT_MS)
    this.cancelTimer.unref?.()
  }
  private async stopAntigravity(turn: number): Promise<void> {
    const connection = this.connection
    try {
      this.clearAntigravitySteer(new ACPTimeoutError('Antigravity 插话已发送，但原回合已结束，送达归属未确认，请核对历史后继续'))
      if (connection && this.nativeSessionId) {
        try { connection.notify('session/cancel', { sessionId: this.nativeSessionId }) } catch { /* Still close and verify the owned process tree. */ }
        this.retirePending('cancelled')
        if (advertisedACPCapability(this.initializeResult?.agentCapabilities?.sessionCapabilities?.close)) {
          await connection.request('session/close', { sessionId: this.nativeSessionId }, 2000).catch(() => {})
        }
      }
      this.closeConnection()
      await this.ready?.catch(() => {})
      await this.closing
      await this.backfillAntigravityTurnUsage(turn, () => this.ownsTurn(turn))
      if (!this.ownsTurn(turn)) return
      if (!this.turnSubmitted) this.emit('turnNotSubmitted', new Error('team_start_cancelled'))
      this.finish('cancelled', turn, false, 'cancelled', this.turnSubmitted ? undefined : 'not-submitted')
    } catch (error) {
      this.emitEvent({ type:'error', state:'failed', payload:{ message:`Antigravity 停止未确认：${String(error)}` } })
      this.finish('failed', turn)
    }
  }
  private async failAntigravity(turn: number, authRequired = false, stopReason?: string, nativeSubmission?: 'not-submitted' | 'unknown'): Promise<void> {
    this.closeConnection()
    try { await this.closing }
    catch { this.emitEvent({type:'error',state:'failed',payload:{message:'Antigravity 连接已断开，但后台进程清理未确认，请检查后再重试。'}}) }
    await this.backfillAntigravityTurnUsage(turn, () => this.ownsTurn(turn))
    if (!this.ownsTurn(turn)) return
    this.finish('failed',turn,authRequired,stopReason,nativeSubmission)
  }
  private markAntigravityBackground(): void {
    if (this.backgroundUnconfirmed || this.cancelling || this.disposed) return
    this.clearAntigravityIdleRecycle()
    const revived = !this.running
    if (revived) {
      this.antigravityRecycleAfterTurn = false
      this.antigravityPromptStartedAt = undefined
      this.running = true
      this.activeTurn = ++this.turn
      this.antigravityTurnStartStep = this.antigravitySettledStep
      this.antigravityTurnAcpUsage = undefined
      this.antigravityTurnTranscriptUsage = undefined
      this.antigravityTurnHasAcpContext = false
      this.antigravityTurnAcpContextTokens = undefined
      this.resetText()
      this.emitEvent({ type:'turn_started', payload:{ id:`${this.eventPrefix}-turn-${this.activeTurn}`, threadId:this.nativeSessionId, background:true } })
    }
    this.backgroundUnconfirmed = true
    this.emitAntigravityBackgroundNotice(!!this.antigravityIdle)
    this.emit('activity', { pendingRequests:this.pending.size > 0 })
    if (revived) this.watchAntigravityIdle()
  }
  private emitAntigravityBackgroundNotice(confirming: boolean): void {
    this.emitEvent({ type:'system_notice', payload:{ id:`${this.eventPrefix}-background-${this.activeTurn}`, kind:confirming ? 'info' : 'warning',
      text:confirming ? 'Antigravity 正在确认本轮整体结束，后续消息与审批会继续显示，完成后自动收尾。'
        : 'Antigravity 后台结束尚未确认，后续消息与审批会继续显示；队列暂不自动推进，可点击停止结束后台工作。',
      backgroundUnconfirmed:true } })
  }
  private hasAntigravityWork(): boolean {
    return this.pending.size > 0 || [...this.toolStateById.values()].some(tool => !['completed','failed','cancelled'].includes(tool.status))
  }
  private watchAntigravityIdle(): void {
    const client = this.antigravityIdle, connection = this.connection, turn = this.activeTurn
    if (!client || !connection || this.antigravityIdleWatch || this.cancelling || this.disposed) return
    const controller = new AbortController()
    this.antigravityIdleWatch = controller
    const current = () => !controller.signal.aborted && this.connection === connection && this.ownsTurn(turn) && !this.cancelling
    // The executor can record a terminal quota failure while its idle RPC keeps
    // timing out, or only after an idle response has already been delivered. The
    // warning alone can also be ordinary model text, so both settle paths verify
    // the native error step before committing success.
    const commitQuotaIfFailed = async (activity: number): Promise<'committed' | 'retry' | 'none'> => {
      if (!this.antigravityRecycleAfterTurn || this.antigravityPromptStartedAt === undefined || this.promptTurnId !== undefined) return 'none'
      const quotaFailed = await client.hasQuotaFailure(this.antigravityPromptStartedAt, controller.signal)
      if (quotaFailed) await nextEventLoop()
      if (!current()) return 'committed'
      if (!quotaFailed) return 'none'
      if (activity !== this.antigravityActivity || this.promptTurnId !== undefined) return 'retry'
      const canCommitQuota = () => current() && activity === this.antigravityActivity && this.promptTurnId === undefined
      await this.backfillAntigravityTurnUsage(turn, canCommitQuota)
      if (!current()) return 'committed'
      if (!canCommitQuota()) return 'retry'
      this.finish('failed', turn, false, 'quota_exhausted')
      return 'committed'
    }
    void (async () => {
      let retryDelay = 0
      while (current()) {
        const activity = this.antigravityActivity
        const initialQuota = await commitQuotaIfFailed(activity)
        if (initialQuota === 'committed') return
        if (initialQuota === 'retry') continue
        const result = await client.wait(controller.signal)
        // Native HTTP and ACP stdout are separate channels. Drain already
        // delivered ACP updates, then reconfirm if messages/answers arrived.
        await nextEventLoop()
        if (!current()) return
        if (result === 'unavailable') {
          // A failed query/ownership check is not a permanent loss of the
          // endpoint. Keep receiving ACP and retry even if no more events arrive.
          if (!retryDelay) this.emitAntigravityBackgroundNotice(false)
          retryDelay = Math.min(retryDelay ? retryDelay * 2 : 1000,10_000)
          await delay(retryDelay,undefined,{signal:controller.signal})
          continue
        }
        if (retryDelay) { retryDelay = 0; this.emitAntigravityBackgroundNotice(true) }
        if (result === 'idle' && activity === this.antigravityActivity && this.promptTurnId === undefined && !this.hasAntigravityWork()) {
          // An idle response only proves the executor is quiet; the terminal error
          // step may have landed in the meantime, so re-verify before success.
          const idleQuota = await commitQuotaIfFailed(activity)
          if (idleQuota === 'committed') return
          if (idleQuota === 'retry') continue
          if (!current() || activity !== this.antigravityActivity || this.promptTurnId !== undefined || this.hasAntigravityWork()) continue
          const canCommitIdle = () => current() && activity === this.antigravityActivity && this.promptTurnId === undefined && !this.hasAntigravityWork()
          await this.backfillAntigravityTurnUsage(turn, canCommitIdle)
          if (!current()) return
          if (!canCommitIdle()) continue
          this.finish('success',turn,false,'end_turn')
          return
        }
        // Throttle only; elapsed time is never evidence of completion.
        await delay(100,undefined,{signal:controller.signal})
      }
    })().catch(() => {
      if (current()) this.emitAntigravityBackgroundNotice(false)
    }).finally(() => {
      if (this.antigravityIdleWatch === controller) this.antigravityIdleWatch = undefined
    })
  }
  private resetAntigravityIdle(): void {
    this.antigravityConnectionAbort?.abort()
    this.antigravityConnectionAbort = undefined
    this.antigravityIdleWatch?.abort()
    this.antigravityIdleWatch = undefined
    this.antigravityIdle = undefined
    this.clearAntigravitySteer(new ACPTimeoutError('Antigravity 插话已发送，但原回合已结束，送达归属未确认，请核对历史后继续'))
  }
  private settleOpenTools(state: 'cancelled' | 'failed'): void {
    for (const tool of this.toolStateById.values()) {
      if (!['completed','failed','cancelled'].includes(tool.status)) this.pushTool({ toolCallId:tool.toolCallId, status:state })
    }
  }
  private get antigravityIdleRecycleMs(): number {
    return this.options.antigravityIdleRecycleMs ?? ANTIGRAVITY_IDLE_RECYCLE_MS
  }
  private clearAntigravityIdleRecycle(): void {
    if (this.antigravityIdleRecycleTimer) clearTimeout(this.antigravityIdleRecycleTimer)
    this.antigravityIdleRecycleTimer = undefined
  }
  private canRecycleIdleAntigravity(connection: ACPConnection | null): connection is ACPConnection {
    return this.provider === 'antigravity' &&
      !!connection &&
      this.connection === connection &&
      !this.disposed &&
      !this.connecting &&
      !this.applyingConfig &&
      !this.running &&
      !this.isRunning() &&
      !this.stopping &&
      !this.backgroundUnconfirmed &&
      !this.antigravityIdleWatch &&
      this.pending.size === 0 &&
      !this.hasAntigravityWork()
  }
  private scheduleAntigravityIdleRecycle(): void {
    this.clearAntigravityIdleRecycle()
    const ttl = this.antigravityIdleRecycleMs
    const connection = this.connection
    if (!Number.isFinite(ttl) || ttl <= 0 || !this.canRecycleIdleAntigravity(connection)) return
    const timer = setTimeout(() => {
      if (this.antigravityIdleRecycleTimer === timer) this.antigravityIdleRecycleTimer = undefined
      if (!this.canRecycleIdleAntigravity(connection)) return
      this.retireAntigravityConnection()
    }, ttl)
    timer.unref?.()
    this.antigravityIdleRecycleTimer = timer
  }
  private retireAntigravityConnection(): void {
    this.clearAntigravityIdleRecycle()
    this.antigravityRecycleAfterTurn = false
    const connection = this.connection
    if (!connection || this.provider !== 'antigravity') return
    this.connectionEpoch++
    this.resetAntigravityIdle()
    this.connection = null
    const releaseSession = this.releaseConnectionSession
    this.releaseConnectionSession = undefined
    const nativeSessionId = this.nativeSessionId
    const canCloseSession = !!nativeSessionId && advertisedACPCapability(this.initializeResult?.agentCapabilities?.sessionCapabilities?.close)
    this.closing = (async () => {
      if (canCloseSession) await connection.request('session/close', { sessionId: nativeSessionId }, 2000).catch(() => {})
      await connection.closeAndWait()
      releaseSession?.()
    })()
    void this.closing.catch(() => {})
  }
  private closeConnection(): void {
    this.clearAntigravityIdleRecycle()
    this.antigravityRecycleAfterTurn = false
    this.connectionEpoch++
    this.resetAntigravityIdle()
    const connection = this.connection; this.connection = null
    const releaseSession = this.releaseConnectionSession
    this.releaseConnectionSession = undefined
    if (this.native?.confirmed) {this.native.confirmed = false;this.updateContract({});this.emit('contract',cloneContract(this.contract))}
    if (connection) { this.closing = connection.closeAndWait().then(() => { releaseSession?.() }); void this.closing.catch(() => {}) }
  }
  dispose(): void {
    this.disposed = true
    this.clearAntigravityIdleRecycle()
    this.antigravityRecycleAfterTurn = false
    if (this.provider === 'antigravity' && this.running) this.interrupt()
    else {
      if (this.running) this.finish('cancelled',this.activeTurn)
      this.retirePending('cancelled'); this.closeConnection()
    }
    for (const unsubscribe of this.authLoginUnsubscribes) unsubscribe()
    this.authLoginUnsubscribes.clear()
  }
  async disposeAndWait(): Promise<void> {
    if (this.provider === 'antigravity' && this.running) { this.interrupt(); await this.stopping }
    const connection = this.connection
    if (!this.running && this.nativeSessionId && advertisedACPCapability(this.initializeResult?.agentCapabilities?.sessionCapabilities?.close)) await connection?.request('session/close',{sessionId:this.nativeSessionId},2000).catch(() => {})
    this.dispose(); await this.ready?.catch(() => {}); await this.closing
    if (this.provider === 'grok') await flushGrokChildHistory()
  }
  async updateConfig(config: SessionConfig): Promise<{ config: SessionConfig; contract?: GrokACPContract }> {
    assertACPProviderConfig(this.provider,config)
    if (this.isRunning()) throw new Error('ACP 运行中不能更新配置')
    if (!this.connection && JSON.stringify(config) === JSON.stringify(this.config)) return { config:{...this.config}, contract:cloneContract(this.contract) }
    this.clearAntigravityIdleRecycle()
    const previous = this.config, contract = cloneContract(this.contract)
    this.config = { ...config }
    try {
      if (this.provider === 'mcode') {
        // The context window lives in MiniMax Code's own configuration and a
        // running process never re-reads it, so a changed window needs a fresh
        // process; the session itself continues through session/load.
        const changed = await this.applyMCodeContextWindow(config)
        if (changed) { this.closeConnection(); await this.ensureReady(true) }
        else if (this.connection) await this.applyConfig(true)
        else await this.ensureReady(true)
      }
      else if (this.provider === 'antigravity' && (config.permissionMode !== previous.permissionMode || JSON.stringify(config.roleSnapshot) !== JSON.stringify(previous.roleSnapshot))) {
        this.closeConnection(); await this.ensureReady(true)
      }
      else if (this.connection) await this.applyConfig(true)
      else await this.ensureReady(true)
      this.scheduleAntigravityIdleRecycle()
      return { config:{...this.config},contract:cloneContract(this.contract) }
    } catch (error) {
      this.config = previous; this.contract = contract; this.closeConnection(); throw error
    }
  }

  /**
   * Persist the context window MiniMax Code should use for the selected model.
   * Returns true when the native configuration changed and the process has to
   * be replaced for the new window to take effect.
   */
  private async applyMCodeContextWindow(config: SessionConfig): Promise<boolean> {
    if (this.provider !== 'mcode') return false
    const catalog = this.mcodeCatalog
    const modelId = mcodeModelIdOf(config.model)
    const meta = modelId ? catalog?.models.get(modelId) : undefined
    if (!modelId || !meta) return false
    const target = config.maxMode ? meta.maxContextWindow : meta.defaultContextWindow
    if (!target || !meta.contextWindowOptions?.includes(target)) {
      // The selected model has no larger window: a remembered Max choice must
      // not linger on a model that cannot honour it.
      if (config.maxMode) delete this.config.maxMode
      return false
    }
    if (mcodeContextLimit(catalog, modelId) === target) return false
    await writeMCodeContextLimit(modelId, target, { catalog })
    this.mcodeCatalog = readMCodeCatalogSync()
    return true
  }
  restoreConfigAfterFailedCommit(config: SessionConfig, contract?: SessionAgentContract): void {
    if (this.running) throw new Error('无法恢复运行中的 ACP 配置')
    this.config = {...config}; this.contract = cloneContract(contract as GrokACPContract | undefined); this.closeConnection()
  }
  async setCollaborationMode(mode: 'default' | 'plan'): Promise<void> { await this.updateConfig({...this.config,collaborationMode:mode}) }
  respondResult(requestId: string, answer: any): { handled: boolean; hasPendingRequests: boolean } {
    const pending = this.pending.get(requestId)
    if (!pending || pending.connection !== this.connection || (pending.childId ? this.children.get(pending.childId)?.status !== 'running' : pending.turn !== this.activeTurn || !this.isRunning()) || this.cancelling) return {handled:false,hasPendingRequests:this.pending.size > 0}
    if (this.provider === 'antigravity') this.antigravityActivity++
    if (pending.kind === 'question') {
      // A team member auto-decline arrives as an explicit action; ACP questions
      // cancel through their outcome channel.
      const reply = ['decline', 'cancel'].includes(answer?.action)
        ? { outcome: 'cancelled' as const }
        : validateGrokQuestionReply(pending.fields!, answer)
      pending.connection.respond(pending.rpcId,reply)
      clearTimeout(pending.timer); this.pending.delete(requestId)
      this.emitEvent({type:'approval_request',state:reply.outcome === 'cancelled' ? 'cancelled' : 'success',payload:{requestId,resolved:true}})
      return {handled:true,hasPendingRequests:this.pending.size > 0}
    }
    if (pending.kind === 'elicitation') {
      // Elicitation replies use a different wire shape than permission
      // requests: {action:'accept', content:{[prop]: value}}.
      const action = answer?.action === 'accept' ? 'accept' : answer?.action === 'cancel' ? 'cancel' : 'decline'
      const content = action === 'accept' && record(answer?.content) ? answer.content : null
      if (action === 'accept') validateQuestionAnswer('elicitation', pending.fields || [], { content })
      try { pending.connection.respond(pending.rpcId, { action, ...(content ? { content } : {}) }) } catch { return {handled:false,hasPendingRequests:true} }
      this.pending.delete(requestId)
      this.emitEvent({type:'approval_request',state:action === 'accept' ? 'success' : 'cancelled',payload:{requestId,resolved:true}})
      return {handled:true,hasPendingRequests:this.pending.size > 0}
    }
    const optionId = answer?.outcome?.outcome === 'selected' ? answer.outcome.optionId : undefined
    const outcome = pending.optionIds.has(optionId) ? {outcome:'selected',optionId} : {outcome:'cancelled'}
    try { pending.connection.respond(pending.rpcId,{outcome}) } catch { return {handled:false,hasPendingRequests:true} }
    this.pending.delete(requestId)
    this.emitEvent({type:'approval_request',state:'success',payload:{requestId,resolved:true}})
    return {handled:true,hasPendingRequests:this.pending.size > 0}
  }
  /**
   * MiniMax Code asks for structured input (for example the Plan-mode review)
   * through `elicitation/create`. It carries a JSON schema instead of permission
   * options, so it must be surfaced as a question rather than an approval.
   */
  private handleElicitation(connection: ACPConnection, message: ACPJsonRpcMessage): void {
    const params = message.params
    const rpcId = message.id
    if (rpcId === undefined) return
    if (connection !== this.connection || (!this.running && this.provider !== 'antigravity') || this.cancelling || this.connecting || params?.sessionId !== this.nativeSessionId || params.mode && params.mode !== 'form') {
      connection.respondError(rpcId, -32602, 'Invalid or inactive elicitation request')
      return
    }
    const schema = record(params?.requestedSchema) ? params.requestedSchema : undefined
    const properties = schema && record(schema.properties) ? schema.properties : {}
    if (!schema || schema.type !== undefined && schema.type !== 'object' || !Object.keys(properties).length || Object.keys(properties).length > 100 || this.pending.size >= 32 ||
      Object.values(properties).some((prop:any) => !record(prop) || !['string','number','integer','boolean','array'].includes(prop.type) ||
        prop.type === 'array' && (!record(prop.items) ||
          !(prop.items.type === 'string' && Array.isArray(prop.items.enum) || prop.items.type === undefined && Array.isArray(prop.items.anyOf)))) ||
      schema.required != null && (!Array.isArray(schema.required) || schema.required.some((key:unknown) => typeof key !== 'string' || !Object.hasOwn(properties,key)))) {
      connection.respondError(rpcId, -32602, 'Unsupported elicitation schema')
      return
    }
    if (this.provider === 'antigravity' && this.promptTurnId === undefined) this.markAntigravityBackground()
    if (this.provider === 'antigravity') this.antigravityActivity++
    const requestId = `${this.eventPrefix}_${this.activeTurn}_${++this.itemSerial}`
    this.pending.set(requestId, { rpcId, connection, turn: this.activeTurn, optionIds: new Set(), kind: 'elicitation', fields:normalizeQuestions('elicitation',params) })
    this.emitEvent({
      type: 'approval_request',
      state: 'pending',
      payload: { id: requestId, requestId, kind: 'elicitation', method: message.method, params: { ...params, requestedSchema: schema } }
    })
  }
  getSubAgentItems(id: string, _trusted?: {nativeTaskId:string;parentNativeSessionId:string}): UAEvent[] {
    if (this.provider === 'mcode') throw unsupported()
    if (!this.children.has(id)) throw new Error('Grok 子 Agent 不属于当前会话')
    return structuredClone(this.childHistory.get(id)?.events || [])
  }
  async readNativeImage(_request: {eventSeq:number;blockIndex:number;toolResult?:boolean;childSessionId?:string}): Promise<string | null> { throw unsupported() }
  async getGoal(): Promise<GoalState | undefined> {
    if (this.provider === 'mcode') {
      await this.ensureReady()
      if (!this.mcodeGoalSupported()) throw unsupported()
      const result = await this.mcodeGoalRequest('mcode/session/goal/get', {})
      return this.projectMCodeGoal(result?.goal)
    }
    await this.ensureReady()
    if (!this.grokControls) throw unsupported()
    try {
      const goal = await this.grokControls.getGoal(); this.goalUnknown = false; this.goalStateVerified = true
      if (this.native) this.native.capabilities.goal = {status:'unknown'}
      this.updateContract({});this.emit('contract',cloneContract(this.contract));return goal
    }
    catch(error) { this.goalUnknown = !!this.goalState || !!this.controlExecution; this.nativeFailure('goal',error); throw error }
  }
  async setGoal(request: {objective:string;tokenBudget?:number;maxRounds?:number}): Promise<GoalState> {
    if (this.provider === 'mcode') {
      await this.ensureReady()
      if (!this.mcodeGoalSupported()) throw unsupported()
      const result = await this.mcodeGoalRequest('mcode/session/goal/create', {
        objective: request.objective,
        ...(request.tokenBudget === undefined ? {} : { tokenBudget: request.tokenBudget })
      })
      const goal = this.projectMCodeGoal(result?.goal)
      if (!goal) throw new Error('MiniMax Code 未返回 Goal 状态')
      // `mcode/session/goal/create` starts the goal inside the runtime: the
      // session enters an active Turn without UniAgent sending a prompt. The
      // runner therefore has to own a turn of its own, otherwise the goal's
      // `session/update` stream and any permission request it raises would be
      // dropped as "not running".
      this.beginGoalTurn()
      this.watchMCodeGoal()
      this.publishMCodeGoal(goal)
      return goal
    }
    await this.ensureReady(); this.requireNative('goal')
    if (this.isRunning() || this.controlAction) throw new Error('Grok 当前仍有原生执行，请先暂停或核对状态')
    return this.controlGoal(() => this.grokControls!.setGoal(request))
  }
  async updateGoal(request: NativeGoalUpdate): Promise<GoalState | undefined> {
    if (this.provider === 'mcode') {
      await this.ensureReady()
      if (!this.mcodeGoalSupported()) throw unsupported()
      if (request.action === 'clear') {
        await this.mcodeGoalRequest('mcode/session/goal/clear', {})
        this.publishMCodeGoal(undefined)
        return undefined
      }
      if (request.action === 'edit') {
        const result = await this.mcodeGoalRequest('mcode/session/goal/patch', {
          ...(request.objective === undefined ? {} : { objective: request.objective }),
          ...(request.tokenBudget === undefined ? {} : { tokenBudget: request.tokenBudget })
        })
        const goal = this.projectMCodeGoal(result?.goal)
        this.publishMCodeGoal(goal)
        return goal
      }
      if (request.action === 'pause' || request.action === 'resume' || request.action === 'complete') {
        const status = request.action === 'pause' ? 'paused' : request.action === 'resume' ? 'active' : 'complete'
        const result = await this.mcodeGoalRequest('mcode/session/goal/patch', { status })
        const goal = this.projectMCodeGoal(result?.goal)
        if (goal?.autonomous && !this.goalWatcher) {
          this.beginGoalTurn()
          this.watchMCodeGoal()
        }
        this.publishMCodeGoal(goal)
        return goal
      }
      // 'block' / 'disarm' have no MiniMax Code equivalent.
      throw unsupported()
    }
    await this.ensureReady()
    if (!this.grokControls) throw unsupported()
    if (this.controlAction) throw new Error('Grok 目标控制正在进行中')
    if (!['pause','resume','clear'].includes(request.action) || Object.keys(request).some(key => key !== 'action')) throw new Error('Grok 不支持此目标操作')
    return this.controlGoal(async () => {
      if (this.controlExecution || this.running) {
        if (request.action === 'resume') throw new Error('Grok 当前已有活动执行')
        const execution = this.controlExecution?.promise
        this.interrupt()
        if (execution) await execution.catch(() => {})
        else if (this.running) throw new Error('Grok 正在停止当前回合，请等待取消确认')
        if (this.goalUnknown || !this.connection) throw new Error('Grok 停止状态未确认，请重新核对')
        if (request.action === 'pause' && this.goalState?.status === 'paused') return this.goalState
      }
      return this.grokControls!.updateGoal(request)
    })
  }
  private async controlGoal<T>(action: () => Promise<T>): Promise<T> {
    this.controlAction = true
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([action(),new Promise<never>((_,reject) => { timer = setTimeout(() => reject(new ACPTimeoutError('Grok 目标操作未确认；不会自动重发')),10_000) })])
    } catch (error) { this.goalUnknown = !!this.controlExecution || !!this.goalState; this.nativeFailure('goal',error); throw error }
    finally { clearTimeout(timer); this.controlAction = false }
  }
  async queryUsage(): Promise<TurnUsage | undefined> {
    if (this.provider === 'mcode') return undefined
    if (this.provider === 'antigravity') return this.lastAntigravityUsage ? structuredClone(this.lastAntigravityUsage) : undefined
    const usage = [...this.usageByPrompt.values()].at(-1)
    return usage && typeof usage.inputTokens === 'number' && typeof usage.outputTokens === 'number' && typeof usage.cachedInputTokens === 'number' ? structuredClone(usage) as TurnUsage : undefined
  }
  /** MiniMax Code exposes native goals through the `mcode/session/goal/*` extension. */
  private mcodeGoalSupported(): boolean {
    return this.provider === 'mcode' && mcodeSupportsExtension(this.initializeResult, 'mcode/session/goal/get')
  }
  /**
   * Enter a runner-owned turn so the goal's runtime-driven stream is projected.
   *
   * The goal turn is not a `session/prompt` round trip: MiniMax Code runs the
   * objective on its own and (measured on 0.6.12) never emits a
   * `mcode/session/goal_update` notification. The turn therefore ends when the
   * polled goal status becomes terminal.
   */
  private beginGoalTurn(): void {
    if (this.running) return
    this.running = true
    this.cancelling = false
    this.activeTurn = ++this.turn
    this.resetText()
    this.toolStateById.clear()
    this.emitEvent({ type:'turn_started',payload:{ id:`${this.eventPrefix}-goal-turn-${this.activeTurn}`,threadId:this.nativeSessionId } })
    this.emit('goalTurn', { state: 'running', autonomous: true })
  }
  /**
   * Poll the goal status until it settles.
   *
   * Measured behaviour of `mcode 0.6.12`: the runtime never notifies the
   * client about goal progress, so polling is the only way to learn that the
   * autonomous turn finished.
   */
  private watchMCodeGoal(): void {
    this.stopWatchingMCodeGoal()
    const timer = setInterval(() => { void this.pollMCodeGoal() }, MCODE_GOAL_POLL_MS)
    timer.unref?.()
    this.goalWatcher = timer
  }
  private stopWatchingMCodeGoal(): void {
    if (this.goalWatcher) clearInterval(this.goalWatcher)
    this.goalWatcher = undefined
  }
  private async pollMCodeGoal(): Promise<void> {
    if (this.provider !== 'mcode' || !this.running || !this.nativeSessionId) return
    const connection = this.connection, turn = this.activeTurn, watcher = this.goalWatcher
    let goal: GoalState | undefined
    try {
      const result = await this.mcodeGoalRequest('mcode/session/goal/get', {})
      goal = this.projectMCodeGoal(result?.goal)
    } catch { return }
    if (connection !== this.connection || turn !== this.activeTurn || watcher !== this.goalWatcher) return
    this.publishMCodeGoal(goal)
  }
  private publishMCodeGoal(goal: GoalState | undefined): void {
    const ownsGoalTurn = !!this.goalWatcher
    this.emit('goalChanged', goal)
    if (ownsGoalTurn && !goal?.autonomous) this.finish(goal?.status === 'blocked' ? 'failed' : 'success', this.activeTurn)
  }
  private projectMCodeGoal(goal: any): GoalState | undefined {
    if (!record(goal)) return undefined
    const status = typeof goal.status === 'string' ? goal.status : 'active'
    // The runtime reports 'complete' (not 'completed') and 'failed'.
    const mapped = status === 'paused' ? 'paused'
      : status === 'complete' || status === 'completed' ? 'complete'
        : status === 'blocked' || status === 'failed' || status === 'error' ? 'blocked'
          : status === 'usage_limited' || status === 'usageLimited' ? 'usageLimited'
            : status === 'budget_limited' || status === 'budgetLimited' ? 'budgetLimited' : 'active'
    return {
      objective: typeof goal.objective === 'string' ? goal.objective : '',
      status: mapped as GoalState['status'],
      tokenBudget: typeof goal.tokenBudget === 'number' ? goal.tokenBudget : null,
      tokensUsed: Math.max(0, Number(goal.tokensUsed) || 0),
      timeUsedSeconds: Math.max(0, Number(goal.timeUsedSeconds) || 0),
      createdAt: Math.max(0, Number(goal.createdAt) || Date.now()),
      updatedAt: Math.max(0, Number(goal.updatedAt) || Date.now()),
      continuation: 'native',
      // The autonomous run is over once the goal settles; keeping this true
      // would pin the session in the "running" state forever.
      autonomous: mapped === 'active'
    }
  }
  private async mcodeGoalRequest(method: string, params: Record<string, unknown>): Promise<any> {
    const connection = this.connection
    if (!connection || !this.nativeSessionId) throw new Error('ACP 尚未连接')
    return connection.request(method, { sessionId: this.nativeSessionId, ...params })
  }
  async inventory(): Promise<unknown> { throw unsupported() }
  async pluginAction(_request: Record<string,unknown>): Promise<any> { throw unsupported() }
  async steer(prompt: string, attachments?: Attachment[]): Promise<{appendedToTurn:boolean;nativePromptId?:string} | void> {
    return serializeAssistantInput(this.sessionId, () => this.steerInput(prompt, attachments))
  }
  private async steerInput(prompt: string, attachments?: Attachment[]): Promise<{appendedToTurn:boolean;nativePromptId?:string} | void> {
    if (this.provider === 'antigravity') {
      // Everything before `submitted` provably never reached the provider, so the
      // team delivery ledger may retry it; after that an error means "unknown".
      let submitted = false
      const requireConfirmation = parseTeamEventPrompt(prompt).kind === 'parsed'
      let delivery: AssistantMessage | undefined
      try {
        const connection = this.connection, turn = this.activeTurn
        const canSteerTurn = () =>
          connection === this.connection &&
          this.running &&
          !this.cancelling &&
          this.activeTurn === turn &&
          (this.promptTurnId === turn || (this.backgroundUnconfirmed && this.pending.size === 0))
        if (!connection || !this.nativeSessionId || !canSteerTurn()) throw new Error('当前没有可插话的 Antigravity 回合')
        if (this.antigravitySteer) throw new Error('Antigravity 正在处理上一条插话，请稍候重试')
        const prepared = await prepareAssistantMessage(this.sessionId, this.config, prompt, sessionInstructions(this.config, this.sessionId), antigravitySystemPromptSupported(this.initializeResult))
        delivery = prepared
        const effective = [prepared.context, prepared.text].filter(Boolean).join('\n\n')
        const blocks = await buildTextPromptBlocks(effective, attachments, { provider: this.provider, imageAttachments: this.contract?.imageAttachments === true, fileAttachments: this.contract?.fileAttachments === true })
        if ((!prepared.text && !(attachments?.length)) || !blocks.length) { prepared.failed(true); throw new Error('插话内容为空') }
        if (!canSteerTurn()) { prepared.failed(true); throw new Error('原回合已结束，插话未发送') }
        if (this.promptTurnId === turn) {
          let settled = false
          let resolveSteer!: () => void
          let rejectSteer!: (error: Error) => void
          const handshake = new Promise<void>((resolve, reject) => {
            resolveSteer = () => { if (!settled) { settled = true; resolve() } }
            rejectSteer = (error: Error) => { if (!settled) { settled = true; reject(error) } }
          })
          if (connection instanceof ACPConnection) connection.resetLastRequestWriteOutcome()
          const request = connection.request('session/prompt', { sessionId: this.nativeSessionId, prompt: blocks }, 0)
          const wroteToTransport = !(connection instanceof ACPConnection) || !connection.didLastRequestFailBeforeWrite
          submitted = wroteToTransport
          this.antigravitySteer = { turn, request, acknowledge: resolveSteer, reject: rejectSteer, requireConfirmation, written: wroteToTransport }
          void request.then(result => {
            if (this.antigravitySteer?.request === request) this.antigravitySteer = undefined
            if (!record(result) || !STOP_REASONS.has(result.stopReason) || connection !== this.connection || !this.running || this.cancelling || this.activeTurn !== turn ||
              (requireConfirmation && (result.stopReason === 'cancelled' || result.stopReason === 'refusal'))) {
              rejectSteer(new ACPTimeoutError('Antigravity 插话已发送，但原回合已结束，送达归属未确认，请核对历史后继续'))
              return
            }
            resolveSteer()
          }, error => {
            if (this.antigravitySteer?.request === request) this.antigravitySteer = undefined
            rejectSteer(error instanceof Error ? error : new Error(String(error)))
          })
          await handshake
          prepared.accepted()
          return { appendedToTurn: true }
        }
        this.antigravityIdleWatch?.abort()
        this.antigravityIdleWatch = undefined
        this.promptTurnId = turn
        if (connection instanceof ACPConnection) connection.resetLastRequestWriteOutcome()
        const request = connection.request('session/prompt', { sessionId: this.nativeSessionId, prompt: blocks }, 0)
        const wroteToTransport = !(connection instanceof ACPConnection) || !connection.didLastRequestFailBeforeWrite
        submitted = wroteToTransport
        let resolveProbe!: () => void
        let rejectProbe!: (error: Error) => void
        const probe = new Promise<void>((resolve, reject) => {
          let settled = false
          const settle = (error?: Error): void => {
            if (settled) return
            settled = true
            if (this.antigravitySteer?.request === request) this.antigravitySteer = undefined
            if (error) reject(error)
            else resolve()
          }
          const timer = setTimeout(() => {
            // A team-event steer is never confirmed by the legacy grace timer.
            if (requireConfirmation) return
            if (settled) return
            if (connection !== this.connection || !this.running || this.cancelling || this.activeTurn !== turn) {
              settle(new ACPTimeoutError('Antigravity 插话已发送，但原回合已结束，送达归属未确认，请核对历史后继续'))
            } else settle()
          }, 50)
          timer.unref?.()
          resolveProbe = () => {
            clearTimeout(timer)
            settle()
          }
          rejectProbe = (error: Error) => {
            clearTimeout(timer)
            settle(error)
          }
          void request.then(result => {
            if (settled) return
            clearTimeout(timer)
            if (!record(result) || !STOP_REASONS.has(result.stopReason) || connection !== this.connection || !this.running || this.cancelling || this.activeTurn !== turn ||
              (requireConfirmation && (result.stopReason === 'cancelled' || result.stopReason === 'refusal'))) {
              settle(new ACPTimeoutError('Antigravity 插话已发送，但原回合已结束，送达归属未确认，请核对历史后继续'))
              return
            }
            settle()
          }, error => {
            if (settled) return
            clearTimeout(timer)
            settle(error instanceof Error ? error : new Error(String(error)))
          })
        })
        this.antigravitySteer = { turn, request, acknowledge: resolveProbe, reject: rejectProbe, requireConfirmation, written: wroteToTransport }
        void this.consumeAntigravityPrompts(turn, request)
        await probe
        prepared.accepted()
        return { appendedToTurn: true }
      } catch (error) {
        const knownNotSubmitted = !submitted || isACPNotSubmittedError(error)
        delivery?.failed(knownNotSubmitted)
        throw knownNotSubmitted ? tagNotSubmitted(error) : error
      }
    }
    if (this.provider === 'mcode') {
      // Only the actual steer RPC can reach the provider; earlier failures stay
      // provably retryable for the team delivery ledger.
      let sent = false
      try {
        // The local turn state is checked first: "no turn to steer into" is a far
        // more actionable message than "this provider has no steering support".
        if (!this.running || this.cancelling || this.promptTurnId === undefined) throw new Error('当前没有可插话的 MiniMax Code 回合')
        if (!mcodeSupportsExtension(this.initializeResult, 'mcode/session/steer')) throw unsupported()
        const connection = this.connection
        if (!connection || !this.nativeSessionId) throw new Error('ACP 尚未连接')
        const delivery = await prepareAssistantMessage(this.sessionId, this.config, prompt, sessionInstructions(this.config, this.sessionId), false)
        const blocks = await buildTextPromptBlocks(delivery.text, attachments, { provider: this.provider, imageAttachments: this.contract?.imageAttachments === true, fileAttachments: this.contract?.fileAttachments === true })
        const text = blocks.filter((block: any) => block?.type === 'text').map((block: any) => String(block.text || '')).join('\n')
        if (!text) throw new Error('插话内容为空')
        sent = true
        const result = await connection.request('mcode/session/steer', { sessionId: this.nativeSessionId, text })
        const turnId = typeof result?.turnId === 'string' ? result.turnId : undefined
        const mode = typeof result?.mode === 'string' ? result.mode : undefined
        if (mode !== 'steered') throw tagNotSubmitted(new Error('MiniMax Code 未接受插话，已改由本地队列发送'))
        delivery.accepted()
        return { appendedToTurn: true, nativePromptId: turnId }
      } catch (error) {
        throw (!sent || isACPNotSubmittedError(error)) ? tagNotSubmitted(error) : error
      }
    }
    let sent = false
    try {
      this.requireNative('steer')
      if (!this.running || this.cancelling || !prompt.trim() || attachments?.length) throw new Error('Grok 引导仅支持活动父回合中的纯文本')
      const connection = this.connection!, turn = this.activeTurn, nativePromptId = this.nativePromptId
      try {
        const delivery = await prepareAssistantMessage(this.sessionId, this.config, prompt, sessionInstructions(this.config, this.sessionId), false)
        sent = true
        const result = await connection.request('_x.ai/interject',{sessionId:this.nativeSessionId,text:delivery.text})
        if (result?.result?.status !== 'queued') throw new Error('Grok 未确认接收引导消息')
        if (connection !== this.connection || turn !== this.activeTurn || !this.running || this.cancelling) throw new ACPTimeoutError('Grok 引导送达未确认：原回合已结束，请核对后再重试')
        delivery.accepted()
        return {appendedToTurn:true,...(nativePromptId ? {nativePromptId} : {})}
      } catch (error) { this.nativeFailure('steer',error); throw error }
    } catch (error) { throw (!sent || isACPNotSubmittedError(error)) ? tagNotSubmitted(error) : error }
  }
  async cancelSubAgent(id: string): Promise<void> {
    if (this.provider === 'mcode') throw unsupported()
    this.requireNative('subagents')
    const child = this.children.get(id)
    if (!child?.nativeTaskId || child.status !== 'running') throw new Error('Grok 子 Agent 不属于当前活动会话')
    try {
      const result = await this.connection!.request('_x.ai/subagent/cancel',{subagentId:child.nativeTaskId})
      if (result?.result?.cancelled !== true) throw new Error('Grok 未确认取消子 Agent')
    } catch (error) { this.nativeFailure('subagents',error); throw error }
  }
  async probeSession(includeMcp = true): Promise<{nativeSessionId:string;contract:GrokACPContract}> {
    if (this.running) throw new Error('ACP runner 正在执行回合')
    this.includeMcp = includeMcp; await this.ensureReady()
    return {nativeSessionId:this.nativeSessionId!,contract:cloneContract(this.contract)!}
  }
  private ensureReady(strict = false): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('ACP runner 已关闭'))
    const env = { ...(this.provider === 'grok' || this.provider === 'antigravity' ? nativeCredentialEnv(this.provider) : {}), ...(typeof this.extraEnv === 'function' ? this.extraEnv() : this.extraEnv) }
    const fingerprint = createHash('sha256').update(JSON.stringify(env)).digest('hex')
    if (this.connection && this.runtimeFingerprint !== fingerprint) this.closeConnection()
    if (this.connection && this.nativeSessionId && !this.connecting) {
      // Antigravity already accepts background updates during native discovery,
      // but a new prompt must wait until its completion channel is ready.
      return this.provider === 'antigravity' && this.ready ? this.ready : Promise.resolve()
    }
    if (this.ready) return this.ready
    const ready = this.connect(env,fingerprint,strict,this.connectionEpoch).finally(() => { if (this.ready === ready) this.ready = undefined })
    this.ready = ready; return ready
  }
  private async connect(env: NodeJS.ProcessEnv, fingerprint: string, strict: boolean, epoch: number): Promise<void> {
    const preparingTurn = this.running
    await this.closing
    assertACPProviderConfig(this.provider,this.config)
    if (this.disposed || epoch !== this.connectionEpoch) throw new Error('ACP 连接已关闭')
    // A fresh MiniMax Code process reads the context window from its own
    // configuration, so the requested window has to be persisted before the
    // process starts.
    if (this.provider === 'mcode') {
      if (!this.mcodeCatalog) this.mcodeCatalog = readMCodeCatalogSync()
      await this.applyMCodeContextWindow(this.config)
    }
    const candidateRoots = this.provider === 'antigravity' && this.nativeSessionId
      ? await this.resolveAntigravityCandidateRoots(this.nativeSessionId, env.HOME || process.env.HOME || homedir(), this.antigravityRoot)
      : []
    const attempts: Array<string | undefined> = candidateRoots.length ? candidateRoots : [undefined]
    for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex++) {
      if (this.disposed || epoch !== this.connectionEpoch) throw new Error('ACP 连接已关闭')
      const attemptRoot = attempts[attemptIndex]
      if (this.provider === 'antigravity') this.antigravityRoot = attemptRoot || join(env.HOME || process.env.HOME || homedir(), '.gemini', 'antigravity-cli')
      this.syncAntigravitySessionState()
      const hasNextAttempt = attemptIndex < attempts.length - 1
      const args = acpLaunchArgs(this.provider,this.config)
      if (attemptRoot) args.push('--gemini-dir', dirname(attemptRoot), '--app-data-dir', basename(attemptRoot))
      if (this.provider === 'deepseek' && env.UNIAGENT_DEEPSEEK_ACP_PATCH) args.push('--patch', env.UNIAGENT_DEEPSEEK_ACP_PATCH)
      const connection = new ACPConnection({ bin:this.agent.bin,args,cwd:this.config.workdir,env:{...process.env,...(this.provider === 'grok' ? {GROK_GOAL:process.env.GROK_GOAL || '1'} : {}),...env},providerLabel:this.providerLabel,recoveryScope:this.provider,validateInitialize:v => validateACPInitialize(v,this.providerLabel),
        ...(this.provider === 'antigravity' && (env.GEMINI_API_KEY || process.env.GEMINI_API_KEY) ? { authenticate: (transport: ACPConnection) => transport.request('authenticate', { methodId: 'gemini-api-key' }).then(() => {}) } : {}) })
      this.connection = connection; this.releaseConnectionSession = undefined; this.runtimeFingerprint = fingerprint; this.connecting = true; this.openingUpdates = []; this.commands = []; this.response = {}; this.turnPromptIds.clear()
      this.toolStateById.clear(); this.messageTexts.clear(); this.ignoredUpdates.clear(); this.lastGrokContextKey = undefined
      connection.on('notification',(message: ACPJsonRpcMessage) => { if (this.connection === connection) this.onNotification(message) })
      connection.on('request',(message: ACPJsonRpcMessage) => { if (this.connection === connection) this.onRequest(connection,message) })
      connection.on('protocolError',(error: Error) => { if (this.connection === connection && this.running && !this.cancelling) {
        const notSubmitted = !this.turnSubmitted
        if (notSubmitted) this.emit('turnNotSubmitted', error)
        this.emitEvent({type:'error',state:'failed',payload:{message:error.message, ...(notSubmitted ? { nativeSubmission: 'not-submitted' as const } : {})}})
        if (this.provider === 'antigravity') void this.failAntigravity(this.activeTurn, false, undefined, notSubmitted ? 'not-submitted' : undefined)
        else this.finish('failed',this.activeTurn,false,undefined,notSubmitted ? 'not-submitted' : undefined)
      } })
      connection.on('close',({unexpected}: {unexpected?:boolean} = {}) => {
        if (this.connection !== connection) return
        this.clearAntigravityIdleRecycle()
        this.antigravityRecycleAfterTurn = false
        this.resetAntigravityIdle()
        this.connection = null
        const releaseSession = this.releaseConnectionSession
        this.releaseConnectionSession = undefined
        if (this.native) { this.native.confirmed = false; this.goalUnknown = !!this.controlExecution || this.goalState?.autonomous === true; this.updateContract({}); this.emit('contract',cloneContract(this.contract)) }
        this.retirePending('failed')
        this.closing = connection.closeAndWait().then(() => { releaseSession?.() }); void this.closing.catch(() => {})
        if (unexpected && this.running && !this.cancelling) {
          const notSubmitted = !this.turnSubmitted
          if (notSubmitted) this.emit('turnNotSubmitted', new Error('acp_transport_closed_before_submit'))
          this.emitEvent({type:'error',state:'failed',payload:{message:`${this.providerLabel} ACP 进程已退出`, ...(notSubmitted ? { nativeSubmission: 'not-submitted' as const } : {})}})
          if (this.provider === 'antigravity') void this.failAntigravity(this.activeTurn, false, undefined, notSubmitted ? 'not-submitted' : undefined)
          else this.finish('failed',this.activeTurn,false,undefined,notSubmitted ? 'not-submitted' : undefined)
        }
      })
      const requestedId = this.nativeSessionId
      let releaseSession: (() => void) | undefined
      try {
        this.initializeResult = await connection.initialize()
        this.native = this.provider === 'grok' ? grokNativeHandshake(this.initializeResult) : undefined
        // MiniMax Code's capabilities (thinking variants, reasoning levels and
        // context windows) live in its own runtime configuration; the ACP surface
        // only exposes the currently selected model.
        if (this.provider === 'mcode') this.mcodeCatalog = readMCodeCatalogSync()
        this.goalStateVerified = false
        this.contextWindows = this.native?.confirmed ? await grokModelContextWindows(env) : {}
        if (this.native?.confirmed && Array.isArray(this.initializeResult._meta?.availableCommands)) this.commands = this.initializeResult._meta.availableCommands.map((value:any) => value?.name).filter((value:any) => typeof value === 'string')
        if (this.disposed || this.connection !== connection) throw new Error('ACP 连接已关闭')
        const caps = this.initializeResult.agentCapabilities
        const claimSession = (id: string): void => { releaseSession = claimNativeSession(this.provider,this.agent.bin,env,id,connection); this.releaseConnectionSession = releaseSession }
        if (requestedId) claimSession(requestedId)
        const method = !requestedId ? 'session/new' : advertisedACPCapability(caps?.sessionCapabilities?.resume) ? 'session/resume' : caps?.loadSession === true ? 'session/load' : undefined
        if (!method) throw new Error('新版 Agent 未声明会话恢复；历史已保留，请新建会话继续。')
        if (this.config.additionalDirectories?.length && !advertisedACPCapability(caps?.sessionCapabilities?.additionalDirectories)) {
          // MiniMax Code does not advertise extra directories; drop them instead
          // of failing the whole session, and tell the user what was ignored.
          if (this.provider === 'mcode') {
            this.emitEvent({type:'system_notice',payload:{kind:'warning',text:'MiniMax Code 不支持会话级额外目录，已忽略多目录设置。'}})
          }
          this.config = resolveAgentWorkspaceConfig(this.config, { additionalDirectoriesNew: false, additionalDirectoriesResume: false }, !!requestedId)
        }
        this.replayingHistory = method === 'session/load'
        if (!requestedId) await prepareAssistantInitializationForSession(this.sessionId, this.config)
        const instructions = this.provider === 'antigravity' ? sessionInstructions(this.config, this.sessionId) : ''
        if (this.provider === 'antigravity' && instructions && !antigravitySystemPromptSupported(this.initializeResult)) throw new Error('Antigravity 当前程序未声明系统指令追加能力，无法安全应用会话指令')
        const sessionParams = {
          ...(requestedId ? {sessionId:requestedId} : {}),cwd:this.config.workdir,mcpServers:this.includeMcp ? handoffMcpServers(this.sessionId) : [],...(this.config.additionalDirectories?.length ? {additionalDirectories:this.config.additionalDirectories} : {}),
          ...(instructions ? { _meta: { antigravity: { systemPrompt: { append: instructions } } } } : {})
        }
        if (this.provider === 'antigravity' && requestedId) {
          await this.refreshAntigravityTurnBaseline()
          this.antigravityTurnStartStep = this.antigravitySettledStep
        }
        let response: any
        try {
          response = await connection.request(method, sessionParams, this.provider === 'antigravity' ? ANTIGRAVITY_SESSION_START_TIMEOUT_MS : undefined)
        } catch (error) {
          const hintText = error instanceof ACPRemoteError ? `${error.remoteMessage || ''} ${error.message}` : String(error)
          if (this.provider === 'antigravity' && method === 'session/resume' && caps?.loadSession === true &&
            isAntigravitySessionReadError(error) && /session\/load/i.test(hintText)) {
            this.replayingHistory = true
            try {
              response = await connection.request('session/load', sessionParams, ANTIGRAVITY_SESSION_START_TIMEOUT_MS)
            } finally {
              if (this.connecting) this.replayingHistory = false
            }
          } else {
            throw error
          }
        }
        const returnedId = typeof response?.sessionId === 'string' ? response.sessionId : undefined
        if (!record(response) || (!requestedId && !returnedId) || (returnedId && requestedId && returnedId !== requestedId)) throw new Error('ACP 返回了无效或跨会话的 sessionId')
        if (this.disposed || this.connection !== connection) throw new Error('ACP 连接已关闭')
        this.nativeSessionId = returnedId || requestedId
        if (this.syncAntigravitySessionState()) this.antigravityTurnStartStep = this.antigravitySettledStep
        if (!requestedId) claimSession(this.nativeSessionId!)
        if (this.native?.confirmed) this.grokControls = new GrokNativeControls({request:(method,params,timeout) => method === 'session/prompt'
          ? this.runGrokControl(connection,params) : connection.request(method,params,timeout)},this.nativeSessionId!,this.config.workdir,goal => {
            if (this.connection !== connection) return
            this.goalState = goal; this.goalUnknown = false; this.emit('goalChanged',goal)
          },error => { if (this.connection === connection) { this.goalUnknown = true; this.nativeFailure('goal',error) } })
        else this.grokControls = undefined
        this.updateContract(response)
        this.replayingHistory = false; this.connecting = false
        this.applyingConfig = true
        try { for (const message of this.openingUpdates.splice(0)) this.onNotification(message) }
        finally { this.applyingConfig = false }
        await this.applyConfig(strict || !!this.config.roleSnapshot || this.provider === 'antigravity')
        if (this.grokControls) {
          await Promise.all([
            this.grokControls.getGoal(1500).then(() => { this.goalStateVerified = true; this.updateContract({}) })
              .catch(error => this.nativeFailure('goal',error)),
            this.refreshGrokContext(1500)
          ])
        }
        if (this.provider === 'antigravity') {
          // Session replay has ended. Keep fresh ACP updates flowing while
          // discovering the native endpoint, including resumed background work.
          const controller = new AbortController()
          this.antigravityConnectionAbort = controller
          const client = await AntigravityIdleClient.connect(connection,this.nativeSessionId!,controller.signal)
          if (this.disposed || this.connection !== connection || controller.signal.aborted) throw new Error('ACP 连接已关闭')
          this.antigravityIdle = client
          if (!preparingTurn && this.backgroundUnconfirmed) this.watchAntigravityIdle()
        }
        this.emit('nativeSession',{nativeSessionId:this.nativeSessionId})
        this.emit('contract',cloneContract(this.contract))
        this.scheduleAntigravityIdleRecycle()
        return
      } catch (error) {
        if (this.connection === connection) { this.resetAntigravityIdle(); this.connection = null; this.releaseConnectionSession = undefined }
        await connection.closeAndWait()
        releaseSession?.()
        if (this.provider === 'antigravity' && requestedId && hasNextAttempt &&
          !this.disposed && epoch === this.connectionEpoch && isAntigravitySessionReadError(error)) {
          continue
        }
        throw error
      } finally { this.connecting = false; this.replayingHistory = false }
    }
  }
  private updateContract(response: any): void {
    for (const key of ['configOptions','modes']) if (Object.hasOwn(response || {},key)) this.response[key] = response[key]
    this.contract = projectACPContract(this.provider,this.initializeResult!,this.response,this.config,this.commands,this.mcodeCatalog,this.commandDetails) as GrokACPContract
    if (this.provider === 'grok') this.contract.permissionModes = GROK_PERMISSION_MODES
    if (this.native) {
      this.contract.models = this.contract.models.map(model => ({...model,...(this.contextWindows[model.id] ? {contextWindow:this.contextWindows[model.id]} : {})}))
      const goal = this.native.capabilities.goal
      if (this.native.confirmed && ['unknown','verified'].includes(goal.status)) goal.status = this.goalStateVerified && this.commands.includes('goal') ? 'verified' : 'unknown'
      this.contract = projectGrokContract(this.contract,this.native) as GrokACPContract
    }
  }
  private async applyConfig(strict: boolean): Promise<void> {
    this.applyingConfig = true
    try { await this.applyConfigOptions(strict) }
    finally { this.applyingConfig = false }
  }
  private async applyConfigOptions(strict: boolean): Promise<void> {
    const connection = this.connection
    if (!connection || !this.nativeSessionId) throw new Error('ACP 尚未连接')
    // MiniMax Code runs the permission policy inside its own process. The
    // logical mode has to be pushed down before the first prompt, otherwise the
    // agent keeps the user's global setting (commonly "full access") while
    // UniAgent shows a stricter one.
    if (this.provider === 'mcode') await this.applyMCodePermissionMode()
    for (const [key,category] of [['model','model'],[this.provider === 'kimi' ? 'kimiThinking' : 'effort','thought_level']] as const) {
      const value = this.config[key]
      if (!value) continue
      const option = acpOption(this.response,category)
      const available = acpSelectValues(option?.options).some(x => x.value === value)
      if (!available) {
        // A model that offers no reasoning level at all (MiniMax Code keeps
        // that per model) makes the stored level meaningless — dropping it is a
        // normal model switch, not an agent update worth a warning.
        const levelUnsupported = category === 'thought_level' && !option
        if (strict && !levelUnsupported) throw new Error(`当前 Agent 未声明可用的 ${key}=${value}`)
        if (!levelUnsupported) this.emitEvent({type:'system_notice',payload:{kind:'warning',text:`Agent 已更新，原 ${key}=${value} 不再可用，已采用原生当前设置。`}})
        delete this.config[key]; continue
      }
      if (option.currentValue === value) continue
      try {
        const result = await connection.request('session/set_config_option',{sessionId:this.nativeSessionId,configId:option.id,value})
        this.updateContract(result)
        if (acpOption(this.response,category)?.currentValue !== value) throw new Error(`Agent 未确认 ${key}=${value}`)
      } catch (error) {
        if (strict || !(error instanceof ACPRemoteError) || error.code !== -32601) throw error
        this.emitEvent({type:'system_notice',payload:{kind:'warning',text:`新版 Agent 暂不支持 ${key} 切换，已采用原生当前设置。`}})
        this.response.configOptions = (this.response.configOptions || []).filter((x: any) => x.id !== option.id)
        delete this.config[key]
      }
    }
    const modes = Array.isArray(this.response.modes?.availableModes) ? this.response.modes.availableModes : []
    const modeOption = acpOption(this.response,'mode')
    const current = modeOption?.currentValue ?? this.response.modes?.currentModeId
    const ids = modeOption ? acpSelectValues(modeOption.options).map(x => x.value) : modes.map((x: any) => x.id)
    const requestedPlan = this.config.collaborationMode === 'plan'
    const target = requestedPlan ? 'plan' : this.provider === 'antigravity' ? antigravityMode(this.config.permissionMode) : ['default','build','manual'].find(id => ids.includes(id))
    if (this.provider === 'antigravity' && target && !ids.includes(target)) throw new Error(`Antigravity 未声明所选权限模式 ${target}，已停止执行`)
    if (requestedPlan && !ids.includes('plan')) {
      if (strict) throw new Error('当前 Agent 未声明 Plan 模式')
      delete this.config.collaborationMode
      this.emit('collaborationModeChanged','default')
      this.emitEvent({type:'system_notice',payload:{kind:'warning',text:'新版 Agent 未声明 Plan 模式，已采用原生当前模式。'}})
    } else if (target && target !== current) {
      try {
        if (modeOption) { const result = await connection.request('session/set_config_option',{sessionId:this.nativeSessionId,configId:modeOption.id,value:target}); this.updateContract(result); if (acpOption(this.response,'mode')?.currentValue !== target) throw new Error('Agent 未确认模式切换') }
        else { await connection.request('session/set_mode',{sessionId:this.nativeSessionId,modeId:target}); this.response.modes.currentModeId = target }
      } catch (error) {
        if (strict || !(error instanceof ACPRemoteError) || error.code !== -32601) throw error
        delete this.response.modes; this.response.configOptions = (this.response.configOptions || []).filter((x: any) => x.id !== modeOption?.id)
        delete this.config.collaborationMode
        this.emit('collaborationModeChanged','default')
        this.emitEvent({type:'system_notice',payload:{kind:'warning',text:'新版 Agent 暂不支持模式切换，已采用原生当前模式。'}})
      }
    }
    this.updateContract({})
    this.syncNativeConfig()
    this.emit('contract',cloneContract(this.contract))
  }
  /**
   * Push the logical permission mode down to the MiniMax Code runtime.
   *
   * The runtime only accepts `default` (Ask), `auto` (Auto) and
   * `bypassPermissions` (Full access); anything else is rejected with
   * -32602. The option is process scoped, and UniAgent runs one process per
   * session, so the value cannot leak between sessions.
   */
  private async applyMCodePermissionMode(): Promise<void> {
    const connection = this.connection
    if (!connection || !this.nativeSessionId) return
    const option = (Array.isArray(this.response.configOptions) ? this.response.configOptions : [])
      .find((x: any) => x?.id === 'permissionMode' && x?.type === 'select')
    if (!option) throw new Error('当前 Agent 未声明权限模式，无法确认所选权限，已停止执行。')
    const requested = this.config.permissionMode || 'full-access'
    const value = MCODE_PERMISSION_VALUES[requested as keyof typeof MCODE_PERMISSION_VALUES] ?? MCODE_PERMISSION_VALUES['full-access']
    if (option.currentValue === value) return
    const result = await connection.request('session/set_config_option', { sessionId: this.nativeSessionId, configId: 'permissionMode', value })
    this.updateContract(result)
    const current = (Array.isArray(this.response.configOptions) ? this.response.configOptions : [])
      .find((x: any) => x?.id === 'permissionMode')?.currentValue
    if (current !== value) throw new Error(`Agent 未确认权限模式=${value}`)
  }
  private syncNativeConfig(): void {
    this.config.model = this.contract?.currentModelId
    const currentModel = this.contract?.models.find(x => x.id === this.contract?.currentModelId)
    if (this.provider === 'kimi') this.config.kimiThinking = currentModel?.defaultThinking
    else this.config.effort = currentModel?.defaultEffort
    const mode = acpOption(this.response,'mode')?.currentValue ?? this.response.modes?.currentModeId
    if (typeof mode === 'string') this.config.collaborationMode = mode === 'plan' ? 'plan' : 'default'
    this.emit('configChanged',{...this.config})
  }
  private requireNative(feature: GrokNativeCapability): void {
    if (this.provider !== 'grok' || !this.connection || !this.nativeSessionId || !grokCapabilityAvailable(this.native,feature)) throw unsupported()
  }
  private nativeFailure(feature: GrokNativeCapability, error: unknown): void {
    if (this.native && error instanceof ACPRemoteError && error.code === -32601) {
      this.native.capabilities[feature] = {status:'unsupported',reason:'Grok 未提供此扩展方法'}
      this.updateContract({}); this.emit('contract',cloneContract(this.contract))
    }
    this.emitEvent({type:'system_notice',payload:{kind:'warning',text:`Grok ${feature} 操作未确认：${error instanceof Error ? error.message : String(error)}`}})
    if (feature === 'goal' && this.goalUnknown) this.emit('goalTurn',{state:'error',error})
  }
  private runGrokControl(connection: ACPConnection, params: any): Promise<any> {
    if (this.running || this.controlExecution || connection !== this.connection) return Promise.reject(new Error('Grok 已有活动原生执行'))
    const turn = ++this.turn; this.activeTurn = turn; this.cancelling = false; this.nativePromptId = undefined
    this.resetText(); this.toolStateById.clear()
    let outcome: 'success' | 'failed' | 'cancelled' = 'failed'
    const promise = Promise.resolve().then(() => connection.request('session/prompt',params,0)).then(result => {
      if (this.controlExecution?.turn !== turn || this.connection !== connection) return result
      if (!STOP_REASONS.has(result?.stopReason)) throw new Error('Grok 返回无效控制命令结果')
      this.emitGrokUsage(result._meta?.promptId,result._meta?.usage)
      this.emitGrokPromptContext(result._meta)
      outcome = result.stopReason === 'cancelled' ? 'cancelled' : 'success'
      return result
    }).catch(error => { this.goalUnknown = true; throw error }).finally(() => {
      if (this.controlExecution?.turn !== turn) return
      this.controlExecution = undefined
      if (this.cancelTimer) clearTimeout(this.cancelTimer); this.cancelTimer = null
      if (this.running) this.finish(outcome,turn)
      else {
        this.retirePending(outcome === 'failed' ? 'failed' : 'cancelled'); this.cancelling = false
        this.emit('done',{nativeSessionId:this.nativeSessionId,interrupted:outcome === 'cancelled',failed:outcome === 'failed'})
      }
    })
    this.controlExecution = {turn,promise}
    this.emit('goalTurn',{state:'running',autonomous:true})
    return promise
  }
  private emitGrokUsage(promptId: unknown, raw: unknown): void {
    if (typeof promptId !== 'string' || !promptId || promptId.length > 256 || !record(raw)) return
    const usage = projectGrokUsage(raw), previous = this.usageByPrompt.get(promptId)
    if (previous && !previous.usageIsIncomplete && usage.usageIsIncomplete) return
    if (JSON.stringify(previous) === JSON.stringify(usage)) return
    this.usageByPrompt.set(promptId,usage)
    if (this.usageByPrompt.size > 512) this.usageByPrompt.delete(this.usageByPrompt.keys().next().value!)
    const id = `grok-usage-${this.nativeSessionId}-${promptId}`
    if (typeof usage.inputTokens !== 'number' || typeof usage.outputTokens !== 'number' || typeof usage.cachedInputTokens !== 'number' || usage.usageIsIncomplete) {
      this.emitEvent({type:'system_notice',payload:{id,kind:'warning',text:'Grok 本次用量统计不完整，暂不计为完整消耗或费用。',nativeUsage:usage,nativePromptId:promptId}})
      return
    }
    const modelId = this.contract?.currentModelId
    const ticks = typeof (raw as any).costUsdTicks === 'number' && Number.isFinite((raw as any).costUsdTicks) && (raw as any).costUsdTicks > 0
      ? (raw as any).costUsdTicks / 1e10
      : undefined
    const cost = ticks ?? computeCost({ inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: usage.cachedInputTokens }, modelId)
    this.emitEvent({type:'system_notice',payload:{id,kind:'usage',usage:{...usage,modelId,cost},nativePromptId:promptId}})
  }
  private emitGrokPromptContext(meta: unknown): void {
    if (this.provider !== 'grok' || !this.native?.confirmed || this.disposed) return
    const usage = promptContextUsage(meta)
    if (!usage) return
    const modelId = record(meta) && typeof meta.modelId === 'string' && meta.modelId ? meta.modelId : undefined
    this.emitGrokContext(usage, modelId)
  }
  private emitGrokContext(usage: GrokContextUsage, modelId?: string): void {
    if (this.disposed) return
    const currentModelId = modelId || this.contract?.currentModelId
    const model = this.contract?.models.find(candidate => candidate.id === currentModelId)
    const contextWindow = usage.contextWindow ?? model?.contextWindow
    const payload = {contextTokens:usage.contextTokens,...(contextWindow ? {contextWindow} : {}),...(currentModelId ? {modelId:currentModelId} : {})}
    const key = JSON.stringify(payload)
    if (key === this.lastGrokContextKey) return
    this.lastGrokContextKey = key
    this.emitEvent({type:'system_notice',payload:{id:`${this.eventPrefix}-context-${++this.itemSerial}`,kind:'context',usage:payload}})
  }
  /**
   * Every Grok ACP session update stamps `_meta.totalTokens` with the current
   * bounded context size; it matches persisted `signals.contextTokensUsed`.
   * Emit only when it changes so streaming chunks do not flood the timeline.
   */
  private acceptGrokContextTick(meta: unknown): void {
    if (this.provider !== 'grok' || !this.native?.confirmed || this.replayingHistory || this.disposed) return
    if (!record(meta)) return
    const used = boundedTokenCount(meta.totalTokens)
    if (used === undefined) return
    const window = boundedTokenCount(meta.contextWindow)
    this.emitGrokContext({contextTokens:used, ...(window ? {contextWindow:window} : {})})
  }
  /** Read persisted context signals after resume/reconnect without slowing the turn. */
  private async refreshGrokContext(timeoutMs = 1500): Promise<void> {
    if (this.provider !== 'grok' || !this.native?.confirmed || this.disposed) return
    const connection = this.connection, sessionId = this.nativeSessionId
    if (!connection || !sessionId) return
    try {
      const value = await connection.request('_x.ai/session/state', { sessionId, cwd: this.config.workdir }, timeoutMs)
      if (this.disposed || this.connection !== connection || this.nativeSessionId !== sessionId) return
      const usage = stateContextUsage(value)
      if (usage) this.emitGrokContext(usage)
    } catch {
      // Context signals are optional; a failed state probe must not affect the turn.
    }
  }
  private onGrokNotification(message: ACPJsonRpcMessage): boolean {
    const params = message.params
    if (!record(params)) return false
    if (message.method === 'session/update' && params.sessionId !== this.nativeSessionId) {
      if (this.children.has(params.sessionId) && record(params.update)) {
        let history = this.childHistory.get(params.sessionId)
        if (!history) this.childHistory.set(params.sessionId,history = new ACPHistoryProjection('grok'))
        history.push(params.update,params._meta?.agentTimestampMs)
        const env = typeof this.extraEnv === 'function' ? this.extraEnv() : this.extraEnv
        void saveGrokChildHistory(this.nativeSessionId!,this.children.get(params.sessionId)!,history.events,env).catch(() => {})
      }
      return true
    }
    if (!['_x.ai/session_notification','_x.ai/session/update','_x.ai/session/prompt_complete'].includes(message.method || '')) return false
    const child = normalizeGrokSubagentNotification(params,Date.now()) || normalizeGrokSubagentNotification(params.update,Date.now())
    if (child) {
      if (params.sessionId !== this.nativeSessionId || child.parentThreadId !== this.nativeSessionId || !/^[\w-]{1,128}$/.test(child.agentThreadId) || !child.nativeTaskId || !/^[\w-]{1,128}$/.test(child.nativeTaskId)) return true
      const merged = mergeSubAgentSnapshot(this.children.get(child.agentThreadId),child,Date.now())
      this.children.set(child.agentThreadId,merged)
      this.emitEvent({type:'subagent',state:merged.status === 'running' ? 'running' : 'success',payload:{id:`grok-child-${child.agentThreadId}`,agents:[merged]}})
      return true
    }
    if (params.sessionId !== this.nativeSessionId) return true
    try { if (this.grokControls?.acceptNotification(message)) return true }
    catch (error) { this.goalUnknown = true; this.nativeFailure('goal',error); return true }
    const update = params.update
    if (update?.sessionUpdate === 'turn_completed') {
      const promptId = update.prompt_id
      if (typeof promptId === 'string' && promptId) {
        if (this.promptTurnId === undefined || this.connecting || this.replayingHistory) this.rememberSettledPromptId(promptId)
        else if (!this.settledPromptIds.has(promptId)) this.turnPromptIds.add(promptId)
      }
      this.emitGrokUsage(update.prompt_id,update.usage)
      return true
    }
    if (update?.sessionUpdate === 'image_dropped' && (this.running || this.controlExecution)) {
      const notes = Array.isArray(update.notes) ? update.notes.filter((note:any) => typeof note === 'string').slice(0,20).map((note:string) => note.slice(0,2000)).join('\n') : ''
      this.emitEvent({type:'system_notice',payload:{id:`${this.eventPrefix}-image-dropped-${this.activeTurn}`,kind:'warning',text:`本条消息存在图片未送达。${notes ? '\n'+notes : ''}`}})
    }
    return true
  }
  private onNotification(message: ACPJsonRpcMessage): void {
    if (message.method === '$/cancel_request') {
      for (const [requestId, pending] of this.pending) {
        if (pending.connection !== this.connection || pending.rpcId !== message.params?.requestId) continue
        pending.connection.respondError(pending.rpcId, -32800, 'Request cancelled')
        clearTimeout(pending.timer); this.pending.delete(requestId)
        this.emitEvent({type:'approval_request',state:'cancelled',payload:{requestId,resolved:true}})
        this.emit('activity', {pendingRequests:this.pending.size > 0})
      }
      return
    }
    if (this.provider === 'mcode' && message.method === 'mcode/session/goal_update') {
      // `mcode 0.6.12` does not send this notification, but newer builds may;
      // honouring it keeps the goal turn from relying on polling alone.
      if (message.params?.sessionId !== this.nativeSessionId) return
      const goal = this.projectMCodeGoal(message.params?.goal)
      this.publishMCodeGoal(goal)
      return
    }
    if (this.native?.confirmed && !this.connecting && this.onGrokNotification(message)) return
    if (message.method !== 'session/update' || !record(message.params?.update)) return
    if (this.connecting) {
      // Replay chunks already exist in the host history. Session snapshots still
      // matter, including those sent before new/load returns the session id.
      if (['available_commands_update','config_option_update','current_mode_update','usage_update','session_info_update'].includes(message.params.update.sessionUpdate)) {
        const previous = this.openingUpdates.findIndex(item => item.params?.sessionId === message.params.sessionId && item.params?.update.sessionUpdate === message.params.update.sessionUpdate)
        if (previous >= 0) this.openingUpdates[previous] = message
        else if (this.openingUpdates.length < 256) this.openingUpdates.push(message)
      }
      return
    }
    if (message.params.sessionId !== this.nativeSessionId) return
    const update = message.params.update
    const notificationPromptId = typeof message.params?._meta?.promptId === 'string' && message.params._meta.promptId
      ? message.params._meta.promptId as string
      : undefined
    if (notificationPromptId) {
      if (this.promptTurnId === undefined || this.connecting || this.replayingHistory) this.rememberSettledPromptId(notificationPromptId)
      else if (!this.settledPromptIds.has(notificationPromptId)) this.turnPromptIds.add(notificationPromptId)
    }
    const stalePrompt = this.isSettledPromptId(notificationPromptId)
    // These updates are display-only: their attribution to THIS prompt is unproven.
    if (!stalePrompt && this.promptTurnId !== undefined &&
      ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan', 'plan_update', 'plan_removed'].includes(update.sessionUpdate)) {
      this.inputDelivery?.accepted(); this.inputDelivery = undefined
    }
    // A prompt echo carrying THIS attempt's private deliveryToken proves receipt.
    if (!this.replayingHistory && !this.cancelling && !stalePrompt && this.promptTurnId !== undefined &&
      this.promptWritten && update.sessionUpdate === 'user_message_chunk' && this.activePromptMarkers.length > 0) {
      this.activePromptEchoText = (this.activePromptEchoText + acpContentText(update.content)).slice(-256 * 1024)
      if (this.activePromptMarkers.every(marker => this.activePromptEchoText.includes(marker))) this.acceptPromptDelivery()
    }
    if (update.sessionUpdate === 'available_commands_update') {
      const byName = new Map<string, { name: string; description?: string }>()
      for (const x of Array.isArray(update.availableCommands) ? update.availableCommands : []) {
        const name = typeof x?.name === 'string' ? x.name.replace(/^\/+/, '').trim() : ''
        if (!name) continue
        const description = typeof x?.description === 'string' && x.description.trim()
          ? x.description.trim().replace(/\s+/g, ' ').slice(0, 400)
          : undefined
        if (!byName.has(name) || (!byName.get(name)?.description && description)) {
          byName.set(name, { name, ...(description ? { description } : {}) })
        }
      }
      this.commandDetails = [...byName.values()]
      this.commands = this.commandDetails.map(item => item.name)
      this.updateContract({})
      this.emit('contract',cloneContract(this.contract))
      return
    }
    if (update.sessionUpdate === 'config_option_update') { this.updateContract({configOptions:update.configOptions}); if (!this.applyingConfig) this.syncNativeConfig(); this.emit('contract',cloneContract(this.contract)); return }
    if (update.sessionUpdate === 'current_mode_update' && typeof update.currentModeId === 'string') {
      if (this.response.modes) this.response.modes.currentModeId = update.currentModeId
      if (!acpOption(this.response,'mode')) {
        this.updateContract({}); if (!this.applyingConfig) this.syncNativeConfig()
        this.emit('contract',cloneContract(this.contract)); this.emit('collaborationModeChanged',update.currentModeId === 'plan' ? 'plan' : 'default')
      }
      return
    }
    if (update.sessionUpdate === 'session_info_update') {
      this.emit('sessionInfo', {title:typeof update.title === 'string' ? update.title : undefined, updatedAt:grokUpdatedAt(update.updatedAt)})
      return
    }
    if (update.sessionUpdate === 'usage_update') {
      const {usage,sessionCost} = projectACPSessionUsage(update)
      if (usage) this.emitGrokContext(usage)
      if (this.provider === 'antigravity' && usage && typeof usage.contextTokens === 'number' && !this.connecting && !this.replayingHistory && !this.applyingConfig && this.running) {
        this.antigravityTurnHasAcpContext = true
        this.antigravityTurnAcpContextTokens = usage.contextTokens
      }
      if (sessionCost) {
        this.emitEvent({type:'system_notice',payload:{id:`${this.eventPrefix}-session-cost`,kind:'info',
          text:`${this.providerLabel} 原生会话累计费用：${sessionCost.amount} ${sessionCost.currency}`, sessionCost}})
      }
      return
    }
    if (this.controlExecution && !this.running && !this.cancelling && typeof message.params._meta?.promptId === 'string' &&
      ['agent_message_chunk','agent_thought_chunk','tool_call','tool_call_update'].includes(update.sessionUpdate)) {
      this.running = true; this.nativePromptId = message.params._meta.promptId
      this.emitEvent({type:'turn_started',payload:{id:`${this.eventPrefix}-turn-${this.activeTurn}`,threadId:this.nativeSessionId,nativePromptId:this.nativePromptId}})
    }
    this.acceptGrokContextTick(message.params._meta)
    if (this.replayingHistory) return
    if (this.cancelling) {
      if (['tool_call','tool_call_update'].includes(update.sessionUpdate) && ['completed','failed','cancelled'].includes(update.status)) this.pushTool(update)
      return
    }
    const activity = ['agent_message_chunk','agent_thought_chunk','user_message_chunk','tool_call','tool_call_update','plan','plan_update','plan_removed'].includes(update.sessionUpdate)
    if (this.provider === 'antigravity' && activity) this.antigravityActivity++
    if (!activity && this.provider === 'antigravity' && typeof update.sessionUpdate === 'string' && !this.ignoredUpdates.has(update.sessionUpdate) && this.ignoredUpdates.size < 16) {
      this.ignoredUpdates.add(update.sessionUpdate)
      this.emitEvent({type:'system_notice',payload:{kind:'warning',text:`Antigravity 发送了尚未支持的会话事件：${update.sessionUpdate.slice(0,128)}，该事件未用于判断任务完成。`}})
    }
    if (this.provider === 'antigravity' && this.promptTurnId === undefined && activity) this.markAntigravityBackground()
    if (!this.running) return
    if (typeof message.params._meta?.promptId === 'string') this.nativePromptId = message.params._meta.promptId
    if (update.sessionUpdate === 'agent_message_chunk') this.pushText('agent',acpContentText(update.content),update.messageId)
    else if (update.sessionUpdate === 'agent_thought_chunk') this.pushText('thought',acpContentText(update.content),update.messageId)
    else if (update.sessionUpdate === 'user_message_chunk') this.pushText('user',acpContentText(update.content),update.messageId)
    else if (['tool_call','tool_call_update'].includes(update.sessionUpdate)) { this.settleText(); this.pushTool(update) }
    else if (update.sessionUpdate === 'plan_update' || update.sessionUpdate === 'plan') { this.settleText(); this.emitEvent({type:'plan_update',state:'running',payload:{id:`plan-${this.eventPrefix}-${this.activeTurn}`,steps:(Array.isArray(update.entries) ? update.entries : []).map((x: any) => ({text:String(x?.content || x?.text || ''),status:['completed','in_progress'].includes(x?.status) ? x.status : 'pending'}))}}) }
    else if (update.sessionUpdate === 'plan_removed') { this.settleText(); this.emitEvent({type:'plan_update',state:'success',payload:{id:`plan-${this.eventPrefix}-${this.activeTurn}`,steps:[]}}) }
  }
  private onRequest(connection: ACPConnection, message: ACPJsonRpcMessage): void {
    if (message.id === undefined) return
    if ([...this.pending.values()].some(pending => pending.connection === connection && pending.rpcId === message.id)) {
      connection.protocolViolation(new Error('ACP 重复使用未完成的请求 ID'))
      return
    }
    if (connection === this.connection && this.cancelling && message.params?.sessionId === this.nativeSessionId) {
      if (message.method === 'session/request_permission') { connection.respond(message.id,{outcome:{outcome:'cancelled'}}); return }
      if (message.method === 'elicitation/create') { connection.respond(message.id,{action:'cancel'}); return }
    }
    if (message.method === 'elicitation/create') { this.handleElicitation(connection, message); return }
    const childId = typeof message.params?.sessionId === 'string' && this.children.get(message.params.sessionId)?.status === 'running' ? message.params.sessionId : undefined
    const owned = connection === this.connection && !this.cancelling && !this.connecting && ((this.running || !!this.controlExecution || this.provider === 'antigravity') && message.params?.sessionId === this.nativeSessionId || !!childId)
    if (message.method === '_x.ai/ask_user_question' && grokCapabilityAvailable(this.native,'questions')) {
      const params = message.params, questions = params?.questions
      const valid = owned && params.mode === 'default' && typeof params.toolCallId === 'string' && params.toolCallId.length > 0 && params.toolCallId.length <= 256 && Array.isArray(questions) && questions.length > 0 && questions.length <= 20 &&
        questions.every((q:any) => record(q) && typeof q.question === 'string' && q.question.trim().length > 0 && q.question.length <= 65536 &&
          (q.multiSelect == null || typeof q.multiSelect === 'boolean') &&
          (q.options === undefined || Array.isArray(q.options) && q.options.length <= 100 && q.options.every((o:any) => record(o) && typeof o.label === 'string' && o.label.length > 0 && o.label.length <= 4096) && new Set(q.options.map((o:any) => o.label)).size === q.options.length)) &&
        new Set(questions.map((q:any) => q.question)).size === questions.length && this.pending.size < 32
      if (!valid) { connection.respond(message.id,{outcome:'cancelled'}); this.emitEvent({type:'system_notice',payload:{kind:'warning',text:'Grok 提问已取消：请求格式、模式或会话归属无法确认。'}}); return }
      const requestId = `${this.eventPrefix}_${this.activeTurn}_${++this.itemSerial}`
      const fields = normalizeQuestions('grok',params)
      const timer = setTimeout(() => {
        const pending = this.pending.get(requestId)
        if (!pending || pending.connection !== this.connection) return
        try { pending.connection.respond(pending.rpcId,{outcome:'cancelled'}) } catch {}
        this.pending.delete(requestId)
        this.emitEvent({type:'approval_request',state:'cancelled',payload:{requestId,resolved:true}})
      },300_000)
      timer.unref?.()
      this.pending.set(requestId,{rpcId:message.id,connection,turn:this.activeTurn,optionIds:new Set(),kind:'question',fields,timer,childId})
      this.questionTools.add(params.toolCallId)
      this.emitEvent({type:'approval_request',state:'pending',payload:{id:requestId,requestId,kind:'question',method:message.method,params,...(childId ? {childSessionId:childId} : {})}})
      return
    }
    if (message.method !== 'session/request_permission') { connection.respondError(message.id,-32601,'Unsupported ACP client method'); return }
    const params = message.params, options = Array.isArray(params?.options) ? params.options : []
    if (!owned || !record(params.toolCall) || typeof params.toolCall.toolCallId !== 'string' || !params.toolCall.toolCallId || !options.length || this.pending.size >= 32 || options.length > 100 || options.some((x: any) => typeof x?.optionId !== 'string' || !x.optionId) || new Set(options.map((x: any) => x.optionId)).size !== options.length) { connection.respondError(message.id,-32602,'Invalid or inactive permission request'); return }
    if (this.provider === 'antigravity' && this.promptTurnId === undefined) this.markAntigravityBackground()
    if (this.provider === 'antigravity') this.antigravityActivity++
    if ((this.config.permissionMode || 'full-access') === 'full-access') { const allow = options.find((x: any) => x.kind === 'allow_always') || options.find((x: any) => x.kind === 'allow_once'); connection.respond(message.id,{outcome:allow ? {outcome:'selected',optionId:allow.optionId} : {outcome:'cancelled'}}); return }
    const requestId = `${this.eventPrefix}_${this.activeTurn}_${++this.itemSerial}`
    this.pending.set(requestId,{rpcId:message.id,connection,turn:this.activeTurn,optionIds:new Set(options.map((x: any) => x.optionId)),kind:'permission',childId})
    const tool = {...this.toolStateById.get(params.toolCall.toolCallId),...params.toolCall}
    this.emitEvent({type:'approval_request',state:'pending',payload:{id:requestId,requestId,kind:tool.kind === 'execute' ? 'command' : tool.kind === 'edit' ? 'fileChange' : 'permission',method:message.method,params:tool,options}})
  }
  private pushText(kind: 'agent' | 'thought' | 'user', delta: string, messageId?: unknown): void {
    if (!delta) return
    const nativeId = typeof messageId === 'string' ? `${kind}:${messageId}` : undefined
    if (this.textKind !== kind || nativeId !== undefined && this.textMessageId !== nativeId) {
      this.settleText(); this.textKind = kind; this.textMessageId = nativeId
      const previous = nativeId ? this.messageTexts.get(nativeId) : undefined
      this.textId = previous?.id || `${this.eventPrefix}-${kind}-${++this.itemSerial}`
      this.text = previous?.text || ''
    }
    this.text += delta
    if (this.textMessageId) this.messageTexts.set(this.textMessageId,{id:this.textId,text:this.text})
    this.emitEvent({type:kind === 'agent' ? 'agent_message' : kind === 'user' ? 'user_message' : 'reasoning',state:'running',payload:{id:this.textId,text:this.text,delta}})
    if (this.provider === 'antigravity' && this.backgroundUnconfirmed && this.antigravityPromptStartedAt !== undefined &&
      this.promptTurnId === undefined && kind === 'agent' && !this.antigravityRecycleAfterTurn && isAntigravityQuotaNotice(this.text)) {
      this.antigravityRecycleAfterTurn = true
      this.antigravityIdleWatch?.abort()
      this.antigravityIdleWatch = undefined
      this.watchAntigravityIdle()
    }
  }
  private pushTool(update: Record<string,any>): void {
    if (typeof update.toolCallId !== 'string') return
    const merged = {...this.toolStateById.get(update.toolCallId),...update}
    if (this.provider === 'deepseek' && merged.kind === 'other' && merged.title === 'bash') merged.kind = 'execute'
    this.toolStateById.set(update.toolCallId,merged)
    if (this.questionTools.has(update.toolCallId) && ['completed','failed'].includes(merged.status)) {
      this.questionTools.delete(update.toolCallId)
      if (merged.status === 'failed') this.emitEvent({type:'system_notice',payload:{kind:'warning',text:'Grok 提问工具未接受回复，请查看工具错误后继续。'}})
    }
    if (!merged.kind && merged.status == null && merged.content == null && merged.rawInput == null && merged.rawOutput == null) return
    const projected = projectACPTool(merged,this.provider); if (projected) this.emitEvent(projected)
  }
  private resetText(): void { this.textKind = null; this.textMessageId = undefined; this.text = ''; this.textId = '' }
  private settleText(): void {
    if (this.textKind && this.text) {
      if (this.provider === 'antigravity' && this.textKind === 'agent' && isAntigravityQuotaNotice(this.text)) {
        this.antigravityRecycleAfterTurn = true
      }
      this.emitEvent({type:this.textKind === 'agent' ? 'agent_message' : this.textKind === 'user' ? 'user_message' : 'reasoning',state:'success',payload:{id:this.textId,text:this.text}})
    }
    this.resetText()
  }
  private retirePending(state: 'failed' | 'cancelled'): void {
    for (const [requestId,pending] of this.pending) { clearTimeout(pending.timer); try { pending.connection.respond(pending.rpcId,pending.kind === 'question' ? {outcome:'cancelled'} : pending.kind === 'elicitation' ? {action:'cancel'} : {outcome:{outcome:'cancelled'}}) } catch {} this.emitEvent({type:'approval_request',state,payload:{requestId,resolved:true}}) }
    this.pending.clear()
  }
  private ownsTurn(turn: number): boolean { return this.running && this.activeTurn === turn }
  private finish(outcome: 'success' | 'failed' | 'cancelled',turn: number,authRequired = false,stopReason?: string,nativeSubmission?: 'not-submitted' | 'unknown'): void {
    if (!this.ownsTurn(turn)) return
    this.antigravityIdleWatch?.abort()
    this.antigravityIdleWatch = undefined
    this.clearAntigravitySteer(new ACPTimeoutError('Antigravity 插话已发送，但原回合已结束，送达归属未确认，请核对历史后继续'))
    this.stopWatchingMCodeGoal()
    this.settleTurnPromptIds()
    this.promptTurnId = undefined
    this.promptWritten = false
    this.promptAccepted = false
    this.activePromptMarkers = []
    this.activePromptEchoText = ''
    if (this.cancelTimer) clearTimeout(this.cancelTimer); this.cancelTimer = null
    this.retirePending(outcome === 'success' ? 'cancelled' : outcome)
    if (this.provider === 'antigravity' && outcome !== 'success') this.settleOpenTools(outcome)
    const quotaFailed = this.provider === 'antigravity' && stopReason === 'quota_exhausted'
    if (this.provider === 'antigravity' && this.backgroundUnconfirmed && this.antigravityIdle && (outcome === 'success' || quotaFailed)) {
      this.emitEvent({type:'system_notice',payload:{id:`${this.eventPrefix}-background-${turn}`,kind:quotaFailed ? 'warning' : 'info',
        text:quotaFailed ? 'Antigravity 本轮因额度耗尽停止。' : 'Antigravity 已确认本轮整体结束。',backgroundUnconfirmed:false}})
    }
    this.running = false; this.cancelling = false; this.backgroundUnconfirmed = false; this.turnSubmitted = false; this.promptAccepted = false; this.settleText()
    this.emitEvent({type:'turn_completed',state:outcome,payload:{id:`${this.eventPrefix}-turn-${turn}`,...(stopReason ? {stopReason} : {}),...(nativeSubmission ? {nativeSubmission} : {})}})
    const recycleAfterTurn = this.antigravityRecycleAfterTurn
    this.antigravityRecycleAfterTurn = false
    if (this.provider === 'antigravity') {
      if (quotaFailed || (outcome === 'success' && recycleAfterTurn)) this.retireAntigravityConnection()
      else if (outcome === 'success') this.scheduleAntigravityIdleRecycle()
      this.antigravityTurnAcpUsage = undefined
      this.antigravityTurnTranscriptUsage = undefined
      this.antigravityTurnHasAcpContext = false
      this.antigravityTurnAcpContextTokens = undefined
    }
    this.emit('done',{nativeSessionId:this.nativeSessionId,interrupted:outcome === 'cancelled',failed:outcome === 'failed',authRequired})
  }
  private emitKimiAuthError(error: unknown, nativeSubmission?: 'not-submitted' | 'unknown'): void {
    const id = `kimi-auth-${this.activeTurn}`
    const render = (state: KimiLoginState): void => this.emitEvent({
      type: 'error',
      state: 'failed',
      payload: {
        id,
        message: 'Kimi Code 登录已失效',
        authLogin: true,
        authStatus: state.status,
        ...(state.url ? { loginUrl: state.url } : {}),
        ...(state.message ? { loginError: state.message } : {}),
        ...(nativeSubmission ? { nativeSubmission } : {}),
        detail: error instanceof Error ? error.message : String(error)
      }
    })
    let unsubscribe = (): void => {}
    const env = typeof this.extraEnv === 'function' ? this.extraEnv() : this.extraEnv
    unsubscribe = startKimiLogin(this.agent.bin, env.KIMI_CODE_HOME).subscribe((state) => {
      if (!this.disposed) render(state)
      if (state.status === 'success' || state.status === 'failed') {
        unsubscribe()
        this.authLoginUnsubscribes.delete(unsubscribe)
      }
    })
    this.authLoginUnsubscribes.add(unsubscribe)
  }

  private emitEvent(event: Omit<UAEvent,'sessionId' | 'seq' | 'ts'>): void {
    if (event.type === 'user_message' && typeof event.payload.text === 'string') reconcileAssistantText(this.sessionId, event.payload.text, this.nativeSessionId)
    if (this.promptTurnId !== undefined && ['agent_message', 'reasoning', 'command_exec'].includes(event.type)) { this.inputDelivery?.accepted(); this.inputDelivery = undefined }
    this.emit('event',{...event,sessionId:this.sessionId,seq:this.seqRef.n++,ts:Date.now()} satisfies UAEvent)
  }
}
export async function probeGrokACP(
  bin = 'grok',
  cwd?: string,
  extraEnv: NodeJS.ProcessEnv = {}
): Promise<{ status: 'uninstalled' | 'incompatible' | 'needs-auth' | 'ready'; path?: string; version?: string; contract?: GrokACPContract; reason?: string }> {
  let path = bin
  if (!isAbsolute(bin)) {
    try {
      path = await findAgentExecutable(bin, { ...process.env, ...extraEnv }) || ''
      if (!path) return { status: 'uninstalled', reason: `${bin} 未找到` }
    } catch {
      return { status: 'incompatible', path: bin, reason: 'Grok 程序路径无法访问，请检查权限后重新检测' }
    }
  }
  let version = 'unknown'
  try {
    version = (await execFileP(path, ['--no-auto-update','--version'], { timeout: 8000, env: { ...process.env, ...extraEnv } })).stdout.trim().split('\n')[0]
  } catch {}
  const agent: AgentDef = {
    id: 'grok', name: 'Grok', bin: path, adapter: 'grok', icon: 'grok', builtin: true,
    capabilities: { modelSelect: true, reasoningEffort: true, permissionModes: GROK_PERMISSION_MODES },
    models: []
  }
  const temporary = await mkdtemp(join(tmpdir(), 'uniagent-grok-probe-'))
  const home = join(temporary, 'grok')
  await mkdir(home, { mode: 0o700 })
  const nativeHome = extraEnv.GROK_HOME || process.env.GROK_HOME || join(extraEnv.HOME || process.env.HOME || homedir(), '.grok')
  let runner: GrokACPRunner | undefined
  try {
    for (const name of ['auth.json', 'config.toml']) {
      try { await cp(join(nativeHome, name), join(home, name)); await chmod(join(home, name), 0o600) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    runner = new GrokACPRunner('grok-probe', { n: 0 }, agent, {
      agentId: 'grok', permissionMode: 'full-access', workdir: temporary
    }, undefined, { ...extraEnv, GROK_HOME: home })
    const probed = await runner.probeSession()
    return { status: 'ready', path, version, contract: probed.contract }
  } catch (error: any) {
    const needsAuth = error instanceof ACPRemoteError && /authentication required|not authenticated|invalid api key/i.test(error.remoteMessage || error.message)
    const reason = needsAuth ? 'Grok 连接需要认证，请登录或配置 API Key'
      : error instanceof ACPRecoveryError ? error.message
      : error instanceof ACPTimeoutError ? 'Grok 检测超时，请检查服务与网络后重试'
      : `Grok 协议或服务检测失败${error instanceof ACPRemoteError ? `（错误码 ${error.code}）` : ''}，请检查程序版本、权限与配置后重试`
    return { status: needsAuth ? 'needs-auth' : 'incompatible', path, version, reason }
  } finally {
    await runner?.disposeAndWait()
    await rm(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

export async function probeKimiACP(
  bin = 'kimi',
  cwd?: string,
  extraEnv: NodeJS.ProcessEnv = {}
): Promise<{ status: 'uninstalled' | 'incompatible' | 'needs-auth' | 'ready'; path?: string; version?: string; contract?: GrokACPContract; reason?: string }> {
  let path = bin
  if (!isAbsolute(bin)) {
    try {
      path = (await execFileP('/usr/bin/which', [bin], { timeout: 5000, env: { ...process.env, ...extraEnv } })).stdout.trim().split('\n')[0]
    } catch {
      return { status: 'uninstalled', reason: `${bin} 不在 PATH 中` }
    }
  }
  let version = 'unknown'
  try {
    version = (await execFileP(path, ['--version'], { timeout: 8000, env: { ...process.env, ...extraEnv } })).stdout.trim().split('\n')[0]
  } catch {}
  const agent: AgentDef = {
    id: 'kimi', name: 'Kimi Code', bin: path, adapter: 'kimi', icon: 'kimi', builtin: true,
    capabilities: { modelSelect: true, reasoningEffort: false, permissionModes: KIMI_PERMISSION_MODES, protocol: 'acp' },
    models: []
  }
  const runner = new GrokACPRunner(`kimi-probe-${randomUUID()}`, { n: 0 }, agent, {
    agentId: 'kimi', permissionMode: 'full-access', workdir: cwd || process.cwd()
  }, undefined, extraEnv)
  let createdSessionId: string | undefined
  try {
    const probed = await runner.probeSession()
    createdSessionId = probed.nativeSessionId
    return { status: 'ready', path, version, contract: probed.contract }
  } catch (error: any) {
    const message = String(error?.message || error)
    const needsAuth = isKimiAuthorizationError(error) || (
      error instanceof ACPRemoteError && isKimiAuthorizationError(error.remoteMessage)
    )
    return { status: needsAuth ? 'needs-auth' : 'incompatible', path, version, reason: message }
  } finally {
    await runner.disposeAndWait()
    if (createdSessionId) await deleteKimiSession(createdSessionId, path, cwd, extraEnv).catch(() => undefined)
  }
}

function grokHistoryArgs(): string[] { return ['--no-auto-update', 'agent', '--no-leader', 'stdio'] }

function newGrokHistoryConnection(
  bin: string,
  cwd: string | undefined,
  extraEnv: NodeJS.ProcessEnv
): ACPConnection {
  return new ACPConnection({
    bin,
    args: grokHistoryArgs(),
    cwd,
    env: { ...process.env, ...nativeCredentialEnv('grok'), ...extraEnv },
    providerLabel: 'Grok',
    validateInitialize: (value) => validateACPInitialize(value, 'Grok')
  })
}

function newKimiHistoryConnection(
  bin: string,
  cwd: string | undefined,
  extraEnv: NodeJS.ProcessEnv
): ACPConnection {
  return new ACPConnection({
    bin,
    args: ['acp'],
    cwd,
    env: { ...process.env, ...extraEnv },
    providerLabel: 'Kimi Code',
    validateInitialize: (value) => validateACPInitialize(value, 'Kimi Code')
  })
}

function grokUpdatedAt(value: unknown): number {
  const timestamp = typeof value === 'number' ? value : Date.parse(String(value ?? ''))
  return Number.isFinite(timestamp) ? timestamp : 0
}

async function listAllGrokSessions(
  connection: ACPConnection,
  cwd?: string
): Promise<any[]> {
  const sessions: any[] = []
  let cursor: string | undefined
  const seenCursors = new Set<string>()
  do {
    const result = await connection.request('session/list', {
      ...(cwd ? { cwd } : {}),
      ...(cursor ? { cursor } : {})
    })
    if (!record(result) || !Array.isArray(result.sessions)) {
      throw new Error('Grok session/list 返回了无效会话列表')
    }
    sessions.push(...result.sessions)
    const next = typeof result.nextCursor === 'string' && result.nextCursor
      ? result.nextCursor
      : undefined
    if (next && seenCursors.has(next)) throw new Error('Grok session/list 返回了重复 cursor')
    if (next) seenCursors.add(next)
    cursor = next
  } while (cursor)
  return sessions
}

/** ACP-only Grok history listing; never reads Grok's private session store. */
export async function listGrokSessions(
  bin = 'grok',
  cwd?: string,
  extraEnv: NodeJS.ProcessEnv = {}
): Promise<SessionSummary[]> {
  if (cwd !== undefined && (!cwd || !isAbsolute(cwd) || cwd.includes(String.fromCharCode(0)))) {
    throw new Error('Grok session/list cwd 必须是绝对路径')
  }
  const connection = newGrokHistoryConnection(bin, cwd, extraEnv)
  try {
    const initialize = await connection.initialize()
    if (!initialize.agentCapabilities?.sessionCapabilities?.list) return []
    const rows = await listAllGrokSessions(connection, cwd)
    return rows
      .filter((row) => record(row) && typeof row.sessionId === 'string' && row.sessionId)
      .map((row) => ({
        id: row.sessionId,
        title: typeof row.title === 'string' && row.title ? row.title : '(Grok 会话)',
        cwd: typeof row.cwd === 'string' ? row.cwd : undefined,
        updatedAt: grokUpdatedAt(row.updatedAt),
        agentId: 'grok'
      }))
      .sort((left, right) => right.updatedAt - left.updatedAt)
  } finally {
    await connection.closeAndWait()
  }
}

/**
 * ACP-only MiniMax Code history listing.
 *
 * The CLI is queried through `session/list` only — UniAgent never reads the
 * MiniMax Code session store directly.
 */
export async function listMCodeSessions(
  bin = 'mcode',
  cwd?: string,
  extraEnv: NodeJS.ProcessEnv = {}
): Promise<SessionSummary[]> {
  if (cwd !== undefined && (!cwd || !isAbsolute(cwd) || cwd.includes(String.fromCharCode(0)))) {
    throw new Error('MiniMax Code session/list cwd 必须是绝对路径')
  }
  const connection = new ACPConnection({
    bin,
    args: acpLaunchArgs('mcode', {} as SessionConfig),
    cwd: cwd || process.cwd(),
    env: { ...process.env, ...extraEnv },
    providerLabel: 'mcode',
    validateInitialize: v => validateACPInitialize(v, 'mcode')
  })
  try {
    const initialize = await connection.initialize()
    if (!initialize.agentCapabilities?.sessionCapabilities?.list) return []
    const rows = await listAllGrokSessions(connection, cwd)
    return rows
      .filter((row) => record(row) && typeof row.sessionId === 'string' && row.sessionId)
      .map((row) => ({
        id: row.sessionId,
        title: typeof row.title === 'string' && row.title ? row.title : '(MiniMax Code 会话)',
        cwd: typeof row.cwd === 'string' ? row.cwd : undefined,
        updatedAt: grokUpdatedAt(row.updatedAt),
        agentId: 'mcode'
      }))
      .sort((left, right) => right.updatedAt - left.updatedAt)
  } finally {
    await connection.closeAndWait()
  }
}

export async function forkMCodeSession(id: string, bin: string, cwd: string, env: NodeJS.ProcessEnv = {}): Promise<{ nativeId: string; cwd: string; model?: string }> {
  if (!id || id.includes('\0') || !isAbsolute(cwd)) throw new Error('MiniMax Code 分叉会话或工作目录无效')
  const connection = new ACPConnection({ bin, args: acpLaunchArgs('mcode', {} as SessionConfig), cwd,
    env: { ...process.env, ...env }, providerLabel: 'MiniMax Code', validateInitialize: v => validateACPInitialize(v, 'MiniMax Code') })
  try {
    const initialize = await connection.initialize()
    if (!advertisedACPCapability(initialize.agentCapabilities?.sessionCapabilities?.fork)) throw unsupported()
    const response = await connection.request('session/fork', { sessionId: id, cwd, mcpServers: [] })
    if (typeof response?.sessionId !== 'string' || !response.sessionId || response.sessionId === id) throw new Error('MiniMax Code 未返回独立分叉会话')
    return { nativeId: response.sessionId, cwd, model: acpOption(response, 'model')?.currentValue }
  } finally { await connection.closeAndWait() }
}

/** Replay one MiniMax Code session through official ACP session/load. */
export async function loadMCodeSessionEvents(
  id: string,
  bin = 'mcode',
  cwd?: string,
  extraEnv: NodeJS.ProcessEnv = {}
): Promise<{ events: UAEvent[]; cwd?: string; model?: string; effort?: SessionConfig['effort']; syntheticTimestamps?: boolean }> {
  return loadStableSessionEvents('mcode', id, bin, cwd, extraEnv)
}

/** ACP-only Kimi history listing. Kimi 2.0.2 does not consume list cursors. */
export async function listKimiSessions(
  bin = 'kimi',
  cwd?: string,
  extraEnv: NodeJS.ProcessEnv = {}
): Promise<SessionSummary[]> {
  if (cwd !== undefined && (!cwd || !isAbsolute(cwd) || cwd.includes(String.fromCharCode(0)))) {
    throw new Error('Kimi session/list cwd 必须是绝对路径')
  }
  const connection = newKimiHistoryConnection(bin, cwd, extraEnv)
  try {
    const initialize = await connection.initialize()
    if (!initialize.agentCapabilities?.sessionCapabilities?.list) return []
    const result = await connection.request('session/list', cwd ? { cwd } : {})
    if (!record(result) || !Array.isArray(result.sessions)) throw new Error('Kimi session/list 返回了无效会话列表')
    return result.sessions
      .filter((row: any) => record(row) && typeof row.sessionId === 'string' && row.sessionId)
      .map((row: any) => ({
        id: row.sessionId,
        title: typeof row.title === 'string' && row.title ? row.title : '(Kimi 会话)',
        cwd: typeof row.cwd === 'string' ? row.cwd : undefined,
        updatedAt: grokUpdatedAt(row.updatedAt),
        agentId: 'kimi'
      }))
      .sort((left: SessionSummary, right: SessionSummary) => right.updatedAt - left.updatedAt)
  } finally {
    await connection.closeAndWait()
  }
}

/** Replay one Grok session through ACP session/load. */
export async function loadGrokSessionEvents(
  id: string,
  bin = 'grok',
  cwd?: string,
  extraEnv: NodeJS.ProcessEnv = {}
): Promise<{ events: UAEvent[]; cwd?: string; model?: string; effort?: string; contextWindow?: number; syntheticTimestamps?: boolean }> {
  return loadStableSessionEvents('grok',id,bin,cwd,extraEnv)
}
export async function loadAntigravityACPEvents(id: string, bin: string, cwd?: string, env: NodeJS.ProcessEnv = {}): Promise<{events:UAEvent[];cwd?:string;model?:string;effort?:SessionConfig['effort'];syntheticTimestamps?:boolean}> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('Antigravity 会话 ID 无效')
  return loadStableSessionEvents('antigravity',id,bin,cwd,env)
}
/**
 * Locate the native Antigravity data directories for one session.
 *
 * History lookup is best effort: when the worker cannot be spawned (for example
 * `app.asar` is briefly unreadable) an empty result would drop the user into a
 * brand-new native store. Fall back to the directory already confirmed for this
 * session plus the app-data directories that actually exist, and record the real
 * failure instead of disabling Antigravity entirely.
 */
async function candidateAntigravityRoots(
  id: string,
  home: string,
  options: { preferredRoot?: string; sessionId?: string; locate?: (id: string, home?: string) => Promise<string[]> } = {}
): Promise<string[]> {
  const locate = options.locate ?? findAntigravitySessionRoots
  try {
    return await locate(id, home)
  } catch (error) {
    diagnostics.record({
      category: 'app_runtime',
      level: 'warn',
      source: 'antigravity-history',
      agentId: 'antigravity',
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      code: 'session_root_locate_fallback',
      message: `Antigravity 会话目录定位失败，已退回本地候选目录：${error instanceof Error ? error.message : String(error)}`,
      sample: runtimeDiagnosticSample(error, { nativeSessionId: id, preferredRoot: options.preferredRoot })
    })
  }
  const roots: string[] = []
  const candidates = [
    ...(options.preferredRoot ? [options.preferredRoot] : []),
    ...(await discoverAntigravityHistoryRoots(home).catch(() => [] as string[]))
  ]
  for (const root of candidates) {
    if (roots.includes(root)) continue
    try {
      if ((await stat(root)).isDirectory()) roots.push(root)
    } catch { /* A missing app-data directory is simply not a candidate. */ }
  }
  return roots
}

async function loadStableSessionEvents(provider: ACPProvider,id: string,bin: string,cwd?: string,extraEnv: NodeJS.ProcessEnv = {}): Promise<{events:UAEvent[];cwd?:string;model?:string;effort?:SessionConfig['effort'];syntheticTimestamps?:boolean}> {
  if (!id || id.includes(String.fromCharCode(0))) throw new Error('Grok sessionId 无效')
  const env = {...process.env,...(provider === 'grok' || provider === 'antigravity' ? nativeCredentialEnv(provider) : {}),...extraEnv}
  const candidateRoots = provider === 'antigravity'
    ? await candidateAntigravityRoots(id, env.HOME || process.env.HOME || homedir())
    : []
  const attempts: Array<string | undefined> = candidateRoots.length ? candidateRoots : [undefined]
  for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex++) {
    const attemptRoot = attempts[attemptIndex]
    const hasNextAttempt = attemptIndex < attempts.length - 1
    const args = acpLaunchArgs(provider,{} as SessionConfig)
    if (attemptRoot) args.push('--gemini-dir',dirname(attemptRoot),'--app-data-dir',basename(attemptRoot))
    const connection = new ACPConnection({bin,args,cwd:cwd || process.cwd(),env,providerLabel:provider,validateInitialize:v => validateACPInitialize(v,provider),
      ...(provider === 'antigravity' && env.GEMINI_API_KEY ? {authenticate:(transport:ACPConnection) => transport.request('authenticate',{methodId:'gemini-api-key'}).then(() => {})} : {})})
    const release = provider === 'antigravity' ? claimNativeSession(provider,bin,env,id,connection) : undefined
    const projection = new ACPHistoryProjection(provider)
    let loading = false
    let replayedContextTokens: number | undefined
    connection.on('notification', (message: ACPJsonRpcMessage) => {
      if (!loading || message.params?.sessionId !== id) return
      const replayTokens = boundedTokenCount(message.params._meta?.totalTokens)
      if (replayTokens !== undefined) replayedContextTokens = replayTokens
      // The Grok extension closes replayed turns only; live turns still follow session/prompt.
      const completion = provider === 'grok' && ['_x.ai/session/update','_x.ai/session_notification'].includes(message.method || '') && ['turn_completed','image_dropped'].includes(message.params.update?.sessionUpdate)
      if (message.method !== 'session/update' && !completion) return
      if (record(message.params.update)) projection.push(message.params.update, typeof message.params._meta?.agentTimestampMs === 'number' ? message.params._meta.agentTimestampMs : undefined)
    })
    connection.on('request', (message: ACPJsonRpcMessage) => {
      if (message.id !== undefined) connection.respondError(message.id, -32601, 'History replay is read-only')
    })
    try {
      const initialize = await connection.initialize()
      if (initialize.agentCapabilities?.loadSession !== true) {
        throw new Error(`${provider} ACP 未声明 session/load`)
      }
      const canList = advertisedACPCapability(initialize.agentCapabilities?.sessionCapabilities?.list)
      const row = canList ? (await listAllGrokSessions(connection, cwd)).find((entry) => entry?.sessionId === id) : undefined
      if (canList && !row) throw new Error(`${provider} 会话不存在：${id}`)
      const sessionCwd = cwd || row?.cwd || process.cwd()
      loading = true
      let response: any
      try {
        response = await connection.request('session/load', {
          sessionId: id,
          cwd: sessionCwd,
          mcpServers: []
        }, provider === 'antigravity' ? ANTIGRAVITY_SESSION_START_TIMEOUT_MS : undefined)
      } finally {
        loading = false
      }
      if (!record(response) || response.sessionId !== undefined && response.sessionId !== id) throw new Error(`${provider} 回放返回了无效或跨会话的 sessionId`)
      projection.finish()
      const modelOption = acpOption(response, 'model')
      // Grok's replayed usage footer is the turn's cumulative spend, not the
      // window occupancy. Replayed updates stamp the bounded context in `_meta`;
      // persisted signals are the fallback when the validated replay omits it.
      if (provider === 'grok' && grokNativeHandshake(initialize).confirmed) {
        let contextUsage: GrokContextUsage | undefined = replayedContextTokens === undefined ? undefined : { contextTokens: replayedContextTokens }
        if (contextUsage === undefined) {
          try {
            contextUsage = stateContextUsage(await connection.request('_x.ai/session/state', { sessionId: id, cwd: sessionCwd }, 3000))
          } catch {
            // Context signals are optional; history must still load without them.
          }
        }
        if (contextUsage) {
          const previous = projection.events.at(-1)
          const ts = typeof previous?.ts === 'number' && previous.ts > 0 ? previous.ts : Date.now()
          projection.events.push({ ...grokContextEvent(`grok-history-context-${id}`, contextUsage, modelOption?.currentValue, ts), seq: projection.events.length })
        }
      }
      if (provider === 'grok') await materializeGrokHistoryImages(projection.events,extraEnv)
      const syntheticTimestamps = !projection.hasNativeTimestamps
      if (provider === 'antigravity') {
        try {
          const hydrated = await hydrateAntigravityACPEvents({
            root: attemptRoot,
            home: env.HOME || process.env.HOME || homedir(),
            id,
            events: projection.events,
            applyTimestamps: syntheticTimestamps,
            fallbackModel: modelOption?.currentValue,
            hasNativeTimestamps: projection.hasNativeTimestamps
          })
          if (hydrated.applied) projection.events.splice(0, projection.events.length, ...hydrated.events)
        } catch { /* Missing or unreadable Antigravity transcript leaves ACP history unchanged. */ }
      }
      return {
        events: projection.events,
        cwd: typeof row?.cwd === 'string' ? row.cwd : cwd,
        model: modelOption?.currentValue,
        effort: acpOption(response, 'thought_level')?.currentValue,
        ...(syntheticTimestamps ? { syntheticTimestamps: true } : {})
      }
    } catch (error) {
      const missingSession = error instanceof Error && error.message === `${provider} 会话不存在：${id}`
      if (provider === 'antigravity' && hasNextAttempt && (missingSession || isAntigravitySessionReadError(error))) {
        continue
      }
      throw error
    } finally {
      await connection.closeAndWait()
      release?.()
    }
  }
  throw new Error(`${provider} 会话不存在：${id}`)
}

/** Strict native deletion: caller removes local state only after this resolves. */
export async function deleteGrokSession(
  id: string,
  bin = 'grok',
  cwd?: string,
  extraEnv: NodeJS.ProcessEnv = {}
): Promise<void> {
  if (!id || id.includes(String.fromCharCode(0))) throw new Error('Grok sessionId 无效')
  const connection = newGrokHistoryConnection(bin, cwd, extraEnv)
  try {
    const initialized = await connection.initialize()
    if (advertisedACPCapability(initialized.agentCapabilities?.sessionCapabilities?.delete)) await connection.request('session/delete', { sessionId:id })
  } finally { await connection.closeAndWait() }
}

export async function deleteKimiSession(
  id: string,
  bin = 'kimi',
  cwd?: string,
  extraEnv: NodeJS.ProcessEnv = {}
): Promise<void> {
  if (!id || id.includes(String.fromCharCode(0))) throw new Error('Kimi sessionId 无效')
  const connection = newKimiHistoryConnection(bin, cwd, extraEnv)
  try {
    const initialize = await connection.initialize()
    if (!initialize.agentCapabilities?.sessionCapabilities?.delete) {
      return
    }
    await connection.request('session/delete', { sessionId: id })
  } finally {
    await connection.closeAndWait()
  }
}


/** History is available only when the official ACP server declares it. */
export async function listDeepSeekSessions(bin: string,cwd?: string,env: NodeJS.ProcessEnv = {}): Promise<SessionSummary[]> {
  const connection = new ACPConnection({bin,args:['--profile','acp'],cwd:cwd || process.cwd(),env:{...process.env,...env},providerLabel:'DeepSeek Harness',validateInitialize:v => validateACPInitialize(v,'DeepSeek Harness')})
  try {
    const initialized = await connection.initialize()
    if (!advertisedACPCapability(initialized.agentCapabilities?.sessionCapabilities?.list)) return []
    return (await listAllGrokSessions(connection,cwd)).filter(x => typeof x?.sessionId === 'string').map(x => ({id:x.sessionId,title:x.title || '(DeepSeek 会话)',cwd:x.cwd,updatedAt:grokUpdatedAt(x.updatedAt),agentId:'deepseek'}))
  } finally { await connection.closeAndWait() }
}
export async function loadDeepSeekSessionEvents(id: string,bin: string,cwd?: string,env: NodeJS.ProcessEnv = {}): Promise<{events:UAEvent[];cwd?:string;model?:string;effort?:SessionConfig['effort'];contextWindow?:number;syntheticTimestamps?:boolean}> { return loadStableSessionEvents('deepseek',id,bin,cwd,env) }
export async function forkDeepSeekSession(_id: string,_bin: string,_cwd: string,_env: NodeJS.ProcessEnv = {},_seq?: number,_options: {model?:string;effort?:SessionConfig['effort'];mcpServers?:ReturnType<typeof handoffMcpServers>;point?:import('../shared/types.ts').HistoryForkPoint} = {}): Promise<{nativeId:string;cwd?:string;model?:string;effort?:SessionConfig['effort']}> { throw unsupported() }
export async function inspectDeepSeekInventory(_bin: string,_cwd: string,_env: NodeJS.ProcessEnv = {}): Promise<any> { throw unsupported() }
