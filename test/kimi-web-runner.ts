import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionStore } from '../src/main/sessionStore.ts'
import { KimiWebRunner } from '../src/main/kimiWebRunner.ts'
import { KimiWebError } from '../src/main/kimiWebTransport.ts'
import { kimiWebContract } from '../src/main/kimiWebContract.ts'
import { assertKimiWebConfig } from '../src/main/kimiRoleConfig.ts'
import { buildKimiWebContent, projectKimiWebUsage } from '../src/main/kimiWebEventProjection.ts'
import { configureAssistantContextRuntime, prepareAssistantInitializationForSession } from '../src/main/assistant/context.ts'
import { resolveAgentModel } from '../src/shared/agentChoices.ts'
import { Orchestrator } from '../src/main/orchestrator.ts'

const config: any = { agentId: 'kimi', workdir: '/tmp', permissionMode: 'ask' }
const agent: any = { id: 'kimi', name: 'Kimi', bin: 'unused', adapter: 'kimi', capabilities: {}, models: [] }
const runner: any = new KimiWebRunner('fixture', { n: 0 }, agent, config)
const events: any[] = [], profiles: any[] = [], answers: any[] = []
runner.runtime = {
  setProfile: async (profile: any) => { profiles.push(profile) }, status: async () => ({ model: 'local', plan_mode: false, permission: profiles.at(-1)?.permission_mode }),
  models: async () => ({ items: [{ model: 'local', max_context_size: 8192, support_efforts: ['off', 'high'], capabilities: ['image_in'] }] }),
  answerQuestion: async (...args: any[]) => { answers.push(args) }, resolveApproval: async (...args: any[]) => { answers.push(args) },
  closeAndWait: async () => {}, steerContent: async () => ({ steered: false, prompt_id: 'accepted-next-turn' })
}
runner.on('event', (event: any) => events.push(event))
await runner.updateConfig({ ...config, model: 'local', permissionMode: 'full-access' })
assert.equal(profiles[0].permission_mode, 'yolo')
assert.equal(runner.contract.sideChat, false)
assert.equal(runner.contract.steer, true)
assert.equal(runner.contract.models[0].thinkingOptions[1], 'high')
await assert.rejects(runner.updateConfig({ ...config, additionalDirectories: ['/other'] }), /附加目录/)
assert.throws(() => assertKimiWebConfig({ ...config, roleSnapshot: { instructions: 'privileged role' } }), /角色系统指令/)
assert.throws(() => assertKimiWebConfig({ ...config, roleSnapshot: { skills: [] } }), /白名单/)
assert.equal(profiles.length, 1, 'invalid policies must fail before native profile mutation')
await runner.updateConfig({ ...config, model: 'local', permissionMode: 'ask' })
await runner.onFrame({ type: 'turn.started', payload: { turnId: 1 } })
await runner.onFrame({ type: 'event.question.requested', payload: { question_id: 'q', questions: [{ id: 'one', question: 'Pick', options: [{ id: 'a', label: 'A' }], allow_other: false }] } })
assert.equal((await runner.respondResult('kimi-web-question-q', { answers: { one: { answers: ['unknown'] } } })).handled, false)
assert.equal(answers.length, 0)
assert.equal((await runner.respondResult('kimi-web-question-q', { answers: { one: { answers: ['A'] } } })).handled, true)
assert.deepEqual(answers[0], ['q', { one: { kind: 'single', option_id: 'a' } }])
assert.equal((await runner.respondResult('kimi-web-question-q', {})).handled, false, 'resolved requests cannot be answered twice')
// ExitPlanMode plan_review must surface plan decision buttons (planMode), not a permission box
const planRow = (approvalId: string): any => ({ approval_id: approvalId, tool_call_id: `tool-${approvalId}`, tool_name: 'ExitPlanMode', action: 'exit_plan_mode', display: { kind: 'plan_review', plan: '# 计划', path: '/tmp/plan.md' } })
await runner.onFrame({ type: 'event.approval.requested', payload: planRow('ap-plan') })
const planRequest = events.find(event => event.type === 'approval_request' && event.payload?.requestId === 'kimi-web-approval-ap-plan')
assert.equal(planRequest?.payload?.kind, 'planMode', 'plan review must render plan decision buttons')
assert.equal(planRequest?.payload?.params?.plan, '# 计划')
assert.ok(events.some(event => event.payload?.kind === 'plan' && event.payload?.text === '# 计划'), 'plan body must reach the stream')
assert.equal((await runner.respondResult('kimi-web-approval-ap-plan', { decision: 'approved' })).handled, true)
assert.deepEqual(answers.at(-1), ['ap-plan', { decision: 'approved' }], 'implement must exit plan mode via native approved')
await runner.onFrame({ type: 'event.approval.requested', payload: planRow('ap-revise') })
assert.equal((await runner.respondResult('kimi-web-approval-ap-revise', { decision: 'rejected', feedback: '改成方案 B' })).handled, true)
assert.deepEqual(answers.at(-1), ['ap-revise', { decision: 'rejected', feedback: '改成方案 B' }], 'revise feedback rides the native rejection')
await runner.onFrame({ type: 'event.approval.requested', payload: planRow('ap-skip') })
assert.equal((await runner.respondResult('kimi-web-approval-ap-skip', { decision: 'cancelled' })).handled, true)
assert.deepEqual(answers.at(-1), ['ap-skip', { decision: 'cancelled' }], 'skip dismisses the approval and keeps plan mode')
// Non-plan approvals keep the permission-option contract
await runner.onFrame({ type: 'event.approval.requested', payload: { approval_id: 'ap-bash', tool_call_id: 'tool-bash', tool_name: 'Bash', action: 'run', display: { kind: 'command', command: 'ls' } } })
const permissionRequest = events.find(event => event.type === 'approval_request' && event.payload?.requestId === 'kimi-web-approval-ap-bash')
assert.equal(permissionRequest?.payload?.kind, 'permission', 'non-plan approvals stay permission requests')
assert.equal((await runner.respondResult('kimi-web-approval-ap-bash', { outcome: { outcome: 'selected', optionId: 'allow_once' } })).handled, true)
assert.deepEqual(answers.at(-1), ['ap-bash', { decision: 'approved' }])
await runner.onFrame({type:'interaction',kind:'approval',interaction_id:'new-permission',status:'pending',tool_call_id:'write-new',request:{tool_name:'Write',action:'write',tool_input_display:{kind:'file_io',path:'/fixture'}}})
assert.equal(events.find(event=>event.payload?.requestId==='kimi-web-approval-new-permission')?.state,'pending')
assert.equal((await runner.respondResult('kimi-web-approval-new-permission',{outcome:{outcome:'selected',optionId:'reject_once'}})).handled,true)
assert.deepEqual(answers.at(-1),['new-permission',{decision:'rejected'}])
await runner.onFrame({type:'interaction',kind:'question',interaction_id:'new-question',status:'pending',request:{questions:[{id:'one',question:'Pick',options:[{id:'a',label:'A'}],allow_other:false}]}})
assert.equal((await runner.respondResult('kimi-web-question-new-question',{answers:{one:{answers:['A']}}})).handled,true)
assert.deepEqual(answers.at(-1),['new-question',{one:{kind:'single',option_id:'a'}}])
await runner.onFrame({type:'interaction',kind:'approval',interaction_id:'expired',status:'pending',request:{tool_name:'Bash',action:'run'}})
await runner.onFrame({type:'interaction',kind:'approval',interaction_id:'expired',status:'ended',outcome:'cancelled'})
assert.equal((await runner.respondResult('kimi-web-approval-expired',{decision:'approved'})).handled,false,'ended interactions cannot be answered again')
assert.deepEqual(await runner.steer('next'), { appendedToTurn: false, nativePromptId: 'accepted-next-turn' })
await runner.onFrame({ type: 'turn.step.completed', payload: { turnId: 1, step: 0, usage: { inputOther: 10, inputCacheRead: 3, output: 2 } } })
await runner.onFrame({ type: 'turn.step.completed', payload: { turnId: 1, step: 1, usage: { inputOther: 20, output: 4 } } })
await runner.onFrame({ type: 'turn.step.completed', payload: { turnId: 1, step: 1, usage: { inputOther: 20, output: 4 } } })
runner.finish('success')
const usage = events.filter(event => event.payload.kind === 'usage')
assert.equal(usage.length, 1, 'one usage footer per native turn, not one per model step or replay')
assert.equal(usage[0].payload.usage.inputTokens, 33)
assert.equal(usage[0].payload.usage.outputTokens, 6)
assert.equal(usage[0].payload.usage.contextTokens, 20, 'context occupancy is the last model input, not cumulative billing')
const goalChanges: any[] = []
runner.on('goalChanged', (goal: any) => goalChanges.push(goal))
runner.acceptGoal({ objective: 'native goal', status: 'active', tokensUsed: 0, wallClockMs: 0, turnsUsed: 0, budget: { tokenBudget: 100, turnBudget: 4 } })
await runner.recover({ epoch: 'goal', as_of_seq: 1, transcript: [
  { kind: 'marker', marker: 'goal', markerId: 'goal-complete', payload: { agentId: 'main', snapshot: {
    goalId: 'goal', objective: 'native goal', status: 'complete', tokensUsed: 20, turnsUsed: 2, wallClockMs: 500, budget: { tokenBudget: 100, turnBudget: 4 }
  } } }
], pending_approvals: [], pending_questions: [] })
await runner.onFrame({ type: 'goal', agent_id: 'main', goal: { objective: 'native goal', status: 'active', tokens_used: 0, turns_used: 0, wall_clock_ms: 0 } })
await runner.onFrame({ type: 'goal', agent_id: 'main', goal: undefined })
assert.equal(runner.goal.status, 'complete', 'coalesced lightweight frames cannot replace a confirmed transcript completion')
assert.equal(runner.goal.tokenBudget, 100, 'the complete native marker retains budget metadata')
assert.equal(runner.goal.roundLimit.roundsStarted, 2)
assert.equal(runner.goal.timeUsedSeconds, 0.5)
assert.ok(goalChanges.some(goal => goal?.status === 'complete'))
runner.goal = undefined
const completeGoal = { goalId: 'native-complete', objective: 'completed in one batch', status: 'complete', tokensUsed: 25, turnsUsed: 1, wallClockMs: 250,
  budget: { tokenBudget: null, turnBudget: null } }
