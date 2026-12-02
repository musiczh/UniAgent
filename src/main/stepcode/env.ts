/**
 * Runtime environment for Step Code.
 *
 * UniAgent reuses the user's native `~/.stepcode` installation, credential and
 * session store — it never redirects them into a private directory, because the
 * terminal CLI and the desktop clients read the same files. Only the agent
 * directory is made explicit so a user-set `STEP_CODING_AGENT_DIR` keeps winning
 * and a derived one lands under the same config root as `auth.json`.
 *
 * `STEPCODE_CONFIG_DIR` is intentionally left alone: upstream treats it as a
 * directory *name* joined with `$HOME`, so exporting an absolute path there would
 * silently relocate the data directory.
 */

import { resolve } from 'node:path'
import { stepCodeDataDir } from './auth.ts'

/** Absolute agent directory StepCode should use for this process. */
export function stepCodeAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.STEP_CODING_AGENT_DIR?.trim()
  return explicit ? resolve(explicit) : resolve(stepCodeDataDir(env), 'agent')
}

/** Environment shared by every Step Code child process. */
export function stepCodeRuntimeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { STEP_CODING_AGENT_DIR: stepCodeAgentDir(env) }
}

/** Session-scoped environment; identical today, kept separate for call-site clarity. */
export function stepCodeSessionRuntimeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return stepCodeRuntimeEnv(env)
}
