import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rm, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { TeamAssignment, TeamProject } from '../shared/teamTypes'
import {
  teamBoardKindMeta,
  type TeamBoardDetail,
  type TeamBoardDetailPayload,
  type TeamBoardIndexEntry,
  type TeamBoardMember,
  type TeamBoardView
} from '../shared/teamBoard'
import { atomicWriteFile } from './sessionStore'
import { resolveUserDataHome } from './userData'

const WRITE_DELAY_MS = 200
const DETAIL_WINDOW = 16000

interface BoardDocument {
  version: 1
  projectId: string
  nextSeq: number
  entries: TeamBoardIndexEntry[]
  details: Record<string, TeamBoardDetail>
}

export interface TeamBoardEntryInput {
  runId: number
  roundIndex: number
  /** Derived from `kind` when omitted. */
  category?: TeamBoardIndexEntry['category']
  kind: string
  title: string
  ts?: number
  fromMemberId?: string
  toMemberId?: string
  assignmentId?: string
  attempt?: number
  relayRound?: number
  questionId?: string
  status?: string
  detail?: TeamBoardDetail
}

type BoardProject = Pick<TeamProject, 'id' | 'team' | 'assignments' | 'memberSessions' | 'runId'>

const trimDetail = (detail: TeamBoardDetail | undefined): TeamBoardDetail | undefined => {
  if (!detail) return undefined
  const next: TeamBoardDetail = {}
  const compact = (value: string | undefined, limit = 8000): string | undefined => value === undefined ? undefined : value.slice(0, limit)
  // Detail is paged (16k windows), so keep the full dispatch prompt and the
  // member's final message while other fields stay small.
  const prompt = compact(detail.prompt, 100000)
  const expectedOutput = compact(detail.expectedOutput, 8000)
  const finalMessage = compact(detail.finalMessage, 32000)
  const question = compact(detail.question)
  const answer = compact(detail.answer)
  const summary = compact(detail.summary)
  const error = compact(detail.error)
  if (prompt !== undefined) next.prompt = prompt
  if (expectedOutput !== undefined) next.expectedOutput = expectedOutput
  if (finalMessage !== undefined) next.finalMessage = finalMessage
  if (question !== undefined) next.question = question
  if (answer !== undefined) next.answer = answer
  if (summary !== undefined) next.summary = summary
  if (error !== undefined) next.error = error
  if (detail.artifactRefs?.length) next.artifactRefs = [...detail.artifactRefs]
  return next
}

const hasDetail = (detail: TeamBoardDetail | undefined): boolean => !!detail && Object.keys(detail).length > 0

/**
 * Two-level collaboration board. Index entries are small and always persisted;
 * long text (prompt / final message / question / answer) lives in the detail
 * map and is returned only when the Leader or the process view asks for it.
 *
 * Loading is lazy: nothing is read at startup. A project without a board file
 * gets a read-only replay synthesized from its assignments on first access.
 */
export class TeamBoardStore extends EventEmitter {
  readonly root: string
  private readonly documents = new Map<string, BoardDocument>()
  private readonly writeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly writeTails = new Map<string, Promise<void>>()
  private readonly dirty = new Set<string>()
  private readonly deleted = new Set<string>()
  private closed = false

  constructor(root = resolveUserDataHome()) {
    super()
    this.root = join(root, 'team-board')
  }

  private file(projectId: string): string {
    return join(this.root, projectId + '.json')
  }

  private load(project: BoardProject): BoardDocument {
    const cached = this.documents.get(project.id)
    if (cached) return cached
    let document: BoardDocument | undefined
    const file = this.file(project.id)
    try {
      if (existsSync(file)) {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        if (parsed && Array.isArray(parsed.entries) && parsed.details && typeof parsed.details === 'object') {
          document = {
            version: 1,
            projectId: project.id,
            nextSeq: Number.isInteger(parsed.nextSeq) ? parsed.nextSeq : (parsed.entries.at(-1)?.seq ?? 0) + 1,
            entries: parsed.entries.filter((entry: unknown) => entry && typeof (entry as TeamBoardIndexEntry).id === 'string'),
            details: parsed.details as Record<string, TeamBoardDetail>
          }
        }
      }
    } catch { document = undefined }
    document ||= synthesizeDocument(project)
    this.documents.set(project.id, document)
    return document
  }

