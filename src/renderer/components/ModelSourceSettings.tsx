import { useEffect, useRef, useState, type MutableRefObject } from 'react'
import { AgentIcon } from './AgentIcon'
import { ProviderIcon } from './ProviderIcon'
import { UiIcon, RefreshIcon } from './Icons'
import { ModelSourceQuotaView } from './ModelSourceQuota'
import { ModelSourceQuotaEditor } from './ModelSourceQuotaEditor'
import { modelSourceConsoleUrl, validateSourceConsoleUrl } from '@shared/modelSourceQuota'
import {
  MODEL_SOURCE_TEMPLATES,
  MODEL_PROTOCOL_NAMES,
  modelSourcePlanId,
  modelSourceConnectionIdentity,
  modelSourceSupportsAgent,
  officialSourceContextWindow,
  sourceDraft,
  preferredSourceEndpoint,
  sourceModelsForEndpoint,
  validateModelSource,
  type ModelSourceBindingInput,
  type ModelProtocol,
  type ModelSource,
  type ModelSourceInput,
  type ModelSourcesSnapshot,
  type SourceEndpoint,
  type SourceConnectionTest
} from '@shared/modelSources'
import type { AgentDef } from '@shared/types'

export interface ModelSourceOpenTarget { sourceId: string; openQuotaQuery?: boolean; key: number }
type BindingDraft = ModelSourceBindingInput
type DetailTab = 'models' | 'agents'

const sourceIcon = (id: string, size = 22) =>
  ['deepseek', 'glm', 'mimo', 'kimi', 'ark-coding-plan'].includes(id)
    ? <ProviderIcon id={id as 'glm'} size={size} />
    : id === 'trae'
      ? <AgentIcon agentId="traex" size={size} />
      : <UiIcon name="plug" size={size} />

const publicDraft = (source: ModelSource): ModelSourceInput => ({
  id: source.id,
  name: source.name,
  preset: source.preset,
  plan: source.plan,
  consoleUrl: source.consoleUrl,
  quotaQuery: source.quotaQuery,
  enabled: source.enabled,
  endpoints: structuredClone(source.endpoints),
  models: structuredClone(source.models)
})

const formatContextWindow = (value?: number): string => {
  if (!value) return '默认'
  if (value >= 1_000_000) {
    const m = value / 1_000_000
    return `${Number.isInteger(m) ? m : m.toFixed(2).replace(/\.?0+$/, '')}M`
  }
  if (value >= 1_000) {
    const k = value / 1_000
    return `${Number.isInteger(k) ? k : k.toFixed(1).replace(/\.0$/, '')}K`
  }
  return String(value)
}

const shortProtocol = (protocol: ModelProtocol): string =>
  protocol === 'anthropic-messages'
    ? 'Anthropic'
    : protocol === 'openai-responses'
      ? 'OpenAI Responses'
      : 'OpenAI Chat'

