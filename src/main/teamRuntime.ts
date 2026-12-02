import { randomBytes } from 'node:crypto'
import { assertAgentSupportsSteer, type AgentDef } from '../shared/types'

/** Team steering uses the same capability gate as ordinary session steering. */
export function supportsTeamDirectMessage(agent?: Pick<AgentDef, 'capabilities'>): boolean {
  return agent?.capabilities.steer === true
}
export function assertTeamDirectMessageSupported(agent?: Pick<AgentDef, 'name' | 'adapter' | 'capabilities'>): void {
  assertAgentSupportsSteer(agent)
}
/** In-memory only. Never serialize capabilities into a Session or project. */
type TeamRuntime = { token: string; leader: boolean; instructions: string; beforeUserTurn?: () => void; rewindReason?: () => string | undefined; afterRewind?: () => void }
const bindings = new Map<string, TeamRuntime>()
export const TEAM_EXECUTION = Symbol('team-execution')
export function bindTeamRuntime(sessionId: string, leader: boolean, instructions: string, beforeUserTurn?: () => void, rewindReason?: () => string | undefined, afterRewind?: () => void): void {
  const old = bindings.get(sessionId)
  bindings.set(sessionId, { token: old?.token || randomBytes(32).toString('hex'), leader, instructions, beforeUserTurn, rewindReason, afterRewind })
}
export function teamRuntime(sessionId?: string): TeamRuntime | undefined { return sessionId ? bindings.get(sessionId) : undefined }
export function authenticateTeamRuntime(token: unknown): string {
  if (typeof token !== 'string' || token.length !== 64) throw new Error('not_team_session')
  for (const [id, b] of bindings) if (b.token === token) return id
  throw new Error('not_team_session')
}
/**
 * Mark an error that proves the provider request was never submitted. Team
 * delivery uses this to roll a `delivering` inbox item back to `pending`
 * instead of leaving it `unknown` (which would suppress the only safe retry).
 * Existing delivery states always win: a committed/unknown outcome must not be
 * downgraded here.
 */
export function tagNotSubmitted(error: unknown): Error {
  if (error && typeof error === 'object') {
    if ((error as { deliveryState?: unknown }).deliveryState === undefined) {
      (error as { deliveryState?: string }).deliveryState = 'not-submitted'
    }
    return error as Error
  }
  return Object.assign(new Error(String(error)), { deliveryState: 'not-submitted' })
}
