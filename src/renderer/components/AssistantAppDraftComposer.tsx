import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  resolveAgentModel,
  resolveAgentPermission,
  resolveModelEffort,
  resolveModelThinking,
  sameModelSource,
  supportsModelImages,
  withLastAgentChoices
} from '@shared/agentChoices'
import type { AssistantDetail, PersonalAssistant } from '@shared/assistant'
import { parseAssistantCommand } from '@shared/assistant'
import type { AssistantAppStartInput, AssistantAppStartSelection } from '@shared/assistantConversation'
import type { ComposerCommand, NativeReviewDraft } from '@shared/nativeCapabilities'
import type {
  AgentDef,
  AgentPref,
  Attachment,
  HandoffPreset,
  ModelDef,
  PermissionMode,
  PrefsData,
  Project,
  ReasoningEffort,
  Session
} from '@shared/types'
import { useAttachments, useDismissableDetails, useNativeCapabilities, useSlashField, retainNativeCandidateIds } from '../hooks'
import type { ComposerPasteEvent, MarkdownInputHandle } from '../markdownInput'
import { AgentIcon } from './AgentIcon'
import { AttachmentImagePreview, AttachmentThumbnail } from './AttachmentThumbnail'
import { buildComposerDelivery, buildNativeGoalLimits, NativeGoalOptions } from './Composer'
import { SendIcon, UiIcon } from './Icons'
import { MarkdownEditor } from './MarkdownEditor'
import { LoadBadge, ModelMenuHeader, ModelMenuOption } from './ModelPicker'
import { NativeActionMenu } from './NativeActionMenu'
import { ReviewStartDialog } from './ReviewStartDialog'
import { ComposerCapabilityChips, replaceComposerCommand } from './SkillChips'
import { SlashMenu } from './SlashMenu'
import { SubmenuPopover } from './SubmenuPopover'

const EFFORT_LABEL: Record<ReasoningEffort, string> = {
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
  ultra: 'Ultra'
}

/** Process-local draft tab state lives in App so navigation never discards it. */
export interface AssistantAppDraftTab {
  id: string
  orderKey: number
  prompt: string
  attachments: Attachment[]
  selectedCandidateIds: string[]
  command: ComposerCommand | null
  goalMaxRounds: string
  goalTokenBudget: string
  selection: Partial<AssistantAppStartSelection>
  customized: boolean
  submitting: boolean
  error?: string
}

export function createAssistantAppDraft(orderKey: number): AssistantAppDraftTab {
  return {
    id: `draft-${crypto.randomUUID()}`,
    orderKey,
    prompt: '',
    attachments: [],
    selectedCandidateIds: [],
    command: null,
    goalMaxRounds: '',
    goalTokenBudget: '',
    selection: {},
    customized: false,
    submitting: false
  }
}

export function isPristineAssistantAppDraft(draft: AssistantAppDraftTab): boolean {
  return !draft.prompt.trim() && draft.attachments.length === 0 && draft.selectedCandidateIds.length === 0 &&
    draft.command === null && !draft.customized && !draft.submitting && !draft.error
}

