import { createHash } from 'node:crypto'
import { canRetryRouterRequest, type RouterInput, type RouterRequest, type RouterResolution } from '../shared/router'
import { routerActionLabels } from '../shared/routerReview'
import { resolveAgentModel, resolveAgentPermission } from '../shared/agentChoices'
import { OTHER_VALUE } from '../shared/questions'
import type { AgentDef, Session } from '../shared/types'

export function feishuRouteId(botAppId: string, messageId: string): string {
  const hash = createHash('sha256').update(JSON.stringify([botAppId, messageId])).digest('hex')
  return `${hash.slice(0,8)}-${hash.slice(8,12)}-${hash.slice(12,16)}-${hash.slice(16,20)}-${hash.slice(20,32)}`
}

export function feishuRouteCard(request: Pick<RouterRequest, 'requestId' | 'version' | 'state' | 'delivery'> & Partial<RouterRequest>, session?: Session, topicBound = false, supplement = false, agents: AgentDef[] = []): object {
  const markdown = (content: string) => ({ tag: 'markdown', content })
  const text = (value: string) => value.replace(/[\\`*_\[\]<>]/g, '\\$&').slice(0, 2500)
  const action = (label: string, act: string, primary = false) => ({ tag: 'button', type: primary ? 'primary' : 'default',
    text: { tag: 'plain_text', content: label }, behaviors: [{ type: 'callback', value: { routeId: request.requestId, version: request.version, act } }] })
  let title = '路由中', color = 'blue'
  const elements: object[] = []
  const routeReason = () => {
    if (!request.decision?.reason) return
    elements.push({
      tag: 'collapsible_panel', expanded: false,
      header: {
        title: { tag: 'markdown', content: '路由原因' },
        icon: { tag: 'standard_icon', token: 'right-small-ccm_outlined', color: 'grey', size: '14px 14px' },
        icon_position: 'left', icon_expanded_angle: 90
      },
      elements: [markdown(text(request.decision.reason))]
    })
  }
  const form = (label: string) => ({ tag: 'form', name: 'routeSupplement', elements: [
    ...(request.state === 'needs_input' ? [{ tag: 'select_static', name: 'routeChoice', required: true,
      placeholder: { tag: 'plain_text', content: '请选择一项' },
      options: [...(request.decision?.clarificationOptions || []).map((option,index) => ({ text: { tag: 'plain_text', content: option.label }, value: option.objectId || `option:${index}` })),
        { text: { tag: 'plain_text', content: '其他' }, value: OTHER_VALUE }] }] : []),
    { tag: 'input', name: 'routeAnswer', required: request.state !== 'needs_input', max_length: 1000, placeholder: { tag: 'plain_text', content: request.state === 'needs_input' ? '仅选择「其他」时填写你的答案…' : '补充目标、所属空间或其它信息…' } },
    { ...action(label, 'submitRouteSupplement', true), name: 'submitRouteSupplement', form_action_type: 'submit' }
  ] })
  if (request.supplements?.length) elements.push(markdown('**已补充信息**\n' + text(request.supplements.map(row => row.text || row.attachments?.map(item => item.name).join('、') || '').join('\n'))))
  if (request.delivery === 'unknown') {
    title = request.autoRecovery?.nextAt ? '正在核对投递' : '归属已确定，投递待确认'; color = 'orange'
    if (session) elements.push(markdown(`目标任务：${text(session.taskMetadata?.title || session.title)}`))
    elements.push(markdown(request.autoRecovery?.nextAt ? '正在核对原任务的接收记录，无需操作；不会重复发送。' : text(request.error || '暂时无法确认接收结果，原目标已保留，不会重复发送。')))
    if (!request.autoRecovery?.nextAt) elements.push(action('再次核对', 'verifyRoute', true))
    if (request.targetId) elements.push(action('在 UniAgent 中打开', 'openRoutedTask'))
  } else if (request.state === 'queued' && request.autoRecovery?.nextAt || request.state === 'routing' && request.autoRecovery?.attempts) {
    title = '正在自动恢复'
    elements.push(markdown(text(request.autoRecovery!.reason)), markdown(`第 ${request.autoRecovery!.attempts} 次自动恢复 · 原输入与附件已保留，无需操作。`))
    if (request.state === 'queued') elements.push(action('取消本次路由', 'cancelRoute'))
  } else if (session && (request.state === 'committing' || request.state === 'bound')) {
    const reused = request.decision?.action === 'reuse_task'
    title = reused ? '已加入已有任务' : '已自动归属'; color = 'green'
    elements.push(markdown(`**${reused ? '继续任务' : '新建任务'} · ${text(session.taskMetadata?.title || session.title)}**`))
    if (request.projectName) elements.push(markdown(`空间：${text(request.projectName)}`))
    if (request.requirementName) elements.push(markdown(`需求：${text(request.requirementName)}`))
    routeReason()
    elements.push(markdown(`执行配置：${text([session.config.agentId, session.config.model, session.config.effort].filter(Boolean).join(' · '))}${reused ? '（沿用原任务配置）' : ''}`))
    if (request.delivery === 'queued') elements.push(markdown('本次输入已加入原任务队列，等待执行。'))
    else if (request.state === 'committing') elements.push(markdown('归属已确定，正在投递本次输入。'))
    if (topicBound) elements.push(markdown('当前话题已绑定此任务。后续进展和回复也会同步到这里，可直接在本话题继续提问。'))
    elements.push(action('在 UniAgent 中打开', 'openRoutedTask'))
  } else if (request.state === 'bound') {
    title = '归属已确定，目标暂不可用'; color = 'orange'
    elements.push(markdown('目标任务暂时无法读取，未重新创建或投递。请在 UniAgent 中检查原任务。'))
  } else if (request.state === 'needs_input' && request.failure?.code === 'target-agent-unavailable') {
    title = '路由待处理'; color = 'orange'
    const unavailableAgentId = request.failure.agentId || request.execution?.agentId
    const unavailableAgentName = agents.find(agent => agent.id === unavailableAgentId)?.name || unavailableAgentId || '原 Agent'
    const availableAgents = agents.filter(agent => agent.installed && !agent.incompatible && !agent.authenticationRequired && agent.lifecycle?.availability !== 'unhealthy' && agent.id !== unavailableAgentId)
    if (request.projectName || request.requirementName) elements.push(markdown(`**空间 / 需求：**${text([request.projectName, request.requirementName].filter(Boolean).join(' / '))}`))
    if (request.targetTitle || request.decision?.title) elements.push(markdown(`**目标任务：**${text(request.targetTitle || request.decision?.title || '')}`))
    if (request.decision) elements.push(markdown(`**分配方式：**${text(routerActionLabels[request.decision.action])}`))
    routeReason()
    elements.push(markdown(`**不可用原因：**${text(request.error || `目标 Agent（${unavailableAgentName}）当前不可用。`)}`))
    elements.push(markdown(`**方式一：继续使用原目标 Agent（${text(unavailableAgentName)}）**`), action(`重新检测 ${unavailableAgentName} 并重试投递`, 'redetectRouteAgent', true))
    if (availableAgents.length) {
      const options = availableAgents.flatMap(agent => {
        const models = agent.capabilities?.modelSelect && agent.models?.length ? agent.models : [resolveAgentModel(agent)].filter(Boolean)
        return models.length ? models.map(model => ({
          text: { tag: 'plain_text', content: `${agent.name} · ${model!.label || model!.id}`.slice(0, 120) },
          value: JSON.stringify({ agentId: agent.id, model: model!.id, ...(model!.modelSource ? { modelSource: model!.modelSource } : {}) })
        })) : [{ text: { tag: 'plain_text', content: agent.name.slice(0, 120) }, value: JSON.stringify({ agentId: agent.id }) }]
      })
      elements.push(markdown('**方式二：改用其他可用 Agent 创建任务**'), {
        tag: 'form', name: 'routeExecution', elements: [
          { tag: 'select_static', name: 'routeExecutionChoice', required: true, initial_option: options[0]?.value, placeholder: { tag: 'plain_text', content: '请选择可用 Agent 与模型' }, options },
          { ...action('使用所选配置创建', 'submitRouteExecution', true), name: 'submitRouteExecution', form_action_type: 'submit' }
        ]
      })
    }
    elements.push(action('取消', 'cancelRoute'))
  } else if (request.state === 'needs_input') {
    title = '需要补充归属信息'; color = 'orange'
    elements.push(markdown(text(request.question || '请在当前话题补充归属信息。')),
      markdown('请选择一项；选择「其他」时填写答案。也可在当前话题回复文字／附件，继续同一次分配。'),
      ...(request.decision?.clarificationOptions?.some(option => option.description) ? [markdown(request.decision.clarificationOptions.map(option => text(option.label) + (option.description ? '：' + text(option.description) : '')).join('\n'))] : []),
      form('继续分配'), action('改为手动选择', 'manualRoute'))
  } else if (request.state === 'failed') {
    title = '自动归属失败'; color = 'orange'
    elements.push(markdown(text(request.error || '路由未完成。')))
    if (request.autoRecovery?.attempts) elements.push(markdown(`已尝试自动恢复 ${request.autoRecovery.attempts} 次，原输入与附件已保留。`))
    if (canRetryRouterRequest(request)) elements.push(action('重试', 'retryRoute', true), action('补充信息后重试', 'supplementRoute'),
      ...(supplement ? [form('提交并重试')] : []), markdown('也可在当前话题补充文字或附件后继续原请求。'), action('手动选择', 'manualRoute'))
    else if (request.targetId) elements.push(action('在 UniAgent 中打开', 'openRoutedTask'))
  } else if (request.state === 'cancelled') {
    title = '已取消路由'; color = 'grey'
    elements.push(markdown('本次路由已取消。'))
    if (canRetryRouterRequest(request)) elements.push(action('重试', 'retryRoute'))
  } else {
    title = request.state === 'queued' ? '等待路由' : '路由中'
    elements.push(markdown(request.state === 'committing' ? '已确定归属，正在准备任务…' : '正在判断空间、需求与任务归属…'))
    if (request.version > 0 && (request.state === 'queued' || request.state === 'routing')) elements.push(action('取消本次路由', 'cancelRoute'))
  }
  return { schema: '2.0', config: { update_multi: true }, header: { template: color, title: { tag: 'plain_text', content: title } }, body: { elements } }
}

export function feishuRouteAnswer(request: RouterRequest, form: unknown): Pick<RouterResolution, 'action' | 'answer'> {
  const values = form && typeof form === 'object' ? form as Record<string, unknown> : {}
  if (request.state === 'needs_input') {
    const choice = values.routeChoice
    if (typeof choice !== 'string' || !choice) throw new Error('请选择一个澄清选项')
    if (choice !== OTHER_VALUE) {
      const option = request.decision?.clarificationOptions?.find((option,index) => (option.objectId || `option:${index}`) === choice)
      if (!option) throw new Error('澄清候选已变化，请重新选择')
      return { action: 'answer', answer: option.label }
    }
  }
  const answer = values.routeAnswer
  if (typeof answer !== 'string' || !answer.trim() || answer.length > 1000) throw new Error('请填写补充信息（最多 1000 字）')
  return { action: request.state === 'needs_input' ? 'answer' : 'retry', answer: answer.trim() }
}

export function feishuRouteExecution(request: RouterRequest, form: unknown, agents: AgentDef[]): Pick<RouterResolution, 'action' | 'execution'> {
  const values = form && typeof form === 'object' ? form as Record<string, unknown> : {}
  const raw = values.routeExecutionChoice
  if (typeof raw !== 'string' || !raw) throw new Error('请选择可用的 Agent 与模型')
  let parsed: { agentId?: string; model?: string; modelSource?: Session['config']['modelSource'] }
  try { parsed = JSON.parse(raw) } catch { throw new Error('所选执行配置无效，请重新选择') }
  const agent = agents.find(item => item.id === parsed?.agentId && item.installed && !item.incompatible && !item.authenticationRequired && item.lifecycle?.availability !== 'unhealthy')
  if (!agent) throw new Error('所选 Agent 当前不可用，请重新选择')
  const model = resolveAgentModel(agent, parsed.model)
  return {
    action: 'configure',
    execution: {
      ...request.execution,
      agentId: agent.id,
      model: model?.id || parsed.model,
      ...(parsed.modelSource || model?.modelSource ? { modelSource: parsed.modelSource || model?.modelSource } : {}),
      workdir: request.execution?.workdir || '',
      permissionMode: resolveAgentPermission(agent, request.execution?.permissionMode)
    }
  }
}

export function feishuRouteSourceMatches(source: RouterInput['feishu'], botAppId: string | undefined, chatId: string): boolean {
  return !!source && source.botAppId === botAppId && source.chatId === chatId
}
