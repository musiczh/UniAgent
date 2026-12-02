import { pendingTaskRequest, finishTaskRequest } from '@shared/taskRequest'
import { resolveAgentModel, resolveAgentPermission, resolveModelEffort, resolveModelThinking, supportsModelImages, withLastAgentChoices } from '@shared/agentChoices'
import type { TeamDefinition, TeamCreateProjectInput } from '@shared/teamTypes'
import type { Requirement } from '@shared/requirementTypes'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  AgentDef,
  AgentPref,
  Attachment,
  HandoffPreset,
  ModelDef,
  PermissionMode,
  PickedFile,
  PrefsData,
  Project,
  ProjectGitInfo,
  ReasoningEffort,
  Session,
  SessionConfig,
  WorkspaceSelection
} from '@shared/types'
import { DEFAULT_ENABLED_AGENT_IDS } from '@shared/types'
import type {
  ComposerCommand,
  NativeReviewDraft,
  NativeThreadAction,
  NativeTurnSelectionRequest
} from '@shared/nativeCapabilities'
import {
  buildNativeCapabilityScope,
  useSlashField,
  useAttachments,
  useDismissableDetails,
  retainNativeCandidateIds,
  getCachedAttachmentPreview,
  useNativeCapabilities
} from '../hooks'
import { SlashMenu } from './SlashMenu'
import { ComposerCapabilityChips, replaceComposerCommand } from './SkillChips'
import { NativeActionMenu } from './NativeActionMenu'
import { ReviewStartDialog } from './ReviewStartDialog'
import {
  buildComposerDelivery,
  buildNativeGoalLimits,
  NativeGoalOptions,
  type ComposerDelivery,
  type ComposerDraftSeed
} from './Composer'
import { AgentIcon } from './AgentIcon'
import { AttachmentImagePreview, AttachmentThumbnail } from './AttachmentThumbnail'
import { AgentBetaBadge } from './AgentBetaBadge'
import { SendIcon, UiIcon } from './Icons'
import { LoadBadge, ModelMenuHeader, ModelMenuOption } from './ModelPicker'
import { SubmenuPopover } from './SubmenuPopover'
import { ProjectPicker } from './ProjectPicker'
import { MarkdownEditor } from './MarkdownEditor'
import type { ComposerPasteEvent, MarkdownInputHandle } from '../markdownInput'
import { useRequirements } from '../useRequirements'
import type { RouterSnapshot } from '@shared/router'
import { animateSentContent, associateSendOrigin, cancelSendOrigin, captureSendOrigin } from '../conversationMotion'
import { failRouterSubmission, stageRouterSubmission, useRouterSubmissions } from '../routerSubmissions'

const EFFORT_LABEL: Record<ReasoningEffort, string> = {
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
  ultra: 'Ultra'
}

export function resolveQuickCreateAgent<T extends { id: string }>(
  installed: T[],
  requestedAgentId?: string,
  lastAgentId?: string
): T | undefined {
  if (requestedAgentId) return installed.find((item) => item.id === requestedAgentId)
  return installed.find((item) => item.id === lastAgentId) || installed[0]
}

export function resolveRequirementProjectId(
  requirementId: string | undefined,
  requirements: Pick<Requirement, 'id' | 'projectId'>[],
  projects: Pick<Project, 'id'>[]
): string | undefined {
  const projectId = requirements.find((requirement) => requirement.id === requirementId)?.projectId
  return projects.some((project) => project.id === projectId) ? projectId : undefined
}

export function resolveSelectableTeamId(
  teams: readonly TeamDefinition[],
  teamUnavailableReasons: Readonly<Record<string, string>>,
  ...preferredIds: (string | null | undefined)[]
): string {
  const isUsable = (entry: TeamDefinition | undefined): entry is TeamDefinition =>
    !!entry && entry.status === 'active' && !teamUnavailableReasons[entry.id]
  for (const id of preferredIds) {
    if (!id) continue
    const match = teams.find((entry) => entry.id === id)
    if (isUsable(match)) return match.id
  }
  return teams.find((entry) => isUsable(entry))?.id || ''
}

const ROUTER_DRAFT_KEY = 'ua.router-task-draft'
// RouterAgent 的输入框独立记住上次选择的执行方与模型，避免与首页 prefs /
// `uniagent.mode` / `ua.lastTeamId` 互相覆盖（两个入口的默认执行方互不影响）。
const ROUTER_EXECUTOR_KEY = 'ua.router-task-executor'
const routerDraftSubmissions = new EventTarget()

type RouterAgentChoiceMemory = {
  model?: string
  effort?: ReasoningEffort | ''
  kimiThinking?: string
  zcodeThinking?: string
  permissionMode?: PermissionMode
  fastMode?: boolean
  maxMode?: boolean
}

type RouterExecutorMemory = {
  executor?: 'agent' | 'team'
  teamId?: string
  agentId?: string
  byAgent?: Record<string, RouterAgentChoiceMemory>
}

