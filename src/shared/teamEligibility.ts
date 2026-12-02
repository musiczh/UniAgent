import type { AgentDef, AgentRole } from './types'
import type { TeamDefinition, TeamDefinitionInput, TeamMember } from './teamTypes'
import { isUnlistedCodexNativeModel } from './codexModelIdentity'

export const TEAM_REQUIRES_LEADER_AND_MEMBER_TEXT = '团队至少需要 1 位 Leader 和 1 位成员'

/**
 * Adapters that can join an Agent Team: they hand the session a team MCP server
 * whose `uniagent_team` tool is routed back to TeamService.
 */
export const TEAM_MCP_ADAPTERS = ['codex', 'traex', 'claude', 'qoder', 'zcode', 'antigravity', 'deepseek'] as const

const TEAM_MCP_ADAPTER_SET: readonly string[] = TEAM_MCP_ADAPTERS

/**
 * The single eligibility rule for a team seat. Both the main process (role
 * catalog / team validation) and the renderer (agent pickers) read this rule so
 * a disabled control always explains the same reason the backend would reject.
 */
export function teamAgentUnavailableReason(agent?: AgentDef): string | undefined {
  if (!agent || agent.installed === false) return '未安装该 Agent'
  if (agent.adapter === 'generic') return '通用 Agent 暂不支持加入团队'
  if (agent.incompatible) return agent.unavailableReason || '当前 Agent 版本或协议不兼容'
  if (agent.authenticationRequired) return agent.unavailableReason || '尚未完成登录或 API 配置'
  if (agent.lifecycle && agent.lifecycle.availability !== 'available') return agent.unavailableReason || '当前 Agent 处于不可用状态'
  if (!TEAM_MCP_ADAPTER_SET.includes(agent.adapter)) return '当前 Agent 暂不支持团队 MCP 协作'
  if (agent.adapter === 'antigravity' && !agent.capabilities.startupSystemPrompt) return 'Antigravity 当前版本不支持启动系统指令'
  // Team members must accept an in-flight Leader steer; without it the Leader
  // can neither correct nor answer a running member.
  if (agent.capabilities.steer !== true) return '当前 Agent 不支持运行中补充（steer），暂不可加入团队'
  return undefined
}

function unwrapUnavailableModelId(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('uniagent-model:')) {
    const rest = trimmed.slice('uniagent-model:'.length)
    const first = rest.indexOf(':')
    const second = first >= 0 ? rest.indexOf(':', first + 1) : -1
    if (first > 0 && second > first) {
      try {
        const decoded = decodeURIComponent(rest.slice(second + 1)).trim()
        if (decoded) return decoded
      } catch {
        /* keep original id when percent-encoding is malformed */
      }
    }
  }
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        const last = [...parsed].reverse().find((item): item is string => typeof item === 'string' && !!item.trim())
        if (last) return last.trim()
      }
    } catch {
      /* keep literal string when not a JSON route tuple */
    }
  }
  return trimmed
}

const ROLE_REASON_TEXT: Array<[RegExp, (match: string, formatModelLabel?: (modelId: string) => string | undefined) => string]> = [
  [/^role_agent_unavailable:\s*(.+)$/i, () => '该角色绑定的 Agent 不可用'],
  [/^role_model_unavailable:\s*(.+)$/i, (match, formatModelLabel) => `模型「${formatModelLabel?.(match)?.trim() || unwrapUnavailableModelId(match)}」不可用，请重新选择`],
  [/^role_effort_unsupported:\s*(.+)$/i, match => `推理深度「${match}」不受当前模型支持`],
  [/^role_thinking_unsupported:\s*(.+)$/i, match => `思考级别「${match}」不受当前模型支持`],
  [/^role_permission_unsupported:\s*(.+)$/i, match => `权限「${match}」不受当前 Agent 支持`],
  [/^role_workdir_invalid:\s*(.+)$/i, match => `角色目录不可用：${match}`],
  [/^role_instructions_unsupported$/i, () => '当前 Agent 不支持角色描述'],
  [/^role_skills_unsupported$/i, () => '当前 Agent 不支持角色 Skills 限制'],
  [/^role_tool_policy_unsupported$/i, () => '当前 Agent 不支持角色工具限制'],
  [/^role_tool_policy_empty_allow_unsupported$/i, () => '当前 Agent 不支持把工具全部禁用'],
  [/^role_project_unavailable$/i, () => '角色缺少可用项目或目录']
]

/** Turn a role-level internal code into the short reason shown to users. */
export function teamRoleUnavailableText(
  reason: string,
  formatModelLabel?: (modelId: string) => string | undefined
): string {
  for (const [pattern, format] of ROLE_REASON_TEXT) {
    const match = pattern.exec(reason)
    if (match) return format((match[1] || '').trim(), formatModelLabel)
  }
  // Already user-facing copy (ACP/Antigravity/Claude role notes) is kept verbatim.
  return /[\u4e00-\u9fff]/.test(reason) ? reason : `角色配置不可用：${reason}`
}

/**
 * Combined seat eligibility. The Agent gate comes first because it is the only
 * reason a user can fix by re-installing / re-logging in; `baseReason` carries
 * the role-level check resolved by the main process.
 */
export function teamRoleUnavailableReason(
  role: AgentRole,
  agents: readonly AgentDef[],
  baseReason?: string,
  formatModelLabel?: (modelId: string) => string | undefined
): string | undefined {
  const agent = agents.find(candidate => candidate.id === role.agentId)
  const agentReason = teamAgentUnavailableReason(agent)
  if (agentReason) return agentReason
  return baseReason ? teamRoleUnavailableText(baseReason, formatModelLabel) : undefined
}

