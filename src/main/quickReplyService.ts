import { buildQuickReplyPrompt, parseQuickReplies } from '../shared/quickReplies'
import { isTaskTitleEligible, resolveTaskTitleConfig, sanitizeTaskTitleSeed } from '../shared/taskTitle'
import { isNewTurnReplyExecutionBoundary, joinReplyTexts } from '../shared/turnReplies'
import type { AgentDef, Session, TaskTitleGenerationConfig, TaskTitleGeneratorRef, UAEvent } from '../shared/types'

interface Round {
  input: string; inputKey: string; wakeKey?: string; accepted: boolean; ended: boolean; failed: boolean; scheduled: boolean; turnId?: string
  finalId?: string
  replies: Map<string, string>
  /** Replies after the last real execution boundary: one logical final answer. */
  trailingReplies: Map<string, string>
  /** Execution bodies already started in this turn; their late terminal snapshots are not boundaries. */
  seenExecutions: Set<string>
  controller: AbortController
}
interface Dependencies {
  session(id: string): Session | undefined
  eligible?(session: Session): boolean
  ready?(session: Session): boolean
  agents(): AgentDef[]
  config(): { enabled: boolean; model?: TaskTitleGenerationConfig }
  generate(agent: AgentDef, config: TaskTitleGeneratorRef, prompt: string, signal: AbortSignal, id: string): Promise<string>
  publish(session: Session): void
}

/** Live main rounds only; suggestion state never changes the task lifecycle. */
export class QuickReplyService {
  private readonly rounds = new Map<string, Round>()
  private readonly queue: Array<{ id: string; round: Round }> = []
  private readonly flights = new Set<Promise<void>>()
  private active = false
  private closed = false
  constructor(private readonly deps: Dependencies) {}

  private isEligible(session: Session): boolean {
    return this.deps.eligible ? this.deps.eligible(session) : isTaskTitleEligible(session)
  }
  private isReady(session: Session): boolean {
    return this.deps.ready ? this.deps.ready(session) : true
  }

  observe(event: UAEvent): void {
    if (this.closed) return
    const session = this.deps.session(event.sessionId)
    if (!session || !this.isEligible(session) || session.readOnly || session.archived) return
    if (event.payload.automaticRecovery || event.payload.recoveryIntermediate || event.payload.delivery === 'async') return
    if (event.type === 'user_message' || event.type === 'goal_message') {
      const inputKey = `${event.seq}:${event.ts}`
      if (session.teamBinding && typeof event.payload.text === 'string' && event.payload.text.startsWith('[team_event：')) {
        if (session.quickReplies) { session.quickReplies = undefined; this.deps.publish(session) }
        const existing = this.rounds.get(session.id)
        if (!existing || existing.wakeKey === inputKey) return
        existing.controller.abort()
        this.rounds.set(session.id, { input: existing.input, inputKey: existing.inputKey, wakeKey: inputKey,
          accepted: existing.accepted, ended: false, failed: false, scheduled: false, replies: new Map(),
          trailingReplies: new Map(), seenExecutions: new Set(), controller: new AbortController() })
        return
      }
      const previous = this.rounds.get(session.id)
      if (previous?.inputKey === inputKey) return
      const inheritedExecutions = event.payload.appendedToTurn === true && previous
        ? new Set(previous.seenExecutions)
        : new Set<string>()
      this.remove(session.id)
      const text = event.payload.displayText || event.payload.text || (event.payload.attachments?.length ? '用户发送了附件，请结合最终回复判断下一步。' : '')
      if (typeof text !== 'string' || !text.trim()) return
      this.rounds.set(session.id, { input: sanitizeTaskTitleSeed({ primaryIntent: text }).primaryIntent, inputKey,
        accepted: false, ended: false, failed: false, scheduled: false, replies: new Map(),
        trailingReplies: new Map(), seenExecutions: inheritedExecutions, controller: new AbortController() })
      return
    }
    const round = this.rounds.get(session.id)
    if (!round || round.ended) return
    const turnId = typeof event.payload.turnId === 'string' ? event.payload.turnId : undefined
    if (event.type === 'turn_started') {
      if (round.turnId && turnId !== round.turnId) {
        round.replies.clear(); round.finalId = undefined; round.trailingReplies.clear(); round.seenExecutions.clear()
      }
      round.turnId = turnId
      return
    }
    if (round.turnId && turnId && round.turnId !== turnId) return
    // Register started executions even after an explicit final id so later terminal
    // snapshots for the same background tool are not mistaken for new work.
    const isNewBoundary = isNewTurnReplyExecutionBoundary(event, round.seenExecutions)
    if (isNewBoundary && !round.finalId) round.trailingReplies.clear()
    if (event.type === 'agent_message' && event.payload.kind !== 'thinking' && !['failed','cancelled'].includes(event.state || '')) {
      const key = event.payload.messageId || event.payload.id || 'last'
      const text = typeof event.payload.text === 'string' ? event.payload.text
        : typeof event.payload.delta === 'string' ? (round.replies.get(key) || '') + event.payload.delta : ''
      if (text.trim()) {
        const sanitized = sanitizeTaskTitleSeed({ primaryIntent: '', assistantResponse: text }).assistantResponse || ''
        round.replies.set(key, sanitized)
        if (event.payload.phase !== 'commentary' && sanitized.trim()) round.trailingReplies.set(key, sanitized)
      }
      if (event.payload.phase === 'final_answer') round.finalId = key
    }
    if (event.type === 'turn_completed') {
      round.ended = true
      round.failed = ['failed','cancelled'].includes(event.state || '')
      if (round.failed || !this.response(round).trim()) return
      this.schedule(session.id, round)
    }
  }

