/**
 * Step Code native session replay.
 *
 * `service.ts` advertises `sessionLoad` / `sessionResume`, so a native session
 * must stay readable after an App restart or an `importSession` — the CLI
 * persists every turn, and UniAgent has to project that log back instead of
 * showing an empty conversation.
 *
 * The on-disk contract is the CLI's own append-only JSONL log (session codec v3,
 * `CURRENT_SESSION_VERSION = 3`, read back from the real `step` 0.1.8 binary and
 * from files left by real runs under `~/.stepcode/agent/sessions/`):
 *
 *   {"type":"session","version":3,"id":…,"timestamp":…,"cwd":…}
 *   {"type":"model_change","id","parentId","timestamp","provider","modelId"}
 *   {"type":"thinking_level_change","id","parentId","timestamp","thinkingLevel"}
 *   {"type":"message","id","parentId","timestamp","message":{"role":"user",…}}
 *   {"type":"compaction","id","parentId","timestamp","summary","firstKeptEntryId","tokensBefore",…}
 *   {"type":"branch_summary","id","parentId","timestamp","summary","fromId"}
 *   {"type":"custom","customType":"step.*","data":…,"id","parentId","timestamp"}
 *
 * Sessions are stored per workdir: `<sessions-root>/<encoded-cwd>/<iso>_<sessionId>.jsonl`,
 * where the directory name is the CLI's `jsonlSessionDirectoryName()`:
 * strip one leading slash, then replace every `/`, `\` and `:` with `-`, wrapped
 * in `--`. So `/tmp/step-rpc-probe-QlpiPe` → `--tmp-step-rpc-probe-QlpiPe--`.
 *
 * Nothing here spawns the CLI: replay is pure file reading, so it also works
 * while the binary is missing or the session is owned by another window.
 */

import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { TurnUsage, UAEvent } from '../../shared/types.ts'
import { projectACPTool } from '../acp/acpEventProjection.ts'
import { stepCodeAgentDir, stepCodeSessionRuntimeEnv } from './env.ts'

/** The CLI's `SESSION_ID_PATTERN`; also keeps a hostile id out of path building. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/u

interface StepContentBlock {
  type?: string
  text?: string
  thinking?: string
  id?: string
  name?: string
  arguments?: unknown
}

interface StepMessage {
  role?: string
  content?: StepContentBlock[] | string
  timestamp?: number
  model?: string
  provider?: string
  usage?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
    reasoning?: number
    totalTokens?: number
  }
  stopReason?: string
  errorMessage?: string
  toolCallId?: string
  toolName?: string
  isError?: boolean
  command?: string
  output?: string
  exitCode?: number
  cancelled?: boolean
  summary?: string
}

interface StepSessionEntry {
  type?: string
  id?: string
  parentId?: string | null
  timestamp?: string
  cwd?: string
  provider?: string
  modelId?: string
  thinkingLevel?: string
  customType?: string
  data?: Record<string, any>
  summary?: string
  tokensBefore?: number
  message?: StepMessage
}

type ProjectedEvent = Pick<UAEvent, 'type' | 'state' | 'payload'>

/**
 * Sessions root, resolved exactly like the CLI's `resolveStepSessionDir()`:
 * `STEP_CODING_AGENT_SESSION_DIR` wins, otherwise `<agent dir>/sessions`.
 */
function stepCodeSessionsRoot(env: NodeJS.ProcessEnv): string {
  const explicit = env.STEP_CODING_AGENT_SESSION_DIR?.trim()
  return explicit ? resolve(explicit) : join(stepCodeAgentDir(env), 'sessions')
}

/** Environment the CLI would have seen, with `STEP_CODING_AGENT_DIR` made explicit. */
function stepCodeEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...extra }
  return { ...merged, ...stepCodeSessionRuntimeEnv(merged) }
}

