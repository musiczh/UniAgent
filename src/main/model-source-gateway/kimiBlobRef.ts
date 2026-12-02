import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ModelProtocol } from '../../shared/modelSources'

const BLOBREF_PREFIX = 'blobref:'
const BLOBREF_RE = /^blobref:([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+);([0-9a-f]{64})$/i
const MISSING_MEDIA_TEXT = '[media missing]'
const MAX_BLOB_BYTES = 32 * 1024 * 1024
const MAX_PATH_CACHE = 512

type HashResolver = (hash: string) => Promise<string | undefined>

const blobPathCache = new Map<string, string>()

function setCachedPath(key: string, filePath: string): void {
  blobPathCache.delete(key)
  blobPathCache.set(key, filePath)
  if (blobPathCache.size > MAX_PATH_CACHE) {
    const oldest = blobPathCache.keys().next().value
    if (oldest !== undefined) blobPathCache.delete(oldest)
  }
}

async function readSubdirs(dirPath: string) {
  try {
    return (await readdir(dirPath, { withFileTypes: true })).filter(entry => entry.isDirectory())
  } catch {
    return []
  }
}

async function readValidBlobBase64(filePath: string): Promise<string | undefined> {
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size > MAX_BLOB_BYTES) return undefined
    const bytes = await readFile(filePath)
    if (bytes.byteLength > MAX_BLOB_BYTES) return undefined
    return bytes.toString('base64')
  } catch {
    return undefined
  }
}

async function loadKimiBlobBase64(hash: string, kimiHome: string): Promise<string | undefined> {
  const cacheKey = `${kimiHome}\0${hash}`
  const cached = blobPathCache.get(cacheKey)
  if (cached !== undefined) {
    const base64 = await readValidBlobBase64(cached)
    if (base64 !== undefined) {
      setCachedPath(cacheKey, cached)
      return base64
    }
    blobPathCache.delete(cacheKey)
  }

  const sessionsDir = join(kimiHome, 'sessions')
  for (const workspace of await readSubdirs(sessionsDir)) {
    const workspaceDir = join(sessionsDir, workspace.name)
    for (const session of await readSubdirs(workspaceDir)) {
      const agentsDir = join(workspaceDir, session.name, 'agents')
      for (const agent of await readSubdirs(agentsDir)) {
        const candidate = join(agentsDir, agent.name, 'blobs', hash)
        const base64 = await readValidBlobBase64(candidate)
        if (base64 !== undefined) {
          setCachedPath(cacheKey, candidate)
          return base64
        }
      }
    }
  }
  return undefined
}

async function resolveBlobMedia(url: string, resolveHash: HashResolver): Promise<{ mime: string; base64: string } | undefined> {
  const match = BLOBREF_RE.exec(url)
  if (!match) return undefined
  const base64 = await resolveHash(match[2].toLowerCase())
  return base64 === undefined ? undefined : { mime: match[1].toLowerCase(), base64 }
}

async function rewriteOpenAIChatParts(parts: unknown[], resolveHash: HashResolver): Promise<boolean> {
  let changed = false
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as any
    if (!part || typeof part !== 'object') continue
    if (part.type !== 'image_url' && part.type !== 'audio_url' && part.type !== 'video_url') continue
    const container = part[part.type]
    const url = container && typeof container === 'object' ? container.url : undefined
    if (typeof url !== 'string' || !url.startsWith(BLOBREF_PREFIX)) continue
    const resolved = await resolveBlobMedia(url, resolveHash)
    parts[i] = resolved
      ? { ...part, [part.type]: { ...container, url: `data:${resolved.mime};base64,${resolved.base64}` } }
      : { type: 'text', text: MISSING_MEDIA_TEXT }
    changed = true
  }
  return changed
}

async function rewriteOpenAIResponsesParts(parts: unknown[], resolveHash: HashResolver): Promise<boolean> {
  let changed = false
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] as any
    if (!part || typeof part !== 'object' || part.type !== 'input_image') continue
    if (typeof part.image_url !== 'string' || !part.image_url.startsWith(BLOBREF_PREFIX)) continue
    const resolved = await resolveBlobMedia(part.image_url, resolveHash)
    parts[i] = resolved
      ? { ...part, image_url: `data:${resolved.mime};base64,${resolved.base64}` }
      : { type: 'input_text', text: MISSING_MEDIA_TEXT }
    changed = true
  }
  return changed
}

async function rewriteAnthropicBlocks(blocks: unknown[], resolveHash: HashResolver): Promise<boolean> {
  let changed = false
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i] as any
    if (!block || typeof block !== 'object') continue
    if (block.type === 'tool_result' && Array.isArray(block.content)) {
      if (await rewriteAnthropicBlocks(block.content, resolveHash)) changed = true
      continue
    }
    if ((block.type === 'image' || block.type === 'video') && block.source?.type === 'url' && typeof block.source.url === 'string' && block.source.url.startsWith(BLOBREF_PREFIX)) {
      const resolved = await resolveBlobMedia(block.source.url, resolveHash)
      blocks[i] = resolved
        ? { ...block, source: { type: 'base64', media_type: resolved.mime, data: resolved.base64 } }
        : { type: 'text', text: MISSING_MEDIA_TEXT }
      changed = true
    }
  }
  return changed
}

/** Rehydrates Kimi cold-restore `blobref:<mime>;<sha256>` parts in outgoing gateway requests. */
export async function resolveKimiBlobRefs(value: any, protocol: ModelProtocol, options?: { kimiHome?: string }): Promise<boolean> {
  if (!value || typeof value !== 'object') return false
  const kimiHome = options?.kimiHome?.trim() || process.env.KIMI_CODE_HOME?.trim() || join(homedir(), '.kimi-code')
  const inFlight = new Map<string, Promise<string | undefined>>()
  const resolveHash: HashResolver = (hash) => {
    let pending = inFlight.get(hash)
    if (!pending) {
      pending = loadKimiBlobBase64(hash, kimiHome)
      inFlight.set(hash, pending)
    }
    return pending
  }

  let changed = false
  if (protocol === 'openai-chat') {
    if (!Array.isArray(value.messages)) return false
    for (const message of value.messages) {
      if (message && typeof message === 'object' && Array.isArray(message.content)) {
        if (await rewriteOpenAIChatParts(message.content, resolveHash)) changed = true
      }
    }
    return changed
  }

  if (protocol === 'openai-responses') {
    if (!Array.isArray(value.input)) return false
    for (const item of value.input) {
      if (!item || typeof item !== 'object') continue
      if (Array.isArray(item.content)) {
        if (await rewriteOpenAIResponsesParts(item.content, resolveHash)) changed = true
      }
      if (item.type === 'function_call_output' && Array.isArray(item.output)) {
        if (await rewriteOpenAIResponsesParts(item.output, resolveHash)) changed = true
      }
    }
    return changed
  }

  if (protocol === 'anthropic-messages') {
    if (!Array.isArray(value.messages)) return false
    for (const message of value.messages) {
      if (message && typeof message === 'object' && Array.isArray(message.content)) {
        if (await rewriteAnthropicBlocks(message.content, resolveHash)) changed = true
      }
    }
    return changed
  }

  return false
}
