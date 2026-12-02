import type { AgentDef } from './types'

export function pendingAgentDetection(agent: AgentDef): AgentDef {
  const detectionPhase = agent.lifecycle?.detectionStatus === 'failed' ? 'recovering'
    : !agent.lifecycle?.checkedAt ? 'preparing' : undefined
  return { ...agent, lifecycle: {
    availability: 'unhealthy', auth: 'unknown', health: 'unknown', updateStatus: 'idle', checkedAt: 0,
    ...agent.lifecycle, detectionStatus: 'detecting', detectionPhase, detectionError: undefined
  } }
}

export function agentRunBlockReason(agent: AgentDef | undefined, agentId?: string): string | undefined {
  if (!agent) return `未找到所选 Agent（${agentId || '未知'}），请改选其他可用 Agent。`
  if (agent.installed === false || agent.lifecycle?.availability === 'not-installed') return agent.unavailableReason || `${agent.name} 尚未安装，请先安装或改选其他可用 Agent。`
  if (agent.authenticationRequired || agent.lifecycle?.auth === 'required' || agent.lifecycle?.availability === 'needs-auth') return agent.unavailableReason || `${agent.name} 尚未登录，请先完成登录或改选其他可用 Agent。`
  if (agent.incompatible || agent.lifecycle?.availability && agent.lifecycle.availability !== 'available') {
    return agent.lifecycle?.detectionError || agent.unavailableReason || agent.lifecycle?.message || `${agent.name} 当前检测未通过，请重新检测或改选其他可用 Agent。`
  }
  return undefined
}