  /** Latest recorded seq (no view allocation); used as the Leader feed watermark. */
  lastSeq(project: BoardProject): number {
    const document = this.load(project)
    return document.entries.at(-1)?.seq ?? 0
  }

  /**
   * Latest seq produced by real work (member communication/activity) rather
   * than by the Leader's own wake cycle. The all-idle fallback compares against
   * this so a Leader that finishes without doing anything is not woken twice.
   */
  lastWorkSeq(project: BoardProject): number {
    const document = this.load(project)
    for (let index = document.entries.length - 1; index >= 0; index -= 1) {
      const kind = document.entries[index].kind
      if (kind === 'leader_started' || kind === 'leader_finished' || kind === 'all_idle_wakeup') continue
      return document.entries[index].seq
    }
    return 0
  }

  /** Leader feed: index entries after the watermark, oldest first. */
  indexSince(project: BoardProject, sinceSeq: number, limit = 40): TeamBoardIndexEntry[] {
    return this.load(project).entries.filter(entry => entry.seq > sinceSeq).slice(-limit)
  }

  view(project: BoardProject): TeamBoardView {
    const document = this.load(project)
    return {
      projectId: project.id,
      runId: project.runId,
      members: boardMembers(project),
      entries: [...document.entries],
      lastSeq: document.entries.at(-1)?.seq ?? 0
    }
  }

  detail(project: BoardProject, entryId: string, offset = 0): TeamBoardDetailPayload {
    const document = this.load(project)
    const entry = document.entries.find(item => item.id === entryId)
    if (!entry) throw new Error('board_entry_not_found')
    if (!Number.isInteger(offset) || offset < 0) throw new Error('invalid_offset')
    const detail = document.details[entryId] || {}
    const slice = (value?: string): string | undefined => value === undefined ? undefined : value.slice(offset, offset + DETAIL_WINDOW)
    const longest = Math.max(0, ...Object.values(detail).filter((value): value is string => typeof value === 'string').map(value => value.length))
    return {
      entryId,
      ...(slice(detail.prompt) !== undefined ? { prompt: slice(detail.prompt) } : {}),
      ...(slice(detail.expectedOutput) !== undefined ? { expectedOutput: slice(detail.expectedOutput) } : {}),
      ...(slice(detail.finalMessage) !== undefined ? { finalMessage: slice(detail.finalMessage) } : {}),
      ...(slice(detail.question) !== undefined ? { question: slice(detail.question) } : {}),
      ...(slice(detail.answer) !== undefined ? { answer: slice(detail.answer) } : {}),
      ...(slice(detail.summary) !== undefined ? { summary: slice(detail.summary) } : {}),
      ...(slice(detail.error) !== undefined ? { error: slice(detail.error) } : {}),
      ...(detail.artifactRefs?.length ? { artifactRefs: [...detail.artifactRefs] } : {}),
      nextOffset: longest > offset + DETAIL_WINDOW ? offset + DETAIL_WINDOW : null
    }
  }

  detailText(project: BoardProject, entryId: string): TeamBoardDetail {
    return this.load(project).details[entryId] || {}
  }