function defaultsForAgent(agent: AgentDef, assistant: PersonalAssistant, pref?: AgentPref): AssistantAppStartSelection {
  const defaults = withLastAgentChoices(pref)
  const model = resolveAgentModel(agent, agent.id === assistant.defaultAgentId ? assistant.defaultModel : undefined, defaults?.defaultModel)
  const nativeThinking = agent.adapter === 'kimi' || agent.adapter === 'zcode'
  const thinking = nativeThinking ? resolveModelThinking(model, defaults?.defaultThinking, defaults?.defaultEffort) : undefined
  const effort = !nativeThinking && agent.capabilities.reasoningEffort
    ? resolveModelEffort(model, defaults?.defaultEffort)
    : undefined
  const permissionMode = resolveAgentPermission(agent,
    agent.id === assistant.defaultAgentId ? assistant.defaultPermissionMode : undefined,
    defaults?.permissionMode)
  const qoderContextWindow = agent.adapter === 'qoder' && model?.qoderContextWindows?.includes(defaults?.qoderContextWindow || 0)
    ? defaults?.qoderContextWindow
    : undefined
  return {
    agentId: agent.id,
    ...(model ? { model: model.id, modelSource: model.modelSource } : {}),
    ...(effort ? { effort } : {}),
    ...(thinking ? { thinking } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(agent.adapter === 'codex' && model?.supportsFast && defaults?.fastMode ? { fastMode: true } : {}),
    ...(['traex', 'mcode'].includes(agent.adapter) && model?.supportsMax && defaults?.maxMode ? { maxMode: true } : {}),
    ...(agent.adapter === 'nika' ? { nikaPinnedModel: null } : {}),
    ...(qoderContextWindow ? { qoderContextWindow } : {}),
    ...(agent.adapter === 'qoder' && model?.qoderThinkingDisabled && defaults?.qoderThinkingDisabled ? { qoderThinkingDisabled: true } : {})
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error)
}

function supportsAttachment(agent: AgentDef | undefined, capability: 'imageAttachments' | 'fileAttachments'): boolean {
  if (!agent) return false
  const advertised = agent.capabilities[capability]
  return (agent.capabilities.protocol === 'acp' || agent.capabilities.protocol === 'web') ? advertised === true : advertised !== false
}

export function AssistantAppDraftComposer({ agents, draft, onChange, onCreated }: {
  agents: AgentDef[]
  draft: AssistantAppDraftTab
  onChange: (patch: Partial<AssistantAppDraftTab>) => void
  onCreated: (session: Session, draftId: string, orderKey: number) => void
}): JSX.Element {
  const [detail, setDetail] = useState<AssistantDetail>()
  const [prefs, setPrefs] = useState<PrefsData>()
  const [workspace, setWorkspace] = useState<Project>()
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [workspaceError, setWorkspaceError] = useState('')
  const [retry, setRetry] = useState(0)
  const [presets, setPresets] = useState<HandoffPreset[]>([])
  const [activeSub, setActiveSub] = useState<'agent' | 'model' | 'effort' | 'qoder-context' | null>(null)
  const [notice, setNotice] = useState('')
  const [reviewOpen, setReviewOpen] = useState(false)
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<MarkdownInputHandle>(null)
  const hydratedRef = useRef(false)
  useDismissableDetails(rootRef, () => setActiveSub(null))

  const {
    attachments,
    setAttachments,
    addPickedFiles,
    replacePickedFiles,
    pasteImage,
    removeAttachment,
    previews
  } = useAttachments()

  useEffect(() => {
    let live = true
    let generation = 0
    const load = (): void => {
      const ticket = ++generation
      setLoading(true)
      setLoadError('')
      setWorkspaceError('')
      void Promise.allSettled([
        window.uniagent.getPersonalAssistant(),
        window.uniagent.getPrefs(),
        window.uniagent.getAssistantWorkspace()
      ]).then(([detailResult, prefsResult, workspaceResult]) => {
        if (!live || ticket !== generation) return
        if (detailResult.status === 'fulfilled') setDetail(detailResult.value)
        else setLoadError(messageOf(detailResult.reason) || '个人助手配置读取失败')
        if (prefsResult.status === 'fulfilled') setPrefs(prefsResult.value)
        if (workspaceResult.status === 'fulfilled' && workspaceResult.value) setWorkspace(workspaceResult.value)
        else if (workspaceResult.status === 'rejected') setWorkspaceError('助手工作目录暂时不可用，发送时会重新检查')
        setLoading(false)
      })
    }
    load()
    const stop = window.uniagent.onAssistantChanged(load)
    return () => { live = false; generation++; stop() }
  }, [retry])

  useEffect(() => {
    let live = true
    const load = (): void => {
      void window.uniagent.listPresets().then(next => { if (live && Array.isArray(next)) setPresets(next) }).catch(() => {})
    }
    load()
    window.addEventListener('uniagent-presets-changed', load)
    return () => { live = false; window.removeEventListener('uniagent-presets-changed', load) }
  }, [])

  useLayoutEffect(() => {
    hydratedRef.current = false
    replacePickedFiles(draft.attachments)
    setSelectedIds([...draft.selectedCandidateIds])
    setPreviewIndex(null)
    setNotice('')
    setReviewOpen(false)
    hydratedRef.current = true
  }, [draft.id])

  const availableAgents = useMemo(() => agents.filter(agent =>
    agent.capabilities.startupSystemPrompt && agent.lifecycle?.availability === 'available' && !agent.incompatible
  ), [agents])
  const explicitAgentId = draft.customized ? draft.selection.agentId : undefined
  const requestedAgent = explicitAgentId ? availableAgents.find(agent => agent.id === explicitAgentId) : undefined
  const unavailableChosenAgent = explicitAgentId && !requestedAgent ? agents.find(agent => agent.id === explicitAgentId) : undefined
  const selectedAgentUnavailable = !!explicitAgentId && !requestedAgent
  const defaultAgent = availableAgents.find(agent => agent.id === detail?.assistant.defaultAgentId)
  const agent = explicitAgentId ? requestedAgent : (defaultAgent || availableAgents[0])
  const pref = withLastAgentChoices(prefs?.lastByAgent?.[agent?.id || ''])
  const assistantDefaults = agent && detail?.assistant ? defaultsForAgent(agent, detail.assistant, pref) : undefined
  const effectiveSelection = useMemo<AssistantAppStartSelection | undefined>(() => {
    if (!agent || !assistantDefaults || selectedAgentUnavailable) return undefined
    return draft.customized && draft.selection.agentId === agent.id
      ? { ...assistantDefaults, ...draft.selection, agentId: agent.id }
      : assistantDefaults
  }, [agent, assistantDefaults, draft.customized, draft.selection, selectedAgentUnavailable])
  const exactModel = agent?.models.find(model => model.id === effectiveSelection?.model &&
    (!effectiveSelection.modelSource || sameModelSource(model.modelSource, effectiveSelection.modelSource)))
  const model = exactModel || resolveAgentModel(agent, effectiveSelection?.model, pref?.defaultModel)
  const modelLabel = model?.label || effectiveSelection?.model || (agent?.capabilities.modelSelect ? '选择模型' : '自动选择')
  const nativeThinking = agent?.adapter === 'kimi' || agent?.adapter === 'zcode'
  const efforts = nativeThinking ? model?.thinkingOptions || [] : model?.efforts || []
  const selectedEffort = nativeThinking
    ? resolveModelThinking(model, effectiveSelection?.thinking, pref?.defaultThinking, pref?.defaultEffort)
    : resolveModelEffort(model, effectiveSelection?.effort, pref?.defaultEffort)
  const effortText = selectedEffort ? (agent?.adapter === 'kimi' ? selectedEffort : EFFORT_LABEL[selectedEffort as ReasoningEffort] || selectedEffort) : ''
  const permissionModes = agent?.capabilities.permissionModes || []
  const canAttachImages = supportsAttachment(agent, 'imageAttachments') && supportsModelImages(agent, effectiveSelection?.model)
  const canAttachFiles = supportsAttachment(agent, 'fileAttachments')
  const incompatibleAttachments = attachments.filter(attachment => attachment.kind === 'image' ? !canAttachImages : !canAttachFiles)
  const supportedEntries = attachments
    .map((attachment, index) => ({ attachment, index }))
    .filter(({ attachment }) => attachment.kind === 'image' ? canAttachImages : canAttachFiles)
  const imageEntries = supportedEntries
    .filter(({ attachment }) => attachment.kind === 'image')
    .map(({ attachment }) => ({ attachment, src: previews[attachment.path] }))
  const workdir = workspace?.primaryDirectory || window.uniagent.homeDir || ''
  const { snapshot: capabilities, ready: capabilitiesReady } = useNativeCapabilities(agent?.id, workdir)
  const {
    slashOpen,
    slashHits,
    activeIndex,
    setActiveIndex,
    selectedIds,
    setSelectedIds,
    pick,
    removeCandidate,
    closeSlash,
    onKeyDownSlash,
    onSelectionChange
  } = useSlashField(editorRef, capabilities.candidates)
  const selectedCandidates = useMemo(() => selectedIds.flatMap(id => {
    const candidate = capabilities.candidates.find(item => item.id === id)
    return candidate ? [candidate] : []
  }), [capabilities.candidates, selectedIds])

  useEffect(() => {
    if (!hydratedRef.current) return
    onChange({ attachments })
  }, [attachments])
  useEffect(() => {
    if (!hydratedRef.current) return
    onChange({ selectedCandidateIds: selectedIds })
  }, [selectedIds])
  useEffect(() => {
    if (!capabilitiesReady) return
    setSelectedIds(current => {
      const next = retainNativeCandidateIds(current, capabilities.candidates)
      return next.length === current.length && next.every((id, index) => id === current[index]) ? current : next
    })
  }, [capabilities.candidates, capabilitiesReady])

  const showFast = agent?.adapter === 'codex' && !!model?.supportsFast
  const showMax = (agent?.adapter === 'traex' || agent?.adapter === 'mcode') && !!model?.supportsMax
  const mcodeMax = agent?.adapter === 'mcode'
  const assistantCommand = parseAssistantCommand(draft.prompt)
  const unavailableNotice = detail && !detail.assistant.enabled
    ? '个人助手已停用，请先在助手设置中启用。'
    : selectedAgentUnavailable
      ? `所选 Agent「${unavailableChosenAgent?.name || explicitAgentId}」当前不可用，请重新选择其它 Agent。`
      : !availableAgents.length ? '当前没有可承接个人助手的可用 Agent，请先完成安装或检测。' : ''
  const canSend = !!agent && !selectedAgentUnavailable && !!detail?.assistant.enabled && !loading && !loadError && !draft.submitting &&
    !incompatibleAttachments.length && !assistantCommand && (!!draft.prompt.trim() || supportedEntries.length > 0)

  function commitSelection(patch: Partial<AssistantAppStartSelection>): void {
    if (!effectiveSelection || draft.submitting) return
    onChange({ customized: true, selection: { ...effectiveSelection, ...patch }, error: undefined })
  }

  function selectAgent(next: AgentDef): void {
    if (!detail?.assistant || draft.submitting) return
    setSelectedIds([])
    onChange({
      customized: true,
      selection: defaultsForAgent(next, detail.assistant, withLastAgentChoices(prefs?.lastByAgent?.[next.id])),
      selectedCandidateIds: [],
      command: null,
      error: undefined
    })
    setActiveSub(null)
  }

  function selectModel(next: ModelDef): void {
    if (!agent || !effectiveSelection) return
    const nextNative = agent.adapter === 'kimi' || agent.adapter === 'zcode'
    const nextEffort = !nextNative && agent.capabilities.reasoningEffort
      ? resolveModelEffort(next, effectiveSelection.effort, pref?.defaultEffort)
      : undefined
    const nextThinking = nextNative ? resolveModelThinking(next, effectiveSelection.thinking, pref?.defaultThinking, pref?.defaultEffort) : undefined
    commitSelection({
      model: next.id,
      modelSource: next.modelSource,
      effort: nextEffort,
      thinking: nextThinking,
      fastMode: agent.adapter === 'codex' && !!next.supportsFast && effectiveSelection.fastMode === true,
      maxMode: ['traex', 'mcode'].includes(agent.adapter) && !!next.supportsMax && effectiveSelection.maxMode === true,
      nikaPinnedModel: agent.adapter === 'nika' && effectiveSelection.nikaPinnedModel === next.id ? next.id : null,
      qoderContextWindow: next.qoderContextWindows?.includes(effectiveSelection.qoderContextWindow || 0)
        ? effectiveSelection.qoderContextWindow
        : undefined,
      qoderThinkingDisabled: next.qoderThinkingDisabled ? effectiveSelection.qoderThinkingDisabled : undefined
    })
    setActiveSub(null)
  }

  function applyPreset(preset: HandoffPreset): void {
    if (draft.submitting) return
    const target = availableAgents.find(item => item.id === preset.agentId) || agent
    if (!target || !detail?.assistant) { onChange({ prompt: preset.prompt, error: undefined }); return }
    const base = defaultsForAgent(target, detail.assistant, withLastAgentChoices(prefs?.lastByAgent?.[target.id]))
    const modelDef = resolveAgentModel(target, preset.model, base.model)
    const targetNativeThinking = target.adapter === 'kimi' || target.adapter === 'zcode'
    const nextEffort = !targetNativeThinking && target.capabilities.reasoningEffort
      ? resolveModelEffort(modelDef, preset.effort, base.effort)
      : base.effort
    setSelectedIds([])
    onChange({
      prompt: preset.prompt,
      customized: true,
      selection: {
        ...base,
        agentId: target.id,
        ...(modelDef ? { model: modelDef.id, modelSource: modelDef.modelSource } : {}),
        ...(preset.effort ? { effort: nextEffort } : {}),
        ...(preset.permissionMode && target.capabilities.permissionModes.some(mode => mode.id === preset.permissionMode)
          ? { permissionMode: preset.permissionMode }
          : {})
      },
      selectedCandidateIds: [],
      command: null,
      error: undefined
    })
  }

  async function addSupportedFiles(): Promise<void> {
    if (draft.submitting || (!canAttachImages && !canAttachFiles)) return
    const files = await window.uniagent.pickFiles()
    addPickedFiles(files.filter(file => file.kind === 'image' ? canAttachImages : canAttachFiles))
  }

  function handlePaste(event: ComposerPasteEvent): void {
    if (draft.submitting || !canAttachImages) return
    void pasteImage(event)
  }

  async function submitNativeAction(action: NativeReviewDraft | AssistantAppStartInput['nativeAction']): Promise<void> {
    if (!effectiveSelection || !agent || draft.submitting) return
    const nativeAction = action && 'type' in action
      ? action
      : { type: 'review.start' as const, draft: action as NativeReviewDraft }
    onChange({ submitting: true, error: undefined })
    try {
      const created = await window.uniagent.startAssistantAppTab({
        requestId: crypto.randomUUID(),
        prompt: nativeAction.type === 'goal.set' ? nativeAction.objective : 'Review',
        ...effectiveSelection,
        nativeAction
      })
      onCreated(created, draft.id, draft.orderKey)
    } catch (error) {
      onChange({ submitting: false, error: messageOf(error) })
    }
  }

  async function submit(): Promise<void> {
    if (draft.submitting) return
    if (assistantCommand) {
      setNotice('这里已经是新对话草稿，直接输入内容即可；发送后会创建正式会话。')
      return
    }
    if (!effectiveSelection || !agent) return
    if (incompatibleAttachments.length) {
      onChange({ error: '当前 Agent 或模型不支持部分附件，请移除后再发送' })
      return
    }
    const delivery = buildComposerDelivery(draft.command, draft.prompt, supportedEntries.map(entry => entry.attachment), selectedIds, [], agent.adapter)
    if (!delivery) return
    if (delivery.kind === 'goal' && attachments.length) {
      onChange({ error: 'Goal 暂不支持附件，请移除附件后再发送' })
      return
    }
    if (delivery.kind === 'goal') {
      try { Object.assign(delivery.action, buildNativeGoalLimits(agent.adapter, { maxRounds: draft.goalMaxRounds, tokenBudget: draft.goalTokenBudget })) }
      catch (error) { onChange({ error: messageOf(error) }); return }
    }
    onChange({ submitting: true, error: undefined })
    try {
      const created = await window.uniagent.startAssistantAppTab({
        requestId: crypto.randomUUID(),
        ...effectiveSelection,
        prompt: delivery.kind === 'turn' ? delivery.prompt : delivery.action.objective,
        ...(delivery.kind === 'turn' && delivery.attachments?.length ? { attachments: delivery.attachments } : {}),
        ...(delivery.kind === 'turn' ? { nativeSelection: delivery.selection, activatePlan: delivery.activatePlan } : {}),
        ...(delivery.kind === 'goal' ? { nativeAction: delivery.action } : {})
      })
      onCreated(created, draft.id, draft.orderKey)
    } catch (error) {
      onChange({ submitting: false, error: messageOf(error) })
    }
  }

  if (loading && !detail) {
    return <div className="assistant-app-draft-stage" id="assistant-conversation-content" role="tabpanel" aria-labelledby="assistant-channel-app"><div className="assistant-app-draft-loading" role="status">正在读取个人助手配置…</div></div>
  }
  if (loadError && !detail) {
    return <div className="assistant-app-draft-stage" id="assistant-conversation-content" role="tabpanel" aria-labelledby="assistant-channel-app"><div className="assistant-app-draft-load-error" role="alert"><span>个人助手配置读取失败：{loadError}</span><button type="button" className="scope-button" onClick={() => setRetry(value => value + 1)}>重试</button></div></div>
  }

  return <div className="assistant-app-draft-stage" id="assistant-conversation-content" role="tabpanel" aria-labelledby="assistant-channel-app">
    <div className="assistant-app-draft-inner">
      <div ref={rootRef} className="composer-wrap assistant-app-draft-composer" data-config-locked={draft.submitting || undefined}>
        {supportedEntries.length > 0 && <div className="attach-bar">
          {supportedEntries.map(({ attachment, index }) => attachment.kind === 'image' ? <AttachmentThumbnail
            key={`${attachment.path}-${index}`}
            name={attachment.name}
            src={previews[attachment.path]}
            onOpen={() => {
              const position = imageEntries.findIndex(entry => entry.attachment.path === attachment.path)
              if (position >= 0) setPreviewIndex(position)
            }}
            onRemove={() => { if (!draft.submitting) removeAttachment(index) }}
          /> : <span key={`${attachment.path}-${index}`} className="attach-chip attach-file" title={attachment.path}>
            <UiIcon name="paperclip" size={12} /> {attachment.name}
            <button type="button" className="attach-x" aria-label={`移除 ${attachment.name}`} disabled={draft.submitting} onClick={() => removeAttachment(index)}><UiIcon name="close" size={12} /></button>
          </span>)}
        </div>}
        {previewIndex !== null && <AttachmentImagePreview entries={imageEntries} index={previewIndex} onIndexChange={setPreviewIndex} onClose={() => setPreviewIndex(null)} />}
        <ComposerCapabilityChips command={draft.command} candidates={selectedCandidates} onRemoveCommand={() => onChange({ command: null })} onRemoveCandidate={removeCandidate} />
        {draft.command === 'goal' && ['deepseek', 'grok', 'kimi', 'mcode', 'qoder'].includes(agent?.adapter || '') && <NativeGoalOptions
          provider={agent?.adapter}
          value={agent?.adapter === 'grok' ? draft.goalTokenBudget : draft.goalMaxRounds}
          disabled={draft.submitting}
          onChange={value => onChange(agent?.adapter === 'grok' ? { goalTokenBudget: value } : { goalMaxRounds: value })}
        />}
        {slashOpen && <SlashMenu hits={slashHits} totalCount={capabilities.candidates.length} onPick={pick} onClose={closeSlash} activeIndex={activeIndex} setActiveIndex={setActiveIndex} />}
        <MarkdownEditor
          ref={editorRef}
          className="composer-input"
          placeholder={canAttachImages ? '给个人助手发消息…（/ 唤起 Skill·MCP，⌘⏎ 发送，可粘贴图片）' : '给个人助手发消息…（/ 唤起 Skill·MCP，⌘⏎ 发送）'}
          value={draft.prompt}
          disabled={draft.submitting || !!loadError}
          autoFocus
          minHeight={72}
          onChange={prompt => { setNotice(''); onChange({ prompt, error: undefined }) }}
          onPaste={handlePaste}
          onSelectionChange={onSelectionChange}
          onKeyDown={event => {
            if (event.isComposing) return
            if (onKeyDownSlash(event)) return
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              void submit()
            }
          }}
        />
        <div className="status-bar">
          <span className="assistant-chip active"><UiIcon name="identity" size={14} />个人助手</span>
          <details className="sb-menu sb-add">
            <summary className="sb-add-btn" title="功能、模板与附件" aria-label="功能、模板与附件" aria-disabled={draft.submitting} onClick={event => { if (draft.submitting) event.preventDefault() }}><UiIcon name="plus" size={18} /></summary>
            <div className="sb-menu-pop">
              {(canAttachImages || canAttachFiles) && <button type="button" className="sb-menu-item" disabled={draft.submitting} title={canAttachImages && canAttachFiles ? '添加图片 / 文件附件' : canAttachImages ? '添加图片附件' : '添加文件附件'} onClick={event => {
                event.currentTarget.closest('details')?.removeAttribute('open')
                void addSupportedFiles()
              }}><UiIcon name="paperclip" size={14} />添加附件</button>}
              <NativeActionMenu
                actions={capabilities.actions}
                disabled={draft.submitting || !agent}
                onSelectCommand={command => {
                  onChange({ command: replaceComposerCommand(draft.command, command), error: undefined })
                  setReviewOpen(false)
                  rootRef.current?.querySelector<HTMLDetailsElement>('.sb-add')?.removeAttribute('open')
                  requestAnimationFrame(() => editorRef.current?.focus())
                }}
                onOpenReview={() => {
                  if (attachments.length) {
                    onChange({ error: 'Review 暂不支持附件，请移除附件后再开始' })
                    return
                  }
                  setReviewOpen(true)
                  rootRef.current?.querySelector<HTMLDetailsElement>('.sb-add')?.removeAttribute('open')
                }}
              />
              {presets.length > 0 && <div className="sb-menu-group">
                <div className="sb-menu-label">任务模板</div>
                {presets.map(preset => <button key={preset.id} type="button" className="sb-menu-item" disabled={draft.submitting} onClick={event => {
                  event.currentTarget.closest('details')?.removeAttribute('open')
                  applyPreset(preset)
                  requestAnimationFrame(() => editorRef.current?.focus())
                }}>{preset.name}</button>)}
              </div>}
              {!canAttachImages && !canAttachFiles && presets.length === 0 && !capabilities.actions.goal && !capabilities.actions.review && !capabilities.actions.plan && <span className="sb-menu-empty">暂无可添加内容</span>}
            </div>
          </details>
          {permissionModes.length > 0 && <label className="sb-cfg">
            <select
              aria-label="权限模式"
              value={resolveAgentPermission(agent, effectiveSelection?.permissionMode) || ''}
              disabled={draft.submitting}
              onChange={event => commitSelection({ permissionMode: event.target.value as PermissionMode })}
              title={permissionModes.find(mode => mode.id === effectiveSelection?.permissionMode)?.hint || '权限模式'}
            >{permissionModes.map(mode => <option key={mode.id} value={mode.id} title={mode.hint}>{mode.label}</option>)}</select>
          </label>}
          <details className="sb-menu sb-agent" name="assistant-draft-runtime" data-agent-id={agent?.id || explicitAgentId || ''} data-model={model?.id || ''} data-effort={selectedEffort || ''} onToggle={event => { if (!event.currentTarget.open) setActiveSub(null) }}>
            <summary className="sb-effort-btn" aria-label="选择 Agent、模型与思考强度" aria-disabled={draft.submitting} title={draft.submitting ? '正在创建会话，运行配置已锁定' : 'Agent、模型与思考强度（发送后锁定 Agent）'} onClick={event => { if (draft.submitting) event.preventDefault() }}>
              {showFast && effectiveSelection?.fastMode && <span className="sb-flash" aria-hidden><UiIcon name="zap" size={13} /></span>}
              <span className="sb-effort-ico" aria-hidden><AgentIcon agentId={agent?.id || unavailableChosenAgent?.id || ''} adapter={agent?.adapter || unavailableChosenAgent?.adapter} size={14} /></span>
              <span className="sb-effort-agent">{agent?.name || (selectedAgentUnavailable ? `${unavailableChosenAgent?.name || explicitAgentId} · 不可用` : '选择 Agent')}</span>
              {agent?.capabilities.modelSelect && <><span className="title-generator-sep">·</span><span className="sb-effort-model">{modelLabel}</span></>}
              {typeof model?.loadPercent === 'number' && <LoadBadge percent={model.loadPercent} />}
              {agent?.adapter === 'nika' && effectiveSelection?.nikaPinnedModel && <UiIcon name="lock" size={12} />}
              {effortText && <span className="sb-effort-lvl">{effortText}</span>}
              {showMax && effectiveSelection?.maxMode && <span className="sb-maxtag" aria-hidden>{mcodeMax ? '1M' : 'Max'}</span>}
              <UiIcon name="chevron-down" size={12} />
            </summary>
            <div className="sb-menu-pop assistant-draft-runtime-menu">
              <div className="sb-menu-label">运行体（发送后锁定 Agent）</div>
              <div className="sb-sub-wrap">
                <button type="button" className={`sb-menu-item sb-sub-entry ${activeSub === 'agent' ? 'is-sub-open' : ''}`} disabled={draft.submitting} aria-expanded={activeSub === 'agent'} onClick={() => setActiveSub(value => value === 'agent' ? null : 'agent')}>
                  <span className="cfg-agent-icon"><AgentIcon agentId={agent?.id || unavailableChosenAgent?.id || ''} adapter={agent?.adapter || unavailableChosenAgent?.adapter} size={14} /></span>
                  <span className="sb-entry-body">Agent<small>{agent?.name || (selectedAgentUnavailable ? `${unavailableChosenAgent?.name || explicitAgentId} · 不可用` : '选择 Agent')}</small></span>
                  <UiIcon name="chevron-right" size={13} className="sb-entry-chev" />
                </button>
                {activeSub === 'agent' && <SubmenuPopover>
                  <div className="sb-menu-label sb-sub-title">Agent</div>
                  {availableAgents.map(item => <button key={item.id} type="button" role="option" aria-selected={item.id === agent?.id} className={`sb-menu-item sb-sub-opt ${item.id === agent?.id ? 'is-sel' : ''}`} disabled={draft.submitting} onClick={() => selectAgent(item)}>
                    <span className="sb-sub-radio" aria-hidden />
                    <span className="sb-entry-body"><span className="sb-agent-name"><AgentIcon agentId={item.id} adapter={item.adapter} size={14} /><span className="sb-agent-name-label">{item.name}</span></span></span>
                    <UiIcon name="check" size={13} className="sb-sub-check" />
                  </button>)}
                  {!availableAgents.length && <span className="sb-menu-empty">没有可用的个人助手 Agent</span>}
                </SubmenuPopover>}
              </div>
              {agent?.capabilities.modelSelect && <div className="sb-sub-wrap">
                <button type="button" className={`sb-menu-item sb-sub-entry ${activeSub === 'model' ? 'is-sub-open' : ''}`} disabled={draft.submitting || !agent.models.length} aria-expanded={activeSub === 'model'} onClick={() => setActiveSub(value => value === 'model' ? null : 'model')}>
                  <UiIcon name="model" size={14} /><span className="sb-entry-body">模型<small>{modelLabel}</small></span><UiIcon name="chevron-right" size={13} className="sb-entry-chev" />
                </button>
                {activeSub === 'model' && <SubmenuPopover wide>
                  <ModelMenuHeader models={agent.models} pinned={agent.adapter === 'nika'} />
                  {agent.models.map(item => <ModelMenuOption
                    key={`${item.id}:${item.modelSource?.kind || 'native'}:${item.modelSource?.sourceId || ''}`}
                    model={item}
                    selected={item.id === model?.id && (!effectiveSelection?.modelSource || sameModelSource(item.modelSource, effectiveSelection.modelSource))}
                    disabled={draft.submitting}
                    pinnedModel={effectiveSelection?.nikaPinnedModel}
                    onSelect={() => selectModel(item)}
                    onTogglePin={agent.adapter === 'nika' ? () => {
                      commitSelection({ model: item.id, modelSource: item.modelSource, nikaPinnedModel: effectiveSelection?.nikaPinnedModel === item.id ? null : item.id })
                    } : undefined}
                  />)}
                </SubmenuPopover>}
              </div>}
              {(nativeThinking || agent?.capabilities.reasoningEffort) && efforts.length > 0 && <div className="sb-sub-wrap">
                <button type="button" className={`sb-menu-item sb-sub-entry ${activeSub === 'effort' ? 'is-sub-open' : ''}`} disabled={draft.submitting} aria-expanded={activeSub === 'effort'} onClick={() => setActiveSub(value => value === 'effort' ? null : 'effort')}>
                  <UiIcon name="sliders" size={14} /><span className="sb-entry-body">{nativeThinking ? 'Thinking' : '推理强度'}<small>{effortText}</small></span><UiIcon name="chevron-right" size={13} className="sb-entry-chev" />
                </button>
                {activeSub === 'effort' && <SubmenuPopover>
                  <div className="sb-menu-label sb-sub-title">{nativeThinking ? 'Thinking' : '推理强度'}</div>
                  {efforts.map(effort => <button key={effort} type="button" role="option" aria-selected={selectedEffort === effort} className={`sb-menu-item sb-sub-opt ${selectedEffort === effort ? 'is-sel' : ''}`} disabled={draft.submitting} onClick={() => commitSelection(nativeThinking ? { thinking: effort } : { effort: effort as ReasoningEffort, ...(agent.adapter === 'qoder' ? { qoderThinkingDisabled: false } : {}) })}>
                    <span className="sb-sub-radio" aria-hidden /><span className="sb-entry-body">{agent?.adapter === 'kimi' ? effort : EFFORT_LABEL[effort as ReasoningEffort] || effort}</span><UiIcon name="check" size={13} className="sb-sub-check" />
                  </button>)}
                </SubmenuPopover>}
              </div>}
              {agent?.adapter === 'qoder' && !!model?.qoderContextWindows?.length && <div className="sb-sub-wrap">
                <button type="button" className={`sb-menu-item sb-sub-entry ${activeSub === 'qoder-context' ? 'is-sub-open' : ''}`} disabled={draft.submitting} aria-expanded={activeSub === 'qoder-context'} onClick={() => setActiveSub(value => value === 'qoder-context' ? null : 'qoder-context')}><UiIcon name="sliders" size={14} /><span className="sb-entry-body">上下文窗口<small>{(effectiveSelection?.qoderContextWindow || model.contextWindow)?.toLocaleString()}</small></span><UiIcon name="chevron-right" size={13} className="sb-entry-chev" /></button>
                {activeSub === 'qoder-context' && <SubmenuPopover>{model.qoderContextWindows.map(window => <button key={window} type="button" role="option" aria-selected={(effectiveSelection?.qoderContextWindow || model.contextWindow) === window} className={`sb-menu-item sb-sub-opt ${(effectiveSelection?.qoderContextWindow || model.contextWindow) === window ? 'is-sel' : ''}`} disabled={draft.submitting} onClick={() => commitSelection({ qoderContextWindow: window })}><span className="sb-sub-radio" /><span className="sb-entry-body">{window.toLocaleString()} Token</span></button>)}</SubmenuPopover>}
              </div>}
              {agent?.adapter === 'qoder' && model?.qoderThinkingDisabled && <button type="button" className={`sb-menu-item sb-switch-row ${effectiveSelection?.qoderThinkingDisabled ? 'is-on' : ''}`} role="switch" aria-checked={effectiveSelection?.qoderThinkingDisabled === true} disabled={draft.submitting} onClick={() => commitSelection({ qoderThinkingDisabled: !effectiveSelection?.qoderThinkingDisabled })}><UiIcon name="sliders" size={14} /><span className="sb-entry-body">关闭思考</span><span className={`sb-switch ${effectiveSelection?.qoderThinkingDisabled ? 'on' : ''}`} aria-hidden /></button>}
              {(showFast || showMax) && <><div className="sb-menu-sep" role="separator" />{showFast && <button type="button" className={`sb-menu-item sb-switch-row ${effectiveSelection?.fastMode ? 'is-on' : ''}`} role="switch" aria-checked={effectiveSelection?.fastMode === true} disabled={draft.submitting} onClick={() => commitSelection({ fastMode: !effectiveSelection?.fastMode })}><UiIcon name="zap" size={14} /><span className="sb-entry-body">快速模式<small>更快返回、成本更高</small></span><span className={`sb-switch ${effectiveSelection?.fastMode ? 'on' : ''}`} aria-hidden /></button>}{showMax && <button type="button" className={`sb-menu-item sb-switch-row ${effectiveSelection?.maxMode ? 'is-on' : ''}`} role="switch" aria-checked={effectiveSelection?.maxMode === true} disabled={draft.submitting} onClick={() => commitSelection({ maxMode: !effectiveSelection?.maxMode })}><UiIcon name="diff" size={14} /><span className="sb-entry-body">{mcodeMax ? '1M 上下文' : 'Max 上下文'}<small>使用最大上下文窗口</small></span><span className={`sb-switch ${effectiveSelection?.maxMode ? 'on' : ''}`} aria-hidden /></button>}</>}
            </div>
          </details>
          <span className="sb-spacer" />
          <button type="button" className="btn-send composer-send-btn" aria-label={draft.submitting ? '创建中' : '发送'} title={draft.submitting ? '正在创建会话…' : '发送并创建会话（⌘⏎）'} disabled={!canSend} onClick={() => { void submit() }}>
            {draft.submitting ? <span className="loading-spinner" aria-hidden /> : <SendIcon />}
          </button>
        </div>
      </div>
      <p className="assistant-app-draft-hint">发送消息正式创建会话后不可更换 Agent（模型、思考强度与权限可在轮次间调整）</p>
      {!!incompatibleAttachments.length && <div className="assistant-app-draft-warning" role="alert">当前 Agent 或模型不支持以下附件，请移除或切换运行体：{incompatibleAttachments.map(attachment => <button key={attachment.path} type="button" disabled={draft.submitting} onClick={() => removeAttachment(attachments.indexOf(attachment))}>移除 {attachment.name}</button>)}</div>}
      {(draft.error || loadError || workspaceError || assistantCommand || unavailableNotice || notice) && <div className={draft.error || loadError || selectedAgentUnavailable ? 'assistant-app-draft-error' : 'assistant-app-draft-notice'} role={draft.error || loadError || selectedAgentUnavailable ? 'alert' : 'status'}>{draft.error || (loadError ? `个人助手配置读取失败：${loadError}` : assistantCommand ? '这里已经是新对话草稿，直接输入内容即可；发送后会创建正式会话。' : unavailableNotice || workspaceError || notice)}{loadError && <button type="button" onClick={() => setRetry(value => value + 1)}>重试</button>}</div>}
    </div>
    <ReviewStartDialog open={reviewOpen} submitting={draft.submitting} onClose={() => setReviewOpen(false)} onSubmit={review => { setReviewOpen(false); void submitNativeAction(review) }} />
  </div>
}
