import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWriteFile, atomicWriteFileSync } from './sessionStore'
import { mkdir, unlink } from 'node:fs/promises'
import { resolveUserDataHome } from './userData'
import { parseAgentRole, prepareAgentRoleInput, teamMemberRole } from './roleStore'
import { parseSessionWorktree } from './worktreeService'
import type { TeamArtifact, TeamCatalog, TeamDefinition, TeamDefinitionInput, TeamLimits, TeamProject } from '../shared/teamTypes'
import { DEFAULT_TEAM_LIMITS, TEAM_MAX_RELAY_ROUNDS } from '../shared/teamTypes'
import type { TeamMetricsSummary } from '../shared/teamMetrics'
import { defaultPermissionForAgent } from '../shared/agentChoices'
import { migrateStoredPermissionDefaults } from './permissionDefaults'

export const teamId = (prefix: string): string => `${prefix}_${randomUUID()}`
export function teamText(value: unknown, label: string, limit = 32000, required = true): string {
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim())) throw new Error(`invalid_${label}`)
  return value.trim()
}
export function teamRecord(value: unknown): Record<string, any> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_team_input')
  return value as Record<string, any>
}
export function teamKeys(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).some(key => !keys.includes(key))) throw new Error('unexpected_team_field')
}
export function prepareTeam(input: TeamDefinitionInput, prior?: TeamDefinition): TeamDefinition {
  const value = teamRecord(input)
  teamKeys(value, ['id', 'revision', 'name', 'description', 'rules', 'leaderMemberId', 'members', 'limits', 'status'])
  if (prior && input.revision !== prior.revision) throw new Error('revision_conflict')
  if (!Array.isArray(value.members) || value.members.length > 16) throw new Error('invalid_team_members')
  const members = value.members.map((raw: unknown) => {
    const m = teamRecord(raw)
    teamKeys(m, ['id', 'sourceRoleId', 'role'])
    return { id: teamText(m.id, 'member_id', 128), ...(m.sourceRoleId ? { sourceRoleId: teamText(m.sourceRoleId, 'role_id', 128) } : {}), role: teamMemberRole(prepareAgentRoleInput(m.role)) }
  })
  if (new Set(members.map(m => m.id)).size !== members.length || new Set(members.map(m => m.role.name)).size !== members.length) throw new Error('duplicate_team_member')
  const status = value.status
  if (!['draft', 'active', 'archived'].includes(status)) throw new Error('invalid_team_status')
  const leaderMemberId = teamText(value.leaderMemberId, 'leader_member_id', 128, false)
  if (status === 'active' && (members.length < 2 || !members.some(m => m.id === leaderMemberId))) throw new Error('team_requires_one_leader_and_member')
  const limits = teamRecord(value.limits)
  teamKeys(limits, ['maxRelayRounds', 'concurrency', 'maxAssignments', 'taskMinutes', 'runMinutes'])
  const maxRelayRounds = limits.maxRelayRounds === undefined ? DEFAULT_TEAM_LIMITS.maxRelayRounds : limits.maxRelayRounds
  if (!Number.isInteger(maxRelayRounds) || maxRelayRounds < 0 || maxRelayRounds > TEAM_MAX_RELAY_ROUNDS) throw new Error('invalid_team_limit_maxRelayRounds')
  // The four retired limits are read-only compatibility fields: old teams and
  // old projects keep loading, but the runtime no longer enforces them.
  type LegacyLimitKey = 'concurrency' | 'maxAssignments' | 'taskMinutes' | 'runMinutes'
  const readLegacy = (key: LegacyLimitKey, max: number): number | undefined => {
    const current = limits[key]
    if (current === undefined) return undefined
    if (!Number.isInteger(current) || current < 0 || current > max) throw new Error(`invalid_team_limit_${key}`)
    return current
  }
  const concurrency = readLegacy('concurrency', 16)
  const maxAssignments = readLegacy('maxAssignments', 100)
  const taskMinutes = readLegacy('taskMinutes', 180)
  const runMinutes = readLegacy('runMinutes', 720)
  const legacy: Pick<TeamLimits, 'concurrency' | 'maxAssignments' | 'taskMinutes' | 'runMinutes'> = {
    ...(concurrency !== undefined ? { concurrency } : {}),
    ...(maxAssignments !== undefined ? { maxAssignments } : {}),
    ...(taskMinutes !== undefined ? { taskMinutes } : {}),
    ...(runMinutes !== undefined ? { runMinutes } : {})
  }
  return { id: prior?.id || teamId('team'), revision: (prior?.revision || 0) + 1, name: teamText(value.name, 'team_name', 100), description: teamText(value.description, 'team_description', 4000, false), rules: teamText(value.rules, 'team_rules'), leaderMemberId, members, limits: { maxRelayRounds, ...legacy }, status, createdAt: prior?.createdAt || Date.now(), updatedAt: Date.now() }
}