/** Very short label for picker rows where the full reason is only a tooltip. */
export function teamEligibilityShortLabel(reason?: string): string {
  if (!reason) return ''
  if (/steer/i.test(reason)) return '不支持 steer'
  if (/团队 MCP/.test(reason)) return '不支持团队 MCP'
  if (/未安装/.test(reason)) return '未安装'
  if (/登录|API/.test(reason)) return '未登录'
  if (/不兼容|协议/.test(reason)) return '不兼容'
  if (/启动系统指令/.test(reason)) return '版本不支持'
  if (/通用 Agent/.test(reason)) return '不支持团队'
  return '不可用'
}

function resolveDraftRoleModel(role: AgentRole, agent: AgentDef) {
  const id = role.model || agent.defaultModel || agent.models[0]?.id
  const exact = agent.models.find(model => model.id === id)
  if (exact || agent.adapter !== 'zcode') return exact
  const legacy = agent.models.filter(model => model.zcodeSelection?.modelId === id)
  return legacy.length === 1 ? legacy[0] : undefined
}

/**
 * Client-side eligibility check for a team member seat so editing a draft team
 * or switching agents/models in Settings updates unavailable warnings live.
 */
export function teamDraftMemberUnavailableReason(
  role: AgentRole,
  agents: readonly AgentDef[]
): string | undefined {
  // Some UI fixtures mount TeamManagement with `agents={[]}`; avoid showing
  // spurious red errors before agent discovery results are present.
  if (agents.length === 0) return undefined
  const agent = agents.find(candidate => candidate.id === role.agentId)
  const agentReason = teamAgentUnavailableReason(agent)
  if (agentReason) return agentReason

  const model = resolveDraftRoleModel(role, agent!)
  const unlistedNativeModel = isUnlistedCodexNativeModel(agent!, role)
  if (role.model && !model && !unlistedNativeModel) {
    return teamRoleUnavailableText(`role_model_unavailable: ${role.model}`)
  }
  if (role.effort && !unlistedNativeModel) {
    if (!agent!.capabilities.reasoningEffort || !model || !model.efforts.includes(role.effort)) {
      return teamRoleUnavailableText(`role_effort_unsupported: ${role.effort}`)
    }
  }
  if (role.kimiThinking && (agent!.adapter !== 'kimi' || !model?.thinkingOptions?.includes(role.kimiThinking))) {
    return teamRoleUnavailableText(`role_thinking_unsupported: ${role.kimiThinking}`)
  }
  if (role.zcodeThinking && (agent!.adapter !== 'zcode' || !model?.thinkingOptions?.includes(role.zcodeThinking))) {
    return teamRoleUnavailableText(`role_thinking_unsupported: ${role.zcodeThinking}`)
  }
  if (!agent!.capabilities.permissionModes.some(mode => mode.id === role.permissionMode)) {
    return teamRoleUnavailableText(`role_permission_unsupported: ${role.permissionMode}`)
  }
  if (role.instructions?.trim()) {
    if (['zcode', 'grok', 'kimi', 'mcode', 'nika'].includes(agent!.adapter)) {
      return teamRoleUnavailableText('role_instructions_unsupported')
    }
    if (agent!.adapter === 'antigravity' && !agent!.capabilities.startupSystemPrompt) {
      return 'Antigravity 当前程序未声明会话系统指令追加能力。'
    }
  }
  return undefined
}

export function sameTeamMemberConfig(a?: TeamMember, b?: TeamMember): boolean {
  if (!a || !b) return false
  return a.role.agentId === b.role.agentId &&
    (a.role.model || '') === (b.role.model || '') &&
    (a.role.effort || '') === (b.role.effort || '') &&
    (a.role.kimiThinking || '') === (b.role.kimiThinking || '') &&
    (a.role.zcodeThinking || '') === (b.role.zcodeThinking || '') &&
    a.role.permissionMode === b.role.permissionMode &&
    (a.role.instructions || '').trim() === (b.role.instructions || '').trim()
}

/**
 * Combine main-process catalog diagnostics (which include backend model label
 * formatting) with live draft member checks so Settings cards and edit views
 * reflect edits immediately while keeping richer server diagnostics intact.
 */
export function inspectTeamDraftIssues(
  draft: Pick<TeamDefinitionInput, 'id' | 'members' | 'leaderMemberId'>,
  agents: readonly AgentDef[],
  savedTeam?: TeamDefinition,
  savedMemberReasons?: Readonly<Record<string, string>>
): {
  structureReason?: string
  memberReasons: Record<string, string>
  summaryItems: string[]
} {
  const structureReason = draft.members.length < 2 || !draft.members.some(m => m.id === draft.leaderMemberId)
    ? TEAM_REQUIRES_LEADER_AND_MEMBER_TEXT
    : undefined
  const memberReasons: Record<string, string> = {}
  for (const member of draft.members) {
    const localReason = teamDraftMemberUnavailableReason(member.role, agents)
    const savedMember = savedTeam?.members.find(item => item.id === member.id)
    const serverReason = savedMember && sameTeamMemberConfig(member, savedMember)
      ? savedMemberReasons?.[member.id]
      : undefined
    const reason = serverReason || localReason
    if (reason) memberReasons[member.id] = reason
  }
  const summaryItems: string[] = []
  if (structureReason) summaryItems.push(structureReason)
  for (const member of draft.members) {
    const reason = memberReasons[member.id]
    if (reason) summaryItems.push(`${member.role.name}: ${reason}`)
  }
  return { structureReason, memberReasons, summaryItems }
}
