import assert from 'node:assert/strict'
import DOMPurify from 'dompurify'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ACPHistoryProjection, acpContentText, projectACPSessionUsage, projectACPTool, projectAntigravityUsage, projectGrokUsage } from '../src/main/acp/acpEventProjection.ts'
import { EventStream } from '../src/renderer/components/EventStream.tsx'

Object.assign(DOMPurify, { sanitize: (html: string) => html })

assert.equal(projectGrokUsage({ inputTokens:100, outputTokens:20, cachedReadTokens:30 }).cachedInputTokens,30)
assert.equal(projectGrokUsage({}).inputTokens,undefined)

// Antigravity protobuf JSON omits zero-valued fields. Cache read/write may be
// explicitly null; a valid cache read plus output proves omitted input was 0.
assert.deepEqual(projectAntigravityUsage({ input_tokens: 10, cache_read_tokens: null, cache_write_tokens: null, output_tokens: 5 }), {
  inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheCreationInputTokens: 0, totalTokens: 15, reasoningTokens: undefined
})
assert.deepEqual(projectAntigravityUsage({ cache_read_tokens: 20, output_tokens: 5 }), {
  inputTokens: 20, outputTokens: 5, cachedInputTokens: 20, cacheCreationInputTokens: 0, totalTokens: 25, reasoningTokens: undefined
})
assert.deepEqual(projectAntigravityUsage({ cachedReadTokens: 20, outputTokens: 5 }), {
  inputTokens: 20, outputTokens: 5, cachedInputTokens: 20, cacheCreationInputTokens: 0, totalTokens: 25, reasoningTokens: undefined
})
assert.equal(projectAntigravityUsage({}).usageIsIncomplete, true)
assert.equal(projectAntigravityUsage({ outputTokens: 5 }).usageIsIncomplete, true)
assert.equal(projectAntigravityUsage({ cache_read_tokens: null, output_tokens: 5 }).usageIsIncomplete, true)
assert.equal(projectAntigravityUsage({ input_tokens: -1, cache_read_tokens: 20, output_tokens: 5 }).usageIsIncomplete, true)
assert.equal(projectAntigravityUsage({ input_tokens: 1, cache_read_tokens: Infinity, output_tokens: 1 }).usageIsIncomplete, true)
assert.equal(projectAntigravityUsage({ input_tokens: 1, cache_read_tokens: 2, cache_write_tokens: -1, output_tokens: 1 }).usageIsIncomplete, true)

// Native prompt totals include all tool-loop rounds, not the live context.
assert.deepEqual(projectGrokUsage({ input_tokens: 10, cache_read_input_tokens: 30, cache_creation_input_tokens: 5, output_tokens: 7, reasoning_tokens: 3, total_tokens: 52 }), {
  inputTokens: 45, cachedInputTokens: 30, outputTokens: 7, cacheCreationInputTokens:5, reasoningTokens:3, totalTokens:52
})
assert.deepEqual(projectGrokUsage({ inputTokens: 45, cacheReadInputTokens: 30, cacheWriteInputTokens: 5, outputTokens: 7, totalTokens: 52 }), {
  inputTokens: 45, cachedInputTokens: 30, outputTokens: 7, cacheCreationInputTokens:5, totalTokens:52
})
assert.equal(projectGrokUsage({ inputTokens:0,outputTokens:0,cachedReadTokens:0,usageIsIncomplete:true }).usageIsIncomplete,true)
for(const value of [-1,NaN,Infinity,'12',Number.MAX_SAFE_INTEGER+1]) assert.equal(projectGrokUsage({inputTokens:value}).inputTokens,undefined)
assert.deepEqual(projectGrokUsage({inputTokens:10,outputTokens:2,cachedReadTokens:3,modelCalls:2,modelUsage:{other:{inputTokens:5,outputTokens:1,cachedReadTokens:1}}}).modelUsage,
  {other:{inputTokens:5,outputTokens:1,cachedInputTokens:1}})