/**
 * Saved files may predate `maxRelayRounds` and may still carry the four retired
 * limits. Normalize on read so the runtime and the config UI always see the
 * documented default while the legacy values stay readable.
 */
function normalizedLimits(limits: Partial<TeamLimits> | undefined): TeamLimits {
  const value = limits || {}
  const next: TeamLimits = { maxRelayRounds: value.maxRelayRounds ?? DEFAULT_TEAM_LIMITS.maxRelayRounds }
  for (const key of ['concurrency', 'maxAssignments', 'taskMinutes', 'runMinutes'] as const) {
    if (value[key] !== undefined) next[key] = value[key]
  }
  return next
}

function validateSavedTeam(t: TeamDefinition): void {
  if (!/^team_[a-z0-9-]+$/i.test(t.id) || !Number.isInteger(t.revision) || t.revision < 1) throw new Error('invalid_saved_team')
  const { createdAt, updatedAt, ...input } = t
  if (!Number.isFinite(createdAt) || !Number.isFinite(updatedAt)) throw new Error('invalid_team_timestamp')
  prepareTeam(input, t)
}

export class TeamStore {
  readonly root: string
  private teams = new Map<string, TeamDefinition>()
  private projects = new Map<string, TeamProject>()
  private errors: string[] = []
  private projectWriteVersions = new Map<string, number>()
  private metricsSummaryWriteTails = new Map<string, Promise<void>>()
  constructor(root = resolveUserDataHome()) {
    this.root = root
    this.load()
  }
  private load(): void {
    const file = join(this.root, 'teams.json')
    if (existsSync(file)) {
      try {
        const list = JSON.parse(readFileSync(file, 'utf8'))
        if (!Array.isArray(list)) throw new Error('invalid_teams_file')
        const loaded = new Map<string, TeamDefinition>()
        for (const t of list) {
          if (!t || typeof t.id !== 'string' || !Number.isInteger(t.revision) || !Array.isArray(t.members) || t.members.some((m: any) => !parseAgentRole(m.role))) throw new Error('invalid_saved_team')
          validateSavedTeam(t)
          if (loaded.has(t.id)) throw new Error('duplicate_saved_team')
          t.limits = normalizedLimits(t.limits)
          loaded.set(t.id, t)
        }
        migrateStoredPermissionDefaults(file, [...loaded.values()], teams => {
          for (const team of teams) for (const member of team.members) member.role.permissionMode = defaultPermissionForAgent(member.role.agentId)
        })
        this.teams = loaded
      } catch (e) { this.errors.push(`teams.json: ${String(e)}`) }
    } else migrateStoredPermissionDefaults(file, [], () => {})
    const dir = join(this.root, 'team-projects')
    if (existsSync(dir)) for (const name of readdirSync(dir).filter(n => /^tp_[a-z0-9-]+.json$/i.test(n))) {
      try {
        const p = JSON.parse(readFileSync(join(dir, name), 'utf8'))
        if (!p || name !== p.id + '.json' || !Array.isArray(p.assignments) || !p.memberSessions || !Array.isArray(p.inbox) || !Array.isArray(p.interactions) || !p.team?.members?.every((m: any) => parseAgentRole(m.role))) throw new Error('invalid_team_project')
        validateSavedTeam(p.team)
        p.team.limits = normalizedLimits(p.team.limits)
        for (const key of ['revision', 'runId', 'inboxSeq', 'handledInboxSeq', 'activeMs', 'createdAt', 'updatedAt']) if (!Number.isFinite(p[key]) || p[key] < 0) throw new Error('invalid_project_number')
        for (const key of ['artifacts', 'messages', 'previousResults', 'spaceRoots']) if (!Array.isArray(p[key])) throw new Error('invalid_project_collection')
        if (!p.sharedContext || !Array.isArray(p.sharedContext.decisions) || !Array.isArray(p.sharedContext.openQuestions) || typeof p.sharedContext.brief !== 'string') throw new Error('invalid_shared_context')
        if (!['initializing', 'ready', 'running', 'waiting_members', 'waiting_user', 'stopping', 'interrupted', 'failed', 'completed'].includes(p.status)) throw new Error('invalid_project_status')
        if (p.assignments.some((a: any) => !a || typeof a.id !== 'string' || !Array.isArray(a.history) || !Array.isArray(a.contextRefs) || !Array.isArray(a.artifactRefs) || !Number.isInteger(a.attempt))) throw new Error('invalid_assignment')
        if (Object.entries(p.memberSessions).some(([id, sid]) => !p.team.members.some((m: any) => m.id === id) || typeof sid !== 'string')) throw new Error('invalid_session_binding')
        p.communications ??= []
        if (!Array.isArray(p.communications) || p.communications.some((c: any) => !c || typeof c.id !== 'string' || typeof c.requestId !== 'string' || typeof c.message !== 'string' || !['sending', 'sent', 'failed', 'unknown'].includes(c.state) || !Number.isInteger(c.attempt) || !Number.isInteger(c.runId) || !Number.isFinite(c.createdAt))) throw new Error('invalid_communications')
        if (p.requirementId !== undefined && typeof p.requirementId !== 'string') throw new Error('invalid_requirement_id')
        if (p.memberQuestions !== undefined && (!Array.isArray(p.memberQuestions) || p.memberQuestions.some((q: any) => !q || typeof q.id !== 'string' || typeof q.question !== 'string' || typeof q.memberId !== 'string' || !['pending', 'answered', 'expired'].includes(q.state)))) throw new Error('invalid_member_questions')
        for (const key of ['lastLeaderBoardSeq', 'lastAllIdleWakeupSeq']) {
          if (p[key] !== undefined && (!Number.isInteger(p[key]) || p[key] < 0)) throw new Error('invalid_board_watermark')
        }
        if (p.metricsSummary !== undefined) {
          const m = p.metricsSummary
          if (!m || typeof m !== 'object' || !['exact', 'partial', 'unavailable'].includes(m.costStatus) ||
              !Number.isFinite(m.wallActiveMs) || !Number.isFinite(m.totalTokens) || !Number.isFinite(m.costUsd) ||
              !Number.isInteger(m.roundCount) || !Number.isInteger(m.executionCount)) throw new Error('invalid_metrics_summary')
        }
        if (p.worktree !== undefined) {
          const worktree = parseSessionWorktree(p.worktree)
          if (!worktree || worktree.projectId !== p.spaceId) throw new Error('invalid_project_worktree')
          p.worktree = worktree
        }
        this.projects.set(p.id, p)
      } catch (e) { this.errors.push(`${name}: ${String(e)}`) }
    }
  }
  catalog(): TeamCatalog { return structuredClone({ teams: [...this.teams.values()], projects: [...this.projects.values()], errors: this.errors }) }
  /** Shallow, read-only project view for cheap indexing; callers must not mutate it. */
  projectList(): readonly TeamProject[] { return [...this.projects.values()] }
  team(id: string): TeamDefinition { const t = this.teams.get(id); if (!t) throw new Error('team_not_found'); return structuredClone(t) }
  project(id: string): TeamProject { const p = this.projects.get(id); if (!p) throw new Error('team_project_not_found'); return structuredClone(p) }
  saveTeam(input: TeamDefinitionInput): TeamDefinition {
    if (this.errors.some(e => e.startsWith('teams.json:'))) throw new Error('teams_file_damaged')
    const prior = input.id ? this.team(input.id) : undefined
    const next = prepareTeam(input, prior)
    const list = [...this.teams.values()].filter(t => t.id !== next.id).concat(next)
    mkdirSync(this.root, { recursive: true })
    atomicWriteFileSync(join(this.root, 'teams.json'), JSON.stringify(list, null, 2))
    this.teams.set(next.id, next)
    return structuredClone(next)
  }
  saveProject(project: TeamProject, semantic = true): TeamProject {
    if (!/^tp_[a-z0-9-]+$/i.test(project.id)) throw new Error('invalid_team_project_id')
    const dir = join(this.root, 'team-projects')
    mkdirSync(dir, { recursive: true })
    const next = structuredClone(project)
    this.projectWriteVersions.set(next.id, (this.projectWriteVersions.get(next.id) || 0) + 1)
    if (semantic) { next.revision += 1; next.updatedAt = Date.now() }
    atomicWriteFileSync(join(dir, next.id + '.json'), JSON.stringify(next, null, 2))
    this.projects.set(next.id, next)
    return structuredClone(next)
  }
  async saveRecoveredProject(project: TeamProject): Promise<TeamProject> {
    if (!/^tp_[a-z0-9-]+$/i.test(project.id)) throw new Error('invalid_team_project_id')
    const dir = join(this.root, 'team-projects')
    await mkdir(dir, { recursive: true })
    const next = structuredClone(project)
    this.projectWriteVersions.set(next.id, (this.projectWriteVersions.get(next.id) || 0) + 1)
    next.revision += 1; next.updatedAt = Date.now()
    await atomicWriteFile(join(dir, next.id + '.json'), JSON.stringify(next, null, 2))
    this.projects.set(next.id, next)
    return structuredClone(next)
  }
  deleteProject(id: string): void {
    this.project(id)
    rmSync(join(this.root, 'team-materials', id), { recursive: true, force: true })
    unlinkSync(join(this.root, 'team-projects', id + '.json'))
    this.projectWriteVersions.set(id, (this.projectWriteVersions.get(id) || 0) + 1)
    this.projects.delete(id)
  }
  setMetricsSummaryInMemory(id: string, summary: TeamMetricsSummary): TeamProject | undefined {
    const project = this.projects.get(id)
    if (!project) return undefined
    project.metricsSummary = structuredClone(summary)
    return structuredClone(project)
  }
  persistMetricsSummary(id: string, summary: TeamMetricsSummary): Promise<void> {
    const project = this.projects.get(id)
    if (!project) return Promise.resolve()
    project.metricsSummary = structuredClone(summary)
    const previous = this.metricsSummaryWriteTails.get(id) || Promise.resolve()
    const write = previous.catch(() => {}).then(async () => {
      while (true) {
        const latest = this.projects.get(id)
        if (!latest) {
          await unlink(join(this.root, 'team-projects', id + '.json')).catch(() => {})
          return
        }
        const version = this.projectWriteVersions.get(id) || 0
        const snapshot = structuredClone(latest)
        await mkdir(join(this.root, 'team-projects'), { recursive: true })
        await atomicWriteFile(join(this.root, 'team-projects', id + '.json'), JSON.stringify(snapshot, null, 2))
        if ((this.projectWriteVersions.get(id) || 0) === version) return
      }
    })
    this.metricsSummaryWriteTails.set(id, write)
    return write.finally(() => {
      if (this.metricsSummaryWriteTails.get(id) === write) this.metricsSummaryWriteTails.delete(id)
    })
  }
  async flushMetricsSummaries(): Promise<void> { await Promise.allSettled([...this.metricsSummaryWriteTails.values()]) }
  deleteTeam(id: string, revision: number): void {
    if (this.errors.some(e => e.startsWith('teams.json:'))) throw new Error('teams_file_damaged')
    if (this.team(id).revision !== revision) throw new Error('revision_conflict')
    atomicWriteFileSync(join(this.root, 'teams.json'), JSON.stringify([...this.teams.values()].filter(t => t.id !== id), null, 2))
    this.teams.delete(id)
  }
  change(id: string, edit: (p: TeamProject) => void): TeamProject { const p = this.project(id); edit(p); return this.saveProject(p) }
}