/** Storage is optional: a disabled or corrupt store must never block the composer. */
function readRouterExecutorMemory(): RouterExecutorMemory {
  try {
    const raw = localStorage.getItem(ROUTER_EXECUTOR_KEY)
    const parsed = raw ? JSON.parse(raw) as RouterExecutorMemory | null : null
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function NewTaskPanel({
  agents,
  teams = [], teamUnavailableReasons = {}, onCreateTeam, onManageTeams,
  enabledAgentIds = [...DEFAULT_ENABLED_AGENT_IDS],
  requirementsEnabled = false,
  loading = false,
  loadError,
  onCreate,
  onCreateNativeAction,
  onCommitCreatedSession,
  promptPrefill,
  onOpenSettings,
  onRouterSubmitted,
  onRouterSubmitting,
  onRedetect,
  quickCreateSeed,
  routerMode
}: {
  agents: AgentDef[]
  teams?: TeamDefinition[]
  teamUnavailableReasons?: Record<string, string>
  onCreateTeam?: (input: TeamCreateProjectInput) => Promise<void>
  onManageTeams?: () => void
  enabledAgentIds?: string[]
  /** 需求总开关关闭时不显示需求选择，提交时忽略已选/seed 的需求绑定。 */
  requirementsEnabled?: boolean
  loading?: boolean
  loadError?: string | null
  onCreate?: (
    config: SessionConfig,
    prompt: string,
    attachments?: Attachment[],
    selection?: NativeTurnSelectionRequest,
    activatePlan?: boolean
  ) => Promise<Session>
  onCreateNativeAction?: (
    config: SessionConfig,
    action: NativeThreadAction
  ) => Promise<Session>
  onCommitCreatedSession?: (session: Session, seed: ComposerDraftSeed | null) => void
  promptPrefill?: { text: string } | null
  onOpenSettings?: () => void
  onRouterSubmitted?: () => void
  onRouterSubmitting?: () => void
  onRedetect?: () => void
  quickCreateSeed?: (Partial<Pick<SessionConfig, 'agentId' | 'projectId' | 'requirementId'>> & { teamId?: string }) | null
  routerMode?: RouterSnapshot
}): JSX.Element {
  const routerOnly = !!routerMode
  const available = agents.filter((a) => a.lifecycle?.availability === 'available')
  const enabledAgentIdSet = new Set(enabledAgentIds)
  const installed = available.filter((a) => enabledAgentIdSet.has(a.id))
  const routerMemoryRef = useRef<RouterExecutorMemory | null>(null)
  const routerMemory = (): RouterExecutorMemory => (routerMemoryRef.current ??= routerOnly ? readRouterExecutorMemory() : {})
  const [executor, setExecutor] = useState<'agent' | 'team'>(() => routerOnly
    ? routerMemory().executor === 'team' ? 'team' : 'agent'
    : (quickCreateSeed?.teamId || localStorage.getItem('uniagent.mode') === 'team') ? 'team' : 'agent')
  const [teamId, setTeamId] = useState(routerOnly
    ? routerMemory().teamId || ''
    : quickCreateSeed?.teamId || localStorage.getItem('ua.lastTeamId') || '')
  const team = teams.find(t => t.id === teamId)
  const teamLeader = team?.members.find(m => m.id === team.leaderMemberId)?.role
  const leaderAgent = agents.find(a => a.id === teamLeader?.agentId)
  const isTeam = executor === 'team'
  useEffect(() => {
    if (quickCreateSeed?.teamId) {
      setExecutor('team')
      setTeamId(quickCreateSeed.teamId)
    } else if (quickCreateSeed?.agentId) {
      setExecutor('agent')
    }
  }, [quickCreateSeed])
  useEffect(() => {
    if (!isTeam || submittingRef.current) return
    if (team && team.status === 'active' && !teamUnavailableReasons[team.id]) return
    const nextTeamId = resolveSelectableTeamId(
      teams,
      teamUnavailableReasons,
      teamId,
      // RouterAgent 页只回退到自己的记忆，绝不读写首页的团队选择。
      routerOnly ? routerMemory().teamId : localStorage.getItem('ua.lastTeamId')
    )
    if (nextTeamId && nextTeamId !== teamId) {
      setTeamId(nextTeamId)
      if (!routerOnly) localStorage.setItem('ua.lastTeamId', nextTeamId)
    } else if (!nextTeamId && teamId && teams.length > 0 && (!team || team.status === 'archived')) {
      setTeamId('')
    }
  }, [isTeam, team, teamId, teams, teamUnavailableReasons])
  const [agentId, setAgentId] = useState<string>('')
  const [routeAutomatically, setRouteAutomatically] = useState(routerOnly)
  const [routerSnapshot, setRouter] = useState<RouterSnapshot>()
  const router = routerMode || routerSnapshot
  useEffect(() => {
    if (routerOnly) return
    let active = true
    const refresh = () => void window.uniagent.getRouterSnapshot().then(value => { if (active) setRouter(value) }).catch(() => {})
    refresh()
    const stop = window.uniagent.onRouterChanged(refresh)
    return () => { active = false; stop() }
  }, [agents, routerOnly])
  const [model, setModel] = useState<string>('')
  const [nikaPinnedModel, setNikaPinnedModel] = useState<string | null>(null)
  const [kimiThinking, setKimiThinking] = useState('')
  const [zcodeThinking, setZcodeThinking] = useState('')
  const [effort, setEffort] = useState<ReasoningEffort | ''>('')
  const [perm, setPerm] = useState<PermissionMode | undefined>()
  const [fastMode, setFastMode] = useState<boolean>(false)
  const [maxMode, setMaxMode] = useState<boolean>(false)
  // 需求补：the HOME composer mirrors the in-session status bar. The Agent menu's
  // 模型 / 推理强度 rows are entry rows: clicking one opens a second-level list to
  // its RIGHT (side-by-side), top-aligned, WITHOUT closing the main popover.
  // Re-clicking collapses it; the other row swaps the side list. Reset on close.
  const [activeSub, setActiveSub] = useState<'model' | 'effort' | 'agent' | 'team' | null>(null)
  useEffect(() => {
    setActiveSub((current) => {
      if (isTeam && (current === 'model' || current === 'effort')) return null
      if (!isTeam && current === 'team') return null
      return current
    })
  }, [isTeam])
  const [hoveredTeamTip, setHoveredTeamTip] = useState<{
    id: string
    name: string
    reason: string
    top: number
    left: number
    side: 'right' | 'left'
  } | null>(null)
  function openTeamTip(entry: TeamDefinition, reason: string, rowEl: HTMLElement): void {
    const rowRect = rowEl.getBoundingClientRect()
    const menuRect = (rowEl.closest('.sb-sub-menu') as HTMLElement | null)?.getBoundingClientRect() || rowRect
    const tipWidth = 282
    const gap = 10
    const edgePad = 12
    const placeRight = menuRect.right + gap + tipWidth <= window.innerWidth - edgePad
    const left = placeRight ? menuRect.right + gap : Math.max(edgePad, menuRect.left - gap - tipWidth)
    const top = Math.max(edgePad, Math.min(rowRect.top - 4, window.innerHeight - 140))
    setHoveredTeamTip({ id: entry.id, name: entry.name, reason, top, left, side: placeRight ? 'right' : 'left' })
  }
  useEffect(() => {
    if (activeSub !== 'team') {
      setHoveredTeamTip(null)
      return
    }
    setHoveredTeamTip((current) => {
      if (!current) return null
      const nextReason = teamUnavailableReasons[current.id]
      if (!nextReason) return null
      return nextReason === current.reason ? current : { ...current, reason: nextReason }
    })
  }, [activeSub, teamUnavailableReasons])
  useEffect(() => {
    if (!hoveredTeamTip) return
    const clear = (): void => setHoveredTeamTip(null)
    window.addEventListener('resize', clear)
    window.addEventListener('scroll', clear, true)
    return () => {
      window.removeEventListener('resize', clear)
      window.removeEventListener('scroll', clear, true)
    }
  }, [hoveredTeamTip])
  const { requirements, loading: requirementsLoading, error: requirementsError } = useRequirements()
  const [projects, setProjects] = useState<Project[]>([])
  const [projectId, setProjectId] = useState('default')
  const [workspaceChoice, setWorkspaceChoice] = useState<WorkspaceSelection & { projectId: string }>({ projectId: '', mode: 'local', baseRef: 'HEAD' })
  const [automaticWorkspace, setAutomaticWorkspace] = useState<WorkspaceSelection['mode']>()
  const [workspaceGeneration, setWorkspaceGeneration] = useState(0)
  const [defaultWorktree, setDefaultWorktree] = useState<boolean>()
  const [worktreeSettingsError, setWorktreeSettingsError] = useState('')
  useEffect(() => {
    let live = true, version = 0
    const refresh = async () => {
      const ticket = ++version
      try {
        const settings = await window.uniagent.getAppSettings()
        if (live && ticket === version) { setDefaultWorktree(settings.defaultTaskWorktree === true); setWorktreeSettingsError('') }
      } catch { if (live && ticket === version) setWorktreeSettingsError('工作树设置读取失败，请重新打开新建任务。') }
    }
    void refresh()
    const stop = window.uniagent.onUniAgentManagementChanged(resource => { if (resource === 'settings') void refresh() })
    return () => { live = false; stop() }
  }, [])
  const [projectGitState, setProjectGitState] = useState<{ projectId: string; info: ProjectGitInfo }>()
  const gitProbeRef = useRef(0)
  const [requirementId, setRequirementId] = useState<string | undefined>(quickCreateSeed?.requirementId)
  // 需求开关关闭时提交不带需求绑定（忽略已选与 quickCreateSeed 的 requirementId）。
  const effectiveRequirementId = requirementsEnabled ? requirementId : undefined
  const [prompt, setPrompt] = useState<string>(() => {
    try { return routerOnly ? localStorage.getItem(ROUTER_DRAFT_KEY) || '' : '' }
    catch { return '' }
  })
  useEffect(() => {
    if (!routerOnly) return
    try {
      if (prompt) localStorage.setItem(ROUTER_DRAFT_KEY, prompt)
      else localStorage.removeItem(ROUTER_DRAFT_KEY)
    } catch { /* Draft storage is optional. */ }
  }, [routerOnly, prompt])
  const [command, setCommand] = useState<ComposerCommand | null>(null)
  const [goalMaxRounds, setGoalMaxRounds] = useState('')
  const [goalTokenBudget, setGoalTokenBudget] = useState('')
  const [reviewDialogOpen, setReviewDialogOpen] = useState(false)
  const [presets, setPresets] = useState<HandoffPreset[]>([])
  const [submitting, setSubmitting] = useState(false)
  // 记录本次提交由哪个按钮触发，spinner 只显示在真正被点击的按钮上。
  const [submittingTarget, setSubmittingTarget] = useState<'direct' | 'router' | null>(null)
  const [submitError, setSubmitError] = useState('')
  const submittingRef = useRef(false)
  const agent = installed.find((a) => a.id === agentId)
  const selectedProjectId = effectiveRequirementId ? resolveRequirementProjectId(effectiveRequirementId, requirements, projects) : projectId
  const selectedProject = projects.find((project) => project.id === selectedProjectId) || (!effectiveRequirementId ? projects.find((project) => project.isDefault) : undefined)
  const isArchivedProject = (id?: string | null): boolean => !!id && !!projects.find((project) => project.id === id)?.archived
  // Shown proactively (not only after a failed send) so an archived selection is
  // never mistaken for a usable scope for the preserved draft. RouterAgent 没有
  // 项目选择器，归属由路由器决定，所以这里的单项目校验对它不生效。
  const archivedProjectSelectionError = !routerOnly && !effectiveRequirementId && isArchivedProject(selectedProjectId)
    ? '所选项目已归档，请先恢复项目或重新选择'
    : ''
  const scopeError = (() => {
    if (routerOnly) return ''
    if (effectiveRequirementId) {
      if (requirementsLoading || requirementsError) return requirementsError || '需求或主项目不可用，请重新选择归属'
      if (!selectedProject || requirements.find(r => r.id === effectiveRequirementId)?.status === 'archived' || isArchivedProject(selectedProject.id)) {
        return '需求或主项目不可用，请重新选择归属'
      }
      return ''
    }
    return archivedProjectSelectionError
  })()
  const projectGitInfo = projectGitState && projectGitState.projectId === selectedProject?.id ? projectGitState.info : undefined
  // RouterAgent 页里团队同样交给 RouterAgent 判断归属，所以自动归属继续生效；
  // 只有在首页新建任务时团队无法经过路由器，才关掉自动归属。RouterAgent 页没有
  // 项目/需求选择器，自动归属恒为开启。
  const automaticScope = routerOnly || (routeAutomatically && !isTeam)
  const workspaceMode = automaticScope ? automaticWorkspace || (defaultWorktree ? 'worktree' : 'local') : workspaceChoice.projectId === selectedProject?.id ? workspaceChoice.mode : defaultWorktree && projectGitInfo?.canCreateWorktree && projectGitInfo.currentBranch ? 'worktree' : 'local'
  const workspacePending = defaultWorktree === undefined || !!worktreeSettingsError || !!(!automaticScope && defaultWorktree && workspaceChoice.projectId !== selectedProject?.id && !projectGitInfo)
  const workspaceBaseRef = !automaticScope && workspaceChoice.projectId === selectedProject?.id ? workspaceChoice.baseRef || 'HEAD' : 'HEAD'
  const worktreeUnavailable = workspaceMode === 'worktree' && !automaticScope && !projectGitInfo?.canCreateWorktree
  const workspaceRequest = useMemo<WorkspaceSelection | undefined>(() => workspaceMode === 'worktree'
    ? { mode: 'worktree', baseRef: workspaceBaseRef, requestId: crypto.randomUUID() }
    : undefined, [workspaceMode, workspaceBaseRef, automaticScope, selectedProject?.id, requirementId, agentId, isTeam, teamId, workspaceGeneration])
  // RouterAgent 由路由器选出实际仓库，工作树只能固定从 HEAD 起；requestId 只随
  // 重试代次变化，避免首页某个项目的 baseRef 分支被带进 RouterAgent 选出的其它仓库。
  const routerWorkspaceMode: WorkspaceSelection['mode'] = automaticWorkspace || (defaultWorktree ? 'worktree' : 'local')
  const routerWorkspacePending = defaultWorktree === undefined || !!worktreeSettingsError
  const routerWorkspaceRequest = useMemo<WorkspaceSelection | undefined>(() => routerWorkspaceMode === 'worktree'
    ? { mode: 'worktree', baseRef: 'HEAD', requestId: crypto.randomUUID() }
    : undefined, [routerWorkspaceMode, workspaceGeneration])
  const preparedWorktree = !automaticScope && workspaceRequest && projectGitInfo?.pendingWorktree?.creationRequestId === workspaceRequest.requestId ? projectGitInfo?.pendingWorktree : undefined
  const workdir = preparedWorktree?.state === 'ready' ? preparedWorktree.workdir : selectedProject?.primaryDirectory || window.uniagent.homeDir || ''

  async function refreshProjectGitInfo(): Promise<void> {
    if (!selectedProject || automaticScope) return
    const generation = ++gitProbeRef.current
    try {
      const info = await window.uniagent.getProjectGitInfo(selectedProject.id, workspaceRequest?.requestId)
      if (generation === gitProbeRef.current) setProjectGitState({ projectId: selectedProject.id, info })
    } catch (error) {
      if (generation === gitProbeRef.current) setProjectGitState({ projectId: selectedProject.id, info: { branches: [], canCreateWorktree: false, inspectionFailed: true, unavailableReason: errorMessage(error) } })
    }
  }

  useEffect(() => {
    setWorkspaceChoice({ projectId: '', mode: 'local', baseRef: 'HEAD' })
  }, [selectedProject?.id, selectedProject?.primaryDirectory])

  useEffect(() => {
    void refreshProjectGitInfo()
    return () => { gitProbeRef.current += 1 }
  }, [automaticScope, selectedProject?.id, selectedProject?.primaryDirectory, workspaceRequest?.requestId])
  // Persisted last-choice prefs (Doc5 T2); null until loaded.
  const prefsRef = useRef<PrefsData | null>(null)
  const handledPromptPrefillRef = useRef<{ text: string } | null>(null)
  const handledQuickCreateSeedRef = useRef<typeof quickCreateSeed>(null)
  const skipRestoreAgentRef = useRef<string | null>(null)
  const [prefsLoaded, setPrefsLoaded] = useState(false)
  const lastContractAgentRef = useRef<AgentDef | undefined>()
  const taRef = useRef<MarkdownInputHandle>(null)
  const composerBoxRef = useRef<HTMLDivElement>(null)
  useDismissableDetails(composerBoxRef, () => setActiveSub(null))
  // 需求5: the initial task box supports image/file attachments too.
  const {
    attachments,
    setAttachments,
    addPickedFiles,
    pasteImage,
    removeAttachment,
    previews
  } = useAttachments()
  const attachmentsRef = useRef(attachments)
  const previewsRef = useRef(previews)
  attachmentsRef.current = attachments
  previewsRef.current = previews
  const [routerImagesReady, setRouterImagesReady] = useState(!routerOnly)
  const routerImagesLoaded = useRef(false)
  const submittedImages = useRef(new Set<string>())
  useEffect(() => {
    if (!routerOnly) return
    let active = true
    void Promise.resolve().then(() => window.uniagent.getRouterDraftImages()).then(images => {
      if (active) { addPickedFiles(images.filter(image => !submittedImages.current.has(image.path))); routerImagesLoaded.current = true }
    }).catch(() => {}).finally(() => { if (active) setRouterImagesReady(true) })
    return () => { active = false }
  }, [routerOnly, addPickedFiles])
  useLayoutEffect(() => {
    if (!routerOnly || !routerImagesReady || !routerImagesLoaded.current) return
    const images = attachments.filter(image => image.kind === 'image').map(image => ({ ...image, previewDataUrl: previews[image.path] }))
    void window.uniagent.saveRouterDraftImages(images).catch(() => {})
  }, [routerOnly, routerImagesReady, attachments, previews])
  useLayoutEffect(() => () => {
    if (!routerOnly || routerImagesLoaded.current) return
    const images = attachmentsRef.current.filter(image => image.kind === 'image').map(image => ({ ...image, previewDataUrl: previewsRef.current[image.path] }))
    if (images.length) void window.uniagent.saveRouterDraftImages(images, true).catch(() => {})
  }, [routerOnly])
  useEffect(() => {
    if (!routerOnly) return
    const accepted = (event: Event) => {
      const submitted = (event as CustomEvent<{ prompt: string; images: Attachment[] }>).detail
      submitted.images.forEach(image => submittedImages.current.add(image.path))
      setPrompt(current => current === submitted.prompt ? '' : current)
      setAttachments(current => current.filter(image => image.kind !== 'image' || !submitted.images.some(sent => sent.path === image.path)))
    }
    routerDraftSubmissions.addEventListener('accepted', accepted)
    return () => routerDraftSubmissions.removeEventListener('accepted', accepted)
  }, [routerOnly, setAttachments])
  const setupInfo: Record<string, { install: string; login: string; docs: string }> = {
    zcode: { install: '按官方说明准备 ZCode 运行时', login: '设置 → Agent → ZCode：填写 API Key 并检测配置', docs: 'https://github.com/zai-org/ZCode' },
    codex: { install: 'npm install -g @openai/codex', login: 'codex login', docs: 'https://developers.openai.com/codex/cli' },
    traex: { install: '按 TraeX 官方文档安装 traecli', login: 'traecli login', docs: 'https://www.trae.ai/trae-cli' },
    claude: { install: 'npm install -g @anthropic-ai/claude-code', login: 'claude auth login', docs: 'https://docs.anthropic.com/en/docs/claude-code' },
    kimi: { install: 'npm install -g @moonshot-ai/kimi-code', login: 'kimi login', docs: 'https://code.kimi.com' },
    stepcode: { install: 'curl -fsSL https://static-openapi.stepfun.com/stepcode/install.sh | bash', login: '设置 → Agent → Step Code：一键登录或填写 Step API Key', docs: 'https://github.com/stepfun-ai/Step-Code' },
    deepseek: { install: '在设置 → Agent → DeepSeek Harness 安装', login: '在 DeepSeek Harness 设置中保存 API Key', docs: 'https://github.com/deepseek-ai/deepseek-harness' },
    grok: { install: '按 Grok CLI 官方说明安装 grok', login: 'grok login', docs: 'https://grok.com' }
  }
  const { snapshot: capabilities, ready: capabilitiesReady } = useNativeCapabilities(agentId, workdir)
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
  } = useSlashField(taRef, capabilities.candidates)
  const selectedCandidates = useMemo(
    () => selectedIds.flatMap((id) => {
      const candidate = capabilities.candidates.find((item) => item.id === id)
      return candidate ? [candidate] : []
    }),
    [capabilities.candidates, selectedIds]
  )
  const promptRef = useRef(prompt)
  const routerSubmissions = useRouterSubmissions()
  const failedInput = routerSubmissions.at(-1)
  useEffect(() => {
    if (!routerOnly || !failedInput?.error || promptRef.current || attachmentsRef.current.length) return
    setPrompt(failedInput.prompt)
    setAttachments(failedInput.attachments?.map(attachment => ({ ...attachment,
      previewDataUrl: getCachedAttachmentPreview(attachment.path) })) || [])
  }, [routerOnly, failedInput])
  const selectedIdsRef = useRef(selectedIds)
  const commandRef = useRef(command)
  const agentIdRef = useRef(agentId)
  const workdirRef = useRef(workdir)
  promptRef.current = prompt
  selectedIdsRef.current = selectedIds
  commandRef.current = command
  agentIdRef.current = agentId
  workdirRef.current = workdir

  const nativeScope = buildNativeCapabilityScope(agentId, workdir)
  const previousNativeScopeRef = useRef(nativeScope)
  useEffect(() => {
    if (previousNativeScopeRef.current === nativeScope) return
    previousNativeScopeRef.current = nativeScope
    setCommand(null)
    setSelectedIds([])
  }, [nativeScope, setSelectedIds])

  useEffect(() => {
    if (!capabilitiesReady) return
    setSelectedIds((current) => retainNativeCandidateIds(current, capabilities.candidates))
  }, [capabilities.candidates, capabilitiesReady, setSelectedIds])

  /** RouterAgent 的记忆只在显式用户操作时写入，避免初始化/空列表把历史选择清空。 */
  function updateRouterMemory(mutate: (current: RouterExecutorMemory) => RouterExecutorMemory): void {
    if (!routerOnly) return
    const next = mutate(readRouterExecutorMemory())
    routerMemoryRef.current = next
    try { localStorage.setItem(ROUTER_EXECUTOR_KEY, JSON.stringify(next)) } catch { /* Storage is optional. */ }
  }

  function rememberRouterAgentChoice(targetAgentId: string, choice: RouterAgentChoiceMemory): void {
    updateRouterMemory(current => ({
      ...current,
      executor: 'agent',
      agentId: targetAgentId,
      byAgent: { ...current.byAgent, [targetAgentId]: { ...current.byAgent?.[targetAgentId], ...choice } }
    }))
  }

  function rememberRouterTeam(nextTeamId: string): void {
    updateRouterMemory(current => ({ ...current, executor: 'team', teamId: nextTeamId }))
  }

  /** 切换模型时同步校正不再兼容的推理强度 / Max 记忆，避免下次恢复出非法组合。 */
  function rememberRouterModelChoice(nextModel: ModelDef): void {
    if (!routerOnly || !agent) return
    rememberRouterAgentChoice(agent.id, {
      model: nextModel.id,
      effort: resolveModelEffort(nextModel, effort) || '',
      maxMode: (agent.adapter === 'traex' || agent.adapter === 'mcode') && !!nextModel.supportsMax && maxMode
    })
  }

  /** RouterAgent 独立记忆优先于设置页固定默认；非 RouterAgent 页恒为空。 */
  function routerAgentMemory(targetAgentId: string): RouterAgentChoiceMemory | undefined {
    return routerOnly ? routerMemory().byAgent?.[targetAgentId] : undefined
  }

  function routerThinkingMemory(nextAgent: AgentDef | undefined): string | undefined {
    if (!nextAgent) return undefined
    const memory = routerAgentMemory(nextAgent.id)
    return nextAgent.adapter === 'zcode' ? memory?.zcodeThinking : nextAgent.adapter === 'kimi' ? memory?.kimiThinking : undefined
  }

  function restoreAgentChoices(
    nextAgent: AgentDef,
    preset?: HandoffPreset,
    preserveCurrent = false
  ): RouterAgentChoiceMemory | null {
    if (submittingRef.current) return null
    const pref = withLastAgentChoices(prefsRef.current?.lastByAgent?.[nextAgent.id])
    // RouterAgent 的独立记忆优先于设置页固定默认值。
    const memory = routerAgentMemory(nextAgent.id)
    const nextModelDef = resolveAgentModel(nextAgent,
      preset?.model,
      preserveCurrent ? model : undefined,
      memory?.model,
      pref?.defaultModel
    )
    const nextModel = nextModelDef?.id || ''
    const modes = permissionModesForNewTask(nextAgent)
    const nextEffort = nextAgent.capabilities.reasoningEffort ? resolveModelEffort(nextModelDef,
      preset?.effort,
      preserveCurrent ? effort || undefined : undefined,
      memory?.effort || undefined,
      pref?.defaultEffort
    ) || '' : ''
    const nextPermission = [
      preset?.permissionMode,
      preserveCurrent ? perm : undefined,
      memory?.permissionMode,
      pref?.permissionMode
    ].find((value) => !!value && modes.some((item) => item.id === value))
    const nextThinking = resolveModelThinking(
      nextModelDef,
      preserveCurrent ? (nextAgent.adapter === 'zcode' ? zcodeThinking : kimiThinking) : undefined,
      routerThinkingMemory(nextAgent),
      pref?.defaultThinking,
      pref?.defaultEffort
    ) || ''
    const nextFastMode = nextAgent.adapter === 'codex' ? !!(memory?.fastMode ?? pref?.fastMode) : false
    const nextMaxMode = (nextAgent.adapter === 'traex' || nextAgent.adapter === 'mcode') && !!nextModelDef?.supportsMax
      ? !!(memory?.maxMode ?? pref?.maxMode)
      : false

    setModel(nextModel)
    setEffort(nextEffort)
    if (nextAgent.adapter === 'zcode') setZcodeThinking(nextThinking)
    if (nextAgent.adapter === 'kimi') setKimiThinking(nextThinking)
    setPerm(nextPermission || modes[0]?.id)
    if (!preserveCurrent) {
      setFastMode(nextFastMode)
      setMaxMode(nextMaxMode)
    }
    return {
      model: nextModel,
      effort: nextEffort,
      ...(nextAgent.adapter === 'kimi' ? { kimiThinking: nextThinking } : {}),
      ...(nextAgent.adapter === 'zcode' ? { zcodeThinking: nextThinking } : {}),
      permissionMode: nextPermission || modes[0]?.id,
      fastMode: preserveCurrent ? fastMode : nextFastMode,
      maxMode: preserveCurrent ? maxMode : nextMaxMode
    }
  }

  function applyPreset(preset: HandoffPreset): void {
    guardNewTaskConfigurationMutation(submittingRef.current, () => {
      const nextAgent =
        (preset.agentId ? installed.find((item) => item.id === preset.agentId) : undefined) ||
        installed.find((item) => item.id === agentId) ||
        installed[0]
      if (!nextAgent) return
      setPrompt(preset.prompt)
      const switchingAgent = nextAgent.id !== agentId
      if (switchingAgent) {
        skipRestoreAgentRef.current = nextAgent.id
        selectAgent(nextAgent.id)
      }
      const applied = restoreAgentChoices(nextAgent, preset, !switchingAgent)
      if (applied) rememberRouterAgentChoice(nextAgent.id, applied)
      requestAnimationFrame(() => taRef.current?.focus())
    })
  }

  useEffect(() => {
    const claim = claimNewTaskOneShotInput(
      promptPrefill,
      handledPromptPrefillRef.current,
      submittingRef.current
    )
    handledPromptPrefillRef.current = claim.claimed
    if (!promptPrefill || !claim.shouldApply) return
    setPrompt(promptPrefill.text)
  }, [promptPrefill])

  // Load persisted prefs once, then pick the last-used agent (Doc5 T2).
  useEffect(() => {
    let cancelled = false
    window.uniagent.getPrefs().then((p) => {
      if (cancelled) return
      prefsRef.current = p
      setPrefsLoaded(true)
    })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const loadProjects = (): void => { void window.uniagent.listProjects().then((next) => {
      if (cancelled) return
      setProjects(next)
      // Keep the user's current selection even when that project was archived:
      // scopeError blocks sending, but silently switching the draft to another
      // project would submit it somewhere the user never chose.
      setProjectId((current) => next.some((project) => project.id === current)
        ? current
        : next.find((project) => project.isDefault)?.id || 'default')
    }) }
    loadProjects()
    window.addEventListener('uniagent-projects-changed', loadProjects)
    const offProjects = window.uniagent.onProjectsChanged?.(loadProjects)
    return () => {
      cancelled = true
      window.removeEventListener('uniagent-projects-changed', loadProjects)
      offProjects?.()
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const loadPresets = (): void => { void window.uniagent.listPresets().then((next) => {
      if (!cancelled) setPresets(next)
    }) }
    loadPresets()
    window.addEventListener('uniagent-presets-changed', loadPresets)
    return () => {
      cancelled = true
      window.removeEventListener('uniagent-presets-changed', loadPresets)
    }
  }, [])

  // A fresh object represents a fresh quick-create request, including when this
  // panel was already open.
  useEffect(() => {
    if (!prefsLoaded || !projects.length || (quickCreateSeed?.requirementId && requirementsLoading)) return
    const claim = claimNewTaskOneShotInput(
      quickCreateSeed,
      handledQuickCreateSeedRef.current,
      submittingRef.current
    )
    handledQuickCreateSeedRef.current = claim.claimed
    if (!quickCreateSeed || !claim.shouldApply) return
    setNikaPinnedModel(null)
    setRouteAutomatically(false)
    setRequirementId(quickCreateSeed?.requirementId)
    const requestedAgentId = quickCreateSeed?.agentId
    const nextAgent = resolveQuickCreateAgent(
      installed,
      requestedAgentId,
      agentId || prefsRef.current?.lastAgentId
    )
    skipRestoreAgentRef.current = null
    setProjectId(
      !quickCreateSeed.requirementId && quickCreateSeed.projectId && projects.some((project) => project.id === quickCreateSeed.projectId)
        ? quickCreateSeed.projectId
        : resolveRequirementProjectId(quickCreateSeed.requirementId, requirements, projects) || projects.find((project) => project.isDefault)?.id || 'default'
    )
    setSelectedIds([])
    setCommand(null)
    if (!nextAgent) {
      setAgentId('')
      setSubmitError(
        requestedAgentId
          ? `指定 Agent 当前不可用：${requestedAgentId}`
          : '当前没有可用的 Agent'
      )
      return
    }
    setAgentId(nextAgent.id)
    restoreAgentChoices(nextAgent, undefined, nextAgent.id === agentId)
    setSubmitError('')
  }, [agents, prefsLoaded, projects, quickCreateSeed, requirements, requirementsLoading]) // eslint-disable-line react-hooks/exhaustive-deps

  // Default agent selection: last-used (if installed) → first installed. Waits
  // for prefs so the very first render restores the user's real last agent.
  useEffect(() => {
    if (!prefsLoaded) return
    if (agentId && installed.some((item) => item.id === agentId)) return
    if (!installed.length) {
      if (agentId) setAgentId('')
      return
    }
    const last = prefsRef.current?.lastAgentId
    const requestedAgentId = quickCreateSeed?.agentId
    // RouterAgent 优先恢复自己的上次执行 Agent；记忆里的 Agent 已不可用时安全降级
    // 到设置页的上次选择 → 第一个已启用 Agent，绝不留下空选择。
    const rememberedAgentId = routerOnly ? routerMemory().agentId : undefined
    const preferredAgentId = requestedAgentId
      || (rememberedAgentId && installed.some((item) => item.id === rememberedAgentId) ? rememberedAgentId : undefined)
    const nextAgent = resolveQuickCreateAgent(installed, preferredAgentId, last)
    setAgentId(nextAgent?.id || '')
  }, [installed, agentId, prefsLoaded, quickCreateSeed])

  const selectAgent = (nextAgentId: string): boolean => {
    if (!installed.some((item) => item.id === nextAgentId)) return false
    if (submittingRef.current) return false
    setExecutor('agent')
    // RouterAgent 页只更新自己的记忆，不写首页的 `uniagent.mode`。
    if (routerOnly) updateRouterMemory(current => ({ ...current, executor: 'agent', agentId: nextAgentId }))
    else localStorage.setItem('uniagent.mode', 'session')
    if (nextAgentId === agentId) return true
    return guardNewTaskConfigurationMutation(submittingRef.current, () => {
      setNikaPinnedModel(null)
      setAgentId(nextAgentId)
    })
  }

  const selectTeamExecutor = (): void => {
    if (submittingRef.current) return
    const nextTeamId = resolveSelectableTeamId(
      teams,
      teamUnavailableReasons,
      teamId,
      routerOnly ? routerMemory().teamId : localStorage.getItem('ua.lastTeamId')
    )
    setTeamId(nextTeamId)
    setExecutor('team')
    if (!routerOnly) setRouteAutomatically(false)
    setSubmitError('')
    if (routerOnly) rememberRouterTeam(nextTeamId)
    else {
      localStorage.setItem('uniagent.mode', 'team')
      if (nextTeamId) localStorage.setItem('ua.lastTeamId', nextTeamId)
    }
  }

  const selectTeam = (nextTeamId: string): void => {
    if (submittingRef.current) return
    const target = teams.find((t) => t.id === nextTeamId)
    if (!target || target.status !== 'active' || teamUnavailableReasons[target.id]) return
    setTeamId(target.id)
    setExecutor('team')
    if (!routerOnly) setRouteAutomatically(false)
    setSubmitError('')
    if (routerOnly) rememberRouterTeam(target.id)
    else {
      localStorage.setItem('uniagent.mode', 'team')
      localStorage.setItem('ua.lastTeamId', target.id)
    }
  }
  const permissionModes = permissionModesForNewTask(agent)
  // Optional capability fields preserve the legacy providers' existing support.
  // Protocol-native providers set these explicitly at handshake.
  const canAttachImages = supportsAttachment(isTeam ? leaderAgent : agent, 'imageAttachments') && (isTeam || supportsModelImages(agent, model))
  const canAttachFiles = supportsAttachment(isTeam ? leaderAgent : agent, 'fileAttachments')
  const attachmentCapabilitiesRef = useRef({ images: canAttachImages, files: canAttachFiles })
  attachmentCapabilitiesRef.current = { images: canAttachImages, files: canAttachFiles }
  const supportedAttachmentEntries = attachments
    .map((attachment, index) => ({ attachment, index }))
    .filter(({ attachment }) =>
      attachment.kind === 'image' ? canAttachImages : canAttachFiles
    )
  const supportedAttachments = supportedAttachmentEntries.map(({ attachment }) => attachment)
  // 图片详情: index within the bar's image list; null = lightbox closed.
  const [previewIndex, setPreviewIndex] = useState<number | null>(null)
  const imagePreviewEntries = supportedAttachmentEntries
    .filter(({ attachment }) => attachment.kind === 'image')
    .map(({ attachment }) => ({ attachment, src: previews[attachment.path] }))

  // Keep draft attachments on executor changes. Unsupported files are explicit,
  // removable, and block submission rather than silently disappearing.
  const incompatibleAttachments = attachments.filter(a => a.kind === 'image' ? !canAttachImages : !canAttachFiles)

  // The currently-selected model definition (drives the effort options).
  const modelDef: ModelDef | undefined = useMemo(
    () => agent?.models.find((m) => m.id === model),
    [agent, model]
  )
  useEffect(() => {
    if (agent?.adapter !== 'nika' || isTeam || nikaPinnedModel !== model) setNikaPinnedModel(null)
  }, [agent?.adapter, isTeam, model, nikaPinnedModel])

  // When the agent changes, restore its valid defaults. A pending task template
  // wins once, after which the Settings defaults apply.
  useEffect(() => {
    if (!agent) return
    if (skipRestoreAgentRef.current === agent.id) {
      skipRestoreAgentRef.current = null
      return
    }
    restoreAgentChoices(agent)
  }, [agentId, prefsLoaded]) // eslint-disable-line react-hooks/exhaustive-deps

  // A live ACP handshake can replace models/modes without changing agentId.
  // Preserve an in-progress valid choice, but immediately discard values the
  // newly negotiated contract no longer offers. The agent-switch effect above
  // remains responsible for restoring per-agent preferences.
  useEffect(() => {
    const previous = lastContractAgentRef.current
    lastContractAgentRef.current = agent
    if (!agent || !previous || previous.id !== agent.id || submittingRef.current) return
    const memory = routerAgentMemory(agent.id)
    setModel((current) =>
      current && agent.models.some((entry) => entry.id === current)
        ? current
        : resolveAgentModel(agent, memory?.model, withLastAgentChoices(prefsRef.current?.lastByAgent[agent.id]).defaultModel)?.id || ''
    )
    const modes = permissionModesForNewTask(agent)
    setPerm((current) => modes.some((entry) => entry.id === current)
      ? current
      : [memory?.permissionMode].find((value): value is PermissionMode => !!value && modes.some((entry) => entry.id === value))
        || modes[0]?.id)
  }, [agent])

  // When the model changes, constrain the effort to what THAT model supports.
  useEffect(() => {
    if (submittingRef.current) return
    if (!modelDef || modelDef.efforts.length === 0) {
      setEffort('')
      return
    }
    setEffort(cur => resolveModelEffort(modelDef, cur, routerAgentMemory(agentId)?.effort || undefined, withLastAgentChoices(prefsRef.current?.lastByAgent[agentId]).defaultEffort) || '')
  }, [model, modelDef])

  // A remembered Max choice must never leak onto a model without a Max variant.
  useEffect(() => {
    if (submittingRef.current) return
    if ((agent?.adapter !== 'traex' && agent?.adapter !== 'mcode') || !modelDef?.supportsMax) setMaxMode(false)
  }, [agent?.adapter, modelDef])

  async function addSupportedFiles(): Promise<void> {
    if (!canAttachImages && !canAttachFiles) return
    const files = await window.uniagent.pickFiles()
    const capabilities = attachmentCapabilitiesRef.current
    const picked = files
      .filter((attachment) =>
        attachment.kind === 'image' ? capabilities.images : capabilities.files
      )
    addPickedFiles(picked)
  }

  function handlePaste(e: ComposerPasteEvent): void {
    if (!canAttachImages) return
    // A capability/executor change while paste resolves must not erase existing drafts.
    void pasteImage(e)
  }

  function resolveSubmissionConfig(forRouter = false): { config: SessionConfig; pref: AgentPref } | null {
    if (forRouter ? routerWorkspacePending : workspacePending) return null
    if (forRouter) {
      // 归属与仓库都由 RouterAgent 决定，因此不校验首页的单项目范围与 Git 探测结果。
      if (!agent || agent.incompatible) return null
    } else {
      if (scopeError) {
        setSubmitError(scopeError)
        return null
      }
      if (!agent || !selectedProject || agent.incompatible) return null
      if (worktreeUnavailable) return null
    }

    // Agent/model effects run after render, so a quick switch + submit can still
    // observe the previous agent's state. Resolve every outgoing choice against
    // the agent selected for this submission instead of trusting that state.
    const defaults = withLastAgentChoices(prefsRef.current?.lastByAgent[agent.id])
    // RouterAgent 的独立记忆优先于设置页固定默认，且不再被当前合同支持时安全降级。
    const memory = forRouter ? routerAgentMemory(agent.id) : undefined
    const chosenModelDef = resolveAgentModel(agent, model, memory?.model, defaults?.defaultModel)
    const chosenModel = chosenModelDef?.id
    if (chosenModelDef?.nikaHealth?.status === 'admin_disabled') {
      setSubmitError('该模型已被管理员禁用，请选择其它模型。')
      return null
    }
    if (chosenModelDef?.nikaHealth?.status === 'service_down' && nikaPinnedModel !== chosenModel) {
      setSubmitError('模型服务暂时中断，请选择其它模型，或锁定该模型等待恢复。')
      return null
    }
    const chosenEffort = agent.capabilities.reasoningEffort ? resolveModelEffort(chosenModelDef, effort, memory?.effort || undefined, defaults?.defaultEffort) : undefined
    const chosenThinking = resolveModelThinking(chosenModelDef, agent.adapter === 'zcode' ? zcodeThinking : kimiThinking, routerThinkingMemory(agent), defaults?.defaultThinking, defaults?.defaultEffort)
    const permissionOptions = permissionModesForNewTask(agent)
    const chosenPerm = [perm, memory?.permissionMode].find((value): value is PermissionMode => !!value && permissionOptions.some((mode) => mode.id === value))
      || resolveNewTaskPermission(agent, perm)
    if (!chosenPerm) return null
    const useFast = agent.adapter === 'codex' && fastMode
    const useMax = (agent.adapter === 'traex' || agent.adapter === 'mcode') && !!chosenModelDef?.supportsMax && maxMode
    const pref: AgentPref = {
      model: chosenModel,
      effort: chosenEffort,
      ...(agent.adapter === 'kimi' ? { kimiThinking: chosenThinking } : {}),
      ...(agent.adapter === 'zcode' ? { zcodeThinking: chosenThinking } : {}),
      // Explicit undefined clears any stale pre-negotiation permission preference
      // when PrefsStore merges this object with the previous choice.
      permissionMode: chosenPerm,
      fastMode: useFast,
      maxMode: useMax
    }
    return {
      config: {
        agentId,
        model: chosenModel,
        modelSource: chosenModelDef?.modelSource,
        ...(agent.adapter === 'nika' ? { nikaPinnedModel: chosenModel === nikaPinnedModel ? nikaPinnedModel : null } : {}),
        effort: agent.adapter === 'zcode' ? undefined : chosenEffort,
        ...(agent.adapter === 'qoder' ? { qoderContextWindow: chosenModelDef?.qoderContextWindows?.includes(defaults?.qoderContextWindow || 0) ? defaults?.qoderContextWindow : undefined, qoderThinkingDisabled: chosenModelDef?.qoderThinkingDisabled ? defaults?.qoderThinkingDisabled : undefined } : {}),
        ...(agent.adapter === 'kimi' ? { kimiThinking: chosenThinking } : {}),
        ...(agent.adapter === 'zcode' && chosenModelDef?.zcodeSelection ? { zcodeModelSelection: { ...chosenModelDef.zcodeSelection,
          options: { ...chosenModelDef.zcodeSelection.options, reasoningLevel: chosenThinking } } } : {}),
        projectId: forRouter ? undefined : selectedProject!.id,
        taskScope: forRouter ? undefined : effectiveRequirementId ? { kind: 'requirement' as const, requirementId: effectiveRequirementId } : { kind: 'space' as const, projectId: selectedProject!.id },
        workspaceSelection: (forRouter ? routerWorkspaceRequest : workspaceRequest) || { mode: 'local' },
        requirementId: forRouter ? undefined : effectiveRequirementId,
        workdir: forRouter ? window.uniagent.homeDir || '' : workdir,
        additionalDirectories: forRouter ? [] : [...selectedProject!.additionalDirectories],
        permissionMode: chosenPerm,
        fastMode: useFast,
        maxMode: useMax
      },
      pref
    }
  }

  function persistSubmissionPref(pref: AgentPref): void {
    if (!agent) return
    void window.uniagent.setPrefs(agent.id, pref).then((next) => {
      prefsRef.current = next
    })
  }

  async function submit(target: 'direct' | 'router' = 'direct'): Promise<void> {
    if (routerOnly && !routerImagesReady) return
    if (submittingRef.current) return
    // RouterAgent 页与首页「发送到 RouterAgent」都交给路由器决定归属与仓库，
    // 因此不依赖首页单项目的归档校验与 Git 探测。
    const forRouter = routerOnly || target === 'router'
    const routeSubmit = forRouter || (routeAutomatically && !isTeam)
    if (forRouter ? routerWorkspacePending : workspacePending) return
    if (!forRouter) {
      if (scopeError) { setSubmitError(scopeError); return }
      if (worktreeUnavailable) { setSubmitError(projectGitInfo?.unavailableReason || '请等待分支加载完成'); return }
    }
    if (incompatibleAttachments.length) { setSubmitError('当前执行方不支持部分附件，请移除附件或切换执行方'); return }
    // 首页 agent团队只能直接创建；RouterAgent 页与「发送到 RouterAgent」由路由器承接。
    if (isTeam && !routeSubmit) {
      if (!team || team.status !== 'active' || teamUnavailableReasons[team.id] || !selectedProject || !onCreateTeam) { setSubmitError('请选择已启用的agent团队'); return }
      if (command || selectedIds.length) { setSubmitError('agent团队不支持单 Agent 原生命令或能力选择；请先移除，正文与附件会保留'); return }
      if (!prompt.trim()) return
      submittingRef.current = true; setSubmitting(true); setSubmittingTarget(target); setSubmitError('')
      try {
        const input = { teamId: team.id, spaceId: selectedProject.id, requirementId: effectiveRequirementId, taskScope: effectiveRequirementId ? { kind: 'requirement' as const, requirementId: effectiveRequirementId } : { kind: 'space' as const, projectId: selectedProject.id }, prompt, attachments, workspaceSelection: workspaceRequest || { mode: 'local' as const } }
        const taskRequestId = await pendingTaskRequest(localStorage, { kind: 'team', input })
        await onCreateTeam({ ...input, taskRequestId })
        finishTaskRequest(localStorage, taskRequestId)
      }
      catch (e) { setSubmitError(errorMessage(e)); if (workspaceRequest) await refreshProjectGitInfo() }
      finally { submittingRef.current = false; setSubmitting(false); setSubmittingTarget(null) }
      return
    }
    const resolved = isTeam ? null : resolveSubmissionConfig(routeSubmit)
    if (!isTeam && !resolved) return
    const outgoingAttachments = attachments.filter((attachment) =>
      attachment.kind === 'image' ? canAttachImages : canAttachFiles
    )
    const delivery = buildComposerDelivery(command, prompt, outgoingAttachments, selectedIds)
    if (!delivery) return
    if (routeSubmit) {
      if (!router?.config.enabled || !router.available) { setSubmitError(router?.reason || '请先启用 RouterAgent'); return }
      if (delivery.kind !== 'turn' || selectedIds.length) { setSubmitError('自动归属支持普通任务输入，请先移除原生命令或能力选择'); return }
      if (isTeam && (!team || team.status !== 'active' || teamUnavailableReasons[team.id])) { setSubmitError('请选择已启用的agent团队'); return }
      if (!forRouter && !routeAutomatically && !selectedProject) { setSubmitError('请选择项目或需求'); return }
      submittingRef.current = true; setSubmitting(true); setSubmittingTarget(target); setSubmitError('')
      // 在发起异步提交前同步持久化当前执行方选择，避免旧回执返回后覆盖用户切页期间的新选择。
      if (routerOnly) {
        if (resolved) rememberRouterAgentChoice(agentId, resolved.pref)
        else if (team) rememberRouterTeam(team.id)
      }
      const motionKey = captureSendOrigin(composerBoxRef.current)
      let submittedId: string | undefined
      try {
        const scope = forRouter || routeAutomatically
          ? { kind: 'global' as const }
          : resolved
            ? resolved.config.taskScope!
            : effectiveRequirementId
              ? { kind: 'requirement' as const, requirementId: effectiveRequirementId }
              : { kind: 'space' as const, projectId: selectedProject!.id }
        const input = {
          prompt,
          attachments: outgoingAttachments,
          scope,
          ...(isTeam
            ? { team: { teamId: team!.id, workspaceSelection: routerWorkspaceRequest || { mode: 'local' as const } } }
            : { execution: resolved!.config })
        }
        const requestId = await pendingTaskRequest(localStorage, { kind: 'router', input })
        submittedId = requestId
        associateSendOrigin(requestId, motionKey)
        stageRouterSubmission({ requestId, routerSessionId: router.sessionId, prompt, attachments: outgoingAttachments })
        animateSentContent(document.querySelector<HTMLElement>(`[data-client-turn-key="${requestId}"] .bubble`), requestId)
        onRouterSubmitting?.()
        await window.uniagent.submitRouterInput({ ...input, requestId })
        finishTaskRequest(localStorage, requestId)
        if (routerOnly) {
          try { if (localStorage.getItem(ROUTER_DRAFT_KEY) === prompt) localStorage.removeItem(ROUTER_DRAFT_KEY) }
          catch { /* The submitting component may already be unmounted. */ }
          const images = outgoingAttachments.filter(image => image.kind === 'image')
          routerDraftSubmissions.dispatchEvent(new CustomEvent('accepted', { detail: { prompt, images } }))
          await window.uniagent.clearRouterDraftImages(images).catch(() => {})
        }
        if (forRouter ? routerWorkspaceRequest : workspaceRequest) setWorkspaceGeneration(current => current + 1)
        setPrompt(current => current === prompt ? '' : current)
        setAttachments(current => current.filter(attachment => !outgoingAttachments.includes(attachment)))
        // RouterAgent 只写自己的记忆，避免覆盖首页 prefs 的上次选择。
        if (resolved && !routerOnly) persistSubmissionPref(resolved.pref)
        onRouterSubmitted?.()
      } catch (error) {
        setSubmitError(errorMessage(error))
        if (submittedId) failRouterSubmission(submittedId, errorMessage(error))
        cancelSendOrigin(motionKey)
      }
      finally { submittingRef.current = false; setSubmitting(false); setSubmittingTarget(null) }
      return
    }
    if (!resolved) return
    if (!onCreate || !onCommitCreatedSession) { setSubmitError('当前入口仅支持分配任务'); return }
    if (delivery.kind === 'goal') {
      try { Object.assign(delivery.action, buildNativeGoalLimits(agent?.adapter, { maxRounds: goalMaxRounds, tokenBudget: goalTokenBudget })) }
      catch (error) { setSubmitError(errorMessage(error)); return }
    }
    persistSubmissionPref(resolved.pref)
    const submittedDraft = snapshotNewTaskDraft({
      agentId,
      workdir,
      text: prompt,
      command,
      candidateIds: selectedIds,
      attachments,
      previews
    })
    submittingRef.current = true
    setSubmitting(true)
    setSubmittingTarget(target)
    setSubmitError('')
    const motionKey = captureSendOrigin(composerBoxRef.current)
    try {
      if (!onCreateNativeAction && delivery.kind === 'goal') throw new Error('当前无法创建 Goal')
      const taskRequestId = await pendingTaskRequest(localStorage, { config: resolved.config, delivery })
      associateSendOrigin(taskRequestId, motionKey)
      await completeNewTaskCreation({
        create: () => dispatchNewTaskDelivery(
          { ...resolved.config, taskRequestId },
          delivery,
          {
            create: onCreate,
            createNativeAction: onCreateNativeAction || (async () => {
              throw new Error('当前无法创建 Goal')
            })
          }
        ).then(session => { associateSendOrigin(`session:${session.id}`, motionKey); return session }),
        kind: delivery.kind,
        submitted: submittedDraft,
        current: currentNewTaskDraft,
        commit: onCommitCreatedSession
      })
      finishTaskRequest(localStorage, taskRequestId)
    } catch (error: unknown) {
      setSubmitError(errorMessage(error))
      cancelSendOrigin(motionKey)
      if (workspaceRequest) await refreshProjectGitInfo()
    } finally {
      submittingRef.current = false
      setSubmitting(false)
      setSubmittingTarget(null)
    }
  }

  async function startReview(draft: NativeReviewDraft): Promise<void> {
    if (submittingRef.current) return
    const resolved = resolveSubmissionConfig()
    if (routerOnly || !resolved || !onCreateNativeAction || !onCommitCreatedSession) return
    persistSubmissionPref(resolved.pref)
    submittingRef.current = true
    setSubmitting(true)
    setSubmittingTarget('direct')
    setSubmitError('')
    const submittedDraft = currentNewTaskDraft()
    try {
      const action = { type: 'review.start' as const, draft }
      const taskRequestId = await pendingTaskRequest(localStorage, { config: resolved.config, action })
      await completeNewTaskCreation({
        create: () => onCreateNativeAction({ ...resolved.config, taskRequestId }, action),
        kind: 'review',
        submitted: submittedDraft,
        current: currentNewTaskDraft,
        commit: onCommitCreatedSession
      })
      finishTaskRequest(localStorage, taskRequestId)
    } catch (error: unknown) {
      setSubmitError(errorMessage(error))
      if (workspaceRequest) await refreshProjectGitInfo()
    } finally {
      submittingRef.current = false
      setSubmitting(false)
      setSubmittingTarget(null)
    }
  }

  function currentNewTaskDraft(): NewTaskDraftSnapshot {
    return snapshotNewTaskDraft({
      agentId: agentIdRef.current,
      workdir: workdirRef.current,
      text: promptRef.current,
      command: commandRef.current,
      candidateIds: selectedIdsRef.current,
      attachments: attachmentsRef.current,
      previews: previewsRef.current
    })
  }

  if (loadError) {
    return (
      <div className="new-task startup-loading" role="alert">
        <h1>暂时无法新建任务</h1>
        <p>{loadError}</p>
        <span>已保存的会话不会被覆盖。</span>
      </div>
    )
  }

  if (loading) {
    return (
      <div className="new-task startup-loading" role="status" aria-live="polite">
        <div className="startup-loading-mark">
          <span className="loading-spinner" aria-hidden />
        </div>
        <h1>UniAgent 已启动</h1>
        <p>正在加载会话并检查本机 Agent…</p>
        <span>界面已就绪，完成后即可新建任务</span>
      </div>
    )
  }

  if (available.length === 0 && !routerOnly) {
    const incompatible = agents.filter((a) => a.incompatible)
    return (
      <div className="new-task first-setup">
        <div className="first-setup-hero">
          <span className="first-setup-badge" aria-hidden>
            <UiIcon name="plug" size={26} />
          </span>
          <h1>还没有检测到可用的 Coding Agent</h1>
          <p>安装并登录任意一个 Agent CLI 即可开始。如果你确定已经安装，点「重新检测」刷新一次即可。</p>
          <div className="first-setup-hero-actions">
            <button className="first-setup-redetect" onClick={onRedetect} disabled={loading}>
              {loading ? <span className="loading-spinner" aria-hidden /> : <UiIcon name="refresh" size={15} />}
              重新检测
            </button>
            <button className="first-setup-open-settings" onClick={onOpenSettings}>
              <UiIcon name="settings" size={15} /> 打开设置
            </button>
          </div>
        </div>
        {incompatible.length > 0 && (
          <div className="first-setup-incompatible">
            {incompatible.map((item) => (
              <p key={item.id}>
                <strong>{item.name}</strong> 已安装但不兼容
                {item.unavailableReason ? `：${item.unavailableReason}` : '。'}
              </p>
            ))}
          </div>
        )}
        <div className="first-setup-cards">
          {agents.map((item) => {
            const info = setupInfo[item.id] || setupInfo[item.adapter]
            const isZCode = item.adapter === 'zcode'
            const status = item.lifecycle?.availability === 'needs-auth'
              ? { text: '已安装 · 待登录', cls: 'auth' }
              : item.installed
                ? { text: '健康检查未通过', cls: 'warn' }
                : { text: '未安装', cls: 'off' }
            return (
              <div className="first-setup-card" key={item.id}>
                <div className="first-setup-card-head">
                  <AgentIcon agentId={item.id} adapter={item.adapter} size={20} />
                  <strong>{item.name}</strong>
                  <span className={`first-setup-pill ${status.cls}`}>{status.text}</span>
                </div>
                <div className="first-setup-step">
                  <span className="first-setup-step-label">安装：</span>
                  <div className="first-setup-cmd">
                    <code>{info?.install}</code>
                    <button onClick={() => navigator.clipboard.writeText(info?.install || '')}>
                      <UiIcon name="copy" size={12} /> {isZCode ? '复制安装说明' : '复制安装命令'}
                    </button>
                  </div>
                </div>
                <div className="first-setup-step">
                  <span className="first-setup-step-label">{isZCode ? '配置：' : '登录：'}</span>
                  <div className="first-setup-cmd">
                    <code>{info?.login}</code>
                    <button onClick={() => navigator.clipboard.writeText(info?.login || '')}>
                      <UiIcon name="copy" size={12} /> {isZCode ? '复制配置说明' : '复制登录命令'}
                    </button>
                  </div>
                </div>
                <button className="first-setup-docs" onClick={() => window.uniagent.openExternal(info?.docs)}>
                  官方说明 <UiIcon name="external-link" size={12} />
                </button>
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  const kimi = agent?.adapter === 'kimi'
  const nativeThinking = kimi || agent?.adapter === 'zcode'
  const efforts = nativeThinking ? modelDef?.thinkingOptions || [] : modelDef?.efforts || []
  const thinking = agent?.adapter === 'zcode' ? zcodeThinking : kimiThinking
  const defaults = withLastAgentChoices(prefsRef.current?.lastByAgent[agentId])
  // RouterAgent 的独立记忆优先于设置页固定默认，与恢复/提交路径保持一致。
  const routerChoiceMemory = routerAgentMemory(agentId)
  const routerThinkingChoice = routerThinkingMemory(agent)
  const selectedThinking = resolveModelThinking(modelDef, thinking, routerThinkingChoice, defaults.defaultThinking, defaults.defaultEffort)
  const effortLabel = (value: string): string => kimi ? value : EFFORT_LABEL[value as ReasoningEffort] || value
  const selectedEffort = nativeThinking ? selectedThinking : resolveModelEffort(modelDef, effort, routerChoiceMemory?.effort || undefined, defaults.defaultEffort)
  const effortDisabled = (!nativeThinking && !agent?.capabilities.reasoningEffort) || efforts.length === 0
  const modelLabel = modelDef?.label || '无可用模型'
  const hasDraftContent = command ? !!prompt.trim() : !!prompt.trim() || supportedAttachments.length > 0
  const executorDisabled = isTeam
    ? !team || team.status !== 'active' || !!teamUnavailableReasons[team.id] || !prompt.trim()
    : !agent || !!agent.incompatible || permissionModes.length === 0
  // 需求补9 — mirror the in-session status bar: fast toggle only for codex models
  // advertising the priority tier; max toggle only for traex models with a Max
  // variant.
  const showFast =
    agent?.adapter === 'codex' &&
    (modelDef ? !!modelDef.supportsFast : agent.models.some((m) => m.supportsFast))
  const showMax = (agent?.adapter === 'traex' || agent?.adapter === 'mcode') && !!modelDef?.supportsMax
  // MiniMax Code calls the large context window "1M" instead of "Max".
  const mcodeMax = agent?.adapter === 'mcode'

  return (
    <div className={`new-task${routerOnly ? ' router-task-composer' : ''}`}>
      {!routerOnly && <><div className="drag-region" />
      <h1 className="hero">一个 App，驱动所有 Coding Agent</h1></>}
      <div className="composer-box big" ref={composerBoxRef}>
        <ComposerCapabilityChips
          command={command}
          candidates={selectedCandidates}
          onRemoveCommand={() => setCommand(null)}
          onRemoveCandidate={removeCandidate}
        />
        {supportedAttachments.length > 0 && (
          <div className="attach-bar">
            {supportedAttachmentEntries.map(({ attachment: a, index }) => (
              a.kind === 'image' ? (
                <AttachmentThumbnail
                  key={`${a.path}-${index}`}
                  name={a.name}
                  src={previews[a.path]}
                  onOpen={() => {
                    const position = imagePreviewEntries.findIndex((entry) => entry.attachment.path === a.path)
                    if (position >= 0) setPreviewIndex(position)
                  }}
                  onRemove={() => { if (!submittingRef.current) removeAttachment(index) }}
                />
              ) : (
                <span key={`${a.path}-${index}`} className="attach-chip attach-file" title={a.path}>
                  <UiIcon name="paperclip" size={12} /> {a.name}
                  <button className="attach-x" aria-label={`移除 ${a.name}`} onClick={() => { if (!submittingRef.current) removeAttachment(index) }}>
                    <UiIcon name="close" size={12} />
                  </button>
                </span>
              )
            ))}
          </div>
        )}
        {previewIndex !== null && (
          <AttachmentImagePreview
            entries={imagePreviewEntries}
            index={previewIndex}
            onIndexChange={setPreviewIndex}
            onClose={() => setPreviewIndex(null)}
          />
        )}
        <div className="composer-main">
          {command === 'goal' && ['deepseek', 'grok', 'kimi', 'mcode'].includes(agent?.adapter || '') && <NativeGoalOptions provider={agent?.adapter} value={agent?.adapter === 'grok' ? goalTokenBudget : goalMaxRounds} disabled={submitting} onChange={agent?.adapter === 'grok' ? setGoalTokenBudget : setGoalMaxRounds} />}
          {slashOpen && !isTeam && !routerOnly && (
            <SlashMenu
              hits={slashHits}
              totalCount={capabilities.candidates.length}
              onPick={pick}
              onClose={closeSlash}
              activeIndex={activeIndex}
              setActiveIndex={setActiveIndex}
            />
          )}
          <MarkdownEditor
            ref={taRef}
            className="prompt-input"
            placeholder={
              routerOnly ? `描述你想让 Agent 完成的任务…（⌘⏎ 提交${canAttachImages ? '，可粘贴图片' : ''}）` : isTeam ? '描述任务，让agent团队一起完成…（⌘⏎ 发送）' : canAttachImages
                ? '描述你想让 Agent 完成的任务…（/ 唤起 Skill·MCP，⌘⏎ 发送，可粘贴图片）'
                : '描述你想让 Agent 完成的任务…（/ 唤起 Skill·MCP，⌘⏎ 发送）'
            }
            disabled={submitting && (isTeam || workspaceMode === 'worktree' && !routerOnly && !automaticScope)}
            value={prompt}
            onChange={setPrompt}
            onPaste={handlePaste}
            onSelectionChange={onSelectionChange}
            onKeyDown={(e) => {
              if (e.isComposing) return
              if (!isTeam && !routerOnly && onKeyDownSlash(e)) return
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                void submit()
              }
            }}
            minHeight={90}
            autoFocus={!routerMode?.requests.some(row => row.state === 'needs_input')}
          />
        </div>
        <div className="config-bar">
          <details className="sb-menu sb-add" name="new-task-menu">
            <summary className="sb-add-btn" title="功能、模板与附件" aria-label="功能、模板与附件"><UiIcon name="plus" size={18} /></summary>
            <div className="sb-menu-pop">
              {(canAttachImages || canAttachFiles) && (
                <button type="button" className="sb-menu-item" onClick={(e) => {
                  e.currentTarget.closest('details')?.removeAttribute('open')
                  void addSupportedFiles()
                }}><UiIcon name="paperclip" size={14} /> 添加附件</button>
              )}
              {!routerOnly && <NativeActionMenu
                actions={capabilities.actions}
                disabled={isTeam || !agent || !!agent.incompatible}
                reviewDisabled={isTeam || submitting || !agent || !!agent.incompatible}
                onSelectCommand={(next) => {
                  setCommand((current) => replaceComposerCommand(current, next))
                  setReviewDialogOpen(false)
                  composerBoxRef.current?.querySelector('.sb-add')?.removeAttribute('open')
                  requestAnimationFrame(() => taRef.current?.focus())
                }}
                onOpenReview={() => {
                  setReviewDialogOpen(true)
                  composerBoxRef.current?.querySelector('.sb-add')?.removeAttribute('open')
                }}
              />}
              {presets.length > 0 && (
                <label className="cfg sb-menu-field">
                  <span>任务模板</span>
                  <select aria-label="任务模板" value="" disabled={isTeam || !prefsLoaded || submitting} onChange={(e) => {
                    const preset = presets.find((item) => item.id === e.target.value)
                    if (preset) applyPreset(preset)
                    e.currentTarget.closest('details')?.removeAttribute('open')
                  }}>
                    <option value="">选择模板</option>
                    {presets.map((preset) => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
                  </select>
                </label>
              )}
              {!canAttachImages && !canAttachFiles && presets.length === 0 &&
                (routerOnly || !capabilities.actions.goal && !capabilities.actions.review && !capabilities.actions.plan) && (
                <span className="sb-menu-empty">暂无可添加内容</span>
              )}
            </div>
          </details>
          {/* RouterAgent 的归属由路由器决定，因此没有项目/需求选择器。 */}
          {!routerOnly && <ProjectPicker
            projects={projects}
            projectId={selectedProject?.id || projectId}
            disabled={submitting}
            workspaceSelection={{ mode: workspaceMode, baseRef: workspaceBaseRef }}
            gitInfo={projectGitInfo}
            onWorkspaceChange={(mode, baseRef) => guardNewTaskConfigurationMutation(submittingRef.current, () => automaticScope ? setAutomaticWorkspace(mode) : setWorkspaceChoice({ projectId: selectedProject?.id || projectId, mode, baseRef }))}
            onSelect={(project) => guardNewTaskConfigurationMutation(submittingRef.current, () => { setRouteAutomatically(false); setProjectId(project.id); setRequirementId(undefined) })}
            onProjectsChange={setProjects}
            requirements={requirementsEnabled ? requirements : undefined}
            requirementId={effectiveRequirementId}
            requirementsLoading={requirementsLoading}
            requirementsError={requirementsError}
            onRequirementSelect={requirement => guardNewTaskConfigurationMutation(submittingRef.current, () => { setRouteAutomatically(false); setRequirementId(requirement.id); if (requirement.projectId) setProjectId(requirement.projectId) })}
            autoRouting={!isTeam ? {
              selected: routeAutomatically,
              available: !!router?.config.enabled && router.available,
              reason: router?.reason,
              onSelect: () => guardNewTaskConfigurationMutation(submittingRef.current, () => { setRequirementId(undefined); setRouteAutomatically(true) })
            } : undefined}
          />}

          {!isTeam && permissionModes.length > 0 && (
            <label className="cfg">
              <span>权限</span>
              <select
                value={perm || ''}
                disabled={submitting}
                onChange={(e) => guardNewTaskConfigurationMutation(
                  submittingRef.current,
                  () => {
                    setPerm(e.target.value as PermissionMode)
                    rememberRouterAgentChoice(agentId, { permissionMode: e.target.value as PermissionMode })
                  }
                )}
                title={permissionModes.find((p) => p.id === perm)?.hint}
              >
                {permissionModes.map((p) => <option key={p.id} value={p.id} title={p.hint}>{p.label}</option>)}
              </select>
            </label>
          )}

          <details
            className="sb-menu sb-agent"
            name="new-task-menu"
            data-executor={executor}
            data-team-id={isTeam ? teamId : ''}
            data-agent-id={agentId}
            data-agent-name={agent?.name || ''}
            data-model={model}
            data-model-label={modelLabel}
            data-effort={effort}
            data-config-locked={submitting || undefined}
            onToggle={(e) => {
              if (!(e.currentTarget as HTMLDetailsElement).open) setActiveSub(null)
            }}
          >
            <summary
              className="sb-effort-btn nt-mode-trigger"
              aria-label="选择执行方" title={submitting ? '创建中，运行配置已锁定' : '执行方、模型与推理设置'}
              aria-disabled={submitting}
              onClick={(event) => { if (submittingRef.current) event.preventDefault() }}
            >
              {isTeam ? <><UiIcon name="users" size={14} /><span className="sb-effort-model">{team?.name || '选择agent团队'}</span><span className="sb-effort-lvl">agent团队</span></> : <>{showFast && fastMode && <span className="sb-flash" aria-hidden><UiIcon name="zap" size={13} /></span>}
              <span className="sb-effort-ico" aria-hidden><AgentIcon agentId={agentId} adapter={agent?.adapter} size={14} /></span>
              {agent?.capabilities.modelSelect ? (
                <span className="sb-effort-model">{modelLabel}</span>
              ) : (
                <span className="sb-effort-model">{agent?.name || '选择 Agent'}</span>
              )}
              {typeof modelDef?.loadPercent === 'number' && <LoadBadge percent={modelDef.loadPercent} />}
              {agent?.adapter === 'nika' && nikaPinnedModel === model && nikaPinnedModel && <UiIcon name="lock" size={12} />}
              {(nativeThinking || agent?.capabilities.reasoningEffort) && selectedEffort && (
                <span className="sb-effort-lvl">{effortLabel(selectedEffort)}</span>
              )}
              {showMax && maxMode && <span className="sb-maxtag" aria-hidden>Max</span>}</>}
            </summary>
            <div className="sb-menu-pop nt-mode-menu">
              <div className="sb-menu-label">执行方</div>
              {/* Each new task can choose its execution Agent or agent团队. */}
              <div className="sb-sub-wrap">
                <button
                  type="button"
                  className={`sb-menu-item sb-sub-entry ${activeSub === 'agent' ? 'is-sub-open' : ''}`}
                  disabled={submitting}
                  aria-expanded={activeSub === 'agent'}
                  onClick={() => setActiveSub((s) => (s === 'agent' ? null : 'agent'))}
                >
                  {isTeam ? <UiIcon name="users" size={14} /> : <span className="cfg-agent-icon"><AgentIcon agentId={agentId} adapter={agent?.adapter} size={14} /></span>}
                  <span className="sb-entry-body">
                    Agent
                    <small>{isTeam ? 'agent团队' : (agent?.name || '选择 Agent')}</small>
                  </span>
                  <UiIcon name="chevron-right" size={13} className="sb-entry-chev" />
                </button>
                {activeSub === 'agent' && (
                  <SubmenuPopover>
                    <div className="sb-menu-label sb-sub-title">Agent</div>
                    <button
                      type="button"
                      role="option"
                      aria-selected={isTeam}
                      className={`sb-menu-item sb-sub-opt ${isTeam ? 'is-sel' : ''}`}
                      disabled={submitting}
                      onClick={selectTeamExecutor}
                    >
                      <span className="sb-sub-radio" aria-hidden />
                      <span className="sb-entry-body">
                        <span className="sb-agent-name">
                          <UiIcon name="users" size={14} />
                          <span className="sb-agent-name-label">agent团队</span>
                        </span>
                      </span>
                      <UiIcon name="check" size={13} className="sb-sub-check" />
                    </button>
                    <div className="sb-menu-sep" />
                    {!installed.length && <span className="sb-menu-empty">没有已启用的 Agent</span>}
                    {installed.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        role="option"
                        aria-selected={!isTeam && item.id === agentId}
                        className={`sb-menu-item sb-sub-opt ${!isTeam && item.id === agentId ? 'is-sel' : ''}`}
                        disabled={submitting}
                        onClick={() => selectAgent(item.id)}
                      >
                        <span className="sb-sub-radio" aria-hidden />
                        <span className="sb-entry-body">
                          <span className="sb-agent-name">
                            <AgentIcon agentId={item.id} adapter={item.adapter} size={14} />
                            <span className="sb-agent-name-label">{item.name}</span>
                            <AgentBetaBadge agentId={item.id} />
                          </span>
                        </span>
                        <UiIcon name="check" size={13} className="sb-sub-check" />
                      </button>
                    ))}
                  </SubmenuPopover>
                )}
              </div>
              {isTeam ? (() => {
                const hasActiveTeam = teams.some((t) => t.status === 'active')
                const selectedTeamUsable = !!team && team.status === 'active' && !teamUnavailableReasons[team.id]
                const teamSummary = selectedTeamUsable
                  ? team.name
                  : team && team.status === 'active' && teamUnavailableReasons[team.id]
                    ? `${team.name} · 不可用`
                    : hasActiveTeam
                      ? '请选择agent团队'
                      : '暂无已启用的agent团队'
                return (
                  <div className="sb-sub-wrap">
                    <button
                      type="button"
                      className={`sb-menu-item sb-sub-entry ${activeSub === 'team' ? 'is-sub-open' : ''}`}
                      disabled={submitting}
                      aria-expanded={activeSub === 'team'}
                      onClick={() => setActiveSub((s) => (s === 'team' ? null : 'team'))}
                    >
                      <UiIcon name="users" size={14} />
                      <span className="sb-entry-body">
                        agent团队选择
                        <small className={!selectedTeamUsable ? 'is-placeholder' : undefined}>{teamSummary}</small>
                      </span>
                      <UiIcon name="chevron-right" size={13} className="sb-entry-chev" />
                    </button>
                    {activeSub === 'team' && (
                      <SubmenuPopover>
                        <div className="sb-menu-label sb-sub-title">agent团队选择</div>
                        {teams.filter((t) => t.status !== 'archived').map((t) => {
                          const unavailableReason = teamUnavailableReasons[t.id]
                          const isHovered = hoveredTeamTip?.id === t.id
                          return (
                            <div
                              key={t.id}
                              className={`sb-sub-opt-team-wrap${unavailableReason ? ' is-unavailable' : ''}${isHovered ? ' is-hovered' : ''}`}
                              data-title-fixed=""
                              title={unavailableReason}
                              onMouseEnter={unavailableReason ? (e) => openTeamTip(t, unavailableReason, e.currentTarget) : undefined}
                              onMouseLeave={unavailableReason ? () => setHoveredTeamTip((cur) => (cur?.id === t.id ? null : cur)) : undefined}
                            >
                              <button
                                type="button"
                                role="option"
                                aria-selected={isTeam && t.id === teamId}
                                className={`sb-menu-item sb-sub-opt sb-sub-opt-team${unavailableReason ? ' is-unavailable' : ''}${isHovered ? ' is-hovered' : ''} ${isTeam && t.id === teamId ? 'is-sel' : ''}`}
                                disabled={submitting || t.status !== 'active' || !!unavailableReason}
                                data-title-fixed=""
                                title={unavailableReason}
                                onClick={() => selectTeam(t.id)}
                              >
                                <span className="sb-sub-radio" aria-hidden />
                                <span className="sb-entry-body">
                                  {t.name}
                                  <small>{unavailableReason || (t.status === 'draft' ? '草稿 · 请先启用' : (t.members.find((m) => m.id === t.leaderMemberId)?.role.name || '') + ' · Leader · ' + t.members.length + ' 人')}</small>
                                </span>
                                <UiIcon name="check" size={13} className="sb-sub-check" />
                              </button>
                            </div>
                          )
                        })}
                        {!hasActiveTeam && <div className="sb-menu-label">暂无已启用的agent团队</div>}
                        <div className="sb-menu-sep" />
                        <button
                          type="button"
                          className="sb-menu-item"
                          onClick={(e) => {
                            e.currentTarget.closest('details')?.removeAttribute('open')
                            setActiveSub(null)
                            setHoveredTeamTip(null)
                            onManageTeams?.()
                          }}
                        >
                          <UiIcon name="settings" size={14} />管理agent团队
                        </button>
                      </SubmenuPopover>
                    )}
                    {activeSub === 'team' && hoveredTeamTip && createPortal(
                      <div
                        className={`sb-team-hover-tip is-${hoveredTeamTip.side}`}
                        role="tooltip"
                        style={{ top: hoveredTeamTip.top, left: hoveredTeamTip.left }}
                      >
                        <div className="sb-team-hover-tip-head">
                          <UiIcon name="warn" size={13} />
                          <span>当前团队不可用</span>
                        </div>
                        <div className="sb-team-hover-tip-body">
                          {hoveredTeamTip.reason.split('；').map((item, idx) => (
                            <div key={idx} className="sb-team-hover-tip-item">{item}</div>
                          ))}
                        </div>
                        <div className="sb-team-hover-tip-hint">请前往「管理agent团队」修改异常成员配置</div>
                      </div>,
                      document.body
                    )}
                  </div>
                )
              })() : !isTeam && agent?.capabilities.modelSelect && (
                <div className="sb-sub-wrap">
                  <button
                    type="button"
                    className={`sb-menu-item sb-sub-entry ${activeSub === 'model' ? 'is-sub-open' : ''}`}
                    disabled={submitting || !agent.models.length}
                    aria-expanded={activeSub === 'model'}
                    onClick={() => setActiveSub((s) => (s === 'model' ? null : 'model'))}
                  >
                    <UiIcon name="model" size={14} />
                    <span className="sb-entry-body">
                      模型
                      <small>{modelLabel}</small>
                    </span>
                    <UiIcon name="chevron-right" size={13} className="sb-entry-chev" />
                  </button>
                  {activeSub === 'model' && (
                    <SubmenuPopover wide>
                      <ModelMenuHeader models={agent.models} pinned={agent.adapter === 'nika'} />
                      {agent.models.map((m) => <ModelMenuOption key={m.id} model={m} selected={m.id === model}
                          disabled={submitting} pinnedModel={nikaPinnedModel}
                          onSelect={() => guardNewTaskConfigurationMutation(
                            submittingRef.current,
                            () => {
                              setModel(m.id)
                              rememberRouterModelChoice(m)
                            }
                          )}
                          onTogglePin={agent.adapter === 'nika' ? () => guardNewTaskConfigurationMutation(submittingRef.current, () => {
                            setModel(m.id)
                            setNikaPinnedModel(nikaPinnedModel === m.id ? null : m.id)
                            rememberRouterModelChoice(m)
                          }) : undefined}
                        />)}
                    </SubmenuPopover>
                  )}
                </div>
              )}
              {!isTeam && (nativeThinking || agent?.capabilities.reasoningEffort) && efforts.length > 0 && (
                <div className="sb-sub-wrap">
                  <button
                    type="button"
                    className={`sb-menu-item sb-sub-entry ${activeSub === 'effort' ? 'is-sub-open' : ''}`}
                    disabled={submitting || effortDisabled}
                    aria-expanded={activeSub === 'effort'}
                    onClick={() => setActiveSub((s) => (s === 'effort' ? null : 'effort'))}
                  >
                    <UiIcon name="sliders" size={14} />
                    <span className="sb-entry-body">
                      {kimi ? 'Thinking' : '推理强度'}
                      <small>{selectedEffort ? effortLabel(selectedEffort) : ''}</small>
                    </span>
                    <UiIcon name="chevron-right" size={13} className="sb-entry-chev" />
                  </button>
                  {activeSub === 'effort' && (
                    <SubmenuPopover>
                      <div className="sb-menu-label sb-sub-title">{kimi ? 'Thinking' : '推理强度'}</div>
                      {efforts.map((ef) => (
                        <button
                          key={ef}
                          type="button"
                          role="option"
                          aria-selected={selectedEffort === ef}
                          className={`sb-menu-item sb-sub-opt ${selectedEffort === ef ? 'is-sel' : ''}`}
                          disabled={submitting}
                          onClick={() => guardNewTaskConfigurationMutation(
                            submittingRef.current,
                            () => {
                              if (agent?.adapter === 'zcode') {
                                setZcodeThinking(ef)
                                rememberRouterAgentChoice(agentId, { zcodeThinking: ef })
                              } else if (kimi) {
                                setKimiThinking(ef)
                                rememberRouterAgentChoice(agentId, { kimiThinking: ef })
                              } else {
                                setEffort(ef as ReasoningEffort)
                                rememberRouterAgentChoice(agentId, { effort: ef as ReasoningEffort })
                              }
                            }
                          )}
                        >
                          <span className="sb-sub-radio" aria-hidden />
                          <span className="sb-entry-body">{effortLabel(ef)}</span>
                          <UiIcon name="check" size={13} className="sb-sub-check" />
                        </button>
                      ))}
                    </SubmenuPopover>
                  )}
                </div>
              )}
              {!isTeam && (showFast || showMax) && (
                <>
                  <div className="sb-menu-sep" role="separator" />
                  {showFast && (
                    <button
                      type="button"
                      className={`sb-menu-item sb-switch-row ${fastMode ? 'is-on' : ''}`}
                      role="switch"
                      aria-checked={fastMode}
                      disabled={submitting}
                      onClick={() => guardNewTaskConfigurationMutation(
                        submittingRef.current,
                        () => {
                          setFastMode((value) => !value)
                          rememberRouterAgentChoice(agentId, { fastMode: !fastMode })
                        }
                      )}
                    >
                      <UiIcon name="zap" size={14} />
                      <span className="sb-entry-body">
                        快速模式
                        <small>更快返回、成本更高</small>
                      </span>
                      <span className={`sb-switch ${fastMode ? 'on' : ''}`} aria-hidden />
                    </button>
                  )}
                  {showMax && (
                    <button
                      type="button"
                      className={`sb-menu-item sb-switch-row ${maxMode ? 'is-on' : ''}`}
                      role="switch"
                      aria-checked={maxMode}
                      disabled={submitting}
                      onClick={() => guardNewTaskConfigurationMutation(
                        submittingRef.current,
                        () => {
                          setMaxMode((value) => !value)
                          rememberRouterAgentChoice(agentId, { maxMode: !maxMode })
                        }
                      )}
                      title={mcodeMax
                        ? `MiniMax Code 上下文窗口 ${formatTokens(modelDef?.maxContextWindow)}（新建会话时生效）`
                        : `TraeX Max 模式（上下文 ${formatTokens(modelDef?.maxContextWindow)}）`}
                    >
                      <UiIcon name="diff" size={14} />
                      <span className="sb-entry-body">
                        {mcodeMax ? '1M 上下文' : 'Max 上下文'}
                        <small>{mcodeMax ? `上下文窗口 ${formatTokens(modelDef?.maxContextWindow)}，额度消耗更高` : '使用最大上下文窗口'}</small>
                      </span>
                      <span className={`sb-switch ${maxMode ? 'on' : ''}`} aria-hidden />
                    </button>
                  )}
                </>
              )}
            </div>
          </details>

          <span className="sb-spacer" />
          <span className="new-task-send-actions">
            {/* 首页可直接把本次输入交给 RouterAgent，而不是立刻创建任务。 */}
            {!routerOnly && !!router?.config.enabled && (
              <button
                type="button"
                className="new-task-router-send-btn"
                aria-label={submittingTarget === 'router' ? '发送到 RouterAgent 中' : '使用 RouterAgent 发送'}
                title={submittingTarget === 'router'
                  ? '正在发送到 RouterAgent…'
                  : !router?.available ? (router?.reason || 'RouterAgent 暂不可用') : '使用 RouterAgent 发送'}
                disabled={!hasDraftContent || submitting || !router.available || routerWorkspacePending || executorDisabled}
                onClick={() => void submit('router')}
              >
                {submittingTarget === 'router' ? <span className="loading-spinner" aria-hidden /> : <SendIcon />}
              </button>
            )}
            <button
              className="btn-send new-task-send-btn"
              aria-label={submitting ? '创建中' : routerOnly ? '新建任务' : '开始'}
              title={submitting ? '创建中…' : routerOnly ? '新建任务（⌘⏎）' : '开始（⌘⏎）'}
              disabled={
                !hasDraftContent ||
                (!routerOnly && !workdir) ||
                submitting ||
                !!archivedProjectSelectionError ||
                (routerOnly && (!routerImagesReady || !router?.config.enabled || !router.available)) ||
                workspacePending ||
                worktreeUnavailable ||
                executorDisabled
              }
              onClick={() => void submit('direct')}
            >
              {submittingTarget === 'direct' ? <span className="loading-spinner" aria-hidden /> : routerOnly ? '新建任务' : <SendIcon />}
            </button>
          </span>
        </div>
        <ReviewStartDialog
          open={reviewDialogOpen}
          submitting={submitting}
          onClose={() => setReviewDialogOpen(false)}
          onSubmit={startReview}
        />
        {!!incompatibleAttachments.length && <div className="attachment-warning" role="alert">当前执行方不支持以下附件，请移除或切换执行方：{incompatibleAttachments.map(a => <button key={a.path} type="button" disabled={submitting} onClick={() => removeAttachment(attachments.indexOf(a))}>移除 {a.name}</button>)}</div>}
        {!!archivedProjectSelectionError && !submitError && <span className="attachment-warning" role="alert">{archivedProjectSelectionError}</span>}
        {(submitError || worktreeSettingsError) && (
          <span className="attachment-warning" role="alert">
            {submitError ? `创建任务失败：${submitError}` : worktreeSettingsError}
          </span>
        )}
      </div>
      <p className="hint">
        {routerOnly ? !router?.config.enabled ? '请先启用 RouterAgent' : router.reason || (isTeam ? '提交后自动排队 · 新建任务由 agent 团队承接，复用任务时沿用原任务配置' : !installed.length ? '暂无可用的执行 Agent，请前往设置检查' : '提交后自动排队 · RouterAgent 仅分配任务') : isTeam ? 'Leader：' + (teamLeader?.name || '待选择') + ' · 成员按各自角色配置执行 · 开始后执行方锁定' : agent?.adapter === 'zcode'
          ? '会话开始后执行方将被锁定 · 模型、思考深度、权限与 Plan 可在轮次间调整。'
          : '会话开始后执行方将被锁定（模型、推理深度、权限可在轮次间调整）。'}
      </p>
    </div>
  )
}

function formatTokens(n?: number): string {
  if (!n) return '未知'
  return n >= 1_000_000 ? `${n / 1_000_000}M` : `${Math.round(n / 1000)}K`
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error) return error
  try {
    const message = JSON.stringify(error)
    return message && message !== '{}' ? message : '未知错误'
  } catch {
    return '未知错误'
  }
}

function attachmentTitle(images: boolean, files: boolean): string {
  if (images && files) return '添加图片 / 文件附件'
  if (images) return '添加图片附件'
  return '添加文件附件'
}

function supportsAttachment(
  agent: AgentDef | undefined,
  capability: 'imageAttachments' | 'fileAttachments'
): boolean {
  if (!agent) return false
  const advertised = agent.capabilities[capability]
  return (agent.capabilities.protocol === 'acp' || agent.capabilities.protocol === 'web') ? advertised === true : advertised !== false
}

export async function dispatchNewTaskDelivery(
  config: SessionConfig,
  delivery: ComposerDelivery,
  handlers: {
    create: (
      config: SessionConfig,
      prompt: string,
      attachments?: Attachment[],
      selection?: NativeTurnSelectionRequest,
      activatePlan?: boolean
    ) => Promise<Session>
    createNativeAction: (
      config: SessionConfig,
      action: NativeThreadAction
    ) => Promise<Session>
  }
): Promise<Session> {
  if (delivery.kind === 'goal') {
    return handlers.createNativeAction(config, delivery.action)
  }
  return handlers.create(
    config,
    delivery.prompt,
    delivery.attachments,
    delivery.selection,
    delivery.activatePlan
  )
}

export type NewTaskDraftSnapshot = {
  agentId: string
  workdir: string
  text: string
  command: ComposerCommand | null
  candidateIds: string[]
  attachments: PickedFile[]
}

export function guardNewTaskConfigurationMutation(
  submitting: boolean,
  mutate: () => void
): boolean {
  if (submitting) return false
  mutate()
  return true
}

export function claimNewTaskOneShotInput<T>(
  input: T | null | undefined,
  claimed: T | null,
  blocked: boolean
): { claimed: T | null; shouldApply: boolean } {
  if (!input || input === claimed) return { claimed, shouldApply: false }
  return { claimed: input, shouldApply: !blocked }
}

export function snapshotNewTaskDraft({
  agentId,
  workdir,
  text,
  command,
  candidateIds,
  attachments,
  previews
}: {
  agentId: string
  workdir: string
  text: string
  command: ComposerCommand | null
  candidateIds: readonly string[]
  attachments: readonly Attachment[]
  previews: Record<string, string>
}): NewTaskDraftSnapshot {
  return {
    agentId,
    workdir,
    text,
    command,
    candidateIds: [...candidateIds],
    attachments: attachments.map((attachment) => {
      const previewDataUrl = previews[attachment.path] || (attachment as PickedFile).previewDataUrl
      return { ...attachment, ...(previewDataUrl ? { previewDataUrl } : {}) }
    })
  }
}

export function buildCreatedComposerDraftSeed(
  session: Session,
  kind: ComposerDelivery['kind'] | 'review',
  submitted: NewTaskDraftSnapshot,
  current: NewTaskDraftSnapshot
): ComposerDraftSeed | null {
  const changed = !sameNewTaskDraft(submitted, current)
  if (kind === 'turn' && !changed) return null
  if (kind === 'goal' && !changed) {
    if (current.candidateIds.length === 0 && current.attachments.length === 0) return null
    return toComposerDraftSeed(session.id, { ...current, text: '', command: null })
  }
  return toComposerDraftSeed(session.id, current)
}

export async function completeNewTaskCreation({
  create,
  kind,
  submitted,
  current,
  commit
}: {
  create: () => Promise<Session>
  kind: ComposerDelivery['kind'] | 'review'
  submitted: NewTaskDraftSnapshot
  current: () => NewTaskDraftSnapshot
  commit: (session: Session, seed: ComposerDraftSeed | null) => void
}): Promise<void> {
  const session = await create()
  commit(session, buildCreatedComposerDraftSeed(session, kind, submitted, current()))
}

function toComposerDraftSeed(
  sessionId: string,
  draft: NewTaskDraftSnapshot
): ComposerDraftSeed {
  return {
    sessionId,
    agentId: draft.agentId,
    workdir: draft.workdir,
    text: draft.text,
    command: draft.command,
    candidateIds: [...draft.candidateIds],
    attachments: draft.attachments.map((attachment) => ({ ...attachment }))
  }
}

function sameNewTaskDraft(left: NewTaskDraftSnapshot, right: NewTaskDraftSnapshot): boolean {
  return (
    left.agentId === right.agentId &&
    left.workdir === right.workdir &&
    left.text === right.text &&
    left.command === right.command &&
    sameStrings(left.candidateIds, right.candidateIds) &&
    left.attachments.length === right.attachments.length &&
    left.attachments.every((attachment, index) => {
      const other = right.attachments[index]
      return (
        attachment.kind === other?.kind &&
        attachment.path === other.path &&
        attachment.name === other.name &&
        attachment.mime === other.mime &&
        attachment.previewDataUrl === other.previewDataUrl
      )
    })
  )
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

/** New-task permissions must come from the selected agent's advertised inventory. */
export function permissionModesForNewTask(
  agent: AgentDef | undefined
): AgentDef['capabilities']['permissionModes'] {
  const modes = agent?.capabilities.permissionModes
  return Array.isArray(modes) ? modes : []
}

/** Resolve a valid advertised choice without manufacturing a fallback mode. */
export function resolveNewTaskPermission(
  agent: AgentDef | undefined,
  requested: PermissionMode | undefined
): PermissionMode | undefined {
  const modes = permissionModesForNewTask(agent)
  return requested && modes.some((mode) => mode.id === requested)
    ? requested
    : resolveAgentPermission(agent)
}
