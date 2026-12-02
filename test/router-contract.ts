import assert from 'node:assert/strict'
import { DEFAULT_ROUTER_CONFIG,ROUTER_SYSTEM_PROMPT,parseRouterDecision,resolveRouterConfig,routerAssignmentCall,routerConfig,routerModels,routerRequestInSession } from '../src/shared/router'
import { ROUTER_TOOLS } from '../src/main/router/mcp'
import { codexModelKey } from '../src/shared/codexModelIdentity'
import type {AgentDef} from '../src/shared/types'
import {isTaskTitleEligible} from '../src/shared/taskTitle'

const agent={id:'deepseek',adapter:'deepseek',installed:true,models:[{id:DEFAULT_ROUTER_CONFIG.model,label:'Flash',efforts:['max']}],capabilities:{protocol:'web',startupSystemPrompt:true}} as AgentDef
assert.equal(DEFAULT_ROUTER_CONFIG.enabled,false)
const initial = '来源：docs/spec.md；本任务相关约束。'.repeat(100)
assert.equal(parseRouterDecision({ action: 'create_task_in_space', reason: '归属明确', projectId: 'space', initialRequirementContext: initial }).initialRequirementContext, initial, 'initial context uses a token budget instead of the existing 2000-character field limit')
assert.throws(() => parseRouterDecision({ action: 'clarify', reason: '缺信息', clarification: '问题', clarificationOptions: [], initialRequirementContext: initial }), /invalid_router_initial_context/)
assert.match(ROUTER_SYSTEM_PROMPT, /如果是新建任务，可用 initialRequirementContext 传递需求中与任务相关的前置信息/, 'system prompt limits the supplement to newly created tasks')
assert.doesNotMatch(ROUTER_SYSTEM_PROMPT, /传递已读的目标、约束、决定和真实资料入口/, 'broad read-anything supplement wording is retired')
const assignTool = ROUTER_TOOLS.find(tool => tool.name === 'router_assign_task') as unknown as { inputSchema: { properties: Record<string, { description?: string }> } }
assert.match(assignTool.inputSchema.properties.initialRequirementContext.description || '', /仅新建任务时使用/, 'tool field states the same first-round scope')
assert.match(assignTool.inputSchema.properties.initialRequirementContext.description || '', /不能深入分析或探索任务本身/, 'tool field keeps task exploration with the executor')
assert.equal(resolveRouterConfig(DEFAULT_ROUTER_CONFIG,[agent]).available,true)
const ferrySource = { kind: 'third-party', sourceId: 'ferry' } as const
const traeSource = { kind: 'third-party', sourceId: 'trae' } as const
const ferryId = codexModelKey('ferry-vision', ferrySource)
const routeAgent = { ...agent, id: 'codex', adapter: 'codex', models: [
  { id: 'vision', label: 'Native', imageInput: true, efforts: ['high'] },
  { id: 'vision', label: 'Trae', modelSource: traeSource, imageInput: true, efforts: ['xhigh'] },
  { id: ferryId, label: 'Ferry', modelSource: ferrySource, imageInput: true, efforts: ['high'] },
  { id: 'text-only', label: 'Text', modelSource: traeSource, imageInput: false, efforts: [] }
] } as AgentDef
const route = { ...DEFAULT_ROUTER_CONFIG, agentId: 'codex', model: 'vision', effort: 'xhigh' as const, modelSource: traeSource }
assert.deepEqual(routerConfig(route).modelSource, traeSource)
assert.deepEqual(routerModels(routeAgent).map(model => model.label), ['Native', 'Trae', 'Ferry'])
assert.equal(resolveRouterConfig(route, [routeAgent]).available, true)
assert.equal(resolveRouterConfig({ ...route, modelSource: undefined }, [routeAgent]).available, false, 'legacy native ID must retain its own effort choices')
assert.equal(resolveRouterConfig({ ...route, model: 'ferry-vision', modelSource: undefined, effort: 'high' }, [routeAgent]).available, true)
assert.equal(resolveRouterConfig({ ...route, model: ferryId, modelSource: traeSource, effort: 'high' }, [routeAgent]).available, false, 'a stale source must not silently change providers')
assert.equal(resolveRouterConfig({ ...route, model: 'text-only', effort: undefined }, [routeAgent]).available, false)
assert.equal(resolveRouterConfig({...DEFAULT_ROUTER_CONFIG,model:'removed'},[agent]).available,false)
assert.equal(resolveRouterConfig(DEFAULT_ROUTER_CONFIG,[{...agent,authenticationRequired:true}]).available,false)
assert.equal(resolveRouterConfig(DEFAULT_ROUTER_CONFIG,[{...agent,adapter:'generic',capabilities:{...agent.capabilities,startupSystemPrompt:false}}]).available,false)
for (const adapter of ['codex','claude','qoder','traex'] as const) {
  const vision = { ...agent, id: adapter, adapter, capabilities: { ...agent.capabilities, streaming: true }, models: [{ id: 'text', label: 'Text', efforts: [], imageInput: false }, { id: 'vision', label: 'Vision', efforts: ['high'], imageInput: true }] } as AgentDef
  assert.equal(resolveRouterConfig({ ...DEFAULT_ROUTER_CONFIG, agentId: adapter, model: 'vision', effort: 'high' }, [vision]).available, true)
  assert.equal(resolveRouterConfig({ ...DEFAULT_ROUTER_CONFIG, agentId: adapter, model: 'text', effort: undefined }, [vision]).available, false)
  assert.equal(resolveRouterConfig({ ...DEFAULT_ROUTER_CONFIG, agentId: adapter, model: 'vision', effort: undefined }, [{ ...vision, capabilities: { ...vision.capabilities, imageAttachments: false } }]).available, false)
  assert.equal(resolveRouterConfig({ ...DEFAULT_ROUTER_CONFIG, agentId: adapter, model: 'vision', effort: 'max' }, [vision]).available, false)
}
assert.equal(parseRouterDecision({action:'reuse_task',taskId:'s1',reason:'相同目标'}).taskId,'s1')
assert.throws(()=>parseRouterDecision({action:'reuse_task',reason:'缺少目标'}),/target_required/)
assert.throws(()=>parseRouterDecision({action:'reuse_task',taskId:'s1',reason:'相同目标',prompt:'模型改写原输入'}),/invalid_router_fields/)
assert.throws(()=>parseRouterDecision({action:'clarify',reason:'同名歧义'}),/target_required/)
const clarify={action:'clarify',reason:'同名歧义',clarification:'请选择目标'}
assert.throws(()=>parseRouterDecision({...clarify,clarificationOptions:[]}),/invalid_clarification_options/,'new clarifications must offer an answer choice')
const quickOptions=[{label:'把「开发者选项」移到 superAgent 配置页'},{label:'把黄框里的「按项目和需求组织侧栏」移到 superAgent 配置页',description:'仅移动黄框里的设置'}]
assert.deepEqual(parseRouterDecision({...clarify,clarificationOptions:quickOptions}).clarificationOptions,quickOptions,'quick replies do not require routing objects')
assert.equal(parseRouterDecision({...clarify,clarificationOptions:[{objectId:'space',label:'当前空间',description:'空间直属任务'}]}).clarificationOptions?.[0].objectId,'space')
for(const clarificationOptions of [null,{},[{objectId:'',label:'空目标'}],[{label:'  '}],[{label:'x'.repeat(121)}],[{label:'选项',description:'x'.repeat(301)}],[{objectId:'space',label:''}],[{objectId:'space',label:'目标',extra:true}],[{objectId:'space',label:'目标'},{objectId:'space',label:'重复'}],[{label:'重复'},{label:'重复'}],Array.from({length:7},(_,i)=>({label:'选项'+i}))])assert.throws(()=>parseRouterDecision({...clarify,clarificationOptions}),/invalid_clarification_options/)
assert.throws(()=>parseRouterDecision({action:'create_task_in_space',reason:'已确定',projectId:'space',clarificationOptions:[]}),/invalid_clarification_options/)
assert.equal(isTaskTitleEligible({config:{agentId:'deepseek',workdir:'/',managedPurpose:'router'}}),false)
const call=routerAssignmentCall({sessionId:'s1',seq:1,ts:1,type:'tool_call',payload:{name:'mcp__uniagent-router__router_assign_task',input:{requestId:'r1',version:2}}})
assert.deepEqual(call,{requestId:'r1',version:2})
const legacy={requestId:'r1'}
const input={sessionId:'s1',seq:0,ts:1,type:'user_message' as const,payload:{text:'继续',routedInputId:'r1'}}
const assignment={sessionId:'s1',seq:1,ts:2,type:'tool_call' as const,payload:{name:'mcp__uniagent-router__router_assign_task',input:JSON.stringify({requestId:'r1',version:2})}}
assert.equal(routerRequestInSession(legacy,'s1',[input]),true,'legacy input identity associates the saved receipt with its Session')
assert.equal(routerRequestInSession(legacy,'s1',[assignment]),true,'native assignment calls associate legacy receipts even without input decorations')
assert.equal(routerRequestInSession(legacy,'s2',[input,assignment]),false,'request evidence cannot move a receipt into another Session')
assert.equal(routerRequestInSession({...legacy,routerSessionId:'s2'},'s1',[input,assignment]),false,'saved ownership takes precedence over an unrelated tool call')
assert.equal(routerRequestInSession(legacy,'s1',[{...input,payload:{text:'继续'}}]),false,'identical text and timestamps do not establish request ownership')
assert.equal(routerRequestInSession(legacy,undefined,[input]),false)
console.log('Router contract: default off, availability, strict decisions and managed session exclusion passed')
