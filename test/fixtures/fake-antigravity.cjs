#!/usr/bin/env node
const { createInterface } = require('node:readline')
const { appendFileSync, mkdirSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { createServer } = require('node:http')
const scenario = JSON.parse(process.env.FAKE_AGY_SCENARIO || '{}')
const args = process.argv.slice(2)
const log = frame => process.env.FAKE_AGY_LOG && appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(frame) + '\n')
log({ args, pid: process.pid })
if (args[0] === '--version') { console.log('1.5.10'); process.exit(0) }
if (args[0] !== 'acp' || !args.includes('--process-per-session')) process.exit(2)
const gemini = args[args.indexOf('--gemini-dir') + 1]
const appDataDir = args.includes('--app-data-dir') ? args[args.indexOf('--app-data-dir') + 1] : undefined
if (args.includes('--gemini-dir')) {
  try { log({ copiedSettings: JSON.parse(readFileSync(join(gemini, 'data/settings.json'), 'utf8')).provider }) } catch {}
  if (appDataDir && !args.includes('--log-file') && (scenario.workerLog || scenario.frontLog)) {
    const logDir = join(gemini, appDataDir, 'log')
    mkdirSync(logDir, { recursive: true })
    if (scenario.workerLog) appendFileSync(join(logDir, 'acp-worker-fixture.log'), scenario.workerLog)
    if (scenario.frontLog) appendFileSync(join(logDir, 'acp-front-fixture.log'), scenario.frontLog)
  }
}
let model = 'gemini', thinking = 'low', mode = 'default', active, waiting, backgroundTimer
const sessionId = scenario.sessionId || 'agy-fixture-session'
const transcriptRoot = process.env.FAKE_AGY_TRANSCRIPT_ROOT
const transcriptRows = Array.isArray(scenario.transcriptRows) ? [...scenario.transcriptRows] : []
let transcriptStep = Number.isSafeInteger(scenario.transcriptStartStep) ? scenario.transcriptStartStep : 0
const writeNextTranscript = () => {
  if (!transcriptRoot || !transcriptRows.length) return
  const row = transcriptRows.shift()
  const logs = join(transcriptRoot, 'brain', sessionId, '.system_generated', 'logs')
  mkdirSync(logs, { recursive: true })
  appendFileSync(join(logs, 'transcript.jsonl'), JSON.stringify({
    type: 'PLANNER_RESPONSE',
    step_index: transcriptStep++,
    created_at: new Date().toISOString(),
    model: scenario.transcriptModel || 'gemini',
    ...row
  }) + '\n')
}
let nativeIdle = true, nativeMode = '', nativeWaiters = [], nativeTimeoutSent = false
let quotaStep, sendBackgroundQuota
let nativeFailures = scenario.nativeFailures || 0
const idleResponse = scenario.explicitIdle ? '{"timedOut":false}' : '{}'
const settleNative = () => {
  nativeIdle = true
  for (const res of nativeWaiters.splice(0)) if (!res.destroyed) res.end(idleResponse)
}
const nativeReady = scenario.nativeIdle ? new Promise(resolve => {
  createServer((req, res) => {
    let body = ''
    req.on('data', data => { body += data })
    req.on('end', () => {
      const input = JSON.parse(body)
      res.setHeader('content-type', 'application/json')
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetConversationMetadata' && input.conversationId === sessionId) {
        log({ nativeMetadataRequest: input })
        res.end(JSON.stringify({ numSteps: 347 }))
        return
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/GetCascadeTrajectorySteps' && input.cascadeId === sessionId) {
        log({ nativeStepsRequest: input })
        res.end(JSON.stringify(input.stepOffset === 346 && quotaStep ? { steps: [quotaStep] } : {}))
        return
      }
      log({ nativeIdleRequest: input, path: req.url, protocol:req.headers['connect-protocol-version'], contentType:req.headers['content-type'] })
      if (req.url !== '/exa.language_server_pb.LanguageServerService/WaitForConversationFullyIdle' || input.conversationId !== sessionId) {
        res.writeHead(404); res.end('{}'); return
      }
      if (input.inactivityTimeoutSeconds === 30 && nativeFailures > 0) {
        nativeFailures--; res.writeHead(503); res.end('{}'); return
      }
      if (nativeMode === 'invalid') { res.end('{"timedOut":"false"}'); return }
      if (nativeMode === 'http-error') { res.writeHead(503); res.end('{}'); return }
      if (nativeMode === 'oversized') { res.end(JSON.stringify({ detail:'x'.repeat(20000) })); return }
      if (nativeMode === 'redirect') { res.writeHead(302,{location:process.env.FAKE_AGY_REDIRECT || 'http://127.0.0.1:1/'}); res.end('{}'); return }
      if (nativeMode === 'unknown-field') { res.end('{"idle":true}'); return }
      if (nativeMode === 'empty') { res.end(); return }
      if (nativeMode === 'timeout' && !nativeTimeoutSent) { nativeTimeoutSent = true; res.end('{"timedOut":true}'); return }
      if (nativeMode === 'quota-timeout') { res.end('{"timedOut":true}'); return }
      if (nativeMode === 'quota-late' && sendBackgroundQuota) {
        sendBackgroundQuota()
        sendBackgroundQuota = undefined
      }
      // The credits error step only becomes readable once the native idle RPC is
      // already in flight, so an earlier check cannot see it. The turn must still
      // fail instead of reporting success on the idle response.
      if (nativeMode === 'quota-credits-late' && !quotaStep) {
        quotaStep = {
          type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { createdAt: new Date().toISOString() },
          errorMessage: { error: { errorCode: 429, rpcErrorDetails: [JSON.stringify({
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'INSUFFICIENT_G1_CREDITS_BALANCE'
          })] }, shouldShowUser: true }
        }
        res.end(idleResponse); return
      }
      if (nativeIdle || nativeMode === 'approval') { res.end(idleResponse); return }
      nativeWaiters.push(res)
      res.on('close', () => { nativeWaiters = nativeWaiters.filter(value => value !== res) })
    })
  }).listen(0, '127.0.0.1', resolve)
}) : Promise.resolve()
const usage = { inputTokens: 10, cachedReadTokens: 20, cachedWriteTokens: 0, outputTokens: 5, thoughtTokens: 2, totalTokens: 35 }
const usageSequence = Array.isArray(scenario.usageSequence) ? [...scenario.usageSequence] : []
const nextUsage = () => usageSequence.length ? usageSequence.shift() : usage
const config = () => ({ configOptions: [
  { id: 'model', type: 'select', category: 'model', currentValue: model, options: scenario.noModels ? [] : ['gemini', 'argon'].map(value => ({ value, name: value })) },
  { id: 'thought_level', type: 'select', category: 'thought_level', currentValue: thinking, options: (model === 'argon' ? ['low', 'medium', 'high'] : ['low', 'high', 'xhigh', 'max']).map(value => ({ value, name: value })) },
  { id: 'mode', type: 'select', category: 'mode', currentValue: mode, options: ['default', 'accept-edits', 'auto', 'plan'].map(value => ({ value, name: value })) }
] })
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
const respond = (id, result) => send({ id, result })
const update = value => send({ method: 'session/update', params: { sessionId, update: value } })
const finish = (reason, omitUsage = scenario.omitUsage) => {
  if (!active) return
  writeNextTranscript()
  respond(active, { stopReason: reason, ...(omitUsage ? {} : { usage: nextUsage() }) })
  active = undefined
}
createInterface({ input: process.stdin }).on('line', async line => {
  const frame = JSON.parse(line); log(frame)
  if (frame.result || frame.error) {
    if (waiting) {
      waiting = undefined
      if (nativeMode === 'approval') {
        update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'APPROVAL_DONE'}})
        nativeMode = ''; settleNative()
      }
      finish('end_turn')
    }
    return
  }
  const { id, method, params = {} } = frame
  if (method === 'initialize') {
    await nativeReady
    respond(id, { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.10' },
      authMethods: ['oauth-personal', 'oauth-business', 'gemini-api-key'].map(id => ({ id, name: id })),
      agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: !scenario.noSystemPrompt } } }, loadSession: true,
        promptCapabilities: { image: true, embeddedContext: true }, mcpCapabilities: { http: true },
        sessionCapabilities: { list: {}, resume: {}, close: {}, additionalDirectories: {} } } })
  } else if (method === 'authenticate') {
    if (params.methodId.startsWith('oauth')) process.stderr.write('Open https://accounts.google.com/o/oauth2/auth?state=fixture\n')
    respond(id, {})
  } else if (['session/new', 'session/resume', 'session/load'].includes(method)) {
    if (scenario.sessionDelayMs) await new Promise(resolve => setTimeout(resolve, scenario.sessionDelayMs))
    if (scenario.sessionError) { send({ id, error: scenario.sessionError }); return }
    if (scenario.authRequired && !process.env.GEMINI_API_KEY) { send({ id, error: { code: -32000, message: 'Authentication required' } }); return }
    if (method !== 'session/new' && scenario.requireAppDataDir && appDataDir !== scenario.requireAppDataDir) {
      send({ id, error: { code: -32603, message: `Failed to read session ${params.sessionId || sessionId}; retry, or load it with session/load` } })
      return
    }
    if (method === 'session/resume' && scenario.resumeNeedsLoad) {
      send({ id, error: { code: -32603, message: `Failed to read session ${params.sessionId || sessionId}; retry, or load it with session/load` } })
      return
    }
    model = 'gemini'; thinking = 'low'; mode = 'default'
    if (Array.isArray(scenario.availableCommands)) {
      update({ sessionUpdate: 'available_commands_update', availableCommands: scenario.availableCommands })
    }
    if (!scenario.loadOmitsUsage) update({ sessionUpdate: 'usage_update', used: 3, size: 4096 })
    if (method === 'session/load') {
      if (Array.isArray(scenario.loadTurns)) {
        scenario.loadTurns.forEach((turn, index) => {
          update({sessionUpdate:'user_message_chunk',messageId:'u'+index,content:{type:'text',text:turn.acpUser ?? turn.user}})
          if (typeof turn.assistant === 'string') update({sessionUpdate:'agent_message_chunk',messageId:'a'+index,content:{type:'text',text:turn.assistant}})
        })
      } else {
        update({sessionUpdate:'user_message_chunk',messageId:'u',content:{type:'text',text:'history input'}})
        update({sessionUpdate:'tool_call',toolCallId:'history-tool',kind:'execute',status:'in_progress',rawInput:{CommandLine:'printf history'}})
        update({sessionUpdate:'tool_call_update',toolCallId:'history-tool',status:'completed',content:[{type:'content',content:{type:'text',text:'history output'}}]})
        update({sessionUpdate:'agent_message_chunk',messageId:'a',content:{type:'text',text:'first'}})
        update({sessionUpdate:'agent_message_chunk',messageId:'b',content:{type:'resource',resource:{uri:'file:///history',text:'second'}}})
      }
    }
    respond(id, { sessionId, ...config(), ...(scenario.legacyModes ? { modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }, { id: 'plan', name: 'Plan' }] } } : {}) })
    if (scenario.nativeOpening) {
      nativeIdle = false
      backgroundTimer = setTimeout(() => {
        update({sessionUpdate:'tool_call',toolCallId:'opening',kind:'execute',status:'in_progress',rawInput:{CommandLine:'opening'}})
        backgroundTimer = setTimeout(() => {
          update({sessionUpdate:'tool_call_update',toolCallId:'opening',status:'completed',rawOutput:{output:'OPENING_DONE'}})
          update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'OPENING_REPLY'}})
          writeNextTranscript()
          settleNative()
        }, 80)
      }, 20)
    }
  } else if (method === 'session/list') {
    if (scenario.requireAppDataDir && appDataDir !== scenario.requireAppDataDir) {
      respond(id, { sessions: [] })
      return
    }
    respond(id,{sessions:[{sessionId,cwd:process.cwd(),title:'Fixture',updatedAt:'2026-11-19T10:00:00Z'}]})
  } else if (method === 'session/set_config_option') {
    if (params.configId === 'model') { if (!scenario.rejectModel) model = params.value; thinking = 'low' }
    else if (params.configId === 'mode') mode = params.value
    else thinking = params.value
    respond(id, config())
  } else if (method === 'session/set_mode') { mode = params.modeId; update({ sessionUpdate: 'current_mode_update', currentModeId: mode }); respond(id, {}) }
  else if (method === 'session/close') { clearTimeout(backgroundTimer); respond(id, {}) }
  else if (method === 'session/cancel') {
    clearTimeout(backgroundTimer)
    settleNative()
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'bg', status: 'failed', rawOutput: { output: 'cancelled output' } })
    finish('cancelled'); update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late-after-cancel' } })
  }
  else if (method === 'session/prompt') {
    const rawText = params.prompt.find(block => block.type === 'text')?.text || ''
    const text = rawText.replace(/^(?:<uniagent_(?:initial|channel)_context>[\s\S]*?<\/uniagent_(?:initial|channel)_context>\n\n)+/, '')
    if (active) {
      if (scenario.steerRace) {
        respond(active, {}); active = undefined
        setTimeout(() => respond(id, { stopReason: 'end_turn' }), 30)
      } else {
        finish('end_turn')
        active = id
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steered' } })
        if (text !== 'hold-steer') setTimeout(() => finish('end_turn', scenario.steerOmitUsage === true), 30)
      }
      return
    }
    active = id
    if (text.startsWith('audit:')) {
      const message = (text, messageId) => update({ sessionUpdate: 'agent_message_chunk', ...(messageId ? { messageId } : {}), content: { type: 'text', text } })
      const task = text.slice(6)
      if (task.startsWith('native-')) {
        nativeIdle = false; nativeMode = task.slice(7); nativeTimeoutSent = false
        if (nativeMode === 'revive') nativeIdle = true
        if (nativeMode === 'quota') {
          message('\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h7m11s.\n')
          finish('end_turn')
          backgroundTimer = setTimeout(() => { settleNative() }, 30)
          return
        }
        if (['quota-timeout', 'quota-late', 'quota-stale', 'quota-rate-limit'].includes(nativeMode)) {
          quotaStep = {
            type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', status: 'CORTEX_STEP_STATUS_DONE',
            metadata: { createdAt: new Date(Date.now() - (nativeMode === 'quota-stale' ? 60_000 : 0)).toISOString() },
            errorMessage: { error: { errorCode: 429, rpcErrorDetails: [JSON.stringify({
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: nativeMode === 'quota-rate-limit' ? 'RATE_LIMIT_EXCEEDED' : 'QUOTA_EXHAUSTED'
            })] }, shouldShowUser: true }
          }
          if (nativeMode === 'quota-timeout' || nativeMode === 'quota-late') {
            update({ sessionUpdate: 'tool_call', toolCallId: 'quota-tool', kind: 'execute', status: 'in_progress' })
          } else {
            settleNative()
          }
          const sendQuotaWarning = () => {
            message('\n⚠ Individual quota', 'quota-warning')
            message(' reached. Please upgrade your subscription to increase your limits. Resets in 3h40m6s.\n', 'quota-warning')
          }
          if (nativeMode === 'quota-late') sendBackgroundQuota = sendQuotaWarning
          else sendQuotaWarning()
          finish('end_turn')
          return
        }
        if (nativeMode === 'quota-credits') {
          quotaStep = {
            type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', status: 'CORTEX_STEP_STATUS_DONE',
            metadata: { createdAt: new Date().toISOString() },
            errorMessage: { error: { errorCode: 429, rpcErrorDetails: [JSON.stringify({
              '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
              reason: 'INSUFFICIENT_G1_CREDITS_BALANCE'
            })] }, shouldShowUser: true }
          }
          message('\n⚠ Your AI credits balance is too low to continue.\n')
          finish('end_turn')
          settleNative()
          return
        }
        if (nativeMode === 'quota-credits-late') {
          // The warning arrives with the prompt response while the terminal error
          // step stays unreadable until WaitForConversationFullyIdle is in flight.
          message('\n⚠ Your AI credits balance is too low to continue.\n')
          finish('end_turn')
          return
        }
        if (nativeMode === 'approval') {
          finish('end_turn')
          waiting = true
          send({id:'native-approval',method:'session/request_permission',params:{sessionId,
            toolCall:{toolCallId:'approve',kind:'execute',status:'pending'},
            options:[{optionId:'allow',kind:'allow_once',name:'Allow'}]}})
          return
        }
        if (nativeMode === 'silent') {
          finish('end_turn')
          backgroundTimer = setTimeout(() => {
            writeNextTranscript()
            update({sessionUpdate:'usage_update',used:99,size:4096})
            settleNative()
          }, 30)
          return
        }
        if (nativeMode === 'revive') {
          finish('end_turn')
          backgroundTimer = setTimeout(() => {
            nativeIdle = false
            update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'REVIVED'}})
            writeNextTranscript()
            backgroundTimer = setTimeout(() => { settleNative() }, 50)
          }, 200)
          return
        }
        const replyId = 'native-reply-' + id
        if (!['text-only', 'hold'].includes(nativeMode)) update({sessionUpdate:'tool_call',toolCallId:'a',kind:'execute',status:'in_progress',rawInput:{CommandLine:'A'}})
        message('WAIT', replyId); finish('end_turn')
        if (['cancel', 'hold'].includes(nativeMode)) return
        if (nativeMode === 'disconnect') { backgroundTimer = setTimeout(() => process.exit(1),120); return }
        backgroundTimer = setTimeout(() => {
          if (nativeMode !== 'text-only') update({sessionUpdate:'tool_call_update',toolCallId:'a',status:'completed',rawOutput:{output:'A_DONE'}})
          message('_AFTER_A', replyId)
          writeNextTranscript()
          backgroundTimer = setTimeout(() => {
            if (nativeMode !== 'text-only') update({sessionUpdate:'tool_call',toolCallId:'b',kind:'execute',status:'in_progress',rawInput:{CommandLine:'B'}})
            backgroundTimer = setTimeout(() => {
              if (!['text-only','incomplete'].includes(nativeMode)) update({sessionUpdate:'tool_call_update',toolCallId:'b',status:'completed',rawOutput:{output:'B_DONE'}})
              message('_FINAL', replyId)
              writeNextTranscript()
              backgroundTimer = setTimeout(() => {
                message('_HOOK_CONTINUED', replyId)
                update({sessionUpdate:'usage_update',used:99,size:4096})
                writeNextTranscript()
                settleNative()
              }, 60)
            }, 60)
          }, 60)
        }, 60)
      } else if (task === 'background-multi') {
        for (const toolCallId of ['bg', 'second']) update({ sessionUpdate: 'tool_call', toolCallId, kind: 'execute', status: 'in_progress', rawInput: { CommandLine: toolCallId } })
        message('WAITING', 'wake'); finish('end_turn')
        backgroundTimer = setTimeout(() => {
          update({sessionUpdate:'tool_call_update',toolCallId:'second',status:'completed',rawOutput:{output:'SECOND'}})
          message('_FIRST_WAKE', 'wake')
          writeNextTranscript()
          backgroundTimer = setTimeout(() => {
            update({sessionUpdate:'tool_call_update',toolCallId:'bg',status:'completed',rawOutput:{output:'FIRST'}})
            message('_SECOND_WAKE', 'wake')
            update({sessionUpdate:'usage_update',used:99,size:4096})
            writeNextTranscript()
          }, 30)
        }, 30)
      } else if (['cancel-tool', 'dispose-tool', 'disconnect', 'refusal-tool'].includes(task)) {
        update({sessionUpdate:'tool_call',toolCallId:'bg',kind:'execute',status:'in_progress',rawInput:{CommandLine:'long task'}})
        if (task === 'disconnect') { writeNextTranscript(); backgroundTimer = setTimeout(() => process.exit(1), 30) }
        else finish(task === 'refusal-tool' ? 'refusal' : 'end_turn')
      } else if (task === 'missing-stop') {
        respond(id, {}); active = undefined
      } else if (task === 'invalid-stop') finish('not_a_stop_reason')
      else if (task === 'duplicate-request') {
        const request = {id:'duplicate',method:'elicitation/create',params:{sessionId,mode:'form',requestedSchema:{type:'object',properties:{value:{type:'string'}}}}}
        send(request); send(request)
      } else if (task === 'typed-messages') {
        for (const sessionUpdate of ['user_message_chunk','agent_thought_chunk','agent_message_chunk']) {
          for (const [messageId,text] of [['one','A'],['two','B'],['one','_END']]) update({sessionUpdate,messageId,content:{type:'text',text}})
        }
        finish('end_turn')
      } else if (task === 'optional-events') {
        update({sessionUpdate:'future_completion',status:'success'})
        update({sessionUpdate:'notice',message:'not advertised'})
        update({sessionUpdate:'plan',entries:[{content:'one',status:'in_progress'}]})
        update({sessionUpdate:'plan_removed'})
        finish('end_turn')
      } else if (['background', 'late', 'background-permission', 'background-question', 'background-titled-question'].includes(task)) {
        if (task === 'background') update({ sessionUpdate: 'tool_call', toolCallId: 'bg', kind: 'execute', title: 'Background command', rawInput: { CommandLine: 'printf DONE' }, status: 'in_progress' })
        message('WAITING'); finish('end_turn')
        backgroundTimer = setTimeout(() => {
          if (task === 'background-permission') send({ id: 'background-permission', method: 'session/request_permission', params: { sessionId,
            toolCall: { toolCallId: 'permission-bg', kind: 'execute', title: 'Background approval', status: 'pending' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } })
          else if (task.includes('question')) send({ id: 'background-question', method: 'elicitation/create', params: { sessionId, mode: 'form',
            requestedSchema: task === 'background-titled-question'
              ? { properties: { tags: { type: 'array', items: { anyOf: [{const:'a',title:'Alpha'},{const:'b',title:'Beta'}] } } }, required: null }
              : { type: 'object', properties: { count: { type: 'integer', minimum: 0 } }, required: ['count'] } } })
          else {
            if (task === 'background') update({ sessionUpdate: 'tool_call_update', toolCallId: 'bg', status: 'completed', rawOutput: { output: 'DONE' } })
            message('BACKGROUND_DONE')
          }
          update({ sessionUpdate: 'usage_update', used: 99, size: 4096, cost: { amount: 1.2, currency: 'credits' } })
          writeNextTranscript()
        }, 30)
      } else if (task === 'messages') {
        message('FIRST', 'a'); message('SECOND', 'b'); message('_END', 'b'); finish('end_turn')
      } else if (task === 'resource') {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'resource', resource: { uri: 'file:///result.txt', text: 'RESOURCE_RESULT' } } }); finish('end_turn')
      } else if (task === 'mode') {
        mode = 'plan'; update({ sessionUpdate: 'config_option_update', ...config() }); finish('end_turn')
      } else if (task === 'cancel-request') {
        send({ id: 43, method: 'elicitation/create', params: { sessionId, mode: 'form',
          requestedSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] } } })
        backgroundTimer = setTimeout(() => send({ method: '$/cancel_request', params: { requestId: 43 } }), 30)
      } else if (task === 'quota') {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h7m11s.\n' } })
        finish('end_turn')
      } else if (task === 'quota-prose') {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '讨论 Individual quota reached 不会触发回收。\n⚠ 普通提示：文件已截断\n' } })
        finish('end_turn')
      } else if (task === 'idle-ping') {
        finish('end_turn')
        backgroundTimer = setTimeout(() => {
          update({ sessionUpdate: 'usage_update', used: 10, size: 4096 })
          update({ sessionUpdate: 'session_info_update', title: 'Idle ping' })
        }, 40)
      } else finish(task)
      return
    }
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } })
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } })
    if (text === 'hold') return
    if (text === 'hold-settle') { setTimeout(() => { settleNative(); finish('end_turn') }, 90); return }
    if (text === 'permission') {
      waiting = true
      send({ id: 'permission-request', method: 'session/request_permission', params: { sessionId,
        toolCall: { toolCallId: 'command', kind: 'execute', title: 'Run fixture', status: 'pending' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } })
    } else if (text === 'question') {
      waiting = true
      send({ id: 'question-request', method: 'elicitation/create', params: { sessionId, message: 'Choose',
        requestedSchema: { type: 'object', properties: { choice: { type: 'string', enum: ['A', 'B'] } }, required: ['choice'] } } })
    } else {
      update({ sessionUpdate: 'tool_call', toolCallId: 'file', kind: 'edit', title: 'Edit', status: 'completed',
        content: [{ type: 'diff', path: '/fixture.txt', oldText: '', newText: 'proof' }] })
      finish('end_turn')
    }
  } else send({ id, error: { code: -32601, message: 'Method not found' } })
})
