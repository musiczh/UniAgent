import { access, lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { load as loadYaml, JSON_SCHEMA } from 'js-yaml'
import type { AgentCommandMeta, AgentDef } from '../shared/types.ts'
import type {
  NativeCapabilitySnapshot,
  NativeCommandCandidate,
  NativeMcpCandidate,
  NativeSkillCandidate,
  ResolvedNativeTurnContext
} from '../shared/nativeCapabilities.ts'
import { discoverAntigravityHistoryRoots } from './antigravityHistory.ts'

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024
const MAX_MANIFEST_DEPTH = 8
const WORKSPACE_CUSTOMIZATION_DIRS = ['.agents', '.agent', '_agents', '_agent'] as const

const isRecord = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const safeName = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 300 && !/[\u0000-\u001f\u007f]/.test(value)

const insideDir = (root: string, target: string): boolean => {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function normalizeDescription(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().replace(/\s+/g, ' ')
  return trimmed ? trimmed.slice(0, 400) : undefined
}

function matchesPattern(value: string, patterns: readonly string[]): boolean {
  for (const raw of patterns) {
    if (typeof raw !== 'string' || !raw) continue
    if (raw === value) return true
    try {
      if (new RegExp(`^(?:${raw})$`).test(value)) return true
    } catch {
      /* ignore invalid regex pattern */
    }
  }
  return false
}

async function readTextBounded(path: string, maxBytes = MAX_MANIFEST_BYTES): Promise<string | undefined> {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > maxBytes) return undefined
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}

async function readJsonObject(path: string): Promise<Record<string, any> | undefined> {
  const text = await readTextBounded(path)
  if (!text || !text.trim()) return undefined
  try {
    const parsed = JSON.parse(text)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

async function readSkillCandidate(entryPath: string): Promise<NativeSkillCandidate | undefined> {
  const manifestPath = join(entryPath, 'SKILL.md')
  const text = await readTextBounded(manifestPath)
  if (text === undefined) return undefined
  let name = basename(entryPath)
  let description: string | undefined
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (frontmatter) {
    try {
      const parsed = loadYaml(frontmatter[1], { schema: JSON_SCHEMA })
      if (isRecord(parsed)) {
        if (safeName(parsed.name)) name = parsed.name.trim()
        description = normalizeDescription(parsed.description)
      }
    } catch {
      /* fall back to directory basename */
    }
  }
  if (!safeName(name)) return undefined
  const resolvedManifest = await realpath(manifestPath).catch(() => manifestPath)
  return {
    id: `skill:${resolvedManifest}`,
    kind: 'skill',
    name,
    path: resolvedManifest,
    ...(description ? { description } : {}),
    enabled: true
  }
}

async function scanSkillsDirectory(dir: string): Promise<NativeSkillCandidate[]> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  const found: NativeSkillCandidate[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isFile()) continue
    if (!entry.isDirectory()) {
      if (!entry.isSymbolicLink()) continue
      const targetInfo = await stat(full).catch(() => undefined)
      if (!targetInfo?.isDirectory()) continue
    }
    const candidate = await readSkillCandidate(full)
    if (candidate) found.push(candidate)
  }
  return found
}

async function resolveWorkspaceChain(workdir: string): Promise<{ dirs: string[]; repoRoot: string }> {
  const start = resolve(workdir)
  const chain: string[] = []
  let cursor = start
  while (true) {
    chain.push(cursor)
    const hasGit = await lstat(join(cursor, '.git')).then(() => true, () => false)
    if (hasGit) return { dirs: chain, repoRoot: cursor }
    const parent = dirname(cursor)
    if (parent === cursor) return { dirs: [start], repoRoot: start }
    cursor = parent
  }
}

function resolveConfiguredPath(raw: string, baseDir: string, home: string, fallbackRoot?: string): string {
  if (raw.startsWith('~/')) return join(home, raw.slice(2))
  if (isAbsolute(raw)) return resolve(raw)
  return resolve(fallbackRoot || baseDir, raw)
}

async function loadSkillsManifest(
  manifestPath: string,
  home: string,
  boundaryRoot: string | undefined,
  excluded: Set<string>,
  visited: Set<string>,
  depth = 0
): Promise<NativeSkillCandidate[]> {
  if (depth > MAX_MANIFEST_DEPTH) return []
  const canonicalBoundary = boundaryRoot
    ? await realpath(boundaryRoot).catch(() => resolve(boundaryRoot))
    : undefined
  const resolvedPath = await realpath(manifestPath).catch(() => resolve(manifestPath))
  if (visited.has(resolvedPath)) return []
  if (canonicalBoundary && !insideDir(canonicalBoundary, resolvedPath)) return []
  visited.add(resolvedPath)

  const manifest = await readJsonObject(resolvedPath)
  if (!manifest) return []

  if (Array.isArray(manifest.exclude)) {
    for (const pattern of manifest.exclude) if (typeof pattern === 'string' && pattern) excluded.add(pattern)
  }

  const results: NativeSkillCandidate[] = []
  const manifestDir = dirname(resolvedPath)
  const parentOfDotDir = WORKSPACE_CUSTOMIZATION_DIRS.includes(basename(manifestDir) as any)
    ? dirname(manifestDir)
    : manifestDir

  const resolveEntryDir = async (rawPath: string): Promise<string | undefined> => {
    const primary = resolveConfiguredPath(rawPath, parentOfDotDir, home)
    let candidate = primary
    if (canonicalBoundary && !(await access(primary).then(() => true, () => false))) {
      candidate = resolveConfiguredPath(rawPath, parentOfDotDir, home, canonicalBoundary)
    }
    const real = await realpath(candidate).catch(() => candidate)
    if (canonicalBoundary && !insideDir(canonicalBoundary, real)) return undefined
    return real
  }

  if (Array.isArray(manifest.entries)) {
    for (const entry of manifest.entries) {
      if (!isRecord(entry) || typeof entry.path !== 'string' || !entry.path.trim()) continue
      const folder = await resolveEntryDir(entry.path.trim())
      if (!folder) continue
      const entryExcludes = Array.isArray(entry.exclude)
        ? entry.exclude.filter((item: unknown): item is string => typeof item === 'string' && item.length > 0)
        : []
      let items: NativeSkillCandidate[] = []
      if (Array.isArray(entry.include_only)) {
        for (const itemName of entry.include_only) {
          if (typeof itemName !== 'string' || !itemName.trim()) continue
          const target = resolve(folder, itemName.trim())
          if (!insideDir(folder, target)) continue
          const realTarget = await realpath(target).catch(() => target)
          if (canonicalBoundary && !insideDir(canonicalBoundary, realTarget)) continue
          const single = await readSkillCandidate(realTarget)
          if (single) items.push(single)
        }
      } else {
        const direct = await readSkillCandidate(folder)
        items = direct ? [direct] : await scanSkillsDirectory(folder)
      }
      for (const item of items) {
        const dirName = basename(dirname(item.path))
        if (matchesPattern(item.name, entryExcludes) || matchesPattern(dirName, entryExcludes)) continue
        results.push(item)
      }
    }
  }

  if (Array.isArray(manifest.inherits)) {
    for (const entry of manifest.inherits) {
      if (!isRecord(entry) || typeof entry.path !== 'string' || !entry.path.trim()) continue
      const nextPath = await resolveEntryDir(entry.path.trim())
      if (!nextPath) continue
      const inherited = await loadSkillsManifest(nextPath, home, canonicalBoundary, excluded, visited, depth + 1)
      const includes = Array.isArray(entry.include_only)
        ? entry.include_only.filter((item: unknown): item is string => typeof item === 'string' && item.length > 0)
        : undefined
      const excludes = Array.isArray(entry.exclude)
        ? entry.exclude.filter((item: unknown): item is string => typeof item === 'string' && item.length > 0)
        : []
      for (const item of inherited) {
        const dirName = basename(dirname(item.path))
        if (includes && !matchesPattern(item.name, includes) && !matchesPattern(dirName, includes)) continue
        if (matchesPattern(item.name, excludes) || matchesPattern(dirName, excludes)) continue
        results.push(item)
      }
    }
  }

  return results
}

async function scanInstalledPluginSkills(geminiRoot: string): Promise<NativeSkillCandidate[]> {
  const config = await readJsonObject(join(geminiRoot, 'config/config.json'))
  const pluginStates = isRecord(config?.plugins) ? config.plugins : {}
  const pluginsDir = join(geminiRoot, 'config/plugins')
  let entries
  try {
    entries = await readdir(pluginsDir, { withFileTypes: true })
  } catch {
    return []
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  const found: NativeSkillCandidate[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (isRecord(pluginStates[entry.name]) && pluginStates[entry.name].enabled === false) continue
    const pluginRoot = join(pluginsDir, entry.name)
    if (!entry.isDirectory()) {
      if (!entry.isSymbolicLink()) continue
      const info = await stat(pluginRoot).catch(() => undefined)
      if (!info?.isDirectory()) continue
    }
    let manifest: Record<string, any> | undefined
    for (const name of ['.antigravity-plugin/plugin.json', '.gemini-plugin/plugin.json', 'plugin.json']) {
      manifest = await readJsonObject(join(pluginRoot, name))
      if (manifest) break
    }
    const skillDirs = manifest?.skills === false
      ? []
      : Array.isArray(manifest?.skills)
        ? manifest.skills.filter((value: unknown): value is string => typeof value === 'string')
        : typeof manifest?.skills === 'string'
          ? [manifest.skills]
          : ['skills']
    for (const relPath of skillDirs) {
      const target = resolve(pluginRoot, relPath)
      if (!insideDir(pluginRoot, target)) continue
      const direct = await readSkillCandidate(target)
      if (direct) found.push(direct)
      else found.push(...await scanSkillsDirectory(target))
    }
  }
  return found
}

async function discoverMcpCandidates(workspaceDirs: readonly string[], geminiRoot: string): Promise<NativeMcpCandidate[]> {
  const paths: string[] = []
  for (const dir of workspaceDirs) {
    for (const dotDir of WORKSPACE_CUSTOMIZATION_DIRS) paths.push(join(dir, dotDir, 'mcp_config.json'))
  }
  paths.push(join(geminiRoot, 'config/mcp_config.json'))

  const seen = new Set<string>()
  const results: NativeMcpCandidate[] = []
  for (const path of paths) {
    const parsed = await readJsonObject(path)
    const servers = isRecord(parsed?.mcpServers) ? parsed.mcpServers : undefined
    if (!servers) continue
    for (const [name, value] of Object.entries(servers)) {
      if (!safeName(name) || name === 'uniagent' || seen.has(name)) continue
      if (!isRecord(value) || value.disabled === true || value.enabled === false) continue
      seen.add(name)
      results.push({
        id: `mcp:${name}`,
        kind: 'mcp',
        name,
        ...(normalizeDescription(value.description) ? { description: normalizeDescription(value.description) } : {}),
        authStatus: 'unknown',
        startupStatus: 'ready',
        toolNames: []
      })
    }
  }
  return results
}

function normalizeDeclaredCommands(agent: AgentDef): AgentCommandMeta[] {
  const byName = new Map<string, AgentCommandMeta>()
  const add = (rawName: unknown, rawDescription?: unknown): void => {
    if (typeof rawName !== 'string') return
    const name = rawName.replace(/^\/+/, '').trim()
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(name)) return
    const description = normalizeDescription(rawDescription)
    const existing = byName.get(name)
    if (!existing || (!existing.description && description)) {
      byName.set(name, { name, ...(description ? { description } : {}) })
    }
  }
  for (const detail of agent.capabilities.commandDetails || []) add(detail?.name, detail?.description)
  for (const name of agent.capabilities.commands || []) add(name)
  return [...byName.values()]
}

export async function discoverAntigravityNativeSnapshot(
  agent: AgentDef,
  workdir: string,
  options: { home?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<NativeCapabilitySnapshot> {
  const home = options.home || options.env?.HOME || process.env.HOME || homedir()
  const geminiRoot = join(home, '.gemini')
  const { dirs: workspaceDirs, repoRoot } = workdir ? await resolveWorkspaceChain(workdir) : { dirs: [], repoRoot: '' }

  const orderedSkills: NativeSkillCandidate[] = []
  const excluded = new Set<string>()
  const visitedManifests = new Set<string>()

  // 1. Workspace hierarchical discovery (CWD up to repository root).
  for (const dir of workspaceDirs) {
    for (const dotDir of WORKSPACE_CUSTOMIZATION_DIRS) {
      orderedSkills.push(...await scanSkillsDirectory(join(dir, dotDir, 'skills')))
    }
  }
  for (const dir of workspaceDirs) {
    for (const dotDir of WORKSPACE_CUSTOMIZATION_DIRS) {
      orderedSkills.push(...await loadSkillsManifest(join(dir, dotDir, 'skills.json'), home, repoRoot, excluded, visitedManifests))
    }
  }

  // 2. Global discovery: ~/.gemini roots take precedence over ~/.agents/skills.
  const appRoots = await discoverAntigravityHistoryRoots(home)
  const globalSkillRoots = [join(geminiRoot, 'antigravity-cli/skills'), join(geminiRoot, 'skills'), join(geminiRoot, 'config/skills')]
  for (const dir of appRoots) {
    const candidate = join(dir, 'skills')
    if (!globalSkillRoots.includes(candidate)) globalSkillRoots.push(candidate)
  }
  for (const root of globalSkillRoots) {
    orderedSkills.push(...await scanSkillsDirectory(root))
  }
  orderedSkills.push(...await loadSkillsManifest(join(geminiRoot, 'config/skills.json'), home, undefined, excluded, visitedManifests))
  orderedSkills.push(...await scanInstalledPluginSkills(geminiRoot))
  orderedSkills.push(...await scanSkillsDirectory(join(home, '.agents/skills')))

  // 3. Built-in skills bundled with Antigravity CLI / Desktop.
  let builtinRoot = join(geminiRoot, 'antigravity-cli/builtin/skills')
  for (const dir of appRoots) {
    const candidate = join(dir, 'builtin/skills')
    if (await access(candidate).then(() => true, () => false)) {
      builtinRoot = candidate
      break
    }
  }
  orderedSkills.push(...await scanSkillsDirectory(builtinRoot))

  const excludeList = [...excluded]
  const skills: NativeSkillCandidate[] = []
  const seenSkillNames = new Set<string>()
  for (const skill of orderedSkills) {
    const dirName = basename(dirname(skill.path))
    if (matchesPattern(skill.name, excludeList) || matchesPattern(dirName, excludeList)) continue
    const key = skill.name.toLowerCase()
    if (seenSkillNames.has(key)) continue
    seenSkillNames.add(key)
    skills.push(skill)
  }

  const mcps = await discoverMcpCandidates(workspaceDirs, geminiRoot)

  // Antigravity's ACP `available_commands_update` lists both native slash commands
  // and loaded skills. Keep skills in the Skill group and surface remaining items
  // as Commands so SlashMenu never duplicates the same entry twice.
  const commands: NativeCommandCandidate[] = normalizeDeclaredCommands(agent)
    .filter(item => !seenSkillNames.has(item.name.toLowerCase()))
    .map(item => ({
      id: `command:${item.name}`,
      kind: 'command',
      name: item.name,
      command: `/${item.name}`,
      ...(item.description ? { description: item.description } : {})
    }))

  const currentModel = agent.models.find(model => model.id === agent.defaultModel)
  const supportsPlan = agent.capabilities.collaborationModes?.includes('plan') === true

  return {
    agentId: agent.id,
    workdir,
    source: 'provider-native',
    candidates: [...skills, ...mcps, ...commands],
    actions: {
      goal: false,
      review: false,
      plan: supportsPlan
        ? {
            id: 'plan',
            name: 'Plan',
            model: agent.defaultModel || null,
            reasoningEffort: currentModel?.defaultEffort || null
          }
        : null
    },
    errors: []
  }
}

export function formatAntigravityTurnPrompt(prompt: string, context?: ResolvedNativeTurnContext): string {
  const selected = [
    ...(context?.skills || []).map(skill => `使用原生技能：${skill.name}（${skill.path}）`),
    ...(context?.mcpServers || []).map(server => `使用 MCP Server：${server.name}`)
  ]
  return selected.length ? `${prompt}\n\n用户选择的原生上下文：\n${selected.join('\n')}` : prompt
}