const replay = new ACPHistoryProjection('deepseek')
replay.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Question' } })
replay.push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'First ' } })
replay.push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thought' } })
replay.push({ sessionUpdate: 'tool_call', toolCallId: 'shell1', title: 'Bash', kind: 'execute', status: 'in_progress', rawInput: { command: 'pwd' } })
replay.push({ sessionUpdate: 'tool_call_update', toolCallId: 'shell1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '/workspace' } }] })
replay.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer' } })
replay.push({ sessionUpdate: 'usage_update', used: 123, size: 4096 })
assert.deepEqual(replay.events.map(e => e.type), ['user_message', 'reasoning', 'command_exec', 'agent_message', 'system_notice'])
assert.equal(replay.events[1].payload.text, 'First thought')
assert.equal(replay.events[2].state, 'success')
assert.equal(replay.events[2].payload.command, 'pwd')
assert.equal(replay.events[2].payload.output, '/workspace')
assert.equal(replay.events[4].payload.usage.contextTokens, 123)
assert.equal(new Set(replay.events.map(e => e.payload.id)).size, replay.events.length)
const unknown = new ACPHistoryProjection('grok')
unknown.push({sessionUpdate:'agent_message_chunk',messageId:'private-a',content:{type:'text',text:'one'}})
unknown.push({sessionUpdate:'agent_message_chunk',_meta:{messageId:'private-b'},content:{type:'text',text:'two'}})
assert.equal(unknown.events.length,1)
assert.equal(unknown.events[0].payload.text,'onetwo')
const messages = new ACPHistoryProjection('antigravity')
messages.push({sessionUpdate:'agent_message_chunk',messageId:'a',content:{type:'text',text:'first'}})
messages.push({sessionUpdate:'agent_message_chunk',messageId:'b',content:{type:'resource',resource:{uri:'file:///result',text:'second'}}})
messages.push({sessionUpdate:'agent_message_chunk',messageId:'b',content:{type:'text',text:' end'}})
assert.deepEqual(messages.events.map(event => event.payload.text), ['first', 'second end'])
for (const kind of ['user_message_chunk','agent_thought_chunk']) {
  const chunks = new ACPHistoryProjection('antigravity')
  chunks.push({sessionUpdate:kind,messageId:'a',content:{type:'text',text:'A'}})
  chunks.push({sessionUpdate:kind,messageId:'b',content:{type:'text',text:'B'}})
  chunks.push({sessionUpdate:kind,messageId:'a',content:{type:'text',text:'_END'}})
  assert.deepEqual(chunks.events.map(event => event.payload.text),['A_END','B'])
}
const noIds = new ACPHistoryProjection('antigravity')
noIds.push({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'a'}})
noIds.push({sessionUpdate:'usage_update',used:1,size:20})
noIds.push({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'b'}})
assert.equal(noIds.events[0].payload.text,'ab','a session snapshot does not split text without message ids')
for (const content of [
  {type:'image',data:'encoded-bytes',mimeType:'image/png'},
  {type:'audio',data:'encoded-bytes',mimeType:'audio/wav'},
  {type:'resource',resource:{uri:'file:///blob',blob:'encoded-bytes'}},
  {type:'resource_link',name:'Result',uri:'file:///result'},
  {type:'terminal',terminalId:'opaque'}
]) {
  assert.ok(acpContentText(content).trim(),'every unsupported displayable block gets an explicit fallback')
  assert.equal(acpContentText(content).includes('encoded-bytes'),false)
}
assert.deepEqual(projectACPSessionUsage({used:0,size:20,cost:{amount:0,currency:'credits'}}),{usage:{contextTokens:0,contextWindow:20},sessionCost:{amount:0,currency:'credits'}})
for (const invalid of [-1,NaN,Infinity,'2',null,undefined]) {
  assert.equal(projectACPSessionUsage({used:invalid,size:invalid,cost:{amount:invalid,currency:'USD'}}).usage,undefined)
  assert.equal(projectACPSessionUsage({cost:{amount:invalid,currency:'USD'}}).sessionCost,undefined)
}
const tool = new ACPHistoryProjection('antigravity')
tool.push({sessionUpdate:'tool_call',toolCallId:'tool',kind:'execute',rawInput:{CommandLine:'printf A'},status:'in_progress',locations:[{path:'/a'}]})
tool.push({sessionUpdate:'tool_call_update',toolCallId:'tool',content:[{type:'terminal',terminalId:'term'}]})
tool.push({sessionUpdate:'tool_call_update',toolCallId:'tool',status:'failed'})
assert.equal(tool.events.length,1)
assert.equal(tool.events[0].state,'failed')
assert.equal(tool.events[0].payload.command,'printf A')
assert.deepEqual(tool.events[0].payload.raw.locations,[{path:'/a'}])
assert.match(tool.events[0].payload.output,/term/)
assert.equal(projectACPTool({toolCallId:'future',kind:'future_kind',status:'completed',rawInput:{proof:true}},'antigravity')?.payload.raw.kind,'future_kind')
const completion = { sessionUpdate: 'turn_completed', prompt_id: 'turn', stop_reason: 'end_turn' }
replay.push(completion)
assert.ok(!replay.events.some(event => event.type === 'turn_completed'), 'Grok completion extensions do not change DeepSeek replay')
unknown.push({ ...completion, prompt_id: '' })
assert.equal(unknown.events.length, 1, 'a completion without a prompt id is ignored')
unknown.push(completion, 12_000)
unknown.push(completion, 12_000)
assert.equal(unknown.events.length, 2, 'duplicate completion notifications remain one boundary')
assert.equal(unknown.events[1].type, 'turn_completed')
assert.equal(unknown.events[1].ts, 12_000)
const usageReplay=new ACPHistoryProjection('grok')
const used={...completion,usage:{inputTokens:100,outputTokens:20,cachedReadTokens:30}}
usageReplay.push(used);usageReplay.push(used)
assert.equal(usageReplay.events.filter(event=>event.payload.kind==='usage').length,1)
assert.equal(usageReplay.events[0].payload.usage.cachedInputTokens,30)
usageReplay.push({...completion,prompt_id:'incomplete',usage:{usageIsIncomplete:true}})
assert.equal(usageReplay.events.filter(event=>event.payload.kind==='usage').length,1)
assert.ok(usageReplay.events.some(event=>event.payload.nativeUsage?.usageIsIncomplete))
usageReplay.push({sessionUpdate:'image_dropped',notes:['Unsupported image']})
assert.ok(usageReplay.events.some(event=>event.payload.text?.includes('Unsupported image')))
for (const timestamp of [NaN, Infinity, -1, 0]) {
  const invalid = new ACPHistoryProjection('grok')
  invalid.push(completion, timestamp)
  assert.ok(Number.isFinite(invalid.events[0].ts) && invalid.events[0].ts > 0, 'invalid historical timestamps fall back to a valid local timestamp')
}

