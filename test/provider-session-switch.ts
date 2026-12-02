import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionStore } from '../src/main/sessionStore'
import { Orchestrator } from '../src/main/orchestrator'
import { assistantInitialization, configureAssistantContextRuntime, prepareAssistantInitialization } from '../src/main/assistant/context'
import {
  handoffTokenEstimate,
  latestContextTokens,
  providerIdentity,
  providerSwitchHandoffBudget,
  providerSwitchHandoffContext,
  providerSwitchHandoffPrompt,
  providerSwitchPlan
} from '../src/shared/providerSwitch'
import type { ProviderSwitchHandoff } from '../src/shared/providerSwitch'
import type { Session, SessionConfig } from '../src/shared/types'

const root = await mkdtemp(join(tmpdir(), 'ua-provider-switch-contract-'))
const previous: SessionConfig = { agentId: 'mcode', model: 'm:provider-a:model-a:u', workdir: root, permissionMode: 'ask' }
const next: SessionConfig = { ...previous, model: 'm:provider-b:model-b:u' }
const handoff: ProviderSwitchHandoff = {
  sessionId: 'source-session', nativeId: 'source-native', title: '原任务',
  content: '## goal\n\n继续实现目标\n\n需要完整历史时回到原会话查询。', createdAt: Date.now()
}
try {
  const cross = providerSwitchPlan(previous, next)
  assert.equal(cross.required, false, 'verified MiniMax provider switches reuse the native session')
  assert.equal(cross.strategy, 'reuse-session')
  assert.equal(cross.sourceProvider, 'mcode:provider-a')
  assert.equal(cross.targetProvider, 'mcode:provider-b')
  assert.equal(providerSwitchPlan(previous, { ...previous, model: 'm:provider-a:model-c:u' }).strategy, 'none',
    'same provider model changes keep the native session')
  assert.equal(providerSwitchPlan({ ...previous, agentId: 'kimi', model: 'a/model' }, { ...previous, agentId: 'kimi', model: 'b/model' }).required, false,
    'verified provider-session reuse does not create a new session')
  assert.equal(providerIdentity({ ...previous, agentId: 'kimi', model: 'a/model' }), 'kimi:a')
  assert.equal(latestContextTokens([{ type: 'system_notice', payload: { usage: { contextTokens: 42 } } }]), 42)
  assert.throws(() => providerSwitchHandoffBudget(0), /不可用/)
  assert.equal(providerSwitchHandoffBudget(100000), 10000)
  assert.equal(handoffTokenEstimate('a'.repeat(20000)), 10000, 'the conservative UTF-8 estimate is bounded')
  assert.equal(handoffTokenEstimate('a'.repeat(20001)), 10001)
  const prompt = providerSwitchHandoffPrompt(handoff, 10000)
  assert.match(prompt, /10000 tokens/)
  assert.match(prompt, /回到原会话查询/)
  const context = providerSwitchHandoffContext(handoff)
  assert.match(context, /source-session/)
  assert.match(context, /source-native/)
  assert.match(context, /继续实现目标/)

  const store = new SessionStore(join(root, 'sessions.json'))
  const session: Session = { id: 'target-session', title: '原任务 · 新模型', status: 'draft', createdAt: Date.now(),
    config: next, providerSwitchHandoff: handoff }
  store.save([session])
  const loaded = new SessionStore(join(root, 'sessions.json')).load()[0]
  assert.deepEqual(loaded.providerSwitchHandoff, handoff, 'handoff survives persistence')
  configureAssistantContextRuntime(id => id === session.id ? loaded : undefined, () => {})
  await prepareAssistantInitialization(loaded)
  const initialization = assistantInitialization(session.id)
  assert.match(initialization, /provider_switch_handoff/)
  assert.match(initialization, /source-session/)
  assert.match(initialization, /继续实现目标/)
  assert.match(initialization, /回到原会话查询/)

  const kimiAgent = {
    id: 'kimi', name: 'Kimi Code', adapter: 'kimi', bin: '/usr/bin/true', builtin: true, icon: 'kimi',
    models: [
      { id: 'a/model', label: 'A', efforts: [], contextWindow: 200000 },
      { id: 'b/model', label: 'B', efforts: [], contextWindow: 100000 }
    ],
    capabilities: { modelSelect: true, reasoningEffort: false, permissionModes: [] }
  } as const
  const thresholdRoot = join(root, 'threshold')
  const thresholdStore = new SessionStore(join(thresholdRoot, 'sessions.json'))
  const equalSession: Session = { id: 'equal-session', title: 'Equal', status: 'idle', createdAt: Date.now(),
    nativeSessionId: 'equal-native', config: { agentId: 'kimi', model: 'a/model', workdir: thresholdRoot } }
  const overSession: Session = { id: 'over-session', title: 'Over', status: 'idle', createdAt: Date.now(),
    nativeSessionId: 'over-native', config: { agentId: 'kimi', model: 'a/model', workdir: thresholdRoot } }
  thresholdStore.save([equalSession, overSession])
  const orchestrator = new Orchestrator(() => kimiAgent as any, thresholdStore, join(thresholdRoot, 'artifacts'), join(thresholdRoot, 'logs'))
  try {
    orchestrator.loadPersisted()
    const equal = orchestrator.getSessionById('equal-session')!
    const over = orchestrator.getSessionById('over-session')!
    let compactions = 0
    ;(orchestrator as any).compactSession = async (id: string) => {
      compactions++
      ;(orchestrator as any).events.set(id, [{ type: 'system_notice', payload: { usage: { contextTokens: 50000 } } }])
    }
    ;(orchestrator as any).events.set(equal.id, [{ type: 'system_notice', payload: { usage: { contextTokens: 100000 } } }])
    await orchestrator.updateSessionConfig(equal.id, { model: 'b/model' })
    assert.equal(compactions, 0, 'equal to the target window must switch without compaction')
    assert.equal(equal.config.model, 'b/model')
    ;(orchestrator as any).events.set(over.id, [{ type: 'system_notice', payload: { usage: { contextTokens: 100001 } } }])
    await orchestrator.updateSessionConfig(over.id, { model: 'b/model' })
    assert.equal(compactions, 1, 'one token over the target window compacts with the source model first')
    assert.equal(over.config.model, 'b/model')
  } finally {
    orchestrator.disposeAll()
  }

  console.log('provider-session-switch: classification, 10% boundary, persistence and first-turn handoff context passed')
} finally {
  configureAssistantContextRuntime(() => undefined, () => {})
  await rm(root, { recursive: true, force: true })
}