/** The CLI's `jsonlSessionDirectoryName()`: `--<cwd with separators dashed>--`. */
function sessionDirectoryName(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/u, '').replace(/[/\\:]/gu, '-')}--`
}

/**
 * Locate `<timestamp>_<sessionId>.jsonl`.
 *
 * The per-cwd directory is tried first because that is where the CLI wrote it;
 * scanning every workdir afterwards keeps replay working when the recorded
 * workdir moved or the caller did not pass one at all.
 */
async function findSessionFile(root: string, sessionId: string, cwd?: string): Promise<string | undefined> {
  const suffix = `_${sessionId}.jsonl`
  const directories: string[] = []
  const explicit = cwd?.trim()
  if (explicit) directories.push(join(root, sessionDirectoryName(resolve(explicit))))
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const directory = join(root, entry.name)
      if (!directories.includes(directory)) directories.push(directory)
    }
  } catch {
    // No sessions root yet: this install simply never persisted a session.
  }
  for (const directory of directories) {
    let names: string[]
    try {
      names = await readdir(directory)
    } catch {
      continue
    }
    // A re-created id keeps the newest file (names start with the ISO stamp).
    const hit = names.filter(name => name.endsWith(suffix)).sort().at(-1)
    if (hit) return join(directory, hit)
  }
  return undefined
}

/**
 * The CLI's active conversation path: walk `parentId` back from the newest
 * entry. Rewinds and forks leave orphaned entries in the same file, so file
 * order alone would replay branches the user abandoned. A broken or missing
 * chain falls back to file order rather than dropping history.
 */
function activePath(entries: StepSessionEntry[]): StepSessionEntry[] {
  const byId = new Map<string, StepSessionEntry>()
  for (const entry of entries) if (typeof entry.id === 'string' && entry.id) byId.set(entry.id, entry)
  const first = entries.find(entry => typeof entry.id === 'string' && entry.id)
  let current = [...entries].reverse().find(entry => typeof entry.id === 'string' && entry.id)
  if (!current || !first) return entries
  const path: StepSessionEntry[] = []
  const seen = new Set<string>()
  while (current) {
    const id = typeof current.id === 'string' ? current.id : ''
    if (!id || seen.has(id)) return entries
    seen.add(id)
    path.push(current)
    if (current.parentId == null) break
    const parent = byId.get(current.parentId)
    if (!parent) return entries
    current = parent
  }
  // A healthy log always chains back to its own first entry — a rewind shares
  // that root, and a fork is a new file. Anything else is a broken chain, and
  // replaying in file order beats silently truncating the conversation.
  return path.length && path[path.length - 1] === first ? path.reverse() : entries
}

function entryTimestamp(entry: StepSessionEntry): number {
  const envelope = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : Number.NaN
  if (Number.isFinite(envelope) && envelope > 0) return envelope
  const native = typeof entry.message?.timestamp === 'number' ? entry.message.timestamp : Number.NaN
  return Number.isFinite(native) && native > 0 ? native : Date.now()
}

/** Same kind mapping the live runner applies to `tool_execution_start`. */
function toolKind(name: unknown): 'execute' | 'edit' | 'other' {
  const value = String(name ?? '')
  return /^(?:bash|run_command|execute|shell)$/u.test(value) ? 'execute'
    : /^(?:write_file|edit_file|write|edit|apply_patch|str_replace)$/u.test(value) ? 'edit' : 'other'
}

/**
 * Turn a file-mutating tool call into the ACP `diff` content `projectACPTool`
 * understands. Step announces the change in the call *arguments* and never
 * emits ACP `diff` blocks, so without this a write/edit replays as an empty
 * "文件改动" card. Deliberately local (not imported from `runner.ts`, which would
 * be a cycle); the rule is identical to the live runner's `stepEditDiff`.
 */
function stepEditDiff(input: unknown): any[] {
  if (!input || typeof input !== 'object') return []
  const raw = input as Record<string, any>
  const path = raw.path ?? raw.file_path ?? raw.filePath ?? raw.filename ?? raw.file
  if (typeof path !== 'string' || !path) return []
  const newText = raw.content ?? raw.new_string ?? raw.newText ?? raw.new_text ?? raw.text
  const oldText = raw.old_string ?? raw.oldText ?? raw.old_text
  if (typeof newText !== 'string' && typeof oldText !== 'string') return []
  return [{
    type: 'diff',
    path,
    // `projectACPTool` reads a null `oldText` as an add and `''` as a delete.
    oldText: typeof oldText === 'string' ? oldText : null,
    newText: typeof newText === 'string' ? newText : ''
  }]
}

/** User-visible text of a native content array (text blocks, `[图片]` placeholder). */
function messageText(content: StepMessage['content']): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => {
      if (block?.type === 'text') return typeof block.text === 'string' ? block.text : ''
      if (block?.type === 'image') return '[图片]'
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function tokenCount(value: unknown): number {
  return Number.isFinite(value) && Number(value) > 0 ? Number(value) : 0
}

/**
 * Project one native session log onto the `UAEvent` vocabulary `StepCodeRunner`
 * emits live, so a restored conversation renders exactly like a fresh turn.
 *
 * Returns `cwd` / `model` / `effort` when the log records them, and an empty
 * event list when the session is unknown (a deleted session is not an error).
 */
export async function loadStepCodeSessionEvents(
  nativeSessionId: string,
  agentBin: string,
  cwd: string,
  options?: { env?: NodeJS.ProcessEnv; signal?: AbortSignal }
): Promise<{ events: UAEvent[]; cwd?: string; model?: string; effort?: string }> {
  // Kept for signature parity with the other native loaders; replay never runs
  // the binary, so an undetected `agentBin` must not block reading history.
  void agentBin
  if (!SESSION_ID_PATTERN.test(nativeSessionId)) return { events: [] }

  const root = stepCodeSessionsRoot(stepCodeEnv(options?.env))
  const file = await findSessionFile(root, nativeSessionId, cwd)
  if (!file) return { events: [] }

  const text = await readFile(file, 'utf8')
  if (options?.signal?.aborted) return { events: [] }

  const entries: StepSessionEntry[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed)
      // A torn final line is normal for an append-only log: skip, never fail.
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) entries.push(parsed as StepSessionEntry)
    } catch {
      /* ignore unparseable line */
    }
  }

  const header = entries.find(entry => entry.type === 'session')
  const recordedCwd = typeof header?.cwd === 'string' && header.cwd.trim() ? header.cwd : undefined

  const events: UAEvent[] = []
  let seq = 0
  let model: string | undefined
  let effort: string | undefined
  let contextWindow: number | undefined
  const push = (event: ProjectedEvent, ts: number): void => {
    events.push({ sessionId: nativeSessionId, seq: seq++, ts, ...event })
  }

  // Tool frames arrive split across entries; keep the merged native state and
  // the emitted event index so a later result updates the same card in place.
  const toolState = new Map<string, Record<string, any>>()
  const toolIndex = new Map<string, number>()
  const applyTool = (update: Record<string, any>, ts: number): void => {
    const id = update.toolCallId
    if (typeof id !== 'string' || !id) return
    const merged = { ...toolState.get(id), ...update }
    if (merged.kind === 'edit') {
      // Replay sees the call arguments and the result at once, so derive the
      // diff from `rawInput` even when the result already supplied text content
      // — otherwise the result text would clobber it and the change card would
      // render empty. A file tool whose arguments carry no target path keeps the
      // plain tool-call shape rather than an empty change card.
      const diff = stepEditDiff(merged.rawInput)
      if (diff.length) merged.content = diff
      else merged.kind = 'other'
    }
    toolState.set(id, merged)
    const projected = projectACPTool(merged, 'stepcode')
    if (!projected) return
    const index = toolIndex.get(id)
    if (index === undefined) {
      toolIndex.set(id, events.length)
      push(projected, ts)
    } else {
      events[index] = { ...events[index], ...projected }
    }
  }

  // The runner reports one usage notice per turn; a turn starts at each user
  // message, so the accumulator is flushed on the next prompt or at EOF.
  let usage: TurnUsage | undefined
  let usageModel: string | undefined
  let lastContextTokens: number | undefined
  let turnSerial = 0
  const flushUsage = (): void => {
    const totals = usage
    usage = undefined
    const contextTokens = lastContextTokens
    lastContextTokens = undefined
    if (!totals || (!totals.inputTokens && !totals.outputTokens)) return
    push({
      type: 'system_notice',
      payload: {
        id: `stepcode-usage-${turnSerial++}`,
        kind: 'usage',
        usage: {
          ...totals,
          ...(usageModel ? { modelId: usageModel } : {}),
          ...(contextTokens ? { contextTokens } : {}),
          ...(contextWindow ? { contextWindow } : {})
        }
      }
    }, events.at(-1)?.ts ?? Date.now())
  }

  let ordinal = 0
  for (const entry of activePath(entries)) {
    const ts = entryTimestamp(entry)
    const key = typeof entry.id === 'string' && entry.id ? entry.id : `e${ordinal}`
    ordinal++

    switch (entry.type) {
      case 'model_change': {
        if (typeof entry.modelId === 'string' && entry.modelId) model = entry.modelId
        continue
      }
      case 'thinking_level_change': {
        if (typeof entry.thinkingLevel === 'string' && entry.thinkingLevel) effort = entry.thinkingLevel
        continue
      }
      case 'custom': {
        // `step.usage_provenance` is the only record of the native context window.
        const window = entry.data?.contextWindow
        if (entry.customType === 'step.usage_provenance' && typeof window === 'number' && window > 0) contextWindow = window
        continue
      }
      case 'compaction': {
        push({
          type: 'context_compaction',
          state: 'success',
          payload: {
            id: `stepcode-compaction-${key}`,
            ...(typeof entry.tokensBefore === 'number' ? { tokensBefore: entry.tokensBefore } : {}),
            ...(typeof entry.summary === 'string' && entry.summary ? { summary: entry.summary } : {})
          }
        }, ts)
        continue
      }
      case 'branch_summary': {
        push({
          type: 'system_notice',
          payload: {
            id: `stepcode-branch-${key}`,
            kind: 'info',
            text: `已切换到分支摘要：${typeof entry.summary === 'string' ? entry.summary : ''}`
          }
        }, ts)
        continue
      }
      case 'message': {
        const message = entry.message
        if (!message || typeof message !== 'object') continue

        if (message.role === 'user') {
          flushUsage()
          const body = messageText(message.content)
          if (body.trim()) push({ type: 'user_message', state: 'success', payload: { id: `stepcode-user-${key}`, text: body } }, ts)
          continue
        }

        if (message.role === 'assistant') {
          if (typeof message.model === 'string' && message.model) usageModel = message.model
          const native = message.usage
          if (native) {
            const input = tokenCount(native.input)
            const cacheRead = tokenCount(native.cacheRead)
            const reasoning = tokenCount(native.reasoning)
            // `input` and `cacheRead` are disjoint in the CLI's Usage payload
            // (real log: input 80 + cacheRead 15360 + output 33 = totalTokens
            // 15473), so the total prompt is their sum — the same basis
            // `computeCost` expects, where `inputTokens - cachedInputTokens`
            // yields the uncached remainder. Identical to the live runner.
            usage = {
              inputTokens: (usage?.inputTokens ?? 0) + input + cacheRead,
              outputTokens: (usage?.outputTokens ?? 0) + tokenCount(native.output),
              cachedInputTokens: (usage?.cachedInputTokens ?? 0) + cacheRead,
              ...(reasoning || usage?.reasoningTokens
                ? { reasoningTokens: (usage?.reasoningTokens ?? 0) + reasoning }
                : {})
            }
            lastContextTokens = input + cacheRead
          }
          if (message.stopReason === 'error') {
            const reason = typeof message.errorMessage === 'string' && message.errorMessage.trim()
              ? message.errorMessage.trim() : 'Step Code 模型请求失败'
            push({ type: 'system_notice', payload: { id: `stepcode-error-${key}`, kind: 'warning', text: reason } }, ts)
            continue
          }
          const blocks = Array.isArray(message.content) ? message.content : []
          for (const [index, block] of blocks.entries()) {
            if (block?.type === 'thinking') {
              const body = typeof block.thinking === 'string' ? block.thinking : ''
              if (body.trim()) push({ type: 'reasoning', state: 'success', payload: { id: `stepcode-reasoning-${key}-${index}`, text: body } }, ts)
            } else if (block?.type === 'text') {
              const body = typeof block.text === 'string' ? block.text : ''
              if (body.trim()) push({ type: 'agent_message', state: 'success', payload: { id: `stepcode-message-${key}-${index}`, text: body } }, ts)
            } else if (block?.type === 'toolCall') {
              const toolCallId = typeof block.id === 'string' && block.id ? block.id : `stepcode-tool-${key}-${index}`
              applyTool({
                toolCallId,
                name: block.name,
                title: block.name,
                rawInput: block.arguments,
                kind: toolKind(block.name),
                status: 'in_progress'
              }, ts)
            }
          }
          continue
        }

        if (message.role === 'toolResult') {
          const toolCallId = typeof message.toolCallId === 'string' ? message.toolCallId : ''
          if (!toolCallId) continue
          // Step returns `{ content: [{ type: 'text', text }] }`; `projectACPTool`
          // reads an ACP content array, so hand it the unwrapped array — exactly
          // what `stepToolContent()` does on the live path. Without this the tool
          // card renders with an empty output.
          const content = Array.isArray(message.content) ? message.content : undefined
          applyTool({
            toolCallId,
            name: message.toolName,
            title: message.toolName,
            content,
            rawOutput: content ? { content } : undefined,
            kind: toolKind(message.toolName),
            status: message.isError === true ? 'failed' : 'completed'
          }, ts)
          continue
        }

        if (message.role === 'bashExecution') {
          const command = typeof message.command === 'string' ? message.command : ''
          const output = typeof message.output === 'string' ? message.output : ''
          if (!command && !output) continue
          push({
            type: 'command_exec',
            state: message.cancelled ? 'cancelled' : (message.exitCode ?? 0) === 0 ? 'success' : 'failed',
            payload: { id: `stepcode-bash-${key}`, command, output, raw: message }
          }, ts)
          continue
        }

        if (message.role === 'custom' || message.role === 'branchSummary' || message.role === 'compactionSummary') {
          const body = typeof message.summary === 'string' && message.summary ? message.summary : messageText(message.content)
          if (!body.trim()) continue
          push({ type: 'system_notice', payload: { id: `stepcode-notice-${key}`, kind: 'info', text: body } }, ts)
          continue
        }
        continue
      }
      default:
        continue
    }
  }
  flushUsage()

  return { events, ...(recordedCwd ? { cwd: recordedCwd } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}
