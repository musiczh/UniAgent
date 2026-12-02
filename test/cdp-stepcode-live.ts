/**
 * Live Step Code acceptance driver (opt-in).
 *
 * Excluded from the offline release gate (`test/regression/catalog.mjs` treats
 * `cdp-*` as packaged/live drivers) because it needs the real `step` binary and a
 * real credential, and spends tokens. It is the record of the actual end-to-end
 * verification for the Step Code integration.
 *
 * The credential is read from the native `~/.stepcode/auth.json`; this file never
 * contains, prints or forwards a key.
 *
 *   node scripts/run-ts-test.mjs test/cdp-stepcode-live.ts
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentDef, SessionConfig, UAEvent } from '../src/shared/types.ts'
import { stepCodeAuthPath, readStepCodeCredential } from '../src/main/stepcode/auth.ts'
import { stepCodeSessionRuntimeEnv } from '../src/main/stepcode/env.ts'
import { detectStepCode, stepCodeSnapshot, checkStepCodeConnection, findStepCodeExecutable, probeStepCodeContract } from '../src/main/stepcode/service.ts'
import { StepCodeRunner } from '../src/main/stepcode/runner.ts'
import { StepRpcClient } from '../src/main/stepcode/protocol.ts'
import { loadSessionEvents } from '../src/main/history.ts'
import { stepCodePermissionArgs } from '../src/shared/stepcode.ts'

const log = (step: string, detail?: unknown): void => {
  console.log(`\n=== ${step} ===`)
  if (detail !== undefined) console.log(typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2))
}

const workdir = await mkdtemp(join(tmpdir(), 'uniagent-stepcode-live-'))
await writeFile(join(workdir, 'note.txt'), 'stepcode-live-marker-42\n')

const agent: AgentDef = {
  id: 'stepcode', name: 'Step Code', adapter: 'stepcode', bin: 'step', icon: 'stepcode', builtin: true,
  models: [], capabilities: { protocol: 'step-rpc', modelSelect: true, reasoningEffort: true, permissionModes: [] }
}
const config: SessionConfig = { agentId: 'stepcode', workdir, permissionMode: 'full-access' }

const events: UAEvent[] = []
let contract: any
let nativeSessionId: string | undefined

/**
 * Reassemble a streamed channel.
 *
 * Interleaved thinking/text deltas start a new segment, exactly as the UI
 * expects, so the full message is every segment's latest snapshot in order.
 */
function streamedText(source: UAEvent[], type: 'agent_message' | 'reasoning'): string {
  const order: string[] = []
  const byId = new Map<string, string>()
  for (const event of source) {
    if (event.type !== type) continue
    const id = String(event.payload.id)
    if (!byId.has(id)) order.push(id)
    byId.set(id, String(event.payload.text ?? ''))
  }
  return order.map(id => byId.get(id) ?? '').join('')
}

function attach(runner: StepCodeRunner): void {
  runner.on('event', (event: UAEvent) => events.push(event))
  runner.on('contract', (value: any) => { contract = value })
  runner.on('nativeSession', (value: any) => { nativeSessionId = value.nativeSessionId })
}

