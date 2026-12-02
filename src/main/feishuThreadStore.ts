import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { FeishuThreadLink } from '../shared/types.ts'
import { resolveUserDataHome } from './userData.ts'

/**
 * Persistent Session bindings with one delivery watermark per Feishu topic.
 * The first binding is the default destination for single-topic operations.
 */
export class FeishuThreadStore {
  private readonly file: string
  private readonly inboundFile: string
  private links: Map<string, FeishuThreadLink[]>
  private handledInbound: Set<string>
  private pendingInbound: Set<string>

  constructor(directory = resolveUserDataHome(), private readonly onLinksChanged?: () => void) {
    this.file = join(directory, 'feishu-threads.json')
    this.inboundFile = join(directory, 'feishu-inbound.json')
    this.links = this.load()
    const inbound = this.loadInbound()
    this.handledInbound = inbound.handled
    this.pendingInbound = inbound.pending
  }

  private load(): Map<string, FeishuThreadLink[]> {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'))
      if (Array.isArray(raw)) {
        const map = new Map<string, FeishuThreadLink[]>()
        for (const item of raw) {
          if (item && typeof item.sessionId === 'string' && typeof item.chatId === 'string' && typeof item.rootMessageId === 'string') {
            const links = map.get(item.sessionId) || []
            if (links.some(link => link.rootMessageId === item.rootMessageId)) continue
            links.push({
              sessionId: item.sessionId,
              chatId: item.chatId,
              rootMessageId: item.rootMessageId,
              replyInThread: typeof item.replyInThread === 'boolean' ? item.replyInThread : undefined,
              rootAppId: typeof item.rootAppId === 'string' || item.rootAppId === null ? item.rootAppId : undefined,
              botAppId: typeof item.botAppId === 'string' ? item.botAppId : undefined,
              rootTitle: typeof item.rootTitle === 'string' ? item.rootTitle : undefined,
              rootTitleSyncBlocked: item.rootTitleSyncBlocked === true || undefined,
              rootTitleRetryAt: Number.isFinite(item.rootTitleRetryAt) ? item.rootTitleRetryAt : undefined,
              threadId: typeof item.threadId === 'string' ? item.threadId : undefined,
              boundAt: Number.isFinite(item.boundAt) ? item.boundAt : undefined,
              lastPushedSeq: Number.isFinite(item.lastPushedSeq) ? item.lastPushedSeq : 0,
              pendingRequestId: typeof item.pendingRequestId === 'string' ? item.pendingRequestId : undefined,
              driver: item.driver === 'feishu' || item.driver === 'app' ? item.driver : undefined
            })
            map.set(item.sessionId, links)
          }
        }
        return map
      }
    } catch { /* absent / corrupt → empty */ }
    return new Map()
  }

  private persist(): void {
    try { this.writeAtomically(this.file, this.all()) } catch { /* best effort */ }
  }

  private loadInbound(): { handled: Set<string>; pending: Set<string> } {
    try {
      const raw = JSON.parse(readFileSync(this.inboundFile, 'utf8'))
      if (Array.isArray(raw)) {
        return {
          handled: new Set(raw.filter((id): id is string => typeof id === 'string').slice(-500)),
          pending: new Set()
        }
      }
      if (raw && Array.isArray(raw.handled) && Array.isArray(raw.pending)) {
        return {
          handled: new Set(raw.handled.filter((id: unknown): id is string => typeof id === 'string').slice(-500)),
          pending: new Set(raw.pending.filter((id: unknown): id is string => typeof id === 'string').slice(-500))
        }
      }
    } catch { /* absent / corrupt → empty */ }
    return {
      handled: new Set(this.all().map((link) => link.rootMessageId).slice(-500)),
      pending: new Set()
    }
  }

  hasHandledInbound(id: string): boolean {
    // A pending id left by a process exit has an ambiguous outcome. Prefer
    // at-most-once delivery on restart so an accepted Agent turn cannot repeat.
    return this.handledInbound.has(id) || this.pendingInbound.has(id) || this.byRootMessage(id) !== undefined
  }

  private persistInbound(handled: string[], pending: string[]): void {
    this.writeAtomically(this.inboundFile, { handled, pending })
  }

  private writeAtomically(file: string, content: unknown): void {
    const temporary = `${file}.${process.pid}.tmp`
    try {
      if (!existsSync(dirname(file))) mkdirSync(dirname(file), { recursive: true })
      writeFileSync(temporary, JSON.stringify(content), { encoding: 'utf8', mode: 0o600 })
      renameSync(temporary, file)
    } catch (error) {
      try { unlinkSync(temporary) } catch { /* absent */ }
      throw error
    }
  }

  /** Persist a retryable reservation before any inbound business side effect. */
  reserveInbound(id: string): void {
    if (this.handledInbound.has(id) || this.pendingInbound.has(id)) return
    const pending = [...this.pendingInbound, id].slice(-500)
    this.persistInbound([...this.handledInbound], pending)
    this.pendingInbound = new Set(pending)
  }

  /** Commit a successfully accepted inbound message across reconnects/restarts. */
  rememberInbound(id: string): void {
    if (this.handledInbound.has(id)) return
    const handled = [...this.handledInbound, id].slice(-500)
    const pending = [...this.pendingInbound].filter((item) => item !== id)
    this.persistInbound(handled, pending)
    this.handledInbound = new Set(handled)
    this.pendingInbound = new Set(pending)
  }

  hasPendingInbound(id: string): boolean {
    return this.pendingInbound.has(id)
  }

  /** Release a failed reservation so a later Feishu delivery can retry it. */
  forgetInbound(id: string): void {
    if (!this.pendingInbound.has(id)) return
    const pending = [...this.pendingInbound].filter((item) => item !== id)
    this.persistInbound([...this.handledInbound], pending)
    this.pendingInbound = new Set(pending)
  }

  bySession(sessionId: string): FeishuThreadLink | undefined {
    return this.links.get(sessionId)?.[0]
  }

  forSession(sessionId: string): readonly FeishuThreadLink[] {
    return this.links.get(sessionId) || []
  }

  topic(sessionId: string, rootMessageId: string): FeishuThreadLink | undefined {
    return this.forSession(sessionId).find(link => link.rootMessageId === rootMessageId)
  }

  byThread(threadId: string): FeishuThreadLink | undefined {
    if (!threadId) return undefined
    for (const links of this.links.values()) {
      const found = links.find(link => link.threadId === threadId)
      if (found) return found
    }
  }

  /** Reverse-lookup by the thread's root message id (parent_id of a reply). */
  byRootMessage(rootMessageId: string): FeishuThreadLink | undefined {
    if (!rootMessageId) return undefined
    for (const links of this.links.values()) {
      const found = links.find(link => link.rootMessageId === rootMessageId)
      if (found) return found
    }
  }

  upsert(link: FeishuThreadLink): FeishuThreadLink {
    this.links.set(link.sessionId, [link, ...this.forSession(link.sessionId).slice(1).filter(topic => topic.rootMessageId !== link.rootMessageId)])
    this.persist()
    this.onLinksChanged?.()
    return link
  }

  addTopic(link: FeishuThreadLink): FeishuThreadLink {
    const existing = this.byRootMessage(link.rootMessageId)
    if (existing) {
      if (existing.sessionId !== link.sessionId || existing.chatId !== link.chatId || existing.botAppId !== link.botAppId) {
        throw new Error('当前话题已绑定其他会话')
      }
      return existing
    }
    this.writeAtomically(this.file, [...this.all(), link])
    this.links.set(link.sessionId, [...this.forSession(link.sessionId), link])
    this.onLinksChanged?.()
    return link
  }

  /** Merge a partial patch onto an existing link (no-op if unknown session). */
  patch(sessionId: string, patch: Partial<FeishuThreadLink>, rootMessageId?: string): FeishuThreadLink | undefined {
    const links = this.links.get(sessionId)
    const index = rootMessageId === undefined ? 0 : links?.findIndex(link => link.rootMessageId === rootMessageId) ?? -1
    const current = links?.[index]
    if (!current) return undefined
    const next = { ...current, ...patch, sessionId: current.sessionId }
    links![index] = next
    this.persist()
    return next
  }

  remove(sessionId: string): void {
    if (this.links.delete(sessionId)) {
      this.persist()
      this.onLinksChanged?.()
    }
  }

  all(): FeishuThreadLink[] {
    return [...this.links.values()].flat()
  }
}