  record(project: BoardProject, input: TeamBoardEntryInput): TeamBoardIndexEntry {
    if (this.deleted.has(project.id)) throw new Error('board_project_deleted')
    const document = this.load(project)
    const seq = document.nextSeq
    document.nextSeq += 1
    const meta = teamBoardKindMeta(input.kind)
    const detail = trimDetail(input.detail)
    const entry: TeamBoardIndexEntry = {
      seq,
      id: 'board_' + project.id + '_' + seq,
      runId: input.runId,
      roundIndex: input.roundIndex,
      ts: input.ts ?? Date.now(),
      category: meta.category,
      kind: input.kind,
      ...(input.fromMemberId ? { fromMemberId: input.fromMemberId } : {}),
      ...(input.toMemberId ? { toMemberId: input.toMemberId } : {}),
      ...(input.assignmentId ? { assignmentId: input.assignmentId } : {}),
      ...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
      ...(input.relayRound !== undefined ? { relayRound: input.relayRound } : {}),
      ...(input.questionId ? { questionId: input.questionId } : {}),
      title: input.title.slice(0, 400),
      ...(input.status ? { status: input.status } : {}),
      hasDetail: hasDetail(detail)
    }
    document.entries.push(entry)
    if (detail) document.details[entry.id] = detail
    this.persist(project.id)
    this.emit('changed', { projectId: project.id, entry })
    return entry
  }

  /** Update the detail of an existing entry (e.g. a question that got answered). */
  patchDetail(project: BoardProject, entryId: string, patch: TeamBoardDetail, extra: Partial<Pick<TeamBoardIndexEntry, 'title' | 'status'>> = {}): void {
    const document = this.load(project)
    const entry = document.entries.find(item => item.id === entryId)
    if (!entry) return
    const detail = trimDetail({ ...(document.details[entryId] || {}), ...patch })
    if (detail) document.details[entryId] = detail
    entry.hasDetail = hasDetail(detail)
    if (extra.title !== undefined) entry.title = extra.title.slice(0, 400)
    if (extra.status !== undefined) entry.status = extra.status
    this.persist(project.id)
    this.emit('changed', { projectId: project.id, entry })
  }

  private persist(projectId: string): void {
    if (this.closed || this.deleted.has(projectId)) return
    this.dirty.add(projectId)
    const pending = this.writeTimers.get(projectId)
    if (pending) clearTimeout(pending)
    const timer = setTimeout(() => { this.writeTimers.delete(projectId); void this.writeNow(projectId) }, WRITE_DELAY_MS)
    timer.unref?.()
    this.writeTimers.set(projectId, timer)
  }

  private async writeNow(projectId: string): Promise<void> {
    const document = this.documents.get(projectId)
    if (!document || this.deleted.has(projectId)) return
    const snapshot = JSON.stringify(document, null, 2)
    const previous = this.writeTails.get(projectId) || Promise.resolve()
    const write = previous.catch(() => {}).then(async () => {
      // A project deleted while its write was queued must never resurrect the
      // board file (it contains conversation text).
      if (this.deleted.has(projectId)) return
      await mkdir(this.root, { recursive: true })
      if (this.deleted.has(projectId)) return
      await atomicWriteFile(this.file(projectId), snapshot)
      this.dirty.delete(projectId)
    }).catch(error => { this.emit('errorNotice', '团队协作面板保存失败：' + String(error)) })
    this.writeTails.set(projectId, write)
    await write
    if (this.writeTails.get(projectId) === write) this.writeTails.delete(projectId)
  }

  async flush(): Promise<void> {
    for (const [projectId, timer] of this.writeTimers) { clearTimeout(timer); this.writeTimers.delete(projectId) }
    await Promise.all([...this.dirty].map(projectId => this.writeNow(projectId)))
    await Promise.allSettled([...this.writeTails.values()])
  }