await runner.recover({ epoch: 'batch', as_of_seq: 3, transcript: [
  { kind: 'marker', marker: 'goal', markerId: 'complete', payload: { agentId: 'main', snapshot: { ...completeGoal, status: 'active', tokensUsed: 0 } } }
], pending_approvals: [], pending_questions: [] })
await runner.recover({ epoch: 'batch', as_of_seq: 4, transcript: [
  { kind: 'marker', marker: 'goal', markerId: 'complete', payload: { agentId: 'main', snapshot: completeGoal } },
  { kind: 'marker', marker: 'goal', markerId: 'cleared', payload: { agentId: 'main', snapshot: null } }
], pending_approvals: [], pending_questions: [] })
assert.equal(runner.goal.status, 'complete', 'native transcript completion survives a coalesced state feed that only shows automatic clear')
assert.equal(runner.goal.tokensUsed, 25)
assert.equal(runner.goal.roundLimit.roundsStarted, 1)
const compactMarkers = [
  { kind: 'marker', marker: 'compaction', markerId: 'compact-start', payload: { agentId: 'main', phase: 'started' } },
  { kind: 'marker', marker: 'compaction', markerId: 'compact-done', payload: { agentId: 'main', phase: 'completed' } }
]
await runner.recover({ epoch: 'batch', as_of_seq: 5, transcript: compactMarkers, pending_approvals: [], pending_questions: [] })
await runner.recover({ epoch: 'batch', as_of_seq: 5, transcript: compactMarkers, pending_approvals: [], pending_questions: [] })
assert.deepEqual(events.filter((event: any) => event.type === 'context_compaction').map((event: any) => event.state), ['running', 'success'], 'native compaction markers restore progress and completion without replay duplicates')
await assert.rejects(runner.setGoal({ objective: 'test', tokenBudget: 20 }), /goal_budget_unsupported/)
assert.deepEqual(projectKimiWebUsage({ inputOther: 10, inputCacheRead: 3, inputCacheCreation: 2, output: 5 }), { inputTokens: 15, outputTokens: 5, cachedInputTokens: 3 })
assert.deepEqual(await buildKimiWebContent('literal $HOME'), [{ type: 'text', text: 'literal $HOME' }])
assert.equal(kimiWebContract([]).sessionForkAtTurn, false)
const modelRows = [{ model: 'alphabetically-first' }, { model: 'existing-default', display_name: 'Existing default', capabilities: ['image_in'] }]
const catalogContract = kimiWebContract(modelRows)
assert.deepEqual(catalogContract.models.map(model => model.id), ['alphabetically-first', 'existing-default'], 'only real catalog models are selectable')
assert.equal(catalogContract.currentModelId, 'alphabetically-first', 'a missing model falls back to a concrete catalog entry')
const selectedContract = kimiWebContract(modelRows, { model: 'existing-default' })
assert.equal(selectedContract.currentModelId, 'existing-default', 'the native selection must take priority over catalog order')
assert.equal(selectedContract.imageAttachments, true)
assert.equal(selectedContract.models[1].label, 'Existing default')
assert.equal(kimiWebContract(modelRows, { model: 'removed-model' }).currentModelId, 'alphabetically-first', 'an obsolete selection must resolve to an available model')
assert.equal(kimiWebContract([]).currentModelId, undefined, 'an empty catalog must not invent a default model')
assert.deepEqual(kimiWebContract([]).models, [])
assert.deepEqual(kimiWebContract([{ model: 'default', display_name: 'Real model alias' }]).models.map(model => model.label), ['Real model alias'], 'a real model alias named default is preserved')
const modelAgent = { ...agent, capabilities: { modelSelect: true }, models: catalogContract.models, defaultModel: 'existing-default' }
assert.equal(resolveAgentModel(modelAgent, 'default')?.id, 'existing-default', 'a saved legacy placeholder resolves to the native default')
assert.equal(resolveAgentModel(modelAgent, 'alphabetically-first')?.id, 'alphabetically-first', 'an existing concrete user selection is preserved')
await runner.updateConfig({ ...config, permissionMode: 'unattended' })
assert.equal(profiles.at(-1).permission_mode, 'auto')
assert.equal(runner.contract.currentPermissionMode, 'unattended')
await runner.onFrame({ type: 'event.approval.requested', payload: planRow('ap-unattended') })
await new Promise(resolve => setImmediate(resolve))
assert.deepEqual(answers.at(-1), ['ap-unattended', { decision: 'approved' }], 'unattended also approves native plan exits')
await runner.updateConfig({ ...config, permissionMode: 'full-access' })
await runner.onFrame({ type: 'event.approval.requested', payload: { approval_id: 'ap-auto', tool_call_id: 'tool-auto', tool_name: 'Bash', action: 'run', display: { kind: 'command', command: 'ls' } } })
await new Promise(resolve => setImmediate(resolve))
assert.deepEqual(answers.at(-1), ['ap-auto', { decision: 'approved' }], 'full access automatically answers native permission requests')
assert.equal(events.some(event => event.payload?.requestId === 'kimi-web-approval-ap-auto' && event.state === 'pending'), false)
const apply = runner.runtime.setProfile
runner.runtime.setProfile = async (profile: any) => {
  if (profile.permission_mode === 'auto') throw new Error('profile_not_applied')
  return apply(profile)
}
await assert.rejects(runner.updateConfig({ ...config, permissionMode: 'unattended' }), /profile_not_applied/)
assert.equal(runner.config.permissionMode, 'full-access', 'a rejected switch must preserve the saved permission')
assert.equal(profiles.at(-1).permission_mode, 'yolo', 'a rejected switch must restore the native permission')
runner.runtime.models = async () => ({ items: [{ model: 'native-k3', display_name: 'kimi-k3.1-pro', support_efforts: ['low','high','max'], default_effort: 'max' }] })
runner.runtime.status = async () => ({ model: 'native-k3', permission: profiles.at(-1)?.permission_mode })
for (const thinking of ['low','high','max']) {
  await runner.updateConfig({ ...config, model: 'native-k3', permissionMode: 'full-access', kimiThinking: thinking })
  assert.equal(profiles.at(-1).thinking, thinking, 'the selected native thinking level must reach the applied profile')
  assert.deepEqual(runner.contract.models[0].thinkingOptions, ['low','high','max'])
  assert.equal(runner.contract.models[0].defaultThinking, 'max')
}
await runner.disposeAndWait()
const directory = await mkdtemp(join(tmpdir(), 'kimi-home-binding-'))
try {
  const store = new SessionStore(join(directory, 'sessions.json'))
  store.saveOrThrow([{ id: 'bound', title: 'Bound native identity', config: { ...config, kimiDataHome: join(directory, 'native-home') }, nativeSessionId: 'same-id', status: 'idle', createdAt: 1 }])
  assert.equal(new SessionStore(join(directory, 'sessions.json')).load()[0].config.kimiDataHome, join(directory, 'native-home'), 'storage identity must survive a cold load, independent of default HOME')
  const contract = kimiWebContract([{ model: 'native-k3', display_name: 'kimi-k3.1-pro', support_efforts: ['low','high','max'], default_effort: 'max' }], { model: 'native-k3' })
  for (const adapter of ['kimi','zcode']) {
    const sourceAgent: any = { ...agent, id: adapter, adapter, installed: true, models: contract.models, capabilities: { permissionModes: contract.permissionModes } }
    const host: any = new Orchestrator(() => sourceAgent, new SessionStore(join(directory, `${adapter}-sessions.json`)), undefined, undefined, undefined, undefined, undefined,
      (_agentId, models) => models.map(model => ({ ...model, label: `方舟 · ${model.label}`, modelSource: { kind: 'third-party', sourceId: 'fixture-ark' } })))
    const session = host.createSessionRecord({ agentId: adapter, workdir: '/tmp', model: 'native-k3', permissionMode: 'ask', kimiThinking: 'max' }, 'source projection').session
    if (adapter === 'kimi') host.protocolRunners.set(session.id, { updateConfig: async target => ({ config: target, contract }) })
    else host.ensureZCodeRunner = async () => ({ updateConfig: async () => contract })
    await host.updateSessionConfig(session.id, { permissionMode: 'full-access' })
    assert.equal(session.agentContract.models[0].label, '方舟 · kimi-k3.1-pro', `${adapter} native configuration updates must retain the source prefix`)
    assert.equal(session.agentContract.models[0].modelSource.sourceId, 'fixture-ark')
    assert.deepEqual(session.agentContract.models[0].thinkingOptions, ['low','high','max'])
    assert.equal(session.config.model, 'native-k3')
    host.protocolRunners.clear(); host.disposeAll(); await host.closeSessionLogs()
  }
} finally { await rm(directory, { recursive: true, force: true }) }
console.log('Kimi Web runner: applied profile, policy rejection, typed question, plan decision mapping and steer receipt passed')