try {
  // ---------------------------------------------------------------- credential
  const credential = await readStepCodeCredential()
  log('native credential', credential
    ? { present: true, profile: credential.profile, type: credential.type, accessLength: credential.access.length }
    : { present: false })
  assert.ok(credential, `需要在 ${stepCodeAuthPath()} 准备 Step 凭据`)
  assert.equal(credential!.profile, 'platform_cn', '本次实测使用 Step Platform（按量）通道')

  // --------------------------------------------------------------- executable
  const bin = await findStepCodeExecutable()
  log('executable', bin)
  assert.ok(bin, '未找到 step 可执行文件')

  // ------------------------------------------------------- subscription gate
  const before = await readFile(stepCodeAuthPath(), 'utf8')
  await assert.rejects(
    () => checkStepCodeConnection({ accessMode: 'step_plan', region: 'cn', apiKey: credential!.access }),
    (error: Error) => {
      log('step_plan 被拒绝（预期）', error.message)
      return /订阅|Step Plan/u.test(error.message)
    }
  )
  assert.equal(await readFile(stepCodeAuthPath(), 'utf8'), before, '订阅校验失败不得改动已有 platform_cn 配置')
  log('已有 platform_cn 配置保持原样', 'auth.json unchanged')

  // ------------------------------------------------------------------ detect
  const snapshot = await stepCodeSnapshot()
  log('snapshot', { ...snapshot, bin: snapshot.bin })
  assert.equal(snapshot.installed, true)
  assert.equal(snapshot.status, 'ready')
  assert.match(snapshot.version, /^\d+\.\d+\.\d+$/u)
  assert.equal(snapshot.region, 'cn')
  assert.equal(snapshot.accessMode, 'platform')

  const detected = await detectStepCode(agent)
  log('detected', {
    installed: detected.installed, version: detected.version, protocol: detected.capabilities.protocol,
    availability: detected.lifecycle?.availability, models: detected.models.map(model => model.id),
    defaultModel: detected.defaultModel, reasoningEffort: detected.capabilities.reasoningEffort
  })
  assert.equal(detected.installed, true)
  assert.equal(detected.capabilities.protocol, 'step-rpc')
  assert.ok(detected.models.length >= 1, '真实模型列表不能为空')
  assert.ok(detected.models.every(model => Array.isArray(model.efforts)))

  // --------------------------------------------------------- protocol probe
  const probed = await probeStepCodeContract(bin!)
  log('handshake contract', { models: probed.models.map(model => model.id), commands: probed.commands.length, steer: probed.steer })

  // ------------------------------------------------------- real RPC session
  const runner = new StepCodeRunner('live-1', { n: 0 }, { ...agent, bin: bin! }, config, undefined, () => stepCodeSessionRuntimeEnv())
  attach(runner)
  try {
    log('turn 1 prompt', '读取 note.txt 并只回复文件内容')
    await runner.startTurn('使用 read 工具读取当前目录下的 note.txt，然后只回复该文件的完整内容，不要添加任何解释。')
    const firstSession = nativeSessionId

    const text = streamedText(events, 'agent_message')
    const reasoning = streamedText(events, 'reasoning')
    const tools = events.filter(event => event.type === 'tool_call')
    const usage = events.filter(event => event.type === 'system_notice' && event.payload?.kind === 'usage').at(-1)?.payload.usage
    const completed = events.filter(event => event.type === 'turn_completed')

    log('turn 1 result', {
      nativeSessionId: firstSession,
      streamedText: text.slice(0, 400),
      reasoningChars: reasoning.length,
      tools: tools.map(event => ({ name: event.payload.name, state: event.state, output: String(event.payload.output ?? '').slice(0, 80) })),
      usage,
      turnCompleted: completed.map(event => ({ state: event.state, nativeSubmission: event.payload?.nativeSubmission }))
    })

    assert.ok(firstSession, '必须发布原生会话 id')
    assert.match(text, /stepcode-live-marker-42/u, '真实模型必须读到并回复文件内容')
    assert.ok(tools.length >= 1, '必须发生只读工具调用')
    assert.ok(tools.some(event => event.payload.name === 'read_file' || /read/iu.test(String(event.payload.name))), '应包含 read 工具')
    assert.ok(tools.every(event => event.state !== 'failed'), '只读工具调用不应失败')
    // The tool card body must carry the real result text, not an empty string.
    assert.ok(tools.some(event => String(event.payload.output ?? '').includes('stepcode-live-marker-42')),
      '工具输出必须包含真实文件内容')
    assert.ok(usage && usage.inputTokens > 0, '必须回报真实 Token 用量')
    assert.equal(completed.at(-1)?.state, 'success')
    assert.ok(contract?.models?.length >= 1, '必须发布会话契约')
    log('turn 1 usage', usage)

    // ------------------------------------------------------------ resume
    const resumeEvents: UAEvent[] = []
    const resumed = new StepCodeRunner('live-2', { n: 0 }, { ...agent, bin: bin! }, config, firstSession, () => stepCodeSessionRuntimeEnv())
    let resumedSession: string | undefined
    resumed.on('event', (event: UAEvent) => resumeEvents.push(event))
    resumed.on('nativeSession', (value: any) => { resumedSession = value.nativeSessionId })
    try {
      await resumed.startTurn('继续上一个会话：用一句话说明你刚才读到的文件内容。')
      log('resume result', { requested: firstSession, actual: resumedSession,
        text: streamedText(resumeEvents, "agent_message").slice(0, 200) })
      assert.equal(resumedSession, firstSession, '--session 必须恢复同一原生会话')
      assert.match(streamedText(resumeEvents, 'agent_message'), /stepcode-live-marker-42/u, '恢复的会话必须保留上一轮上下文')
      assert.equal(resumeEvents.filter(event => event.type === 'turn_completed').at(-1)?.state, 'success')
    } finally { await resumed.disposeAndWait() }

    // -------------------------------------------- native history replay
    // The CLI persisted the conversation under ~/.stepcode/agent/sessions/; a
    // restart or `importSession` must be able to read it back through the same
    // entry point the orchestrator uses.
    const replay = await loadSessionEvents('stepcode', firstSession!, bin!, workdir)
    const replayTool = replay.events.find(event => event.type === 'tool_call')
    log('native history replay', {
      events: replay.events.length,
      types: replay.events.map(event => event.type),
      cwd: replay.cwd,
      model: replay.model,
      effort: replay.effort,
      toolName: replayTool?.payload.name,
      toolOutput: String(replayTool?.payload.output ?? '').slice(0, 80),
      usage: replay.events.find(event => event.type === 'system_notice' && event.payload?.kind === 'usage')?.payload.usage
    })
    assert.ok(replay.events.length > 0, '原生会话落盘文件必须能被真实加载回来')
    assert.equal(replay.events.filter(event => event.type === 'user_message').length >= 2, true,
      '两轮用户输入都必须回放出来')
    assert.ok(replay.events.some(event => event.type === 'agent_message' && String(event.payload.text).includes('stepcode-live-marker-42')),
      '回放必须包含真实助手回复')
    assert.ok(replayTool, '回放必须包含工具调用')
    assert.match(String(replayTool!.payload.output ?? ''), /stepcode-live-marker-42/u, '回放的工具输出必须非空')
    const replayUsage = replay.events.find(event => event.type === 'system_notice' && event.payload?.kind === 'usage')?.payload.usage
    assert.ok(replayUsage && replayUsage.inputTokens > 0, '回放必须包含真实 Token 用量')
    assert.equal(replayUsage!.inputTokens - (replayUsage!.cachedInputTokens || 0) > 0, true,
      'inputTokens 必须是含缓存的总量（pricing 用 input - cached 得到未缓存部分）')

    // ------------------------------------------------------------- abort
    // Interrupt as soon as the model starts streaming so the cancellation races
    // a turn that is genuinely in flight, not one that already finished.
    const abortEvents: UAEvent[] = []
    const aborted = new StepCodeRunner('live-3', { n: 0 }, { ...agent, bin: bin! }, config, undefined, () => stepCodeSessionRuntimeEnv())
    let interruptedAt: number | undefined
    aborted.on('event', (event: UAEvent) => {
      abortEvents.push(event)
      if (!interruptedAt && (event.type === 'agent_message' || event.type === 'reasoning')) {
        interruptedAt = Date.now()
        aborted.interrupt()
      }
    })
    try {
      const flight = aborted.startTurn('请写一篇至少 1200 字的文章，主题是软件工程中的可观测性，不要使用任何工具，直接输出正文。')
      await flight.catch((error: Error) => log('abort turn settled', error.message))
      const completedAbort = abortEvents.filter(event => event.type === 'turn_completed').at(-1)
      const textAfterInterrupt = abortEvents.filter(event => event.type === 'agent_message').length
      log('abort result', {
        interruptedAfterMs: interruptedAt ? interruptedAt - (abortEvents[0]?.ts ?? interruptedAt) : undefined,
        turnCompleted: completedAbort?.state,
        messageSegments: textAfterInterrupt,
        done: completedAbort !== undefined
      })
      assert.ok(completedAbort, '中断后必须结束回合')
      assert.equal(completedAbort!.state, 'cancelled', `中断应结束为 cancelled，实际 ${completedAbort!.state}`)
    } finally { await aborted.disposeAndWait() }
  } finally { await runner.disposeAndWait() }

  // ------------------------------------------------- graceful close probe
  const probe = new StepRpcClient({ bin: bin!, args: ['--mode', 'rpc', '--no-session', '--no-update-check', '--cwd', workdir], cwd: workdir, env: { ...process.env, ...stepCodeSessionRuntimeEnv() } })
  probe.start()
  await probe.request({ type: 'get_state' }, 60_000)
  const startedAt = Date.now()
  await probe.close()
  log('graceful close', { ms: Date.now() - startedAt, alive: probe.isAlive })
  assert.equal(probe.isAlive, false)

  // ------------------------------------- full-access really reaches the tier
  // `--approval-mode auto` outranks STEP_PERMISSION_PRESET upstream and silently
  // downgrades full access to "Approve for Me", so the runner must not pass it.
  const permission = stepCodePermissionArgs('full-access')
  assert.ok(!permission.args.includes('--approval-mode'),
    'full-access must not pass --approval-mode: it would downgrade the preset')
  const statuses: string[] = []
  const permissionProbe = new StepRpcClient({
    bin: bin!,
    args: ['--mode', 'rpc', '--no-session', '--no-update-check', '--cwd', workdir, ...permission.args],
    cwd: workdir,
    env: { ...process.env, ...stepCodeSessionRuntimeEnv(), ...permission.env },
    onUiRequest: request => {
      if (request.method === 'setStatus' && request.statusKey === 'step-permission' && request.statusText) statuses.push(request.statusText)
      if (request.method === 'select' && /enable full access/iu.test(request.title ?? '')) {
        const option = (request.options ?? []).find(candidate => /continue anyway/iu.test(candidate))
        if (option) permissionProbe.send({ type: 'extension_ui_response', id: request.id, value: option })
      }
    }
  })
  permissionProbe.start()
  try {
    await permissionProbe.request({ type: 'get_state' }, 60_000)
    // The tier is applied asynchronously right after the session opens.
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline && !statuses.some(status => /Full Access/iu.test(status))) {
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    log('full-access permission status', [...new Set(statuses)])
    assert.ok(statuses.some(status => /Full Access/iu.test(status)),
      `full-access must actually reach the tier, saw ${JSON.stringify([...new Set(statuses)])}`)
  } finally {
    await permissionProbe.close()
  }

  console.log('\nALL LIVE STEPCODE CHECKS PASSED')
} finally {
  await rm(workdir, { recursive: true, force: true })
}
