import type { Project } from '../shared/types'

export interface ProjectArchiveDeps {
  project(id: string): Project | undefined
  setArchived(id: string, archived: boolean): Project
  /** Cascade-archive the project's active requirements; rejects only on write failure. */
  archiveRequirements(projectId: string): Promise<string[]>
}

export interface ProjectArchiveResult {
  project: Project
  archivedRequirementIds: string[]
}

/**
 * Commit a project's archive flag and its requirement cascade as one transaction.
 *
 * Persistence finishes before this resolves — callers must publish notifications
 * (handoff catalog, router sources, renderer events) afterwards so a failing
 * notification can never roll back durable state. The project flag is restored
 * only when the requirement *write* fails; re-archiving an already archived
 * project still re-runs the idempotent cascade so a previous half-archive heals.
 */
export async function setProjectArchivedWithCascade(
  deps: ProjectArchiveDeps,
  id: string,
  archived: boolean
): Promise<ProjectArchiveResult> {
  const current = deps.project(id)
  if (!current) throw new Error('project_not_found')
  const wasArchived = current.archived === true
  const project = current.archived === archived ? current : deps.setArchived(id, archived)
  if (!archived) return { project, archivedRequirementIds: [] }
  try {
    return { project, archivedRequirementIds: await deps.archiveRequirements(id) }
  } catch (error) {
    const committed = !!(error && typeof error === 'object' && 'committed' in error && (error as { committed?: boolean }).committed)
    if (!wasArchived && !committed) {
      // Roll back the project flag only when the requirement write itself failed
      // before committing; post-commit cleanup errors leave both files aligned.
      try { deps.setArchived(id, false) } catch { /* report the cascade failure */ }
    }
    throw error
  }
}