const endpointHost = (endpoints: SourceEndpoint[]): string => {
  const first = endpoints.find(endpoint => endpoint.baseUrl.trim())?.baseUrl.trim()
  if (!first) return '未配置端点'
  try {
    const url = new URL(first)
    return `${url.host}${url.pathname.replace(/\/+$/, '')}`
  } catch {
    return first.replace(/^https?:\/\//, '')
  }
}

export function ModelSourceSettings({
  onModelsChanged,
  navigationGuard,
  initialTarget,
  hideTitle = false
}: {
  onModelsChanged: () => Promise<void>
  navigationGuard: MutableRefObject<(() => boolean) | null>
  initialTarget?: ModelSourceOpenTarget
  hideTitle?: boolean
}): JSX.Element {
  const [snapshot, setSnapshot] = useState<ModelSourcesSnapshot>()
  const [agents, setAgents] = useState<AgentDef[]>([])
  const [draft, setDraft] = useState<ModelSourceInput>()
  const [draftRevision, setDraftRevision] = useState<string>()
  const [bindings, setBindings] = useState<BindingDraft[]>([])
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [activeTab, setActiveTab] = useState<DetailTab>('models')
  const [endpointsOpen, setEndpointsOpen] = useState(false)
  const [modelSearch, setModelSearch] = useState('')
  const [addingModel, setAddingModel] = useState(false)
  const [modelInput, setModelInput] = useState('')
  const [editingContextId, setEditingContextId] = useState<string | null>(null)
  const [editingContextInitial, setEditingContextInitial] = useState<number | undefined>()
  const [expandedAgents, setExpandedAgents] = useState<Record<string, boolean>>({})
  const [reveal, setReveal] = useState(false)
  const [revealedKey, setRevealedKey] = useState('')
  const [editingName, setEditingName] = useState(false)
  const [nameInput, setNameInput] = useState('')
  const [connectionTest, setConnectionTest] = useState<SourceConnectionTest>()
  const [queryFeedback, setQueryFeedback] = useState<{ state: 'connected' | 'partial' | 'failed'; message: string }>()
  const [reload, setReload] = useState(0)
  const [quotaBusy, setQuotaBusy] = useState<string[]>([])
  const [configureQuery, setConfigureQuery] = useState(false)
  const [quotaDirty, setQuotaDirty] = useState(false)
  const [quotaSaving, setQuotaSaving] = useState(false)
  const [configureConsole, setConfigureConsole] = useState(false)
  const [consoleInput, setConsoleInput] = useState('')
  const [quotaError, setQuotaError] = useState('')
  const appliedTargetKey = useRef<number | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    void Promise.all([window.uniagent.getModelSources(), window.uniagent.getLifecycleSnapshot()])
      .then(([nextSnapshot, nextAgents]) => {
        if (cancelled) return
        setSnapshot(nextSnapshot)
        setAgents(nextAgents)
        setError(nextSnapshot.error || '')
        void window.uniagent.refreshModelSourceQuotas()
          .then(value => { if (!cancelled) setSnapshot(value) })
          .catch(() => { if (!cancelled) setQuotaError('额度查询失败，请稍后重试') })
      })
      .catch(err => { if (!cancelled) setError(String(err.message || err)) })
    const unsubscribe = window.uniagent.onModelSourcesChanged(nextSnapshot => {
      if (!cancelled) setSnapshot(nextSnapshot)
    })
    return () => { cancelled = true; unsubscribe() }
  }, [reload])

  useEffect(() => {
    navigationGuard.current = () =>
      !busy && !quotaSaving && (!(dirty || quotaDirty) || window.confirm('尚有未保存修改，确认离开？'))
    return () => { navigationGuard.current = null }
  }, [dirty, quotaDirty, busy, quotaSaving])

  useEffect(() => {
    if (!draft) setDraftRevision(undefined)
    else setDraftRevision(current => current ?? snapshot?.revision)
  }, [!!draft, snapshot?.revision])

  const resetDetailTransient = (nextPreset?: ModelSourceInput['preset']) => {
    setActiveTab('models')
    setEndpointsOpen(nextPreset === 'custom')
    setModelSearch('')
    setAddingModel(false)
    setModelInput('')
    setEditingContextId(null)
    setExpandedAgents({})
    setEditingName(false)
    setReveal(false)
    setRevealedKey('')
    setQueryFeedback(undefined)
    setConfigureQuery(false)
    setQuotaDirty(false)
    setConfigureConsole(false)
    setQuotaError('')
    setError('')
    setNotice('')
  }

  const update = (value: ModelSourceInput) => {
    const connectionChanged = !!draft && modelSourceConnectionIdentity(draft) !== modelSourceConnectionIdentity(value)
    if (connectionChanged) {
      setReveal(false)
      setRevealedKey('')
      setQueryFeedback(undefined)
    }
    if (
      draft?.apiKey !== value.apiKey ||
      connectionChanged ||
      (connectionTest &&
        JSON.stringify(draft?.models.find(model => model.id === connectionTest.modelId)?.routes) !==
          JSON.stringify(value.models.find(model => model.id === connectionTest.modelId)?.routes))
    ) {
      setConnectionTest(undefined)
    }
    setDraft(value)
    setDirty(true)
    setError('')
    setNotice('')
  }

  const refreshQuota = async (sourceId: string) => {
    if (quotaBusy.includes(sourceId)) return
    setQuotaBusy(ids => [...ids, sourceId])
    setQuotaError('')
    try {
      setSnapshot(await window.uniagent.refreshModelSourceQuotas(sourceId, true))
    } catch {
      setQuotaError('额度查询失败，请稍后重试')
    } finally {
      setQuotaBusy(ids => ids.filter(id => id !== sourceId))
    }
  }

  const openConsole = (url: string) => {
    void window.uniagent.openExternal(url).catch(() => setQuotaError('控制台未能打开，请重试'))
  }

  const open = (source: ModelSource) => {
    resetDetailTransient(source.preset)
    setDraftRevision(snapshot?.revision)
    setDraft(publicDraft(source))
    setBindings(
      (snapshot?.bindings || [])
        .filter(binding => binding.sourceId === source.id && modelSourceSupportsAgent(source, binding.agentId))
        .map(({ agentId, enabled, endpointId, modelIds }) => ({ agentId, enabled, endpointId, modelIds: [...modelIds] }))
    )
    setDirty(false)
    setConnectionTest(source.connectionTest)
  }

  useEffect(() => {
    if (!snapshot || !initialTarget || appliedTargetKey.current === initialTarget.key) return
    appliedTargetKey.current = initialTarget.key
    const source = snapshot.sources.find(item => item.id === initialTarget.sourceId)
    if (!source) return
    open(source)
    if (initialTarget.openQuotaQuery) setConfigureQuery(true)
  }, [snapshot, initialTarget])

  const back = () => {
    if (navigationGuard.current?.() === false) return
    setDraft(undefined)
    resetDetailTransient()
    setDirty(false)
    setConnectionTest(undefined)
  }

  const run = async (label: string, task: () => Promise<void>, onFailure?: (message: string) => void) => {
    if (busy) return
    setBusy(label)
    setError('')
    setNotice('')
    try {
      await task()
    } catch (err: any) {
      const message = err.message || '操作未完成，请重试'
      if (onFailure) onFailure(message)
      else setError(message)
    } finally {
      setBusy('')
    }
  }

  const save = () => run('正在保存并应用…', async () => {
    if (!draft || !snapshot) return
    const value = validateModelSource(draft)
    // Deselecting every model for an enabled Agent cleanly disables that Agent binding on save.
    const normalizedBindings = bindings.map(binding =>
      binding.enabled && binding.modelIds.length === 0 ? { ...binding, enabled: false, modelIds: [] } : binding
    )
    const saved = await window.uniagent.saveModelSource({
      source: value,
      bindings: normalizedBindings,
      expectedRevision: draftRevision ?? snapshot.revision,
      operationId: crypto.randomUUID()
    })
    setConfigureQuery(false)
    setQuotaDirty(false)
    setSnapshot(saved)
    const source = saved.sources.find(item => item.id === draft.id) || saved.sources.at(-1)
    if (source) {
      setDraft(publicDraft(source))
      setBindings(
        saved.bindings
          .filter(binding => binding.sourceId === source.id && modelSourceSupportsAgent(source, binding.agentId))
          .map(({ agentId, enabled, endpointId, modelIds }) => ({ agentId, enabled, endpointId, modelIds: [...modelIds] }))
      )
      setDraftRevision(saved.revision)
      setDirty(false)
      setReveal(false)
      setRevealedKey('')
      setEditingContextId(null)
      setConnectionTest(source.connectionTest ?? connectionTest)
    }
    setNotice(
      saved.statuses.some(status => status.sourceId === source?.id && ['failed', 'conflict'].includes(status.state))
        ? '来源已保存，部分 Agent 尚未生效。'
        : '来源已保存。'
    )
    await onModelsChanged()
    setAgents(await window.uniagent.getLifecycleSnapshot())
  })

  const retry = (id?: string) => run('正在应用…', async () => {
    setSnapshot(await window.uniagent.applyModelSources(id))
    await onModelsChanged()
  })

  const revertDraft = () => {
    if (!savedSource) return
    open(savedSource)
  }

  const toggleKey = () => {
    if (reveal) {
      setReveal(false)
      setRevealedKey('')
      return
    }
    if (draft?.apiKey || !draft?.id || !savedCredential) {
      setReveal(true)
      return
    }
    void run('正在读取密钥…', async () => {
      setRevealedKey(await window.uniagent.revealModelSourceCredential(
        draft.id!,
        draft.endpoints[0].id,
        modelSourceConnectionIdentity(draft)
      ))
      setReveal(true)
    })
  }

  const test = () => run('正在测试连接…', async () => {
    if (!draft) return
    let source = draft
    let endpointId = source.endpoints[0]?.id || ''
    let modelId = ''
    const started = Date.now()
    setConnectionTest(undefined)
    try {
      if (source.preset === 'trae') {
        source = {
          ...await window.uniagent.connectEnterpriseModelSource(),
          id: draft.id,
          name: draft.name,
          enabled: draft.enabled,
          consoleUrl: draft.consoleUrl
        }
        update(source)
        endpointId = source.endpoints[0]?.id || ''
      }
      modelId = source.models.find(model => model.routes.some(route => route.endpointId === endpointId))?.id || ''
      if (!modelId) throw new Error('未获取到可验证的模型，请检查连接后重试')
      setConnectionTest(await window.uniagent.testModelSource(source, endpointId, modelId))
    } catch (err: any) {
      setConnectionTest({
        state: 'failed',
        endpointId,
        modelId,
        checkedAt: Date.now(),
        elapsedMs: Date.now() - started,
        message: err.message || '连接请求未完成'
      })
    }
  })

  const query = () => run('正在查询模型…', async () => {
    if (!draft) return
    setQueryFeedback(undefined)
    const queried = await Promise.allSettled(
      (draft.preset === 'trae' ? draft.endpoints.slice(0, 1) : draft.endpoints).map(async endpoint => ({
        endpointId: endpoint.id,
        models: await window.uniagent.queryModelSource(draft, endpoint.id)
      }))
    )
    const successful = queried.filter(
      (result): result is PromiseFulfilledResult<{ endpointId: string; models: ModelSource['models'] }> =>
        result.status === 'fulfilled'
    )
    if (!successful.length) {
      throw (queried.find(result => result.status === 'rejected') as PromiseRejectedResult | undefined)?.reason ||
        new Error('模型目录查询失败，可手工添加模型')
    }
    const refreshed = new Set(
      draft.preset === 'trae'
        ? draft.endpoints.map(endpoint => endpoint.id)
        : successful.map(result => result.value.endpointId)
    )
    const merged = structuredClone(draft.models).map(model => ({
      ...model,
      routes: model.routes.filter(route => !refreshed.has(route.endpointId))
    }))
    for (const model of successful.flatMap(result => result.value.models)) {
      const previous = merged.find(item => item.id === model.id)
      if (previous) {
        const endpoints = new Set(model.routes.map(route => route.endpointId))
        previous.routes = [...previous.routes.filter(route => !endpoints.has(route.endpointId)), ...model.routes]
        const capabilities = { ...model.capabilities, ...previous.capabilities }
        previous.capabilities = capabilities
        previous.maxContextWindow = model.maxContextWindow ?? previous.maxContextWindow
        const limit = officialSourceContextWindow(draft, model.id) ?? previous.maxContextWindow
        if (limit && capabilities.contextWindow && capabilities.contextWindow > limit) {
          capabilities.contextWindow = limit
        }
      } else {
        merged.push(model)
      }
    }
    const models = merged.filter(model => model.routes.length)
    setBindings(
      bindings.map(binding => {
        const ids = sourceModelsForEndpoint({ models }, binding.endpointId).map(model => model.id)
        const modelIds = binding.modelIds.filter(id => ids.includes(id))
        return { ...binding, modelIds, enabled: binding.enabled && !!modelIds.length }
      })
    )
    update({ ...draft, models })
    setQueryFeedback({
      state: successful.length < queried.length ? 'partial' : 'connected',
      message: successful.length < queried.length ? '部分查询失败 · 已保留原配置' : `已同步 · ${models.length} 个模型`
    })
  }, message => setQueryFeedback({ state: 'failed', message: `查询失败 · ${message}` }))

  const editEndpoint = (id: string, value: Partial<SourceEndpoint>) => {
    if (!draft) return
    update({
      ...draft,
      endpoints: draft.endpoints.map(endpoint => (endpoint.id === id ? { ...endpoint, ...value } : endpoint))
    })
  }

  const removeEndpoint = (id: string) => {
    if (!draft || draft.endpoints.length <= 1) return
    const nextEndpoints = draft.endpoints.filter(endpoint => endpoint.id !== id)
    const nextModels = draft.models
      .map(model => ({ ...model, routes: model.routes.filter(route => route.endpointId !== id) }))
      .filter(model => model.routes.length)
    update({ ...draft, endpoints: nextEndpoints, models: nextModels })
  }

  const bind = (agentId: string, enabled: boolean) => {
    if (!draft) return
    const previous = bindings.find(binding => binding.agentId === agentId)
    const endpoint = draft.endpoints.find(ep => ep.id === previous?.endpointId) ?? preferredSourceEndpoint(draft, agentId)
    if (!endpoint) return
    const models = sourceModelsForEndpoint(draft, endpoint.id).map(model => model.id)
    const nextModelIds =
      previous?.endpointId === endpoint.id && previous.modelIds.length
        ? previous.modelIds.filter(model => models.includes(model))
        : models
    setBindings([
      ...bindings.filter(binding => binding.agentId !== agentId),
      { agentId, enabled, endpointId: endpoint.id, modelIds: nextModelIds }
    ])
    if (!enabled) setExpandedAgents(current => ({ ...current, [agentId]: false }))
    setDirty(true)
  }

  const setAgentModels = (agentId: string, modelIds: string[]) => {
    setBindings(current =>
      current.map(value => (value.agentId === agentId ? { ...value, modelIds } : value))
    )
    setDirty(true)
  }

  const toggleAgentModel = (agentId: string, modelId: string) => {
    setBindings(current =>
      current.map(value => {
        if (value.agentId !== agentId) return value
        const exists = value.modelIds.includes(modelId)
        return {
          ...value,
          modelIds: exists ? value.modelIds.filter(id => id !== modelId) : [...value.modelIds, modelId]
        }
      })
    )
    setDirty(true)
  }

  const addModel = () => {
    if (!draft || !modelInput.trim()) return
    const id = modelInput.trim()
    try {
      const next = validateModelSource({
        ...draft,
        models: [
          ...draft.models,
          { id, label: id, routes: draft.endpoints.map(endpoint => ({ endpointId: endpoint.id, upstreamModel: id })) }
        ]
      })
      update(next)
      setModelInput('')
      setAddingModel(false)
    } catch (err: any) {
      setError(err.message)
    }
  }

  const removeModel = (modelId: string) => {
    if (!draft) return
    update({ ...draft, models: draft.models.filter(value => value.id !== modelId) })
    setBindings(
      bindings.map(binding => {
        const nextIds = binding.modelIds.filter(id => id !== modelId)
        return { ...binding, modelIds: nextIds, enabled: binding.enabled && nextIds.length > 0 }
      })
    )
  }

  const stateLabel = (id: string) => {
    const rows = snapshot?.statuses.filter(status => status.sourceId === id) || []
    if (rows.some(status => ['failed', 'conflict'].includes(status.state))) return '部分失败'
    if (rows.some(status => status.state === 'applying')) return '应用中'
    if (rows.some(status => status.state === 'applied')) return '已应用'
    return '待应用'
  }

  const stateKind = (source: ModelSource): 'ok' | 'failed' | 'off' => {
    if (!source.enabled) return 'off'
    const rows = snapshot?.statuses.filter(status => status.sourceId === source.id) || []
    if (rows.some(status => ['failed', 'conflict'].includes(status.state))) return 'failed'
    if (rows.some(status => status.state === 'applied')) return 'ok'
    return 'off'
  }

  if (!snapshot) {
    return (
      <div className="model-source-settings">
        <div className="set-detail-sub" role="status">{error || '正在读取模型数据源…'}</div>
        {error && <button className="set-mini-btn" onClick={() => setReload(value => value + 1)}>重试</button>}
      </div>
    )
  }

  const testing = busy === '正在测试连接…'
  const querying = busy === '正在查询模型…'
  const enterprise = draft?.preset === 'trae'
  const connectionState = testing
    ? '验证中'
    : connectionTest?.state === 'connected'
      ? '已连接'
      : connectionTest?.state === 'failed'
        ? '连接失败'
        : '待验证'

  const finishName = (shouldSave: boolean) => {
    if (shouldSave && draft && nameInput.trim() && nameInput.trim() !== draft.name) {
      update({ ...draft, name: nameInput.trim() })
    }
    setEditingName(false)
  }

  const savedSource = snapshot.sources.find(source => source.id === draft?.id)
  const savedCredential =
    !!draft &&
    !!savedSource?.hasCredential &&
    modelSourceConnectionIdentity(draft) === modelSourceConnectionIdentity(savedSource)
  const quotaFor = (source: ModelSource) => ({
    ...(snapshot.quotas?.[source.id] ?? { status: 'unsupported' as const }),
    ...(quotaBusy.includes(source.id) ? { refreshing: true } : {})
  })
  const quotaMatches =
    !!draft &&
    !!savedSource &&
    !draft.apiKey &&
    modelSourceConnectionIdentity(draft) === modelSourceConnectionIdentity(savedSource)

  const configure = () => {
    if (quotaDirty || quotaSaving) {
      setQuotaError('请先保存或取消额度查询编辑，再设置控制台地址')
      return
    }
    setConsoleInput(draft?.consoleUrl || '')
    setConfigureConsole(true)
  }

  const supportedAgents = draft
    ? agents
        .filter(agent => modelSourceSupportsAgent(draft, agent.id))
        .sort(
          (a, b) =>
            ['codex', 'claude', 'deepseek', 'kimi', 'zcode', 'mcode'].indexOf(a.id) -
            ['codex', 'claude', 'deepseek', 'kimi', 'zcode', 'mcode'].indexOf(b.id)
        )
    : []

  const unsupportedAgents = draft
    ? agents.filter(agent => !supportedAgents.some(supported => supported.id === agent.id))
    : []

  const currentTemplate = draft ? MODEL_SOURCE_TEMPLATES.find(template => template.id === draft.preset) : undefined
  const activePlanId = draft ? modelSourcePlanId(draft) ?? '' : ''
  const enabledAgentCount = supportedAgents.filter(agent => bindings.some(b => b.agentId === agent.id && b.enabled)).length
  const hasFailedBinding = !!draft?.id && snapshot.statuses.some(s => s.sourceId === draft.id && ['failed', 'conflict'].includes(s.state))

  const switchPlan = (planId: string) => {
    if (!draft || planId === activePlanId) return
    const next = sourceDraft(draft.preset, planId)
    const defaultName = sourceDraft(draft.preset, draft.plan).name
    update({
      ...next,
      id: draft.id,
      name:
        draft.name === defaultName || (draft.preset === 'ark-coding-plan' && draft.name === '字节方舟 Coding Plan')
          ? next.name
          : draft.name
    })
    setBindings([])
    setQueryFeedback(undefined)
  }

  const filteredModels = draft
    ? draft.models.filter(model => {
        if (!modelSearch.trim()) return true
        const needle = modelSearch.trim().toLowerCase()
        return model.label.toLowerCase().includes(needle) || model.id.toLowerCase().includes(needle)
      })
    : []

  const openNewSource = () => {
    const next = sourceDraft('deepseek')
    resetDetailTransient(next.preset)
    setDraft(next)
    setBindings([])
    setDirty(true)
    setConnectionTest(undefined)
  }

  const authLabel = (auth: SourceEndpoint['auth']) =>
    auth === 'bearer' ? 'Bearer' : auth === 'x-api-key' ? 'x-api-key' : '无需认证'

  const distinctProtocols = draft
    ? Array.from(new Set(draft.endpoints.map(ep => shortProtocol(ep.protocol))))
    : []

  const distinctAuth = draft
    ? Array.from(new Set(draft.endpoints.map(ep => authLabel(ep.auth)))).join(' / ')
    : ''

  return (
    <div className={`model-source-settings ms-redesign${draft ? ' ms-in-detail' : ''}`}>
      {!draft ? (
        /* ==================== List Overview ==================== */
        <>
          <header className={`ms-page-head${hideTitle ? ' compact' : ''}`}>
            <div className="ms-head-left">
              {hideTitle ? (
                <span className="ms-section-meta">已添加 {snapshot.sources.length} 个数据源</span>
              ) : (
                <>
                  <h2>模型配置</h2>
                  <span className="ms-head-count">{snapshot.sources.length} 个来源</span>
                </>
              )}
            </div>
            <button type="button" className="ms-btn primary" onClick={openNewSource}>
              <UiIcon name="plus" size={13} />
              <span>添加数据源</span>
            </button>
          </header>

          {error && (
            <div className="update-alert" role="alert">
              <div className="update-alert-body">
                <div className="update-alert-title">{error}</div>
              </div>
            </div>
          )}
          {quotaError && <div className="model-source-quota-error" role="alert">{quotaError}</div>}

          <section className="ms-source-list" aria-label="已添加的数据源">
            {!snapshot.sources.length && <div className="ms-empty">尚未添加数据源</div>}
            {snapshot.sources.map(source => {
              const kind = stateKind(source)
              const boundAgents = snapshot.bindings.filter(
                binding => binding.sourceId === source.id && binding.enabled && modelSourceSupportsAgent(source, binding.agentId)
              )
              return (
                <div className="row quota-source-row ms-source-row" key={source.id}>
                  <button type="button" className="rowlink quota-source-name ms-source-open" onClick={() => open(source)}>
                    <span className="ms-source-icon">{sourceIcon(source.preset, 22)}</span>
                    <span className="r-main">
                      <span className="r-label">
                        <span>{source.name}</span>
                        {source.preset === 'trae' && <span className="ms-inline-tag">企业</span>}
                      </span>
                      <span className="r-sub ms-source-sub">
                        <span className={`ms-state-dot ${kind}`}>
                          <i />
                          {source.enabled ? stateLabel(source.id) : '已停用'}
                        </span>
                        <span className="ms-sep">·</span>
                        <span>{source.models.length} 个模型</span>
                      </span>
                    </span>
                  </button>

                  {source.preset === 'trae' ? (
                    <div className="quota-summary" aria-hidden="true" />
                  ) : (
                    <ModelSourceQuotaView
                      compact
                      singleAccount={source.preset === 'deepseek'}
                      quota={quotaFor(source)}
                      consoleUrl={modelSourceConsoleUrl(source)}
                      onConsole={openConsole}
                      onQueryConfigure={() => { open(source); setConfigureQuery(true) }}
                      onConfigure={() => { open(source); setConsoleInput(source.consoleUrl || ''); setConfigureConsole(true) }}
                    />
                  )}

                  <div
                    className="model-source-agent-tags ms-agent-stack"
                    title={boundAgents.map(b => agents.find(a => a.id === b.agentId)?.name || b.agentId).join('、')}
                  >
                    {boundAgents.map(binding => {
                      const agentName = agents.find(agent => agent.id === binding.agentId)?.name || binding.agentId
                      return (
                        <span key={binding.agentId} className="ms-agent-icon-chip" title={agentName} aria-label={agentName}>
                          <AgentIcon agentId={binding.agentId} size={17} />
                        </span>
                      )
                    })}
                  </div>

                  <button
                    type="button"
                    className="quota-chevron"
                    aria-label={`打开 ${source.name}`}
                    onClick={() => open(source)}
                  >
                    <UiIcon name="chevron-right" size={15} />
                  </button>
                </div>
              )
            })}
          </section>

          <footer className="ms-gateway-strip">
            <div className="ms-gateway-info">
              <span className={`ms-state-dot ${snapshot.gateway === 'running' ? 'ok' : snapshot.gateway === 'error' ? 'failed' : 'off'}`}>
                <i />
              </span>
              <span>模型接入服务</span>
              <span className="ms-sep">·</span>
              <span className="ms-faint">
                {({ stopped: '未启动', starting: '启动中', running: '运行中', error: '启动失败' })[snapshot.gateway]}
              </span>
            </div>
            <button type="button" className="ms-btn ghost sm" disabled={!!busy} onClick={() => void retry()}>
              <RefreshIcon size={13} />
              <span>重新应用</span>
            </button>
          </footer>
        </>
      ) : (
        /* ==================== Source Detail ==================== */
        <fieldset disabled={!!busy} className="model-source-form">
          <button type="button" className="ms-crumb" onClick={back} disabled={!!busy}>
            <UiIcon name="chevron-left" size={14} />
            <span>返回数据源</span>
          </button>

          {!draft.id && (
            <div className="model-source-presets ms-presets" role="group" aria-label="选择数据源预设">
              {MODEL_SOURCE_TEMPLATES.map(template => (
                <button
                  key={template.id}
                  type="button"
                  className={`model-source-preset ms-preset${draft.preset === template.id ? ' selected' : ''}`}
                  onClick={() => {
                    const next = sourceDraft(template.id)
                    update(next)
                    setBindings([])
                    setEndpointsOpen(template.id === 'custom')
                    setQueryFeedback(undefined)
                  }}
                >
                  {sourceIcon(template.id, 18)}
                  <span>{template.name}</span>
                  {draft.preset === template.id && <UiIcon name="check" size={13} />}
                </button>
              ))}
            </div>
          )}

          {/* Unified Detail Header */}
          <header className="ms-detail-head">
            <div className="ms-detail-identity">
              <span className="ms-detail-icon">{sourceIcon(draft.preset, 26)}</span>
              <div className="ms-detail-title-group">
                <div className="ms-detail-title-row">
                  <h2 className="model-source-title">
                    {editingName ? (
                      <input
                        className="ms-inp ms-title-input"
                        aria-label="数据源名称"
                        autoFocus
                        disabled={!!busy || quotaDirty || quotaSaving}
                        value={nameInput}
                        onFocus={event => event.target.select()}
                        onChange={event => setNameInput(event.target.value)}
                        onBlur={() => finishName(true)}
                        onKeyDown={event => {
                          if (event.nativeEvent.isComposing) return
                          if (event.key === 'Enter' || event.key === 'Escape') {
                            event.preventDefault()
                            event.stopPropagation()
                            finishName(event.key === 'Enter')
                          }
                        }}
                      />
                    ) : (
                      <>
                        <span>{draft.name}</span>
                        <button
                          type="button"
                          className="model-source-title-edit"
                          aria-label="编辑数据源名称"
                          title="重命名"
                          disabled={!!busy || quotaDirty || quotaSaving}
                          onClick={() => { setNameInput(draft.name); setEditingName(true) }}
                        >
                          <UiIcon name="edit" size={14} />
                        </button>
                      </>
                    )}
                  </h2>
                  {enterprise && <span className="ms-inline-tag">企业连接</span>}
                </div>
              </div>
            </div>

            <div className="ms-detail-actions">
              <div className={`model-source-operation-actions${enterprise ? ' model-source-enterprise-verification' : ''}`}>
                <span
                  className={`ms-status-pill model-source-connection-state model-source-key-result model-source-operation-result ${testing ? 'pending' : connectionTest?.state || ''}`}
                  role="status"
                  title={
                    connectionTest
                      ? `${connectionTest.message} · ${connectionTest.modelId} · ${(connectionTest.elapsedMs / 1000).toFixed(1)} 秒`
                      : undefined
                  }
                >
                  <i />
                  {connectionState}
                </span>
                <button
                  className="ms-btn"
                  type="button"
                  disabled={!!busy || (!enterprise && !draft.models.length)}
                  aria-busy={testing}
                  title={enterprise ? '刷新企业连接和模型目录，再验证连接是否可用' : '发起简短模型请求，验证凭据和连接是否可用'}
                  onClick={() => void test()}
                >
                  <RefreshIcon size={13} className={testing ? 'is-spinning' : undefined} />
                  <span>{testing ? '验证中…' : enterprise ? '验证连接' : '验证 API Key'}</span>
                </button>
              </div>
              <span className="ms-head-sep" aria-hidden="true" />
              <button
                type="button"
                role="switch"
                className="ms-switch"
                aria-checked={draft.enabled}
                aria-label={draft.enabled ? '停用来源' : '启用来源'}
                title={draft.enabled ? '已启用（点击停用）' : '已停用（点击启用）'}
                disabled={quotaDirty || quotaSaving}
                onClick={() => update({ ...draft, enabled: !draft.enabled })}
              />
            </div>
          </header>

          {/* Connection & Quota Section (Frameless Hairline Bands) */}
          {enterprise ? (
            <section className={`ms-conn-band${endpointsOpen ? ' open' : ''}`}>
              <div className="ms-conn-summary">
                <div className="ms-conn-meta">
                  <UiIcon name="globe" size={14} className="ms-faint" />
                  <span className="ms-conn-host">{endpointHost(draft.endpoints)}</span>
                  {distinctProtocols.length > 0 && <span className="ms-sep">·</span>}
                  {distinctProtocols.map(proto => (
                    <span key={proto} className="ms-proto-tag">{proto}</span>
                  ))}
                  {distinctAuth && (
                    <>
                      <span className="ms-sep">·</span>
                      <span className="ms-faint">{distinctAuth}</span>
                    </>
                  )}
                </div>
                {draft.endpoints.length > 0 && (
                  <button
                    type="button"
                    className="ms-btn ghost sm ms-ep-toggle"
                    aria-expanded={endpointsOpen}
                    onClick={() => setEndpointsOpen(open => !open)}
                  >
                    <span>端点 ({draft.endpoints.length})</span>
                    <UiIcon name="chevron-right" size={13} />
                  </button>
                )}
              </div>

              {endpointsOpen && draft.endpoints.length > 0 && (
                <div className="ms-ep-drawer">
                  <table className="ms-ep-table">
                    <tbody>
                      {draft.endpoints.map(endpoint => (
                        <tr key={endpoint.id}>
                          <td>{MODEL_PROTOCOL_NAMES[endpoint.protocol]}</td>
                          <td className="mono">{endpoint.baseUrl}</td>
                          <td>{authLabel(endpoint.auth)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          ) : (
            <section className="ms-provider-band">
              <div className="ms-provider-grid">
                {/* Left: API Key & Plan */}
                <fieldset className="ms-band-col model-source-model-fields" disabled={quotaDirty || quotaSaving}>
                  <div className="ms-col-head">
                    <label className="ms-col-label" htmlFor="model-source-api-key">API Key</label>
                    {(currentTemplate?.plans.length || 0) > 1 && (
                      <div className="ms-plan-seg" role="radiogroup" aria-label="接入方式">
                        {currentTemplate!.plans.map(plan => (
                          <button
                            key={plan.id}
                            type="button"
                            role="radio"
                            aria-checked={activePlanId === plan.id}
                            className={activePlanId === plan.id ? 'active' : undefined}
                            onClick={() => switchPlan(plan.id)}
                          >
                            {plan.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="model-source-key ms-key-wrap">
                    <input
                      id="model-source-api-key"
                      className="ms-inp mono"
                      type={reveal ? 'text' : 'password'}
                      autoComplete="off"
                      spellCheck={false}
                      value={draft.apiKey ?? (reveal ? revealedKey : '')}
                      placeholder={
                        savedCredential
                          ? '密钥已保存 · 点击显示可查看'
                          : draft.preset === 'ark-coding-plan'
                            ? `填写 ${draft.plan === 'agent' ? 'Agent Plan' : 'Coding Plan'} 专属 API Key`
                            : '填写对应账号的 API Key'
                      }
                      onChange={event => {
                        setRevealedKey('')
                        update({ ...draft, apiKey: event.target.value || undefined })
                      }}
                    />
                    <button
                      type="button"
                      className="ms-key-reveal"
                      aria-label={reveal ? '隐藏密钥' : '显示密钥'}
                      title={reveal ? '隐藏' : '显示'}
                      onClick={toggleKey}
                    >
                      <UiIcon name="eye" size={14} />
                      <span>{reveal ? '隐藏' : '显示'}</span>
                    </button>
                  </div>

                  {connectionTest?.state === 'failed' && (
                    <div className="ms-inline-error" role="status">{connectionTest.message}</div>
                  )}

                  <div className="ms-col-foot">
                    <span className="ms-conn-host-sm" title={endpointHost(draft.endpoints)}>
                      <UiIcon name="globe" size={12} />
                      <span>{endpointHost(draft.endpoints)}</span>
                    </span>
                    <button
                      type="button"
                      className={`ms-btn ghost sm ms-ep-toggle${endpointsOpen ? ' open' : ''}`}
                      aria-expanded={endpointsOpen}
                      onClick={() => setEndpointsOpen(open => !open)}
                    >
                      <span>端点 ({draft.endpoints.length})</span>
                      <UiIcon name="chevron-right" size={13} />
                    </button>
                  </div>
                </fieldset>

                {/* Right: Quota */}
                <div className="ms-band-col ms-quota-col">
                  <div className="ms-col-head">
                    <span className="ms-col-label">剩余额度</span>
                    {quotaMatches && snapshot.quotas?.[draft.id!]?.checkedAt && (
                      <span className="ms-faint ms-tiny">
                        {new Date(snapshot.quotas[draft.id!].checkedAt!).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                      </span>
                    )}
                  </div>
                  <ModelSourceQuotaView
                    singleAccount={draft.preset === 'deepseek'}
                    quota={
                      quotaMatches
                        ? quotaFor(savedSource!)
                        : { status: 'unsupported', checkedAt: Date.now(), message: '保存连接配置后可查询额度' }
                    }
                    consoleUrl={modelSourceConsoleUrl(draft)}
                    onRefresh={quotaMatches ? () => void refreshQuota(draft.id!) : undefined}
                    onConsole={openConsole}
                    onConfigure={configure}
                    onQueryConfigure={
                      savedSource
                        ? () => {
                            if (dirty) {
                              setQuotaError('请先保存连接与模型配置，再配置额度查询')
                              return
                            }
                            if (!quotaSaving && (!quotaDirty || window.confirm('放弃未保存的额度查询设置？'))) {
                              setConfigureConsole(false)
                              setConfigureQuery(value => !value)
                            }
                          }
                        : undefined
                    }
                  />
                  {draft.consoleUrl && !configureConsole && (
                    <button type="button" className="ms-text-action" onClick={configure}>
                      编辑控制台地址
                    </button>
                  )}
                </div>
              </div>

              {/* Expandable Quota Query Editor */}
              {configureQuery && savedSource && (
                <div className="ms-subdrawer">
                  <ModelSourceQuotaEditor
                    key={savedSource.id}
                    source={savedSource}
                    revision={snapshot.revision}
                    disabled={dirty || !quotaMatches}
                    onDirty={setQuotaDirty}
                    onSaving={setQuotaSaving}
                    onConsole={openConsole}
                    onCancel={() => { setConfigureQuery(false); setQuotaDirty(false) }}
                    onSaved={saved => {
                      setSnapshot(saved)
                      setConfigureQuery(false)
                      setQuotaDirty(false)
                      setDraftRevision(saved.revision)
                      const source = saved.sources.find(item => item.id === savedSource.id)
                      if (source) setDraft(current => (current ? { ...current, quotaQuery: source.quotaQuery } : current))
                      void refreshQuota(savedSource.id)
                    }}
                  />
                </div>
              )}

              {/* Expandable Console URL Editor */}
              {configureConsole && (
                <div className="ms-subdrawer model-source-console-editor">
                  <label className="set-fld">
                    <span>控制台地址</span>
                    <input
                      className="ms-inp"
                      aria-label="额度控制台地址"
                      placeholder="https://console.example.com"
                      value={consoleInput}
                      onChange={event => setConsoleInput(event.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="ms-btn primary sm"
                    disabled={quotaDirty || quotaSaving}
                    onClick={() => {
                      try {
                        const consoleUrl = validateSourceConsoleUrl(consoleInput)
                        update({ ...draft, consoleUrl })
                        setConfigureConsole(false)
                        setQuotaError('')
                      } catch (err: any) {
                        setQuotaError(err.message)
                      }
                    }}
                  >
                    确认地址
                  </button>
                  <button type="button" className="ms-btn ghost sm" onClick={() => setConfigureConsole(false)}>
                    取消
                  </button>
                </div>
              )}

              {quotaError && <div className="model-source-quota-error" role="alert">{quotaError}</div>}

              {/* Expandable Editable Endpoints */}
              {endpointsOpen && (
                <fieldset className="ms-subdrawer model-source-model-fields" disabled={quotaDirty || quotaSaving}>
                  {draft.endpoints.map(endpoint => (
                    <div key={endpoint.id} className="model-source-endpoint ms-ep-edit-row">
                      <select
                        className="ms-inp"
                        aria-label="协议"
                        value={endpoint.protocol}
                        onChange={event => editEndpoint(endpoint.id, { protocol: event.target.value as ModelProtocol })}
                      >
                        {Object.entries(MODEL_PROTOCOL_NAMES).map(([id, name]) => (
                          <option key={id} value={id}>{name}</option>
                        ))}
                      </select>
                      <input
                        className="ms-inp mono"
                        aria-label="Base URL"
                        value={endpoint.baseUrl}
                        placeholder="https://api.example.com/v1"
                        onChange={event => editEndpoint(endpoint.id, { baseUrl: event.target.value })}
                      />
                      <select
                        className="ms-inp"
                        aria-label="认证方式"
                        value={endpoint.auth}
                        onChange={event => editEndpoint(endpoint.id, { auth: event.target.value as SourceEndpoint['auth'] })}
                      >
                        <option value="bearer">Bearer</option>
                        <option value="x-api-key">x-api-key</option>
                        <option value="none">无需认证</option>
                      </select>
                      {draft.endpoints.length > 1 && (
                        <button
                          type="button"
                          className="ms-icon-btn danger"
                          aria-label="移除端点"
                          onClick={() => removeEndpoint(endpoint.id)}
                        >
                          <UiIcon name="close" size={14} />
                        </button>
                      )}
                    </div>
                  ))}
                  <button
                    type="button"
                    className="ms-btn ghost sm"
                    onClick={() => {
                      const id = `endpoint-${draft.endpoints.length + 1}`
                      update({
                        ...draft,
                        endpoints: [...draft.endpoints, { id, protocol: 'openai-chat', baseUrl: '', auth: 'bearer' }]
                      })
                    }}
                  >
                    <UiIcon name="plus" size={13} />
                    <span>添加协议端点</span>
                  </button>
                </fieldset>
              )}
            </section>
          )}

          {quotaDirty && (
            <p className="quota-query-help">请先保存或取消额度查询编辑，再修改连接与模型配置。</p>
          )}

          {/* Main Workspace: Models & Active Agents Tabs */}
          <fieldset className="model-source-model-fields ms-workspace" disabled={quotaDirty || quotaSaving}>
            <div className="ms-workbar">
              <div className="ms-segments" role="tablist" aria-label="模型配置分组">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'models'}
                  className={activeTab === 'models' ? 'active' : undefined}
                  onClick={() => setActiveTab('models')}
                >
                  <span>模型</span>
                  <span className="ms-seg-count">{draft.models.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'agents'}
                  className={activeTab === 'agents' ? 'active' : undefined}
                  onClick={() => setActiveTab('agents')}
                >
                  <span>生效 Agent</span>
                  <span className="ms-seg-count">{enabledAgentCount}/{supportedAgents.length}</span>
                </button>
              </div>

              {activeTab === 'models' && (
                <div className="ms-workbar-tools model-source-operation-actions">
                  {(querying || queryFeedback) && (
                    <span
                      className={`model-source-query-result model-source-operation-result ${querying ? 'pending' : queryFeedback?.state}`}
                      role="status"
                    >
                      {querying ? '正在获取模型目录' : queryFeedback?.message}
                    </span>
                  )}
                  {draft.models.length > 0 && (
                    <div className="ms-search">
                      <UiIcon name="search" size={13} />
                      <input
                        className="ms-inp"
                        aria-label="筛选模型"
                        placeholder="筛选模型…"
                        value={modelSearch}
                        onChange={event => setModelSearch(event.target.value)}
                      />
                    </div>
                  )}
                  <button
                    type="button"
                    className="ms-btn"
                    onClick={() => setAddingModel(value => !value)}
                  >
                    <UiIcon name="plus" size={13} />
                    <span>添加</span>
                  </button>
                  <button
                    type="button"
                    className="ms-btn"
                    aria-busy={querying}
                    onClick={() => void query()}
                  >
                    <RefreshIcon size={13} className={querying ? 'is-spinning' : undefined} />
                    <span>{querying ? '查询中…' : '查询模型'}</span>
                  </button>
                </div>
              )}
            </div>

            {activeTab === 'models' ? (
              <section className="ms-model-list" role="tabpanel">
                {addingModel && (
                  <div className="ms-add-model-bar codex-source-model-add">
                    <input
                      className="ms-inp mono"
                      aria-label="新模型 ID"
                      autoFocus
                      placeholder="输入模型 ID"
                      value={modelInput}
                      onChange={event => setModelInput(event.target.value)}
                      onKeyDown={event => {
                        if (event.key === 'Enter') { event.preventDefault(); addModel() }
                        if (event.key === 'Escape') { setAddingModel(false); setModelInput('') }
                      }}
                    />
                    <button type="button" className="ms-btn primary sm" onClick={addModel}>添加模型</button>
                    <button type="button" className="ms-btn ghost sm" onClick={() => { setAddingModel(false); setModelInput('') }}>取消</button>
                  </div>
                )}

                {draft.models.length > 0 && (
                  <div className="ms-model-head">
                    <span>模型</span>
                    <span>上下文窗口</span>
                    <span />
                  </div>
                )}

                {filteredModels.map(model => {
                  const limit = officialSourceContextWindow(draft, model.id) ?? model.maxContextWindow
                  const currentCtx = model.capabilities?.contextWindow
                  const isCustomCtx = !!limit && !!currentCtx && currentCtx !== limit
                  const isEditingCtx = editingContextId === model.id
                  const hasThinking = !!(model.capabilities?.efforts?.length || model.capabilities?.thinkingOptions?.length)
                  const hasVision = !!model.capabilities?.imageInput

                  return (
                    <div className="ms-model-row model-source-model" key={model.id}>
                      <div className="ms-model-main">
                        <div className="ms-model-name-line">
                          <span className="ms-model-name">{model.label}</span>
                          {hasThinking && (
                            <span className="ms-cap-icon" title="支持深度思考">
                              <UiIcon name="lightbulb" size={12} />
                            </span>
                          )}
                          {hasVision && (
                            <span className="ms-cap-icon" title="支持图像输入">
                              <UiIcon name="image" size={12} />
                            </span>
                          )}
                        </div>
                        {model.label !== model.id && (
                          <div className="ms-model-id">{model.id}</div>
                        )}
                      </div>

                      <div className="ms-ctx-cell model-source-context">
                        {isEditingCtx ? (
                          <div className="ms-ctx-editor model-source-context-control">
                            <input
                              className="ms-inp mono"
                              aria-label={`${model.id} 上下文窗口`}
                              autoFocus
                              type="number"
                              min="1"
                              max={limit || 10000000}
                              placeholder={limit ? String(limit) : '上下文'}
                              value={currentCtx || ''}
                              onChange={event =>
                                update({
                                  ...draft,
                                  models: draft.models.map(value =>
                                    value.id === model.id
                                      ? {
                                          ...value,
                                          capabilities: {
                                            ...value.capabilities,
                                            contextWindow: Number(event.target.value) || undefined
                                          }
                                        }
                                      : value
                                  )
                                })
                              }
                              onBlur={() => setEditingContextId(null)}
                              onKeyDown={event => {
                                if (event.key === 'Enter') {
                                  event.preventDefault()
                                  setEditingContextId(null)
                                } else if (event.key === 'Escape') {
                                  event.preventDefault()
                                  update({
                                    ...draft,
                                    models: draft.models.map(value =>
                                      value.id === model.id
                                        ? {
                                            ...value,
                                            capabilities: { ...value.capabilities, contextWindow: editingContextInitial }
                                          }
                                        : value
                                    )
                                  })
                                  setEditingContextId(null)
                                }
                              }}
                            />
                            {limit && <span className="ms-ctx-cap">上限 {formatContextWindow(limit)}</span>}
                          </div>
                        ) : (
                          <button
                            type="button"
                            className={`ms-ctx-pill${isCustomCtx ? ' custom' : ''}`}
                            aria-label={`编辑 ${model.id} 上下文窗口`}
                            title={limit ? `点击调整 · 官方上限 ${limit.toLocaleString('en-US')}` : '点击调整上下文窗口'}
                            onClick={() => {
                              setEditingContextInitial(currentCtx)
                              setEditingContextId(model.id)
                            }}
                          >
                            {formatContextWindow(currentCtx)}
                          </button>
                        )}
                      </div>

                      <button
                        type="button"
                        className="ms-icon-btn ms-row-remove danger"
                        aria-label={`移除 ${model.label}`}
                        title="移除模型"
                        onClick={() => removeModel(model.id)}
                      >
                        <UiIcon name="close" size={14} />
                      </button>
                    </div>
                  )
                })}

                {!draft.models.length && (
                  <div className="ms-empty">可查询模型目录，或点击右上角「添加」手工输入模型 ID。</div>
                )}
                {draft.models.length > 0 && !filteredModels.length && (
                  <div className="ms-empty">未找到匹配的模型</div>
                )}
              </section>
            ) : (
              <section className="ms-agent-list" role="tabpanel">
                {!supportedAgents.length && (
                  <div className="ms-empty">
                    {enterprise ? '验证企业连接后可选择生效 Agent。' : '当前协议暂无可用 Agent，请检查端点配置。'}
                  </div>
                )}

                {supportedAgents.map(agent => {
                  const binding = bindings.find(item => item.agentId === agent.id)
                  const endpoint =
                    draft.endpoints.find(ep => ep.id === binding?.endpointId) ?? preferredSourceEndpoint(draft, agent.id)
                  const models = endpoint ? sourceModelsForEndpoint(draft, endpoint.id) : []
                  const status = snapshot.statuses.find(item => item.sourceId === draft.id && item.agentId === agent.id)
                  const disabled = !agent.installed || !models.length
                  const isExpanded = !!binding?.enabled && !!expandedAgents[agent.id]
                  const selectedIds = binding?.modelIds ?? []
                  const allSelected = models.length > 0 && selectedIds.length === models.length
                  const noneSelected = selectedIds.length === 0

                  return (
                    <div className={`model-source-agent ms-agent-row${isExpanded ? ' expanded' : ''}`} key={agent.id}>
                      <div className="ms-agent-main">
                        <AgentIcon agentId={agent.id} size={20} />
                        <div className="ms-agent-info">
                          <div className="ms-agent-name-row">
                            <span className="r-label">{agent.name}</span>
                            {!agent.installed ? (
                              <span className="ms-agent-state off">未安装</span>
                            ) : !models.length ? (
                              <span className="ms-agent-state off">无可用模型</span>
                            ) : binding?.enabled ? (
                              status ? (
                                <span
                                  className={`ms-agent-state ${
                                    status.state === 'applied'
                                      ? 'ok'
                                      : ['failed', 'conflict'].includes(status.state)
                                        ? 'failed'
                                        : 'pending'
                                  }`}
                                >
                                  <i />
                                  {({
                                    pending: '待应用',
                                    applying: '应用中',
                                    applied: '已生效',
                                    failed: '应用失败',
                                    conflict: '外部变更',
                                    unsupported: '不支持'
                                  })[status.state]}
                                </span>
                              ) : (
                                <span className="ms-agent-state pending">
                                  <i />
                                  {noneSelected ? '未选模型' : '待保存'}
                                </span>
                              )
                            ) : null}
                          </div>
                          {status?.message && binding?.enabled && ['failed', 'conflict'].includes(status.state) && (
                            <div className="ms-inline-error">{status.message}</div>
                          )}
                        </div>

                        <div className="ms-agent-controls">
                          {binding?.enabled && models.length > 0 && (
                            <button
                              type="button"
                              className="ms-scope-trigger"
                              aria-expanded={isExpanded}
                              onClick={() =>
                                setExpandedAgents(current => ({ ...current, [agent.id]: !current[agent.id] }))
                              }
                            >
                              <span>
                                {allSelected
                                  ? `全部 ${models.length} 个模型`
                                  : noneSelected
                                    ? `未选模型 (0/${models.length})`
                                    : `${selectedIds.length} / ${models.length} 模型`}
                              </span>
                              <UiIcon name="chevron-right" size={12} />
                            </button>
                          )}
                          <button
                            type="button"
                            role="switch"
                            className="ms-switch"
                            aria-checked={!!binding?.enabled}
                            aria-label={`在 ${agent.name} 生效`}
                            disabled={disabled}
                            onClick={() => bind(agent.id, !binding?.enabled)}
                          />
                        </div>
                      </div>

                      {isExpanded && (
                        <div className="ms-chip-drawer model-source-model-choices">
                          <div className="ms-chip-head">
                            <span>
                              已选 {selectedIds.length} / {models.length} 个模型
                              {noneSelected && <em className="ms-chip-warn"> · 保存时将停用此 Agent</em>}
                            </span>
                            <button
                              type="button"
                              className="ms-text-action"
                              onClick={() => setAgentModels(agent.id, allSelected ? [] : models.map(model => model.id))}
                            >
                              {allSelected ? '全不选' : '全选'}
                            </button>
                          </div>
                          <div className="ms-chip-grid">
                            {models.map(model => {
                              const checked = selectedIds.includes(model.id)
                              return (
                                <button
                                  key={model.id}
                                  type="button"
                                  aria-pressed={checked}
                                  aria-label={`${agent.name} 使用 ${model.label}`}
                                  className={`ms-model-chip${checked ? ' selected' : ''}`}
                                  onClick={() => toggleAgentModel(agent.id, model.id)}
                                >
                                  {checked && <UiIcon name="check" size={11} />}
                                  <span>{model.label}</span>
                                </button>
                              )
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}

                {unsupportedAgents.length > 0 && (
                  <details className="ms-unsupported-fold">
                    <summary>
                      <UiIcon name="alert-circle" size={12} />
                      <span>暂不支持的 Agent（{unsupportedAgents.map(agent => agent.name).join('、')}）</span>
                    </summary>
                    <p>以上 Agent 尚未适配此模型来源，原生配置仍可在 Agent 设置中正常使用。</p>
                  </details>
                )}
              </section>
            )}

            {((busy && !testing && !querying) || error || notice) && (
              <div
                className={`model-source-feedback ms-feedback${error ? ' failed' : ''}`}
                role={error ? 'alert' : 'status'}
                aria-live="polite"
              >
                <strong>{(!testing && !querying && busy) || error || notice}</strong>
              </div>
            )}

            {/* Floating / Sticky Save Dock */}
            <div className={`ms-save-dock${dirty || hasFailedBinding ? ' visible' : ''}`}>
              <span className={`dirty${dirty ? ' unsaved' : ''}`}>
                {dirty ? '有未保存更改' : '已保存'}
              </span>
              <div className="ms-dock-actions">
                {dirty && savedSource && (
                  <button type="button" className="ms-btn ghost sm" onClick={revertDraft}>
                    还原
                  </button>
                )}
                {draft.id && hasFailedBinding && !dirty && (
                  <button type="button" className="ms-btn sm" onClick={() => void retry(draft.id)}>
                    <RefreshIcon size={12} />
                    <span>重新应用</span>
                  </button>
                )}
                <button
                  type="button"
                  className="ms-btn primary sm"
                  disabled={quotaDirty || !dirty}
                  onClick={() => void save()}
                >
                  保存并应用
                </button>
              </div>
            </div>
          </fieldset>
        </fieldset>
      )}
    </div>
  )
}