const flat: any = new KimiWebRunner('flat-goal', { n: 0 }, agent, config)
flat.runtime = { usesTurnsProtocol: true }
flat.running = true
const goalFeed = (goal: any) => flat.onFrame({ type: 'goal', session_id: 'native', agent_id: 'main', goal, payload: {} })
await goalFeed({ objective: 'native objective', status: 'active', turns_used: 1, tokens_used: 5, wall_clock_ms: 100 })
await goalFeed(undefined)
assert.equal(flat.goal, undefined)
const terminal = (outcome: string, agentId = 'main') => flat.onFrame({ type: 'item.ended', agent_id: agentId, payload: {},
  item: { name: 'UpdateGoal', status: 'ended', outcome, input: { status: 'complete' } } })
await terminal('failed')
assert.equal(flat.goal, undefined, 'a requested completion with a failed native result cannot complete the goal')
await terminal('completed', 'foreign')
assert.equal(flat.goal, undefined, 'another native agent cannot settle this goal')
await terminal('completed')
assert.equal(flat.goal.status, 'complete', 'a successful native terminal result survives the preceding automatic clear')
assert.equal(flat.goal.objective, 'native objective')
assert.equal(flat.goal.autonomous, false)
flat.acceptGoal(null)
assert.equal(flat.goal.status, 'complete', 'a later empty native snapshot cannot erase confirmed completion')
console.log('Kimi turns goal: authoritative completion, failed result and native agent isolation passed')