  async deleteProject(projectId: string): Promise<void> {
    // Tombstone first so an in-flight write cannot recreate the file after the
    // delete, then wait for the queued write chain before removing the file.
    this.deleted.add(projectId)
    const timer = this.writeTimers.get(projectId)
    if (timer) { clearTimeout(timer); this.writeTimers.delete(projectId) }
    this.documents.delete(projectId)
    this.dirty.delete(projectId)
    const pending = this.writeTails.get(projectId)
    if (pending) await pending.catch(() => {})
    try {
      await unlink(this.file(projectId))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await rm(join(this.root, projectId), { recursive: true, force: true })
  }

  /**
   * Synchronous shutdown: cancel pending debounced writes instead of starting
   * new background I/O. The app flushes explicitly before closing.
   */
  async close(): Promise<void> {
    if (this.closed) return
    for (const timer of this.writeTimers.values()) clearTimeout(timer)
    this.writeTimers.clear()
    this.closed = true
    this.removeAllListeners()
  }
}

export function boardMembers(project: Pick<TeamProject, 'team' | 'memberSessions'>): TeamBoardMember[] {
  return project.team.members.map(member => ({
    memberId: member.id,
    name: member.role.name,
    isLeader: member.id === project.team.leaderMemberId,
    ...(project.memberSessions[member.id] ? { sessionId: project.memberSessions[member.id] } : {})
  }))
}

/**
 * Historical projects have no board file. Synthesize a read-only replay from the
 * persisted assignments so the process view still explains what happened.
 */
function synthesizeDocument(project: BoardProject): BoardDocument {
  const document: BoardDocument = { version: 1, projectId: project.id, nextSeq: 1, entries: [], details: {} }
  const leader = project.team.leaderMemberId
  const push = (input: TeamBoardEntryInput): void => {
    const meta = teamBoardKindMeta(input.kind)
    const detail = trimDetail(input.detail)
    const seq = document.nextSeq++
    const entry: TeamBoardIndexEntry = {
      seq,
      id: 'board_' + project.id + '_' + seq,
      runId: input.runId,
      roundIndex: input.roundIndex,
      ts: input.ts ?? 0,
      category: meta.category,
      kind: input.kind,
      ...(input.fromMemberId ? { fromMemberId: input.fromMemberId } : {}),
      ...(input.toMemberId ? { toMemberId: input.toMemberId } : {}),
      ...(input.assignmentId ? { assignmentId: input.assignmentId } : {}),
      ...(input.attempt !== undefined ? { attempt: input.attempt } : {}),
      title: input.title.slice(0, 400),
      ...(input.status ? { status: input.status } : {}),
      hasDetail: hasDetail(detail)
    }
    document.entries.push(entry)
    if (detail) document.details[entry.id] = detail
  }
  const assignments: TeamAssignment[] = [...(project.assignments || [])].sort((left, right) => left.createdAt - right.createdAt)
  for (const assignment of assignments) {
    const roundIndex = assignment.runId
    push({
      runId: assignment.runId, roundIndex, kind: 'dispatch', ts: assignment.createdAt,
      fromMemberId: assignment.fromMemberId || leader, toMemberId: assignment.memberId,
      assignmentId: assignment.id, attempt: assignment.attempt,
      title: assignment.title || '历史派单',
      detail: { prompt: assignment.prompt, expectedOutput: assignment.expectedOutput || undefined }
    })
    if (assignment.startedAt) {
      push({ runId: assignment.runId, roundIndex, kind: 'member_started', ts: assignment.startedAt, toMemberId: assignment.memberId, assignmentId: assignment.id, attempt: assignment.attempt, title: '历史执行' })
    }
    if (assignment.endedAt) {
      const failed = assignment.status === 'failed'
      push({
        runId: assignment.runId, roundIndex, kind: failed ? 'member_failed' : 'member_finished', ts: assignment.endedAt,
        toMemberId: assignment.memberId, assignmentId: assignment.id, attempt: assignment.attempt,
        title: '历史结果', status: assignment.status,
        detail: assignment.result || assignment.error ? { finalMessage: assignment.result, error: assignment.error, artifactRefs: assignment.artifactRefs } : undefined
      })
    }
  }
  // Re-number in chronological order so the replay starts from the first event.
  const ordered = [...document.entries].sort((left, right) => left.ts - right.ts || left.seq - right.seq)
  const entries: TeamBoardIndexEntry[] = []
  const details: Record<string, TeamBoardDetail> = {}
  ordered.forEach((entry, index) => {
    const seq = index + 1
    const id = 'board_' + project.id + '_' + seq
    const detail = document.details[entry.id]
    if (detail) details[id] = detail
    entries.push({ ...entry, seq, id })
  })
  document.entries = entries
  document.details = details
  document.nextSeq = entries.length + 1
  return document
}