for (const provider of ['antigravity', 'mcode'] as const) {
  const proj = new ACPHistoryProjection(provider)
  proj.push({ sessionUpdate: 'usage_update', used: 10, size: 4096 }, 1_000)
  proj.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'First question' } }, 2_000)
  proj.push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking 1' } }, 3_000)
  proj.push({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', kind: 'read', status: 'completed' }, 4_000)
  proj.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply 1' } }, 5_000)
  proj.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Second question' } }, 6_000)
  proj.push({ sessionUpdate: 'tool_call', toolCallId: 't2', title: 'Bash', kind: 'execute', status: 'completed', rawInput: { command: 'pwd' } }, 7_000)
  proj.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply 2' } }, 8_000)
  assert.equal(proj.events.some(event => event.type === 'turn_completed'), false)
  proj.finish()
  const finished = proj.events.filter(event => event.type === 'turn_completed')
  assert.equal(finished.length, 2, `${provider}: finish() closes each completed historical turn`)
  assert.ok(finished.every(event => event.state === 'success'))
  assert.deepEqual(proj.events.map(event => event.seq), proj.events.map((_, index) => index))
  const snapshotBeforeSecondFinish = structuredClone(proj.events)
  proj.finish()
  assert.deepEqual(proj.events, snapshotBeforeSecondFinish, `${provider}: finish() is idempotent`)
  const markup = renderToStaticMarkup(createElement(EventStream, { sessionId: provider, status: 'idle', events: proj.events }))
  assert.equal((markup.match(/processed-fold closed/g) || []).length, 2, `${provider}: completed replayed turns collapse into ProcessedFold`)

  const activeTool = new ACPHistoryProjection(provider)
  activeTool.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Still running' } }, 1_000)
  activeTool.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } }, 2_000)
  activeTool.push({ sessionUpdate: 'tool_call', toolCallId: 'open', title: 'Bash', kind: 'execute', status: 'in_progress', rawInput: { command: 'sleep 10' } }, 3_000)
  activeTool.finish()
  assert.equal(activeTool.events.some(event => event.type === 'turn_completed'), false, `${provider}: unfinished tool at EOF prevents turn_completed`)

  const trailingTool = new ACPHistoryProjection(provider)
  trailingTool.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Narration then tool' } }, 1_000)
  trailingTool.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Step 1' } }, 2_000)
  trailingTool.push({ sessionUpdate: 'tool_call', toolCallId: 'tail', title: 'Read', kind: 'read', status: 'completed' }, 3_000)
  trailingTool.finish()
  assert.equal(trailingTool.events.some(event => event.type === 'turn_completed'), false, `${provider}: narration followed by tool without final reply must stay open`)
}

const grokUnfinished = new ACPHistoryProjection('grok')
grokUnfinished.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Question' } }, 1_000)
grokUnfinished.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply' } }, 2_000)
grokUnfinished.finish()
assert.equal(grokUnfinished.events.some(event => event.type === 'turn_completed'), false, 'Grok relies on native _x.ai completion notifications and finish() must not fabricate one')

console.log('acp-event-projection: history retains tool results and usage distinguishes cache from live context')
