import type { Requirement } from '../shared/requirementTypes'
import type { SessionConfig } from '../shared/types'

export interface HandoffTargetLookup {
  project(id: string): { archived?: boolean } | undefined
  requirement(id: string): Pick<Requirement, 'status' | 'projectId'> | undefined
}

/**
 * Guard shared by both handoff materialization paths (fixed-role and plain).
 * Archived projects must not receive new sessions, and an inherited requirement
 * is rejected when it was archived or still belongs to an archived project (the
 * cascade may not have caught up yet, e.g. during a concurrent archive).
 */
export function assertHandoffTargetAvailable(
  target: Pick<SessionConfig, 'projectId' | 'requirementId'>,
  lookup: HandoffTargetLookup
): void {
  if (target.projectId && lookup.project(target.projectId)?.archived) {
    throw new Error('所选项目已归档，请先恢复项目或重新选择')
  }
  if (!target.requirementId) return
  const requirement = lookup.requirement(target.requirementId)
  if (requirement?.status === 'archived' || (requirement?.projectId && lookup.project(requirement.projectId)?.archived)) {
    throw new Error('所选需求已归档，请先恢复需求或重新选择')
  }
}