// Regression: image uploads avoid 1 MiB JSON body limit and rejected turns do not deadlock fallback='pending'.
const mediaDir = await mkdtemp(join(tmpdir(), 'kimi-upload-deadlock-'))
try {
  const pngPath = join(mediaDir, 'sample.png')
  const txtPath = join(mediaDir, 'note.txt')
  await writeFile(pngPath, Buffer.from('89504e470d0a1a0a', 'hex'))
  await writeFile(txtPath, 'hello attachment\n', 'utf8')
  const imageAttachment: any = { kind: 'image', path: pngPath, name: 'sample.png', mime: 'image/png' }
  const textAttachment: any = { kind: 'file', path: txtPath, name: 'note.txt', mime: 'text/plain' }

  const uploadedContent = await buildKimiWebContent('查看附件', [imageAttachment, textAttachment], {
    uploadImage: async (data, meta) => {
      assert.equal(meta.name, 'sample.png')
      assert.equal(meta.mediaType, 'image/png')
      assert.equal(data.byteLength, 8)
      return 'f_mock_1'
    }
  })
  assert.deepEqual(uploadedContent, [
    { type: 'text', text: '查看附件' },
    { type: 'image', source: { kind: 'file', file_id: 'f_mock_1' }, name: 'sample.png' },
    { type: 'file', path: txtPath, media_type: 'text/plain' }
  ])
  const inlineContent = await buildKimiWebContent('回退内联', [imageAttachment])
  assert.equal((inlineContent[1] as any).source.kind, 'base64')

  const sessions = new Map<string, any>()
  configureAssistantContextRuntime(id => sessions.get(id), () => {})

  const makeManagedRunner = async (sid: string, opts: {
    supportsFileUpload?: boolean
    imageAttachments?: boolean
    submitBehavior?: (content: any[], promptId: string) => Promise<any>
    steerBehavior?: (content: any[]) => Promise<any>
    uploadBehavior?: (data: Uint8Array, meta: { name: string; mediaType: string }) => Promise<any>
    promptsResult?: () => Promise<any>
    transcriptResult?: () => Promise<any>
  }) => {
    const s: any = { id: sid, title: sid, config: { agentId: 'kimi', workdir: mediaDir, model: 'local', permissionMode: 'ask' }, status: 'idle', createdAt: 1 }
    sessions.set(sid, s)
    await prepareAssistantInitializationForSession(sid, s.config)
    s.nativeSessionId = `native-${sid}`
    const r: any = new KimiWebRunner(sid, { n: 0 }, { id: 'kimi', name: 'Kimi', bin: 'unused', adapter: 'kimi', capabilities: {}, models: [] } as any, s.config, s.nativeSessionId)
    const ev: any[] = [], uploaded: any[] = [], deleted: string[] = [], submittedContents: any[] = [], steeredContents: any[] = []
    let uploadCounter = 0
    r.contract = {
      models: [{ id: 'local', label: 'local', efforts: [], imageInput: opts.imageAttachments !== false }],
      currentModelId: 'local',
      permissionModes: [],
      currentPermissionMode: 'ask',
      imageAttachments: opts.imageAttachments !== false,
      fileAttachments: true,
      commands: ['compact', 'help']
    }
    r.runtime = {
      nativeSessionId: `native-${sid}`,
      dataHome: mediaDir,
      supportsFileUpload: opts.supportsFileUpload !== false,
      uploadFile: async (data: Uint8Array, meta: { name: string; mediaType: string }) => {
        uploaded.push(meta)
        if (opts.uploadBehavior) return opts.uploadBehavior(data, meta)
        return { id: `f_${++uploadCounter}`, name: meta.name, media_type: meta.mediaType, size: data.byteLength }
      },
      deleteFile: async (fileId: string) => { deleted.push(fileId) },
      status: async () => ({ busy: false, model: 'local', permission: 'manual' }),
      prompts: async () => opts.promptsResult ? opts.promptsResult() : { active: null, queued: [] },
      transcript: async () => opts.transcriptResult ? opts.transcriptResult() : { items: [] },
      submitContent: async (content: any[], promptId: string) => {
        submittedContents.push({ content, promptId })
        if (opts.submitBehavior) return opts.submitBehavior(content, promptId)
        return { prompt_id: promptId, status: 'running' }
      },
      steerContent: async (content: any[]) => {
        steeredContents.push(content)
        if (opts.steerBehavior) return opts.steerBehavior(content)
        return { steered: true, prompt_ids: ['s1'], prompt_id: 's1' }
      },
      getGoal: async () => null,
      closeAndWait: async () => {}
    }
    r.on('event', (event: any) => ev.push(event))
    return { s, r, ev, uploaded, deleted, submittedContents, steeredContents }
  }

  // 1. startTurn & steer upload images as file_id when supportsFileUpload=true, and fallback to base64 when false
  {
    let allowNextSubmit = true
    const m = await makeManagedRunner('upload-ok', {
      submitBehavior: async () => {
        if (allowNextSubmit) setImmediate(() => m.r.finish('success'))
        return { prompt_id: 'ok', status: 'running' }
      }
    })
    await m.r.startTurn('带图首轮', [imageAttachment])
    assert.equal(m.uploaded.length, 1)
    assert.equal(m.submittedContents[0].content[1].type, 'image')
    assert.deepEqual(m.submittedContents[0].content[1].source, { kind: 'file', file_id: 'f_1' })
    assert.equal(m.s.promptContext.fallback, 'accepted')

    allowNextSubmit = false
    const activeTurn = m.r.startTurn('运行中测试 steer', [])
    await new Promise(resolve => setImmediate(resolve))
    const steered = await m.r.steer('补充图片', [imageAttachment])
    assert.equal(steered.appendedToTurn, true)
    assert.deepEqual(m.steeredContents[0][1].source, { kind: 'file', file_id: 'f_2' })
    m.r.finish('success')
    await activeTurn

    const fallbackInline = await makeManagedRunner('upload-disabled', {
      supportsFileUpload: false,
      submitBehavior: async () => {
        setImmediate(() => fallbackInline.r.finish('success'))
        return { prompt_id: 'ok', status: 'running' }
      }
    })
    await fallbackInline.r.startTurn('旧服务内联', [imageAttachment])
    assert.equal(fallbackInline.uploaded.length, 0)
    assert.equal(fallbackInline.submittedContents[0].content[1].source.kind, 'base64')
  }

  // 2. Model without image support rejects BEFORE upload and rolls back fallback='ready'
  {
    const m = await makeManagedRunner('no-image', { imageAttachments: false })
    await m.r.startTurn('不支持图片', [imageAttachment])
    assert.equal(m.uploaded.length, 0)
    assert.equal(m.submittedContents.length, 0)
    assert.equal(m.s.promptContext.fallback, 'ready')
    assert.match(m.ev.find(e => e.type === 'error')!.payload.message, /不支持图片输入/)
  }

  // 3. Partial upload failure & cancel during upload clean up uploaded files and roll back fallback
  {
    let count = 0
    const partial = await makeManagedRunner('partial-upload', {
      uploadBehavior: async () => {
        count++
        if (count === 2) throw new KimiWebError('http', 500)
        return { id: 'f_first', name: 'sample.png', media_type: 'image/png', size: 8 }
      }
    })
    await partial.r.startTurn('第二张上传失败', [imageAttachment, imageAttachment])
    assert.deepEqual(partial.deleted, ['f_first'])
    assert.equal(partial.submittedContents.length, 0)
    assert.equal(partial.s.promptContext.fallback, 'ready')

    const cancelDuringUpload = await makeManagedRunner('cancel-upload', {
      uploadBehavior: async () => {
        cancelDuringUpload.r.cancelling = true
        return { id: 'f_cancel', name: 'sample.png', media_type: 'image/png', size: 8 }
      }
    })
    await cancelDuringUpload.r.startTurn('上传时取消', [imageAttachment])
    assert.deepEqual(cancelDuringUpload.deleted, ['f_cancel'])
    assert.equal(cancelDuringUpload.submittedContents.length, 0)
    assert.equal(cancelDuringUpload.s.promptContext.fallback, 'ready')
  }

  // 4. Deadlock Cases A-F
  // Case A: payload_too_large (50001) rolls back fallback='ready', shows friendly Chinese error, and cleans uploaded files
  {
    let rejectFirst = true
    const m = await makeManagedRunner('case-a', {
      submitBehavior: async (_c, pid) => {
        if (rejectFirst) { rejectFirst = false; throw new KimiWebError('payload_too_large', 50001) }
        setImmediate(() => m.r.finish('success'))
        return { prompt_id: pid, status: 'running' }
      }
    })
    await m.r.startTurn('首轮过大', [imageAttachment])
    assert.equal(m.s.promptContext.fallback, 'ready')
    assert.deepEqual(m.deleted, ['f_1'])
    assert.match(m.ev.find(e => e.type === 'error')!.payload.message, /超出 Kimi 本地服务大小限制/)
    await m.r.startTurn('继续', [])
    assert.equal(m.s.promptContext.fallback, 'accepted')
    assert.match(m.submittedContents[1].content[0].text, /uniagent_initial_context/)
  }

  // Case B: generic remote 50001 with empty prompts/transcript rolls back fallback='ready'
  {
    let rejectFirst = true
    const m = await makeManagedRunner('case-b', {
      submitBehavior: async (_c, pid) => {
        if (rejectFirst) { rejectFirst = false; throw new KimiWebError('remote', 50001) }
        setImmediate(() => m.r.finish('success'))
        return { prompt_id: pid, status: 'running' }
      }
    })
    await m.r.startTurn('首轮50001', [])
    assert.equal(m.s.promptContext.fallback, 'ready')
    await m.r.startTurn('继续', [])
    assert.equal(m.s.promptContext.fallback, 'accepted')
  }

  // Case C: 4xxxx remote rejection rolls back fallback='ready'
  {
    let rejectFirst = true
    const m = await makeManagedRunner('case-c', {
      submitBehavior: async (_c, pid) => {
        if (rejectFirst) { rejectFirst = false; throw new KimiWebError('remote', 40001) }
        setImmediate(() => m.r.finish('success'))
        return { prompt_id: pid, status: 'running' }
      }
    })
    await m.r.startTurn('首轮40001', [])
    assert.equal(m.s.promptContext.fallback, 'ready')
    await m.r.startTurn('继续', [])
    assert.equal(m.s.promptContext.fallback, 'accepted')
  }

  // Case D: network uncertainty (connection) MUST keep fallback='pending' and block follow-ups
  {
    const m = await makeManagedRunner('case-d', {
      submitBehavior: async () => { throw new KimiWebError('connection') }
    })
    await m.r.startTurn('首轮断网', [])
    assert.equal(m.s.promptContext.fallback, 'pending')
    await m.r.startTurn('继续', [])
    assert.equal(m.submittedContents.length, 1, 'uncertain failure must not resubmit')
    assert.match(m.ev.filter(e => e.type === 'error').at(-1)!.payload.message, /初始化指令的送达结果尚未确认/)
  }

  // Case E: remote 50001 while server prompts() shows active prompt MUST keep fallback='pending'
  {
    let activePromptId = ''
    const m = await makeManagedRunner('case-e', {
      submitBehavior: async (_c, pid) => { activePromptId = pid; throw new KimiWebError('remote', 50001) },
      promptsResult: async () => ({ active: { prompt_id: activePromptId, status: 'running' }, queued: [] })
    })
    await m.r.startTurn('服务端实际已接单', [])
    assert.equal(m.s.promptContext.fallback, 'pending')
    await m.r.startTurn('继续', [])
    assert.equal(m.submittedContents.length, 1)
    assert.match(m.ev.filter(e => e.type === 'error').at(-1)!.payload.message, /初始化指令的送达结果尚未确认/)
  }

  // Case F: remote 50001 while transcript() shows the turn with exact text reconciles to 'accepted'
  {
    let firstText = ''
    const m = await makeManagedRunner('case-f', {
      submitBehavior: async (content, pid) => {
        if (!firstText) {
          firstText = content[0].text
          throw new KimiWebError('remote', 50001)
        }
        setImmediate(() => m.r.finish('success'))
        return { prompt_id: pid, status: 'running' }
      },
      transcriptResult: async () => ({
        items: [{ kind: 'turn', turnId: 't1', state: 'running', origin: { kind: 'user' }, prompt: firstText, steps: [] }]
      })
    })
    await m.r.startTurn('已在历史中落盘', [])
    assert.equal(m.s.promptContext.fallback, 'accepted')
    await m.r.startTurn('继续', [])
    assert.equal(m.submittedContents.length, 2)
    assert.doesNotMatch(m.submittedContents[1].content[0].text, /uniagent_initial_context/)
  }

  // Steer failure cleans up uploaded files when confirmed not submitted
  {
    const m = await makeManagedRunner('steer-cleanup', {
      steerBehavior: async () => { throw new KimiWebError('payload_too_large', 50001) }
    })
    const turn = m.r.startTurn('running', [])
    await new Promise(resolve => setImmediate(resolve))
    await assert.rejects(m.r.steer('过大插话', [imageAttachment]), /kimi_web_payload_too_large/)
    assert.deepEqual(m.deleted, ['f_1'])
    m.r.finish('success')
    await turn
  }

  console.log('Kimi Web runner: file upload, cleanup and rejected-turn deadlock prevention passed')
} finally {
  configureAssistantContextRuntime(() => undefined, () => {})
  await rm(mediaDir, { recursive: true, force: true })
}

