import { createContext, useContext, useEffect, useRef, useState } from 'react'
import type { AgentDef, SessionConfig, UAEvent } from '@shared/types'
import type { TeamDefinition } from '@shared/teamTypes'
import { resolveAgentPermission } from '@shared/agentChoices'
import { canRetryRouterRequest, routerAssignmentCall, routerOutcomeLabel, type RouterRequest, type RouterResolution } from '@shared/router'
import { routerCardView, type RouterClarificationRound } from '@shared/routerClarification'
import { routerActionLabels as actionLabels, routerDeliveryLabels as deliveryLabels } from '@shared/routerReview'
import { RunConfigPicker, type RunChoice } from './RunConfigPicker'
import { SetSelect } from './SettingsPrimitives'
import { UiIcon } from './Icons'
import { RouterInlineFeedback } from './RouterFeedbackForm'
import './router.css'

export const RouterAssignmentContext=createContext<{requests:RouterRequest[];sessionIds?:string[];agents:AgentDef[];teams?:TeamDefinition[];resolve:(input:RouterResolution)=>Promise<unknown>;openTask:(id:string)=>void}|undefined>(undefined)
export function RouterAssignmentEvent({event}:{event:UAEvent}):JSX.Element|null {
  const context=useContext(RouterAssignmentContext),call=routerAssignmentCall(event)
  const request=context?.requests.find(row=>row.requestId===call?.requestId)
  if(!context||!request)return <details className="card tool-call"><summary>分配任务 · {event.state==='failed'?'调用失败':'正在读取回执'}</summary><p>{event.state==='failed'?'暂时无法读取分配结果，请稍后再查看。':'正在读取分配结果，请稍候。'}</p></details>
  const view=routerCardView(request,event)
  return <RouterAssignmentCard key={view.key} request={view.request} clarification={view.clarification} agents={context.agents} teams={context.teams} resolve={context.resolve} openTask={context.openTask} event={event}/>
}
function formatAssignmentDuration(ms:number):string {
  const seconds=Math.max(0,Math.floor(ms/1000)),minutes=Math.floor(seconds/60),hours=Math.floor(minutes/60)
  return hours?`${hours} 小时 ${minutes%60} 分 ${seconds%60} 秒`:minutes?`${minutes} 分 ${seconds%60} 秒`:`${seconds} 秒`
}
function RouterAssignmentTime({request,frozen}:{request:RouterRequest;frozen:boolean}):JSX.Element {
  const timing=request.timing,active=!frozen&&(timing?.runningSince!==undefined||!timing&&['routing','committing'].includes(request.state)&&request.roundStartedAt!==undefined)
  const ticking=active||!frozen&&!!timing&&request.state==='queued'&&timing.startedAt===undefined&&timing.stoppedAt===undefined
  const [now,setNow]=useState(()=>Date.now())
  useEffect(()=>{
    if(!ticking)return
    setNow(Date.now())
    const timer=setInterval(()=>setNow(Date.now()),1000)
    return()=>clearInterval(timer)
  },[ticking,timing?.queuedAt,timing?.runningSince,request.roundStartedAt])
  const waiting=timing?formatAssignmentDuration((timing.startedAt??timing.stoppedAt??now)-timing.queuedAt):undefined
  const elapsed=timing?.startedAt!==undefined?timing.elapsedMs+(active&&timing.runningSince!==undefined?Math.max(0,now-timing.runningSince):0)
    :active&&request.roundStartedAt!==undefined?Math.max(0,now-request.roundStartedAt):undefined
  const text=`${waiting===undefined?'等待未记录':'等待 '+waiting} · ${elapsed===undefined?timing?'分配未开始':'分配未记录':(active?'分配中 ':'分配 ')+formatAssignmentDuration(elapsed)}`
  return <span className="router-assignment-time" data-motion-ignore aria-label={'分配用时：'+text} title="等待：本轮入队至开始分配；分配：开始至结果及投递处理完成，等待补充信息期间暂停。">{text}</span>
}
export function RouterAssignmentCard({request,clarification,agents,teams,resolve,openTask,event}:{request:RouterRequest;clarification?:RouterClarificationRound;agents:AgentDef[];teams?:TeamDefinition[];resolve:(input:RouterResolution)=>Promise<unknown>;openTask:(id:string)=>void;event?:UAEvent}):JSX.Element|null {
  const targetAgentUnavailable=request.state==='needs_input'&&request.failure?.code==='target-agent-unavailable'&&!request.targetId
  const unavailableAgentId=request.failure?.agentId||request.execution?.agentId
  const unavailableAgent=agents.find(row=>row.id===unavailableAgentId)
  const unavailableModel=unavailableAgent?.models.find(row=>row.id===request.execution?.model)?.label||request.execution?.model
  const first=agents.find(row=>row.installed&&!row.incompatible&&!row.authenticationRequired&&row.lifecycle?.availability!=='unhealthy'&&(!targetAgentUnavailable||row.id!==unavailableAgentId))
    ||agents.find(row=>row.installed&&!row.incompatible&&!row.authenticationRequired)
  const [choice,setChoice]=useState<RunChoice>(()=>targetAgentUnavailable||!request.execution?{agentId:first?.id||'',model:first?.defaultModel||first?.models[0]?.id}:request.execution)
  const [answer,setAnswer]=useState(''),[error,setError]=useState(''),[saving,setSaving]=useState(false)
  useEffect(()=>setError(''),[request.version,request.state,request.delivery])
  useEffect(()=>{
    if(targetAgentUnavailable&&choice.agentId===unavailableAgentId&&first&&first.id!==unavailableAgentId){
      setChoice({agentId:first.id,model:first.defaultModel||first.models[0]?.id})
    }
  },[targetAgentUnavailable,unavailableAgentId,choice.agentId,first])
  const [supplementing,setSupplementing]=useState(false),submitting=useRef(false)
  const [selectedOption,setSelectedOption]=useState<number|'custom'>()
  const options=request.decision?.clarificationOptions||[],hasOptions=options.length>0||request.decision?.action==='clarify'
  const agent=agents.find(row=>row.id===choice.agentId)
  // 团队只用于本轮新建任务；复用已有任务时沿用目标任务执行方。
  const teamName=request.team?(teams?.find(row=>row.id===request.team!.teamId)?.name||request.team.teamId):undefined
  const conflict=request.state==='needs_input'&&request.decision?.action==='reuse_task'&&request.question?.includes('配置')
  const configure=request.state==='needs_input'&&request.decision?.action!=='clarify'&&!conflict&&!targetAgentUnavailable&&!request.execution&&!request.team&&!request.targetId
  async function submit(action:RouterResolution['action'],withAnswer=false){
    if(submitting.current)return
    submitting.current=true
    setSaving(true);setError('')
    try{
      const execution:SessionConfig=action==='redetect_and_retry'&&request.execution?request.execution:{...choice,workdir:request.execution?.workdir||'',permissionMode:resolveAgentPermission(agent,choice.permissionMode)}
      await resolve({requestId:request.requestId,expectedVersion:request.version,action,...(action==='answer'&&hasOptions&&typeof selectedOption==='number'?{answer:options[selectedOption]?.label}:action==='answer'||withAnswer?{answer}:{}),...(action==='configure'||action==='create_new'||action==='redetect_and_retry'?{execution}:{})})
      setAnswer('');setSupplementing(false)
    }catch(failure){
      const detail=failure instanceof Error?failure.message:typeof failure==='string'?failure:''
      setError(action==='redetect_and_retry'&&detail&&!detail.includes('{')?detail.replace(/^Error:\s*/,''):'操作暂未完成，请重试。')
    }finally{submitting.current=false;setSaving(false)}
  }
  const retryable=canRetryRouterRequest(request),recovering=request.state==='queued'&&!!request.autoRecovery?.nextAt||request.state==='routing'&&!!request.autoRecovery?.attempts
  const stopped=request.state==='failed'||request.state==='cancelled'
  const assigning=!clarification&&(recovering||request.state==='routing'||request.state==='committing')
  const pending=!clarification&&(['needs_input','failed'].includes(request.state)||request.delivery==='unknown')
  const footerText=clarification?'澄清已结束，后续分配进展请查看下方的新卡片。':recovering?'系统正在继续处理，无需操作':retryable?'原输入与附件已保留，无需重新创建任务':request.state==='needs_input'?'尚未发送输入':assigning||['accepted','running'].includes(request.delivery)?undefined:deliveryLabels[request.delivery]
  const toolRecovery=assigning&&!recovering&&(!!request.error||event?.state==='failed')
  const errorText=error||(!clarification&&targetAgentUnavailable?request.error:undefined)||(!clarification&&!assigning&&request.state==='failed'
    ?retryable?'任务分配暂未完成，请重试。':'任务分配暂未完成。':toolRecovery?'正在重新确认分配信息，请稍候。':undefined)
  if(request.state==='queued'&&!recovering)return null
  return <article className="card router-assignment" data-router-request={request.requestId} data-router-clarification={clarification?.id} data-motion-key={`router:${request.requestId}:${clarification?.id||'current'}`}>
    <header><UiIcon name="router" size={15}/><strong>分配任务</strong><div className="router-assignment-header-actions">
      {request.targetId&&<button type="button" className="set-mini-btn" onClick={()=>openTask(request.targetId!)}>打开目标任务<UiIcon name="external-link" size={13}/></button>}
    </div><span className={`router-assignment-status ${pending?'pending':request.state==='cancelled'?'cancelled':recovering||['routing','queued','committing'].includes(request.state)?'working':''}`}>{clarification?'澄清结束':routerOutcomeLabel(request)}</span><RouterAssignmentTime request={request} frozen={!!clarification}/></header>
    <div className="router-assignment-body">
      <div className="router-assignment-method"><UiIcon name="router" size={13}/><span>分配方式</span><strong>{clarification?'澄清结束':request.decision?actionLabels[request.decision.action]:stopped?'未完成分配':'正在判断'}</strong></div>
      {!assigning&&<section className="router-assignment-task" aria-label="本次任务"><h3 className="router-assignment-label"><UiIcon name="file" size={13}/>本次任务</h3><div>
        <p className="router-assignment-task-title">{request.targetTitle||(stopped?'未确定':'正在确定')}</p>
        <div className="router-assignment-ownership">
          {request.projectName&&<span><UiIcon name="folder" size={13}/>{request.projectName}</span>}
          {request.projectName&&request.requirementName&&<span className="router-assignment-ownership-divider">/</span>}
          {request.requirementName&&<span className="router-assignment-requirement"><UiIcon name="file" size={13}/>{request.requirementName}</span>}
          {!request.projectName&&!request.requirementName&&<span>{stopped?'未确定':'正在确定'}</span>}
        </div>
        {teamName&&request.decision?.action!=='reuse_task'&&<div className="router-assignment-ownership router-assignment-executor">
          <span>执行方</span><span><UiIcon name="users" size={13}/>{teamName}</span><span className="router-assignment-team-tag">agent团队</span>
        </div>}
        {teamName&&request.decision?.action==='reuse_task'&&<p className="router-assignment-team-note">agent 团队仅用于新建任务；本次已复用现有任务，沿用该任务执行方。</p>}
      </div></section>}
      <section className="router-assignment-user-input" aria-label="本次输入"><h3 className="router-assignment-label"><UiIcon name="message-square" size={13}/>本次输入</h3><p className="router-assignment-input">{request.prompt}</p></section>
      {!assigning&&<section className="router-assignment-explanation" aria-label="分配原因"><h3 className="router-assignment-label"><UiIcon name="lightbulb" size={13}/>分配原因</h3><p className="router-assignment-reason">{request.decision?.reason||(request.state==='cancelled'?'本次分配已取消':request.state==='failed'?'本次分配未完成':'正在读取候选')}</p></section>}
    {!!request.supplements?.length&&<div className="router-supplements"><strong>已补充信息</strong>{request.supplements.map((row,index)=><p key={index}>{row.text}{row.attachments?.map(item=><span key={item.path}> · {item.name}</span>)}</p>)}</div>}
    {recovering&&<p className="router-recovery" role="status">正在自动恢复分配，请稍候。<small>第 {request.autoRecovery?.attempts} 次自动恢复 · 原输入与附件已保留，无需操作。</small></p>}
    {request.delivery==='unknown'&&<p className="router-recovery pending" role="status">{request.autoRecovery?.nextAt?'正在核对原任务的接收记录，无需操作。':'原目标已保留，暂时无法确认是否已接收；不会重复发送。'}</p>}
    {!targetAgentUnavailable&&request.question&&<p className="router-question">{request.question}</p>}
    {hasOptions&&<div className="question-options router-clarification-options" role="radiogroup" aria-label="澄清候选">{options.map((option,index)=>clarification?<div className="router-clarification-option" key={index}>{option.label}{option.description&&<small>{option.description}</small>}</div>:<label className={`question-opt ${selectedOption===index?'checked':''}`} key={index}><input type="radio" name={`router-${request.requestId}`} value={index} checked={selectedOption===index} disabled={saving} onChange={()=>setSelectedOption(index)}/><span>{option.label}{option.description&&<small>{option.description}</small>}</span></label>)}{!clarification&&<label className={`question-opt ${selectedOption==='custom'?'checked':''}`}><input type="radio" name={`router-${request.requestId}`} checked={selectedOption==='custom'} disabled={saving} onChange={()=>setSelectedOption('custom')}/><span>其他</span></label>}</div>}
    {clarification&&<div className="router-clarification-answer"><strong>你的回答</strong><p>{clarification.answer}{clarification.attachments?.map(item=><span key={item.path}> · {item.name}</span>)}</p></div>}
    {!clarification&&configure&&<div className="router-execution"><RunConfigPicker agents={agents} value={choice} onChange={setChoice}/><SetSelect ariaLabel="任务执行权限" value={resolveAgentPermission(agent,choice.permissionMode)||''} onChange={permissionMode=>setChoice({...choice,permissionMode:permissionMode as SessionConfig['permissionMode']})}>{agent?.capabilities.permissionModes.map(row=><option key={row.id} value={row.id}>{row.label}</option>)}</SetSelect></div>}
    {!clarification&&request.state==='needs_input'&&!targetAgentUnavailable&&<div className="router-decision-actions">
      {conflict?<><button className="set-mini-btn primary" disabled={saving} onClick={()=>void submit('continue_original')}>按原任务配置继续</button><button className="set-mini-btn" disabled={saving} onClick={()=>void submit('create_new')}>按本次配置新建</button></>:configure?<button className="set-mini-btn primary" disabled={saving||!choice.agentId||!choice.model} onClick={()=>void submit('configure')}>确认并创建</button>:<>{(!hasOptions||selectedOption==='custom')&&<input aria-label="补充路由信息" value={answer} onChange={event=>setAnswer(event.target.value)} placeholder="补充目标或所属项目…" maxLength={4000}/>}<button className="set-mini-btn primary" disabled={saving||(hasOptions&&selectedOption!=='custom'?selectedOption===undefined||!options[selectedOption]:!answer.trim())} onClick={()=>void submit('answer')}>继续分配</button></>}
    </div>}
    {retryable&&supplementing&&<form className="router-decision-actions" onSubmit={event=>{event.preventDefault();if(answer.trim())void submit('retry',true)}}><input autoFocus aria-label="补充路由信息" value={answer} onChange={event=>setAnswer(event.target.value)} placeholder="补充目标、范围或其它信息…" maxLength={4000}/><button className="set-mini-btn primary" type="submit" disabled={saving||!answer.trim()}>提交并重试</button></form>}
    {errorText&&<p role={toolRecovery&&!error?'status':'alert'} className={`router-error${targetAgentUnavailable?' router-target-agent-error':''}`}>{targetAgentUnavailable&&unavailableAgent?<><strong>目标 Agent（{unavailableAgent.name}）当前不可用：</strong>{errorText}</>:errorText}</p>}
    {!clarification&&targetAgentUnavailable&&<div className="router-agent-recovery" aria-label="目标 Agent 不可用处理方式">
      <div className="router-agent-recovery-option">
        <div className="router-agent-recovery-meta">
          <span className="router-agent-recovery-title">继续使用原目标 Agent（{unavailableAgent?.name||unavailableAgentId||'原 Agent'}{unavailableModel?` · ${unavailableModel}`:''}）</span>
          <span className="router-agent-recovery-desc">重新检测 {unavailableAgent?.name||unavailableAgentId||'原 Agent'}，检测通过后立即按当前归属创建任务并投递</span>
        </div>
        <div className="router-agent-recovery-controls">
          <button type="button" className="set-mini-btn primary" disabled={saving||!unavailableAgentId} onClick={()=>void submit('redetect_and_retry')}>重新检测并重试投递</button>
        </div>
      </div>
      <div className="router-agent-recovery-option">
        <div className="router-agent-recovery-meta">
          <span className="router-agent-recovery-title">改用其他可用 Agent 创建任务</span>
          <span className="router-agent-recovery-desc">保留已确定的空间与需求归属，切换为其他可用 Agent、模型与权限后直接创建</span>
        </div>
        <div className="router-agent-recovery-controls">
          <RunConfigPicker agents={agents} value={choice} onChange={setChoice}/>
          <SetSelect ariaLabel="任务执行权限" value={resolveAgentPermission(agent,choice.permissionMode)||''} onChange={permissionMode=>setChoice({...choice,permissionMode:permissionMode as SessionConfig['permissionMode']})}>{agent?.capabilities.permissionModes.map(row=><option key={row.id} value={row.id}>{row.label}</option>)}</SetSelect>
          <button type="button" className="set-mini-btn primary" disabled={saving||!choice.agentId||!choice.model} onClick={()=>void submit('configure')}>使用所选配置创建</button>
        </div>
      </div>
      <div className="router-agent-recovery-footer">
        <button type="button" className="set-mini-btn" disabled={saving} onClick={()=>void submit('cancel')}>取消</button>
      </div>
    </div>}
    </div>{(footerText||request.state==='queued'||retryable||request.delivery==='unknown')&&<footer><span>{footerText}</span><div className="router-assignment-actions">
      {request.state==='queued'&&<button className="set-mini-btn" disabled={saving} onClick={()=>void submit('cancel')}>取消分配</button>}
      {retryable&&<><button className="set-mini-btn" disabled={saving} onClick={()=>setSupplementing(true)}>补充信息后重试</button><button className="set-mini-btn primary" disabled={saving} onClick={()=>void submit('retry')}>{saving?'提交中…':'重试'}</button></>}
      {request.delivery==='unknown'&&<button className="set-mini-btn primary" disabled={saving||!!request.autoRecovery?.nextAt} onClick={()=>void submit('verify')}>{saving?'正在核对…':'再次核对'}</button>}
    </div></footer>}
    {!clarification&&!['queued','routing','committing'].includes(request.state)&&<RouterInlineFeedback key={request.roundId||'current'} request={request}/>}
  </article>
}
