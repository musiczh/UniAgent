import type { SessionConfig } from '../shared/types'
import { assistantIdentity } from '../shared/assistant'
import { assistantInitialization, assistantFixedRules, configureAssistantRules } from './assistant/context'
import { UNIAGENT_SESSION_PREFIX, uniAgentSessionInstructions } from './handoff'
import { requirementInstructions } from './requirementRuntime'
import { worktreeInstructions } from './worktreeService'
import { teamRuntime } from './teamRuntime'
import { ROUTER_SYSTEM_PROMPT } from '../shared/router'

const CHANNEL_INSTRUCTIONS = '通道以宿主提供的本轮信息为准。飞书通道下，图片、文件用 send_to_feishu；微信通道下，用 send_to_weixin。这两种通道的正文不放本地路径或本地链接，附件发送成功后才告知已发送。'
// Team Leaders only expose send_to_feishu; members have no channel delivery tool.
const TEAM_LEADER_CHANNEL_INSTRUCTIONS = '通道以宿主提供的本轮信息为准。飞书通道下，图片、文件用 send_to_feishu，正文不放本地路径或本地链接，附件发送成功后才告知已发送。'

function fixedRules(config: SessionConfig, sessionId?: string, sync = true): string {
  const team = sync ? teamRuntime(sessionId) : undefined
  const prefix = config.managedPurpose === 'router'
    ? ROUTER_SYSTEM_PROMPT
    : team ? UNIAGENT_SESSION_PREFIX : uniAgentSessionInstructions()
  const channel = team ? (team.leader ? TEAM_LEADER_CHANNEL_INSTRUCTIONS : '') : CHANNEL_INSTRUCTIONS
  return [prefix,
    assistantIdentity(config.assistantSnapshot), worktreeInstructions(config),
    sync ? requirementInstructions(config) : '', config.managedPurpose === 'router' ? '' : config.roleSnapshot?.instructions?.trim(),
    sync ? team?.instructions : '',
    channel
  ].filter(Boolean).join('\n\n')
}
configureAssistantRules((config, sessionId) => fixedRules(config, sessionId))
export function sessionInstructions(config: SessionConfig, sessionId?: string, sync = true): string {
  const rules = config.managedPurpose === 'router' || !sync ? fixedRules(config, sessionId, sync)
    : assistantFixedRules(sessionId) ?? fixedRules(config, sessionId)
  return [rules, assistantInitialization(sessionId)].filter(Boolean).join('\n\n')
}