  accepted(id: string): void {
    const round = this.rounds.get(id)
    if (!round) return
    round.accepted = true
    if (round.ended && !round.failed) this.schedule(id, round)
  }
  settle(id?: string): void {
    if (this.closed) return
    for (const target of id ? [id] : [...this.rounds.keys()]) {
      const round = this.rounds.get(target)
      if (round && round.ended && !round.failed && !round.scheduled && this.response(round).trim()) this.schedule(target, round)
    }
  }
  private schedule(id: string, round: Round): void {
    if (!round.accepted || !round.ended || round.failed || round.scheduled || round.controller.signal.aborted) return
    const session = this.deps.session(id)
    if (!session || !this.isEligible(session) || session.archived || session.readOnly || !this.isReady(session)) return
    if (!this.deps.config().enabled || this.queue.length >= 128) return
    round.scheduled = true
    this.queue.push({ id, round }); this.pump()
  }
  private pump(): void {
    if (this.closed || this.active) return
    const next = this.queue.shift()
    if (!next) return
    this.active = true
    const flight = this.generate(next.id, next.round).finally(() => { this.active = false; this.flights.delete(flight); this.pump() })
    this.flights.add(flight)
  }
  private async generate(id: string, round: Round): Promise<void> {
    const selection = resolveTaskTitleConfig({ ...this.deps.config().model, enabled: true }, this.deps.agents())
    if (!this.current(id, round) || !selection.enabled || !selection.agent || !selection.config) return
    try {
      const text = await this.deps.generate(selection.agent, selection.config,
        buildQuickReplyPrompt(round.input, this.response(round)), round.controller.signal, id)
      if (!this.current(id, round)) return
      const session = this.deps.session(id)!
      const replies = parseQuickReplies(text)
      session.quickReplies = replies.length ? replies : undefined
      this.deps.publish(session)
    } catch { /* Suggestions are optional; leave the original input available. */ }
  }
  private response(round: Round): string {
    if (round.finalId) {
      const final = round.replies.get(round.finalId)
      if (final) return final
    }
    if (round.trailingReplies.size > 0) return joinReplyTexts([...round.trailingReplies.values()])
    return [...round.replies.values()].at(-1) || ''
  }
  private current(id: string, round: Round): boolean {
    const session = this.deps.session(id)
    return !this.closed && !round.controller.signal.aborted && this.rounds.get(id) === round && this.deps.config().enabled && !!session && !session.archived && !session.readOnly && this.isReady(session)
  }
  remove(id: string): void {
    this.rounds.get(id)?.controller.abort()
    this.rounds.delete(id)
    const session = this.deps.session(id)
    if (session?.quickReplies) { session.quickReplies = undefined; this.deps.publish(session) }
  }
  configurationChanged(): void { for (const id of this.rounds.keys()) this.remove(id) }
  async close(): Promise<void> { this.closed = true; this.configurationChanged(); this.queue.length = 0; await Promise.allSettled(this.flights) }
}
