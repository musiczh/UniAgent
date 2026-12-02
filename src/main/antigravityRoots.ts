import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Antigravity app-data directories live under `<home>/.gemini`. This module only
 * discovers those paths, so capability inventory and quota code can locate the
 * stores without importing the history worker (and, transitively, the whole
 * assistant runtime).
 */
export const ANTIGRAVITY_CANONICAL_APP_DIRS = ['antigravity-cli', 'antigravity', 'antigravity-ide'] as const
const NON_APP_GEMINI_DIRS = new Set(['config', 'sandbox', 'skills', 'commands', 'extensions', 'tmp', 'cache', 'log', 'logs'])

export async function pathExists(path: string): Promise<boolean> {
  try { await stat(path); return true }
  catch { return false }
}

/**
 * Discover all Antigravity app-data directories under `<home>/.gemini`.
 * Canonical directories keep their priority order; extra app-data directories
 * (e.g. `jetski`, custom `antigravity-*`, or directories containing native
 * conversation stores) are appended deterministically so no session store is missed.
 */
export async function discoverAntigravityRoots(home = process.env.HOME || homedir()): Promise<string[]> {
  const geminiDir = join(home, '.gemini')
  const canonical = ANTIGRAVITY_CANONICAL_APP_DIRS.map(name => join(geminiDir, name))
  const knownNames = new Set<string>(ANTIGRAVITY_CANONICAL_APP_DIRS)
  const extras: string[] = []
  try {
    const entries = await readdir(geminiDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith('.') || !entry.isDirectory()) continue
      if (knownNames.has(entry.name) || NON_APP_GEMINI_DIRS.has(entry.name)) continue
      const candidate = join(geminiDir, entry.name)
      const isAppDir = entry.name.startsWith('antigravity') || entry.name === 'jetski' ||
        (await Promise.all(['conversation_summaries.db', 'conversations', 'brain'].map(name => pathExists(join(candidate, name))))).some(Boolean)
      if (isAppDir) extras.push(candidate)
    }
  } catch { /* Missing or unreadable ~/.gemini falls back to canonical paths. */ }
  extras.sort((left, right) => left.localeCompare(right))
  return [...new Set([...canonical, ...extras])]
}
