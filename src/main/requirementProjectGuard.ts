import type { RequirementStatus } from '../shared/requirementTypes'

export type RequirementProjectRejection = 'archived_project_binding' | 'archived_project_status'

/**
 * Final-state rule for requirement edits: a requirement may be archived while
 * its project is archived, but it must never remain (or return) active inside
 * one. Also rejects binding a requirement to an archived project.
 */
export function requirementProjectRejection(input: {
  current?: { projectId?: string; status?: RequirementStatus }
  patch: { projectId?: string; status?: RequirementStatus }
  archived: (projectId: string) => boolean
}): RequirementProjectRejection | undefined {
  const { current, patch, archived } = input
  const nextProjectId = patch.projectId ?? current?.projectId
  const nextStatus = patch.status ?? current?.status
  if (patch.projectId !== undefined && patch.projectId !== current?.projectId && archived(patch.projectId)) {
    return 'archived_project_binding'
  }
  if (nextStatus !== undefined && nextStatus !== 'archived' && nextProjectId && archived(nextProjectId)) {
    return 'archived_project_status'
  }
  return undefined
}