// Regression: turnsProtocol turn.started never emits kimi-turn-undefined or drops turnId/originKind.
{
  const turnsRunner: any = new KimiWebRunner('turns-protocol-task', { n: 0 }, agent, config)
  const emitted: any[] = []
  turnsRunner.on('event', (event: any) => emitted.push(event))
  turnsRunner.runtime = { usesTurnsProtocol: true, getGoal: async () => null, closeAndWait: async () => {} }
  await turnsRunner.onFrame({ type: 'turn.started', agent_id: 'main', turn: { turn_id: 't_task_1', ordinal: 2, kind: 'agent', status: 'running' }, payload: {} })
  assert.equal(emitted.length, 0, 'turnsProtocol turn.started waits for snapshot recovery instead of emitting kimi-turn-undefined')
  await turnsRunner.recover({
    epoch: 'ep1', as_of_seq: 1, pending_approvals: [], pending_questions: [],
    transcript: [{
      kind: 'turn', turnId: 't_task_1', ordinal: 2, state: 'running', origin: { kind: 'task', taskId: 'bash-1' },
      steps: [{ ordinal: 1, state: 'running', frames: [{ kind: 'notice', frameId: 'task:bash-1:completed', level: 'info', message: 'build completed.', taskId: 'bash-1', notification: true }] }]
    }]
  })
  await turnsRunner.onFrame({ type: 'turn.started', agent_id: 'main', turn: { turn_id: 't_task_1', ordinal: 2, kind: 'agent', status: 'running' }, payload: {} })
  await turnsRunner.recover({
    epoch: 'ep1', as_of_seq: 2, pending_approvals: [], pending_questions: [],
    transcript: [{
      kind: 'turn', turnId: 't_task_1', ordinal: 2, state: 'completed', origin: { kind: 'task', taskId: 'bash-1' },
      steps: [{ ordinal: 1, state: 'completed', frames: [
        { kind: 'notice', frameId: 'task:bash-1:completed', level: 'info', message: 'build completed.', taskId: 'bash-1', notification: true },
        { kind: 'text', role: 'assistant', frameId: 'reply-1', text: '最终结论' }
      ] }]
    }]
  })
  const started = emitted.filter(e => e.type === 'turn_started')
  assert.equal(started.length, 1, 'no duplicate or undefined turn_started emitted')
  assert.equal(started[0].payload.turnId, 't_task_1')
  assert.equal(started[0].payload.nativeTurnId, 't_task_1')
  assert.equal(started[0].payload.originKind, 'task')
  const notices = emitted.filter(e => e.type === 'system_notice' && e.payload.kind === 'task_notification')
  assert.equal(notices.length, 1, 'task notification is emitted once with task_notification kind')
  assert.equal(notices[0].payload.taskId, 'bash-1')
  await turnsRunner.disposeAndWait()
  console.log('Kimi turns protocol: turnId/originKind propagation and undefined turn guard passed')
}
