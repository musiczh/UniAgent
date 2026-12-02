import type { Orchestrator } from '../orchestrator'
import { isSessionBusy } from '../../shared/sessionStatus'
import { ASSISTANT_APP_TAB_LIMIT, type PersonalAssistantSnapshot } from '../../shared/assistant'
import {
  parseAssistantAppStartInput,
  parseAssistantConversationSelection,
  pickAssistantAppStartSelection,
  type AssistantAppStartInput,
  type AssistantAppStartSelection,
  type AssistantConversationSelection
} from '../../shared/assistantConversation'
import type { Session, SessionConfig } from '../../shared/types'

export class AssistantCommands {
  private receipts = new Map<string, Promise<Session>>()
  private appConversationFlight?: Promise<Session>
  private pendingAppTabCreations = 0
  constructor(
    private orchestrator: Orchestrator,
    private snapshot: () => Promise<PersonalAssistantSnapshot>,
    private invalidate: () => Promise<void>,
    private defaultConfig: (selection?: AssistantConversationSelection) => Promise<SessionConfig>,
    private appTabConfig?: (selection?: AssistantAppStartSelection) => Promise<SessionConfig>,
    private createStartedAppSession?: (config: SessionConfig, input: AssistantAppStartInput) => Promise<Session>
  ) {}
  private openAppSessions(): Session[] {
    return this.orchestrator.listSessions()
      .filter(session => session.config.assistantSnapshot && session.config.assistantChannel === 'app' &&
        !session.assistantEndReason && !session.archived && !session.readOnly && !session.teamBinding && !session.handoffId)
      .sort((a, b) => (a.createdAt - b.createdAt) || a.id.localeCompare(b.id))
  }
  openAppConversation(): Promise<Session> {
    if (this.appConversationFlight) return this.appConversationFlight
    const open = this.openAppSessions()
    if (open.length) {
      return Promise.resolve(open.slice().sort((a, b) => ((b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt)) || b.id.localeCompare(a.id))[0])
    }
    const flight = this.defaultConfig().then(config => this.orchestrator.createAssistantDraft({ ...config, assistantChannel: 'app' }))
    this.appConversationFlight = flight
    void flight.then(() => { this.appConversationFlight = undefined }, () => { this.appConversationFlight = undefined })
    return flight
  }
  createAppTab(selection?: AssistantConversationSelection, requestId?: string): Promise<Session> {
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[\w-]{1,100}$/.test(requestId))) {
      return Promise.reject(new Error('invalid_assistant_command'))
    }
    try { selection = parseAssistantConversationSelection(selection) } catch (error) { return Promise.reject(error) }
    const receiptKey = requestId ? `app-tab:${requestId}` : undefined
    if (receiptKey && this.receipts.has(receiptKey)) return this.receipts.get(receiptKey)!
    if (this.openAppSessions().length + this.pendingAppTabCreations >= ASSISTANT_APP_TAB_LIMIT) {
      return Promise.reject(new Error(`最多同时打开 ${ASSISTANT_APP_TAB_LIMIT} 个 App 对话标签，请先关闭不用的标签`))
    }
    this.pendingAppTabCreations++
    const flight = this.defaultConfig(selection)
      .then(config => this.orchestrator.createAssistantDraft({ ...config, assistantChannel: 'app' }))
      .finally(() => { this.pendingAppTabCreations = Math.max(0, this.pendingAppTabCreations - 1) })
    if (receiptKey) {
      this.receipts.set(receiptKey, flight)
      if (this.receipts.size > 200) this.receipts.delete(this.receipts.keys().next().value!)
    }
    return flight
  }
  startAppTab(value: AssistantAppStartInput): Promise<Session> {
    let input: AssistantAppStartInput
    try { input = parseAssistantAppStartInput(value) } catch (error) { return Promise.reject(error) }
    if (!this.appTabConfig || !this.createStartedAppSession) return Promise.reject(new Error('App 标签启动能力不可用'))
    const receiptKey = input.requestId ? `app-start:${input.requestId}` : undefined
    if (receiptKey && this.receipts.has(receiptKey)) return this.receipts.get(receiptKey)!
    if (this.openAppSessions().length + this.pendingAppTabCreations >= ASSISTANT_APP_TAB_LIMIT) {
      return Promise.reject(new Error(`最多同时打开 ${ASSISTANT_APP_TAB_LIMIT} 个 App 对话标签，请先关闭不用的标签`))
    }
    this.pendingAppTabCreations++
    const selection = pickAssistantAppStartSelection(input)
    const flight = Promise.resolve().then(() => this.appTabConfig!(selection))
      .then(config => this.createStartedAppSession!({ ...config, assistantChannel: 'app' }, input))
      .finally(() => { this.pendingAppTabCreations = Math.max(0, this.pendingAppTabCreations - 1) })
    if (receiptKey) {
      this.receipts.set(receiptKey, flight)
      void flight.catch(() => { if (this.receipts.get(receiptKey) === flight) this.receipts.delete(receiptKey) })
      if (this.receipts.size > 200) this.receipts.delete(this.receipts.keys().next().value!)
    }
    return flight
  }
  async closeAppTab(sessionId: string, options?: { createReplacement?: boolean }): Promise<{ closed: Session; replacement?: Session }> {
    if (typeof sessionId !== 'string' || !sessionId.length) throw new Error('invalid_assistant_command')
    if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.keys(options).some(key => key !== 'createReplacement') ||
      (options.createReplacement !== undefined && typeof options.createReplacement !== 'boolean'))) throw new Error('invalid_assistant_command')
    const session = this.orchestrator.getSessionById(sessionId)
    if (!session?.config.assistantSnapshot || session.config.assistantChannel !== 'app' || session.teamBinding || session.readOnly || session.handoffId) {
      throw new Error('仅支持关闭 UniAgent App 对话标签')
    }
    const closed = this.orchestrator.closeAssistantAppSession(sessionId)
    if (options?.createReplacement === false || this.openAppSessions().length > 0) return { closed }
    const replacement = await this.openAppConversation().catch(() => undefined)
    return { closed, ...(replacement ? { replacement } : {}) }
  }
  execute(sessionId: string, command: 'new' | 'clear', requestId: string, selection?: AssistantConversationSelection): Promise<Session> {
    if (typeof sessionId !== 'string' || !['new','clear'].includes(command) || typeof requestId !== 'string' || !/^[\w-]{1,100}$/.test(requestId)) return Promise.reject(new Error('invalid_assistant_command'))
    try { selection = parseAssistantConversationSelection(selection) } catch (error) { return Promise.reject(error) }
    if (command === 'clear' && selection) return Promise.reject(new Error('清空对话不支持覆盖参数'))
    const key = `${sessionId}:${command}:${requestId}`
    if (this.receipts.has(key)) return this.receipts.get(key)!
    const result = this.run(sessionId, command, selection)
    this.receipts.set(key, result)
    if (this.receipts.size > 200) this.receipts.delete(this.receipts.keys().next().value!)
    return result
  }
  private async run(sessionId: string, command: 'new' | 'clear', selection?: AssistantConversationSelection): Promise<Session> {
    const session = this.orchestrator.getSessionById(sessionId)
    if (!session?.config.assistantSnapshot || session.teamBinding || session.readOnly || session.handoffId) throw new Error('assistant_session_required')
    this.orchestrator.lockAssistantCommand(sessionId)
    try {
      const { initializationJobId, initializationTargetAgentId, workspaceSelection, roleSnapshot, useAssistant, worktree, ...config } = session.config
      const nextConfig = command === 'new'
        ? { ...await this.defaultConfig(selection), ...(session.config.assistantChannel ? { assistantChannel: session.config.assistantChannel } : {}) }
        : { ...config, assistantSnapshot: await this.snapshot() }
      await this.invalidate()
      if (isSessionBusy(session.status) || this.orchestrator.getQueue(sessionId).length) {
        await new Promise<void>((resolve, reject) => {
          const end = () => { if (!isSessionBusy(session.status)) { cleanup(); resolve() } }
          const timer = setTimeout(() => { cleanup(); reject(new Error('assistant_session_busy')) }, 10000)
          const cleanup = () => { clearTimeout(timer); this.orchestrator.removeListener('statusChange', end); this.orchestrator.removeListener('assistantTurnEnded', end) }
          this.orchestrator.on('statusChange', end)
          this.orchestrator.on('assistantTurnEnded', end)
          this.orchestrator.interrupt(sessionId)
          end()
        })
      }
      if (this.orchestrator.getSessionById(sessionId) !== session) throw new Error('assistant_session_busy')
      return this.orchestrator.createAssistantDraft(nextConfig, sessionId, command)
    } finally { this.orchestrator.assistantCommandSessions.delete(sessionId) }
  }
}
