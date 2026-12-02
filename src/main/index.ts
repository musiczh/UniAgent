import { QODER_IPC } from '../shared/qoder'
import { registerSessionDeletionIpc } from './sessionDeletionIpc'
import { listQoderByok, saveQoderByok, deleteQoderByok } from './qoderByok'
import { APP_NAME, INTERNAL_DISTRIBUTION, isDistributionAgent } from '../shared/distribution.ts'
import { cloudMonitorConfig } from '../shared/cloudMonitorConfig'
import { CloudMonitor } from './cloudMonitor'
import { FORK_IPC, type ForkRequest } from '../shared/sessionFork'
import { ClaudeSourceService } from './claudeSourceService'
import { ModelSourceService } from './model-sources/service'
import { modelSourceAdapters, modelSourceClaudeConnection, modelSourceCodexArgs } from './model-sources/adapters'
import { MODEL_SOURCE_IPC, type ModelSourceSave, type ModelSourceInput } from '../shared/modelSources'
import { configureAgentModelsProjection } from './agents'

import { configureClaudeSourceRuntime, closeClaudeSourceRuntimes } from './claudeSourceRuntime'
import { CLAUDE_SOURCE_IPC, MODEL_CREDENTIAL_IPC, type ModelSourceClient, type CredentialSelection } from '../shared/claudeSources'
import { ModelCredentials } from './modelCredentials'
import { testClaudeConnection } from './claudeSourceProbe'
import { PersonalAssistantService } from './assistant/service'
import { WeixinBridge } from './assistant/weixinBridge'
import { WeixinApi } from './assistant/weixinApi'
import { WeixinStore } from './assistant/weixinStore'
import { WEIXIN_IPC, acceptsFeishuAssistant } from '../shared/weixin'
import { UniAgentManagement } from './assistant/manage'
import { validateDefinedAppPatch } from '../shared/settingsDefinition'
import { AppRestartService, RESTART_ARG, type RestartActivity } from './appRestart'
import { inspectRestartTarget } from './appRestartTarget'
import { relaunchApp } from './appRelaunch'
import { MANAGE_CONFIRMATION_PREFIX } from '../shared/uniagentManage'
import { ManagementDocuments } from './assistant/manageDocuments'
import { agentInitializationPrompt } from '../shared/agentInitialization'
import { resolveAgentPermission, withAgentDefaults } from '../shared/agentChoices'
import {
  applyAssistantAppStartRuntimeConfig,
  parseAssistantConversationSelection,
  resolveAssistantAppStartConfig,
  resolveAssistantConversationConfig,
  type AssistantAppStartInput,
  type AssistantAppStartSelection,
  type AssistantConversationSelection
} from '../shared/assistantConversation'
import { ASSISTANT_IPC, type AssistantInput, type DocumentEdit, type AssistantDocumentType } from '../shared/assistant'
import { teamInteractionForUser } from '../shared/teamQuestions'
import { RequirementStore, shouldRecoverRequirementSession } from './requirementStore'
import { resolveAutomationTaskConfig, resolveTaskCreationScope } from './taskScope'
import { KeyedSerialQueue } from './serialQueue'
import { setProjectArchivedWithCascade } from './projectArchiveTransaction'
import { requirementProjectRejection } from './requirementProjectGuard'
import { assertHandoffTargetAvailable } from './handoffTarget'
import { mergeAutomationPatch, prepareAutomationMcpPatch } from '../shared/automationOwnership'
import { TaskCreation, taskRegistration, validateTaskAttachments, type TaskCreationRecord, type TaskCreationContext } from './taskCreation'
import { TASK_IPC, type TaskDecisionAnswer } from '../shared/taskDecisions'
import { TaskDecisionResolver } from './requestResponseGate'
import { TaskLifecycleStore } from './taskLifecycleStore'
import { TaskLifecycleService } from './taskLifecycleService'
import { awaitWithAbort, TaskActionCancellationTracker, throwIfArchiveAborted } from './taskActionCancellation'
import { registerWorktreeArchiveIpc, WorktreeArchiveRuntime } from './worktreeArchive'
import { registerSessionWorktreeStatusIpc } from './sessionWorktreeStatus'
import { WORKTREE_ARCHIVE_IPC } from '../shared/worktreeArchive'
import { TaskMetadataStore } from './taskMetadataStore'
import { TaskTitleService } from './taskTitleService'
import { RouterController } from './router/controller'
import { RouterContextService } from './router/context'
import { createRouterStore } from './router/store'
import { getDeepSeekHost } from './deepseekService'
import { configureProjectContext, currentAssistantContext, queryAssistantContext } from './assistant/context'
import { ProjectMemoryService } from './projectMemory'
import { configureProjectMemoryRuntime } from './projectMemoryRuntime'
import { configureRequirementNavigation } from './requirementNavigation'
import { PROJECT_MEMORY_IPC, PROJECT_MEMORY_CHANGED, type ProjectMemoryRequest } from '../shared/projectMemory'
import { routerTargetVersion } from './router/target'
import { ROUTER_IPC, routerConfig, resolveRouterConfig, type RouterConfig, type RouterDecision, type RouterInput, type RouterRequest, type RouterResolution } from '../shared/router'
import { ROUTER_REVIEW_IPC, type RouterFeedbackInput, type RouterReviewQuery, type RouterReviewDeletionItem } from '../shared/routerReview'
import { isSessionBusy, sessionActivityStatus } from '../shared/sessionStatus'
import { isMcpToolApproval } from '../shared/questions'
import { asInteractionRequest } from '../shared/interactionRequests'
import { bindTaskTitleLocalSourceChanges, bindTaskTitleSourceChanges, taskTitleGeneratorSignature, taskTitleSelectionMatches, taskTitleSessionPolicy, TaskTitleIntegration, TaskTitleTrials, type TaskTitleSelectionChange, type TaskTitleTrialInput } from './taskTitleIntegration'
import { TaskTitleRuntimePool, type TaskTitleUsage } from './taskTitleRuntime'
import { generateRouterContext } from './router/summary'
import { TaskGenerationConversations, registerTaskGenerationIpc } from './taskGenerationConversation'
import { TASK_GENERATION_IPC } from '../shared/taskGeneration'
import { QuickReplyService } from './quickReplyService'
import { QUICK_REPLY_SCHEMA } from '../shared/quickReplies'
import { isTaskTitleEligible } from '../shared/taskTitle'
import type { TaskTitleGenerationConfig, TaskTitleGeneratorRef } from '../shared/types'
import { taskTurnRevision, type TaskDecisionInput } from '../shared/taskLifecycle'
import { projectTaskBoard, type TaskBoardQuery } from '../shared/taskBoard'
import { TaskBoardQuestionService } from './taskBoardQuestion'
import { RequirementDistiller } from './requirementDistiller'
import { resolveTaskTitleConfig } from '../shared/taskTitle'
import { runRequirementCuration } from './requirementCurationRuntime'
import { configureRequirementRuntime, isRequirementsEnabled, requirementCaller, requirementContextForCaller, setRequirementsEnabled } from './requirementRuntime'
import { REQUIREMENT_IPC, type RequirementInput, type RequirementPatch } from '../shared/requirementTypes'
import { app, BrowserWindow, ipcMain, dialog, shell, clipboard, nativeImage, Notification, powerSaveBlocker } from 'electron'
import { dirname, isAbsolute, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { writeFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { Orchestrator } from './orchestrator'
import { CommentService } from './commentService'
import { CommentStore } from './commentStore'
import { createCommentRuntime } from './commentRuntime'
import { COMMENT_IPC } from '../shared/comments'
import { DetailWindow } from './detailWindow'
import { closeACPConnections, prepareACPConnections } from './acp/acpProcessLifecycle'
import { UIEventBatcher } from './uiEventBatcher'
import { ZCODE_IPC, type ZCodeEventsSnapshot } from '../shared/zcode'
import { getZCodeRuntimeSnapshot, saveZCodeRuntimeConfig, validateZCodeRuntimeConfig, detectZCodeRuntime } from './zcode/runtime'
import { listAgentHistory, loadSessionEvents } from './history'
import { historyForkPoints } from './historyFork'
import { createHistoryPreviewProgress } from './historyPreviewProgress'
import type { HistoryForkPoint, HistoryLoadProgress } from '../shared/types'
import { listAutomations, setAutomationStatus, getAutomationDetail, updateAutomation, deleteAutomation } from './scanners'
import { NativeAutomations } from './nativeAutomations'
import { hydratePathFromLoginShell } from './env'
import { reconcilePricing } from './pricing'
import { configureQoderRegionProvider } from './agents'
import { PrefsStore } from './prefsStore'
import { AppSettingsStore } from './appSettingsStore'
import { defaultRecoverySettings } from '../shared/sessionRecovery'
import { CodexSourceService, mergeCodexSourceModels } from './codexSourceService'
import { cancelDeepSeekInstall, cancelDeepSeekSignIn, checkDeepSeekConnection, closeDeepSeekHost, configureDeepSeekOnboarding, deepseekSnapshot, installDeepSeek, isDeepSeekMaintenance, readDeepSeekConnection, readDeepSeekReusableConnection, reopenDeepSeekSignIn, saveDeepSeekConnection, signInDeepSeek, signOutDeepSeek } from './deepseekService'
import { DEEPSEEK_IPC, type DeepSeekConnectionInput } from '../shared/deepseek'
import { cancelMCodeOperation, checkMCodeConnection, installMCode, mcodeSnapshot, reopenMCodeSignIn, signInMCode } from './mcodeService'

import { MCODE_IPC, type MCodeConnectionInput } from '../shared/mcode'
import { cancelStepCodeOperation, checkStepCodeConnection, installStepCode, reopenStepCodeSignIn, signInStepCode, stepCodeSnapshot } from './stepcode/service'
import { STEPCODE_IPC, type StepCodeConnectionInput } from '../shared/stepcode'
import { CliAgentSetup } from './cliAgentSetup'
import { isCliSetupId, type CliSetupId, type CliSetupInput } from '../shared/agentSetup'
import { CodexModelSources } from './codexModelSources'
import { CODEX_SOURCE_IPC, type CodexSourceInput, type CodexSourceModelQueryInput } from '../shared/codexSources'
import { configureClaudeModelsProvider, configureCodexModelsProvider } from './agents'
import { CodexConfigMutationQueue } from './codexConfigMutationQueue'

import { LOCAL_MODEL_IPC, type LocalModelsSnapshot } from '../shared/localModels'
import { configureCodexAppServerArgsProvider } from './appServerAdapter'
import { DEFAULT_PROJECT_ID, ProjectStore } from './projectStore'
import { WorktreeService, parseWorkspaceSelection, sessionUsesWorktree, assertWorktreeNotRemoving } from './worktreeService'
import { SessionStore } from './sessionStore'
import { sessionInfoRevealPath } from '../shared/sessionInfo'
import { setFrameHealthReporter } from './windowFrameHealth'
import { AgentLifecycleService } from './agentLifecycleService'
import { IdleAgentUpdater } from './idleAgentUpdater'
import { PresetStore } from './presetStore'
import { RoleStore, prepareAgentRoleInput, teamMemberRole } from './roleStore'
import { TeamService, type TeamInitialTurn } from './teamService'
import { TEAM_IPC, type TeamCreateProjectInput, type TeamDefinitionInput, type TeamProject } from '../shared/teamTypes'
import type { TeamMetricsOverviewRange } from '../shared/teamMetrics'
import { teamRowSessionIds } from '../shared/teamAttention'
import { FeishuThreadStore } from './feishuThreadStore'
import { FeishuBridge, FeishuSendValidationError, fetchFeishuBotName } from './feishuBridge'
import { FeishuInstaller, type FeishuInstallProgress } from './feishuInstaller'
import {
  ensureHandoffServer,
  watchHandoffInbox,
  watchContextInbox,
  watchAutomationInbox,
  watchFeishuSendInbox,
  watchTeamInbox,
  watchRequirementInbox,
  handoffSelfTest,
  writeHandoffCatalog,
  writeHandoffResult,
  handoffTaskStore,
  writeFeishuSendResult,
  validateHandoffTaskRequest,
  type AutomationMcpDeleteInput,
  type AutomationMcpUpdateInput,
  type FeishuSendReq,
  type HandoffInboxReq,
  type HandoffObserveReq,
  type HandoffStopReq
} from './handoff'
import { buildAgentRoleCatalog, resolveAgentRoleInvocation } from './agentRoles'
import { diagnostics, runtimeDiagnosticSample } from './diagnostics'
import { parseQueueWaitQualityQuery } from './queueWaitQuality'
import { CapabilitySyncService } from './capability-sync/service'
import { closeKimiLoginAttempts } from './kimiAuth'
import { kimiOnboarding } from './kimiInstallation'
import { acquireKimiWebService, closeKimiWebServices } from './kimiWebService'
import { listAgentToolInventories, getAgentToolDetail, removeAgentToolSkill, manageAgentToolInventory, type AgentToolInventoryOptions } from './agentToolInventory'

import { executePluginAction } from './capability-sync/plugins'
import { listDeepSeekSessions } from './grokACPRunner.ts'
import { closeAntigravityHistoryWorker } from './antigravityHistory.ts'
import { deepseekRuntimeEnv } from './deepseekService.ts'
import { NativeCapabilityService, resolveNativeCapabilityAgent } from './nativeCapabilityService'
import {
  isUuid,
  parseCapabilityExecuteRequest,
  parseCapabilityInventorySyncRequest,
  parseCapabilityInventoryDetailRequest,
  parseCapabilityPluginActionRequest,
  parseCapabilityPlanRequest,
  parseCapabilityPreviewRequest,
  parseCapabilityScanRequest,
  type CapabilityRollbackCandidate,
  type CapabilityAgentId,
  type CapabilityProviderId,
  type CapabilityInventorySyncPreparation,
  type CapabilityScanResult,
  type CapabilitySyncJob,
  type CapabilitySyncPlan
} from '../shared/capabilitySync'
import { installExternalNavigation, isTrustedExternalUrl } from './externalNavigation'
import { checkAppUpdate, type AppUpdateContext } from './appUpdater'
import { RELEASE_REPOSITORY_PAGE } from './releaseSource'
import { isRecordedSessionImagePath, listDir as listFileBrowserDir, pickedFile, readFileForPreview, resolveHtmlWithinRoot, resolveWithinRoot } from './fileBrowser'

import { validateTokenUsageQuery as validateKabooQuery } from '../shared/tokenUsageQuery.ts'
import { getNativeTokenUsage, refreshNativeTokenUsage } from './nativeTokenUsage'
import { logTokenUsage } from './tokenUsageLog'
import { getCodexRateLimits, refreshCodexRateLimits, rememberCodexRateLimits } from './codexRateLimits'
import { getClaudeRateLimits, rememberClaudeRateLimits } from './claudeRateLimits'
import { GrokQuotaService } from './grokQuota'
import { prepareGrokAttachments } from './grokImages'
import { AgentQuotaService } from './agentQuotaService'
import { PlanQuotaService } from './planQuotaService'
import { DEFAULT_PLAN_QUOTA_CONFIG, PLAN_QUOTA_IPC } from '../shared/planQuotaTypes'
import { ZCodeQuotaService } from './zcode/quota'
import { ZCodeConfigurationService } from './zcode/configuration'
import { ZCodeInstallationService } from './zcode/installation'
import { ZCodeSetupTrace, type ZCodeSetupReporter } from './zcode/diagnostics'
import { updateZCodeRuntime } from './zcode/updater'
import {
  IPC,
  DEFAULT_ENABLED_AGENT_IDS,
  agentForSession,
  isToolSession,
  type AgentDef,
  type AgentContractUpdate,
  type AgentPref,
  type PrefsData,
  type AppSettings,
  type AppSettingsPatch,
  type AppUpdateState,
  type Attachment,
  type AutomationDetail,
  type AutomationEditPatch,
  type AutomationTask,
  type NativeAutomationInput,
  type AgentRole,
  type BubbleComment,
  type CodexRateLimits,
  type TurnBubbleInput,
  type HandoffPreset,
  type FeishuStatus,
  type FileBrowserListResult,
  type FilePreviewResult,
  type FilePreviewOptions,
  type KabooProfileResult,
  type KabooUsageQuery,
  type Project,
  type ProjectInput,
  type ReviewFilePairReq,
  type ReviewScope,
  type ReviewChangeSet,
  type RewindPreview,
  type RewindResult,
  type TurnArtifactSummary,
  type SessionSummary,
  type SessionConfig,
  type Session,
  type SessionImportMode,
  type SideChatState,
  type UAEvent
} from '../shared/types'
import type {
  CollaborationModeId,
  NativeCapabilityRequest,
  NativeThreadAction,
  NativeTurnSelectionRequest,
  ResolvedNativeTurnContext
} from '../shared/nativeCapabilities'
import { parseNativeThreadAction } from '../shared/nativeCapabilities'
import type { DetailExplanationContext } from '../shared/detailQuickChat'
import { appNotificationBody, SessionAttentionBadge, shouldShowAppNotification } from './appNotifications'
import { SessionAttentionStore } from './sessionAttentionStore'
import type { LegacySessionAttention, ReplyUnreadKind } from '../shared/sessionAttention'
import { resolveUserDataHome } from './userData'
import { AgentUpdateStatusChecker } from './agentUpdateStatusChecker'
import { readonlyGrokInventoryRunner, getGrokInventoryDetail } from './grokInventory'
import { createAppWindow, takeStartupWindow, resolveHtmlPreviewUrl, resolveUiPath, startupTimings } from './startupWindow'
import { PerformanceMonitor } from './performanceMonitor'
import { copyClipboardImage } from './clipboardImage'

let mainWindow: BrowserWindow | null = null
let isQuitting = false
let agents: AgentDef[] = []
let performanceMonitor: PerformanceMonitor | undefined
let e2eLifecycleAgents: AgentDef[] | null = null
let e2eLastTokenUsageQuery: KabooUsageQuery | null = null
let e2eTokenUsageRequestCount = 0
// 需求3 验证：主进程记录最近一次 respondRequest 入参（仅 e2e 下写入）。
let e2eLastResponse: { sessionId: string; requestId: string; answer: unknown } | null = null

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function recordRuntime(
  source: string,
  code: string,
  error: unknown,
  level: 'warn' | 'error' = 'error',
  sessionId?: string,
  agentId = 'app',
  context?: Record<string, unknown>
): void {
  diagnostics.record({
    category: 'app_runtime', level, source, code, agentId, sessionId,
    message: errorText(error),
    sample: runtimeDiagnosticSample(error, { appVersion: app.getVersion(), ...context })
  })
}

process.on('uncaughtExceptionMonitor', (error) => {
  recordRuntime('main-process', 'uncaught_exception', error)
})
process.on('unhandledRejection', (reason) => {
  recordRuntime('main-process', 'unhandled_rejection', reason)
})

async function sessionImport<T>(
  source: string,
  agentId: string,
  nativeId: string,
  operation: () => Promise<T>
): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    diagnostics.record({
      category: 'session_import', level: 'error', source, agentId, sessionId: nativeId,
      code: 'session_import_failed', message: errorText(error),
      sample: error instanceof Error ? error.stack : undefined
    })
    throw error
  }
}
const projects = new ProjectStore()
/** Archived projects stay readable, but new tasks/requirements must pick another one. */
const projectArchived = (id: string): boolean => projects.get(id)?.archived === true
/** Serializes archive/restore (with its requirement cascade) per project. */
const projectArchiveQueue = new KeyedSerialQueue()
function archivedProjectIds(): Set<string> {
  return new Set(projects.list().filter((project) => project.archived).map((project) => project.id))
}
const worktrees = new WorktreeService()
const pendingWorktreeCreations = new Map<string, { scope: string; promise: Promise<Session> }>()
const worktreeTasks = new Map<string, Promise<void>>()
const worktreeProjectChanges = new Set<string>()
const codexConfigMutations = new CodexConfigMutationQueue()
const codexSources = new CodexSourceService()
const claudeSources = new ClaudeSourceService()
const modelSources: ModelSourceService = new ModelSourceService({ agents: () => agents, adapters: modelSourceAdapters, busy: (id, sourceId) => orchestrator.hasActiveAgentSessions(id, config => modelSources.usesSource(config, sourceId)),  })
const projectSourceModels = (agent: AgentDef): AgentDef => {
  const merged = modelSources.mergeModels(agent.id, agent.models)
  const models = agent.id === 'codex' ? mergeCodexSourceModels([], merged) : merged
  return { ...agent, models, ...(models.some(model => model.modelSource?.kind === 'third-party') ? { authenticationRequired: false } : {}), capabilities: { ...agent.capabilities, reasoningEffort: models.some(model => model.efforts.length > 0) } }
}
configureAgentModelsProjection(projectSourceModels)
for (const agentId of ['codex', 'claude', 'qoder', 'deepseek', 'kimi', 'mcode', 'stepcode', 'zcode']) bindTaskTitleSourceChanges(modelSources, agentId, invalidateTaskTitleSelection)
modelSources.on('changed', snapshot => {
  mainWindow?.webContents.send(MODEL_SOURCE_IPC.changed, snapshot)
  const previousAgents = agents
  agents = agentLifecycle.projectModels(projectSourceModels)
  const hasAvailable = (list: readonly AgentDef[]) => list.some(agent =>
    agent.installed !== false && !agent.incompatible && (!agent.lifecycle || agent.lifecycle.availability === 'available')
  )
  if ((hasAvailable(previousAgents) || hasAvailable(agents)) && JSON.stringify(previousAgents) !== JSON.stringify(agents)) {
    try { publishHandoffCatalog() } catch (error) { recordRuntime('model-sources', 'handoff_catalog_failed', error, 'warn') }
  }
  mainWindow?.webContents.send(IPC.lifecycleProgress, { agentId: '*', phase: 'completed', message: '模型数据源状态已更新' })
})
modelSources.on('quotaChanged', snapshot => { mainWindow?.webContents.send(MODEL_SOURCE_IPC.changed, snapshot) })
const modelCredentials = new ModelCredentials({ codex: () => codexSources.reusableSources(), claude: () => claudeSources.reusableSources(), deepseek: readDeepSeekReusableConnection })
configureClaudeModelsProvider(models => claudeSources.refreshModels(models))
configureClaudeSourceRuntime(config => modelSources.owns(config) ? Promise.resolve(modelSourceClaudeConnection(modelSources.connection(config), config)) : claudeSources.connection(config))
bindTaskTitleSourceChanges(claudeSources, 'claude', invalidateTaskTitleSelection)
claudeSources.on('changed', snapshot => { mainWindow?.webContents.send(CLAUDE_SOURCE_IPC.changed, snapshot) })
kimiOnboarding.onChanged = snapshot => mainWindow?.webContents.send('kimi:setup-changed', snapshot)
configureDeepSeekOnboarding({
  openBrowser: url => shell.openExternal(url),
  metadata: () => ({ version: app.getVersion(), locale: app.getLocale(), timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 }),
  changed: () => mainWindow?.webContents.send(DEEPSEEK_IPC.changed, deepseekSnapshot()),
  authenticated: () => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show(); mainWindow.focus()
  }
})
const grokQuota = new GrokQuotaService()
const zcodeQuota = new ZCodeQuotaService()
const planQuota = new PlanQuotaService(resolveUserDataHome(), {
  getConfig: () => appSettings.get().planQuota ?? DEFAULT_PLAN_QUOTA_CONFIG
})
const agentQuota = new AgentQuotaService(grokQuota, zcodeQuota, { observations: planQuota })
let quotaWarmUpTimer: ReturnType<typeof setTimeout> | undefined
const quotaEligibleAgents = (): AgentDef[] => {
  const enabled: readonly string[] = appSettings.get().enabledAgentIds ?? DEFAULT_ENABLED_AGENT_IDS
  return agents.filter(agent => agent.installed !== false && agent.lifecycle?.availability === 'available' && enabled.includes(agent.id))
}
agentQuota.on('changed', (update) => {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(IPC.agentQuotaChanged, update)
  }
})
planQuota.on('updated', (result) => {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(PLAN_QUOTA_IPC.updated, result)
  }
})
const reportZCodeSetup: ZCodeSetupReporter = entry => {
  diagnostics.record({ ...entry, sample: { ...(entry.sample as object), appVersion: app.getVersion() } })
}
const zcodeConfiguration = new ZCodeConfigurationService(undefined, reportZCodeSetup)
const zcodeInstallation = new ZCodeInstallationService(undefined, reportZCodeSetup)
const codexModelSources = new CodexModelSources(codexSources)
configureCodexModelsProvider(models => codexModelSources.refreshModels(models))
configureCodexAppServerArgsProvider(config => modelSources.owns(config) ? modelSourceCodexArgs(modelSources.connection(config), config) : codexModelSources.runtimeArgs(config))
bindTaskTitleSourceChanges(codexSources, 'codex', invalidateTaskTitleSelection)
codexSources.on('changed', snapshot => { mainWindow?.webContents.send(CODEX_SOURCE_IPC.changed, snapshot) })

let notifyRouterRequirementChanges: (() => void) | undefined
const requirements = new RequirementStore(undefined, () => {
  // A requirement index write is already durable at this point; failures while
  // publishing the change must never surface as (or roll back) a write error.
  try { mainWindow?.webContents.send(REQUIREMENT_IPC.changed) } catch { /* renderer window is gone */ }
  try { publishHandoffCatalog() } catch (error) { recordRuntime('requirements', 'handoff_catalog_failed', error, 'warn') }
  try { notifyRouterRequirementChanges?.() } catch (error) { recordRuntime('router', 'requirement_change_sync_failed', error, 'warn') }
})
const prefs = new PrefsStore(undefined, (id) => agents.find((agent) => agent.id === id))
let agentPrefs: PrefsData | undefined
const getAgentPref = (agentId: string): AgentPref | undefined => (agentPrefs ||= prefs.get()).lastByAgent[agentId]
configureQoderRegionProvider(() => getAgentPref('qoder')?.qoderRegion || 'cn')
const resolveSessionConfig = (config: SessionConfig, validate = false): SessionConfig => {
  const { taskScope: _scope, taskRequestId: _requestId, ...executionConfig } = config
  const agent = agents.find(agent => agent.id === config.agentId)
  const normalized = normalizeModelSourceConfig(withAgentDefaults(agent, executionConfig, getAgentPref(config.agentId)))
  if (validate) {
    assertModelSourceReady(normalized)
    if (normalized.agentId === 'codex' && normalized.modelSource && normalized.modelSource.kind !== 'native' &&
        !agents.find(agent => agent.id === 'codex')?.capabilities.streaming) {
      throw new Error('补充模型需要支持 app-server 的 Codex，不能回退到未隔离的 exec 启动方式')
    }
  }
  return requirements.resolveSessionConfig(projects.resolveSessionConfig(normalized, validate), validate)
}
function normalizeModelSourceConfig(config: SessionConfig): SessionConfig { return modelSources.owns(config) ? modelSources.normalize(config) : claudeSources.normalize(codexModelSources.normalize(config)) }
function assertModelSourceReady(config: SessionConfig): void { if (modelSources.owns(config)) modelSources.assertReady(config); else { codexModelSources.assertReady(config); claudeSources.assertReady(config) } }
let stopRequirementInbox: (() => void) | undefined
// Coalesce best-effort metadata writes: a parallel run used to rewrite the whole
// 4MB session list synchronously on every status/title change.
const sessionStore = new SessionStore(undefined, (config) => resolveSessionConfig(config), { saveDebounceMs: 250 })
const taskCreations = new TaskCreation(join(sessionStore.directory(), 'task-inputs'))
const assertAgentRunReady = (agentId: string): void => {
  if (cliAgentSetup.busy(agentId)) throw new Error('该 Agent 正在安装、登录或检测，请完成后再启动任务')
  if (agentId === 'zcode' && (zcodeConfiguration.isBusy() || zcodeInstallation.isBusy())) throw new Error('ZCode 正在安装或检测配置，请完成后再启动任务')
  if (agentId === 'kimi' && kimiOnboarding.busy) throw new Error('Kimi 正在安装、登录或检测，请完成后再启动任务')
  if (agentId === 'deepseek' && (isDeepSeekMaintenance() || agentLifecycle.isUpdating(agentId))) throw new Error('DeepSeek 正在安装、更新或配置登录，请完成后再启动任务')
}
const orchestrator: Orchestrator = new Orchestrator(
  (id) => agents.find((a) => a.id === id),
  sessionStore,
  undefined,
  undefined,
  (config, validateDirectories) => resolveSessionConfig(config, validateDirectories),
  assertAgentRunReady,
  getAgentPref,
  (agentId, models) => modelSources.projectNativeModels(agentId, models)
)
orchestrator.registerAssistantContextRuntime()
function teamLeaderBinding(id: string) {
  const session = orchestrator.getSessionById(id)
  if (!session?.teamBinding) return undefined
  try {
    const binding = teams.binding(id)
    return binding.leader ? binding : undefined
  } catch { return undefined }
}
function isTeamLeaderId(id: string): boolean { return !!teamLeaderBinding(id) }
function isTeamLeaderTask(session: Session): boolean {
  return !!session.teamBinding && !session.config.managedPurpose && !session.config.assistantSnapshot &&
    !session.config.initializationTargetAgentId && !isToolSession(session) && isTeamLeaderId(session.id)
}
function isTaskBusy(id: string): boolean {
  const binding = teamLeaderBinding(id)
  return orchestrator.hasActiveSessionWork(id) || (!!binding && teams.isProjectBusy(binding.p.id))
}
function taskPendingCount(id: string): number {
  const native = orchestrator.taskDecisions(id).filter(decision => ['question','approval','plan'].includes(decision.type)).length
  const binding = teamLeaderBinding(id)
  return binding ? Math.max(native, teams.pendingInteractionCount(binding.p.id)) : native
}
function taskTurnRevisionFor(id: string): string {
  const base = taskTurnRevision(orchestrator.getSessionById(id)!, orchestrator.loadedSessionEvents(id))
  const binding = teamLeaderBinding(id)
  return binding ? JSON.stringify([base, binding.p.status, binding.p.runId, binding.p.inboxSeq, !!binding.p.archivedAt]) : base
}
function isQuickReplyReady(session: Session): boolean {
  if (!session.teamBinding) return true
  const binding = teamLeaderBinding(session.id)
  return !!binding && !binding.p.archivedAt && ['waiting_user', 'completed'].includes(binding.p.status) &&
    !orchestrator.hasActiveSessionWork(session.id) && !teams.isProjectBusy(binding.p.id) && teams.pendingInteractionCount(binding.p.id) === 0
}
const taskLifecycle = new TaskLifecycleService(new TaskLifecycleStore(join(sessionStore.directory(), 'task-lifecycle')), {
  session: id => orchestrator.getSessionById(id), isTeamLeader: isTeamLeaderId, busy: isTaskBusy,
  pending: taskPendingCount, reserve: id => orchestrator.reserveTaskMutation(id),
  turnRevision: taskTurnRevisionFor,
  mirrorArchive: (id, archived) => {
    const binding = teamLeaderBinding(id)
    return binding ? teams.applyTaskArchive(binding.p.id, archived) : orchestrator.applyTaskArchive(id, archived)
  },
  publish: session => orchestrator.publishTaskState(session),
  beforeArchive: (session, signal) => worktreeArchive.prepare(session, signal)
})
const taskActionCancellations = new TaskActionCancellationTracker()
const worktreeArchive = new WorktreeArchiveRuntime({
  session: id => orchestrator.getSessionById(id), busy: isTaskBusy,
  turnRevision: taskTurnRevisionFor,
  related: session => session.teamBinding ? Object.values(teams.store.project(session.teamBinding.teamProjectId).memberSessions).map(id => orchestrator.getSessionById(id)).filter((s): s is Session => !!s) : [session],
  send: (session, prompt, inputId) => session.teamBinding ? teams.send(session.teamBinding.teamProjectId, prompt, undefined, inputId) : orchestrator.sendMessage(session.id, prompt, undefined, undefined, false, { routedInputId: inputId }),
  publish: reviews => mainWindow?.webContents.send(WORKTREE_ARCHIVE_IPC.changed, reviews)
})
orchestrator.on('taskTitleInputRecorded', (event: UAEvent) => worktreeArchive.observe(event))
orchestrator.on('event', (event: UAEvent) => worktreeArchive.observe(event))
orchestrator.on('statusChange', () => worktreeArchive.wake())
orchestrator.on('sessionDeleted', (id: string) => worktreeArchive.remove(id))
let taskTitleConfiguration: TaskTitleGenerationConfig | undefined
let taskTitleAgentSignature = ''
let quickRepliesEnabled = false
const taskTitleRuntime = new TaskTitleRuntimePool()
const taskGenerationConversations = new TaskGenerationConversations(join(sessionStore.directory(), 'task-generation'), taskId => mainWindow?.webContents.send(TASK_GENERATION_IPC.changed, { taskId }))
const taskTitles = new TaskTitleService(new TaskMetadataStore(join(sessionStore.directory(), 'task-metadata')), {
  session: id => orchestrator.getSessionById(id), agents: () => agents, config: () => taskTitleConfiguration,
  history: id => orchestrator.getEvents(id),
  release: id => taskTitleRuntime.close('task-summary:' + id),
  generate: runTaskTitleGeneration,
  publish: session => {
    orchestrator.publishTaskState(session)
    if (session.teamBinding?.isLeader && session.taskMetadata?.title) {
      try { teams.syncTaskTitle(session.teamBinding.teamProjectId, session.taskMetadata.title) } catch {}
    }
  }
})
const taskTitleEvents = new TaskTitleIntegration(taskTitles, id => orchestrator.getSessionById(id), id => orchestrator.loadedSessionEvents(id))
orchestrator.configureSessionTitleGenerationPolicy(taskTitleSessionPolicy)
const taskTitleTrials = new TaskTitleTrials(() => agents, runTaskTitleGeneration)
const quickReplies = new QuickReplyService({
  session: id => orchestrator.getSessionById(id),
  eligible: session => isTaskTitleEligible(session) || isTeamLeaderTask(session),
  ready: isQuickReplyReady,
  agents: () => agents,
  config: () => ({ enabled: quickRepliesEnabled, model: taskTitleConfiguration }), publish: session => orchestrator.publishTaskState(session),
  generate: (agent, config, prompt, signal, id) => runTaskTitleGeneration(agent, config, prompt, signal, undefined, id, true)
})
const taskTitleTrialSenders = new Set<number>()
async function runTaskTitleGeneration(agent: AgentDef, config: TaskTitleGeneratorRef, prompt: string, signal: AbortSignal, images?: Attachment[], sessionId?: string, options?: { summary: true } | true, taskId?: string): Promise<string> {
  const replies = options === true
  const started = Date.now()
  let usage: TaskTitleUsage | undefined
  let status = 'completed', errorCode: string | undefined
  const generate = () => taskTitleRuntime.generate(sessionId ? (replies ? 'quick-replies:' : 'task-summary:') + sessionId : undefined, agent, config, prompt, signal,
    { onUsage: value => { usage = value }, ...(replies ? { outputSchema: QUICK_REPLY_SCHEMA }
      : options ? { outputSchema: { type: 'object', properties: { summary: { type: 'string', maxLength: 2400 } }, required: ['summary'], additionalProperties: false } } : {}) }, images)
  const task = orchestrator.getSessionById(replies ? sessionId || '' : taskId || '')
  try { return await (task ? taskGenerationConversations.run({ task, kind: replies ? 'quick-replies' : options ? 'context-summary' : 'title-description',
    contextId: sessionId, agentName: agent.name, model: config.model, prompt, images, signal }, generate) : generate()) }
  catch (error) { status = signal.aborted ? 'cancelled' : 'failed'; errorCode = (error as any)?.code || 'task_title_failed'; throw error }
  finally { logTokenUsage(replies ? 'quick-replies' : 'task-title', status, { agentId: agent.id, model: config.model, modelSource: config.modelSource,
    elapsedMs: Date.now() - started, ...(usage ? { usage } : {}), ...(errorCode ? { errorCode } : {}) }) }
}
function invalidateTaskTitleConfiguration(): void { taskTitles.configurationChanged(); taskTitleTrials.cancelAll(); quickReplies.configurationChanged(); void taskTitleRuntime.close() }
function invalidateTaskTitleSelection(change: TaskTitleSelectionChange): void {
  if (taskTitleSelectionMatches(taskTitleConfiguration, change)) { taskTitles.configurationChanged(); quickReplies.configurationChanged(); void taskTitleRuntime.close() }
  taskTitleTrials.selectionChanged(change)
}
orchestrator.on('sessionCreated', (session: Session) => { if (isTaskTitleEligible(session)) taskTitles.store.initialize(session, !!session.titleLocked || session.origin === 'imported') })
orchestrator.on('taskTitleInputRecorded', (event: UAEvent) => taskTitleEvents.observe(event))
orchestrator.on('event', (event: UAEvent) => taskTitleEvents.observe(event))
orchestrator.on('taskInputAccepted', (id: string) => taskTitleEvents.accepted(id))
orchestrator.on('taskTitleInputRecorded', (event: UAEvent) => quickReplies.observe(event))
orchestrator.on('event', (event: UAEvent) => quickReplies.observe(event))
orchestrator.on('taskInputAccepted', (id: string) => quickReplies.accepted(id))
orchestrator.on('sessionArchived', (id: string) => { quickReplies.remove(id); void taskTitleRuntime.close(id) })
orchestrator.on('sessionDeleted', (id: string) => { quickReplies.remove(id); void taskTitleRuntime.close(id) })
orchestrator.on('sessionArchived', (id: string) => taskTitleEvents.remove(id))
orchestrator.on('sessionDeleted', (id: string) => { taskTitleEvents.remove(id); void taskTitles.store.remove(id).catch(error => recordRuntime('task-title', 'metadata_remove_failed', error, 'warn', id)) })
orchestrator.on('sessionDeleted', (id: string) => { void taskGenerationConversations.remove(id).catch(error => recordRuntime('task-generation', 'history_remove_failed', error, 'warn', id)) })
orchestrator.configureTaskArchive((id, archived, signal) => taskLifecycle.archive(id, archived, signal))
orchestrator.on('taskInputAccepted', (id: string) => {
  void taskLifecycle.inputAccepted(id).catch(error => {
    const session = orchestrator.getSessionById(id)
    if (session) { session.taskState = { phase: session.taskState?.phase || 'active', version: session.taskState?.version || 0, updatedAt: Date.now(), awaitingAcceptance: !!session.taskState?.awaitingAcceptance, error: '任务输入已接受，但业务状态保存待确认：' + String(error) }; orchestrator.publishTaskState(session) }
  })
})
const liveTaskDecisionSources = new Set<string>()
const noteTaskDecisions = (id: string): void => {
  if (!orchestrator.getSessionById(id)) return
  liveTaskDecisionSources.add(id)
  void taskLifecycle.noteDecisions(id, orchestrator.taskDecisions(id)).catch(error => recordRuntime('task', 'decision_hint_write_failed', error))
}
orchestrator.on('event', (event: UAEvent) => {
  if (event.type === 'approval_request' || event.type === 'error' || event.type === 'turn_completed' || event.type === 'agent_message' && event.payload.delivery === 'async') noteTaskDecisions(event.sessionId)
})
orchestrator.on('sideEvent', ({ sessionId, event }: { sessionId: string; event: UAEvent }) => {
  if (event.type === 'approval_request' || event.type === 'error' || event.type === 'turn_completed' || event.type === 'agent_message' && event.payload.delivery === 'async') noteTaskDecisions(sessionId)
})
orchestrator.on('statusChange', ({ sessionId }: { sessionId: string }) => { if (liveTaskDecisionSources.has(sessionId)) noteTaskDecisions(sessionId) })
orchestrator.on('sessionDeleted', (id: string) => liveTaskDecisionSources.delete(id))
const taskBoardChanged = (): void => { mainWindow?.webContents.send(TASK_IPC.changed) }
const deletingSessionIds = new Set<string>()
for (const name of ['sessionCreated', 'sessionUpdated', 'sessionArchived', 'sessionDeleted', 'statusChange']) orchestrator.on(name, taskBoardChanged)
orchestrator.on('event', (event: UAEvent) => {
  if (event.type === 'approval_request' || event.type === 'error' || event.type === 'turn_completed' || event.type === 'agent_message' && event.payload.delivery === 'async') taskBoardChanged()
})
orchestrator.on('sideEvent', ({ event }: { event: UAEvent }) => {
  if (event.type === 'approval_request' || event.type === 'error' || event.type === 'turn_completed' || event.type === 'agent_message' && event.payload.delivery === 'async') taskBoardChanged()
})
const comments = new CommentService({
  store: new CommentStore(join(sessionStore.directory(), 'comments')),
  session: id => orchestrator.getSessionById(id), events: id => orchestrator.getEvents(id),
  agent: id => agents.find(agent => agent.id === id), ready: id => awaitAgentReady(id),
  readFile: async (session, path) => {
    // Like FileBrowser, explicitly opened external files use their own parent root.
    const root = isAbsolute(path) ? dirname(path) : session.config.workdir
    const result = await readFileForPreview(root, isAbsolute(path) ? relative(root, path) : path, { force: true })
    if (result.ok && result.text !== undefined && !result.truncated) return result.text
    throw new Error(result.error || '无法读取完整原文件，请重新打开后划线')
  },
  runtime: (config, callbacks, id) => {
    const normalized = normalizeModelSourceConfig(config)
    assertModelSourceReady(normalized)
    return createCommentRuntime(normalized, callbacks, join(sessionStore.directory(), 'comments', 'runtime', id),
      id => agents.find(agent => agent.id === id), getAgentPref, assertAgentRunReady)
  }
})
comments.on('changed', thread => mainWindow?.webContents.send(COMMENT_IPC.changed, thread))
comments.on('removed', reference => mainWindow?.webContents.send(COMMENT_IPC.removed, reference))
const detailWindow = new DetailWindow({ owner: orchestrator, main: () => mainWindow, ui: resolveUiPath, ready: awaitSessionAgentReady,
  theme: () => appSettings.get().theme,
  readFile: async (id, path, options, root) => {
    const workdir = orchestrator.getSessionById(id)?.config.workdir
    return readFileForPreview(typeof root === 'string' && isAbsolute(root) ? root : workdir, path, options)
  }
})

const personalAssistant = new PersonalAssistantService(orchestrator, id => agents.find(a => a.id === id),
  () => mainWindow?.webContents.send(ASSISTANT_IPC.changed), error => recordRuntime('personal-assistant', 'assistant_service_error', error),
  workdir => projects.ensureProjectForDirectory(workdir), selection => personalAssistantDefaultConfig(selection),
  selection => personalAssistantAppStartConfig(selection), (config, input) => createPersonalAssistantAppSession(config, input))
requirements.configureContext({
  events: id => orchestrator.getEvents(id),
  requirementId: id => orchestrator.getSessionById(id)?.config.requirementId,
  workdir: id => orchestrator.getSessionById(id)?.config.workdir,
  isTeam: id => !!orchestrator.getSessionById(id)?.teamBinding,
  isDelegated: id => !!orchestrator.getSessionById(id)?.handoffId
})
let requirementRecoveryPending = true
const readRequirementContext = (sessionId: string, request: import('../shared/requirementTypes').RequirementContextRequest) => {
  const caller = orchestrator.getSessionById(sessionId)
  if (!caller?.config.requirementId || !isRequirementsEnabled()) return Promise.reject(new Error('本会话未绑定可用需求'))
  return requirements.context(caller.config.requirementId, caller.id, request, {
    readOnly: caller.readOnly || ['plan', 'read-only'].includes(caller.config.permissionMode || ''),
    projectId: caller.config.projectId
  }).then(value => {
    if (value.sync) {
      value.sync.recovering = requirementRecoveryPending
      if (requirementRecoveryPending) value.sync.status = 'pending'
    }
    if (request.action === 'sync_task' && value.saved) requirementDistiller.schedule(caller.config.requirementId!, caller.id)
    if (request.action === 'commit' && !value.unchanged && !value.duplicate) requirementDistiller.schedule(caller.config.requirementId!, caller.id, false, 'reading')
    return value
  })
}
configureRequirementRuntime(id => orchestrator.getSessionById(id), readRequirementContext)
const requirementDistiller = new RequirementDistiller(requirements, {
  session: id => orchestrator.getSessionById(id),
  unsupported: () => {
    const selected = appSettings.get().requirementCuration
    if (!selected?.enabled) return '请在设置 · superAgent配置中启用需求后台整理'
    const resolved = resolveTaskTitleConfig(selected, agents)
    return !resolved.enabled ? resolved.reason.replace(/标题/g, '整理') : undefined
  },
  extract: async (session, prompt, signal, images) => {
    const selected = appSettings.get().requirementCuration, resolved = resolveTaskTitleConfig(selected, agents)
    if (!selected?.enabled || !resolved.enabled || !selected.agentId) throw new Error('后台整理配置不可用')
    const choice = resolved.config!
    await awaitAgentReady(choice.agentId)
    return runRequirementCuration(requirements, session.config.requirementId!, agents.find(agent => agent.id === choice.agentId)!, choice, prompt, signal, images, {
      normalizeCodex: config => { const normalized = normalizeModelSourceConfig(config); assertModelSourceReady(normalized); return normalized }
    })
  },
  report: (id, message) => orchestrator.reportRequirementSyncError(id, message)
})

function validateNativeAutomation(input: NativeAutomationInput): NativeAutomationInput {
  if (!input || !['name', 'prompt', 'schedule', 'agentId'].every(key =>
    typeof input[key as keyof NativeAutomationInput] === 'string' && String(input[key as keyof NativeAutomationInput]).trim())) {
    throw new Error('请填写任务名称、指令、执行计划、Agent、归属和权限')
  }
  const agent = agents.find(item => item.id === input.agentId)
  if (!agent || agent.lifecycle?.availability !== 'available' || agentLifecycle.isUpdating(agent.id)) {
    throw new Error('所选 Agent 当前不可用，请等待就绪或重新选择')
  }
  input = { ...input, permissionMode: input.permissionMode ?? resolveAgentPermission(agent) }
  if (!agent.capabilities.permissionModes.some(mode => mode.id === input.permissionMode)) throw new Error('所选 Agent 不支持该权限模式')
  if (input.model && (!agent.capabilities.modelSelect || !agent.models.some(model => model.id === input.model))) throw new Error('所选模型已不可用，请重新选择')
  const model = agent.models.find(model => model.id === (input.model || agent.defaultModel))
  if (input.reasoningEffort && !model?.efforts.includes(input.reasoningEffort)) throw new Error('所选模型不支持该推理强度')
  resolveSessionConfig(resolveAutomationTaskConfig(input, id => requirements.get(id), id => !!projects.get(id), isRequirementsEnabled(), projectArchived), true)
  return { ...input, name: input.name.trim(), prompt: input.prompt.trim() }
}

async function nativeAutomationError(sessionId: string): Promise<string | undefined> {
  const events = await orchestrator.getEvents(sessionId)
  return [...events].reverse().find(event => event.type === 'error')?.payload?.message
}

const nativeAutomations = new NativeAutomations({
  run: async (task, isCurrent) => {
    await awaitAgentReady(task.agentId)
    if (!isCurrent()) return null
    const input = validateNativeAutomation(task as NativeAutomationInput)
    const config = resolveSessionConfig(resolveAutomationTaskConfig(input, id => requirements.get(id), id => !!projects.get(id), isRequirementsEnabled(), projectArchived), true)
    const session = orchestrator.createSession(config, input.prompt)
    mainWindow?.webContents.send(IPC.sessionCreated, session)
    return session
  },
  getSession: id => orchestrator.getSessionById(id),
  getError: nativeAutomationError,
  changed: () => mainWindow?.webContents.send(IPC.automationsChanged),
  onError: error => recordRuntime('automations', 'native_schedule_failed', error)
})

async function createNativeAutomation(input: NativeAutomationInput): Promise<AutomationDetail> {
  await awaitAgentReady(input?.agentId)
  return nativeAutomations.create(validateNativeAutomation(input))
}

async function updateNativeAutomation(input: AutomationMcpUpdateInput): Promise<AutomationDetail> {
  await awaitSessionHydration()
  const id = typeof input?.id === 'string' ? input.id.trim() : ''
  if (!id || !id.startsWith('uniagent:')) {
    throw new Error('仅支持查询或修改 UniAgent 原生定时任务（id 须以 uniagent: 开头）')
  }
  let expectedUpdatedAt: string | undefined
  if (input.expectedUpdatedAt !== undefined) {
    if (typeof input.expectedUpdatedAt !== 'string' || !input.expectedUpdatedAt.trim()) {
      throw new Error('expectedUpdatedAt 无效')
    }
    expectedUpdatedAt = input.expectedUpdatedAt.trim()
  }
  const previous = nativeAutomations.get(id)
  if (!previous) throw new Error('未找到指定的定时任务')
  if (expectedUpdatedAt !== undefined && previous.updatedAt !== expectedUpdatedAt) {
    throw new Error('定时任务已被修改，请先重新查询最新配置后再更新')
  }
  const initialPatch = prepareAutomationMcpPatch(previous, input.patch, input.clearFields)
  if (Object.keys(initialPatch).length === 1 && initialPatch.status === 'paused') {
    if (!nativeAutomations.update(id, initialPatch, expectedUpdatedAt)) {
      throw new Error('定时任务不存在或已删除')
    }
    const paused = nativeAutomations.get(id)
    if (!paused) throw new Error('定时任务不存在或已删除')
    return paused
  }
  await awaitAgentReady(initialPatch.agentId || previous.agentId)
  const current = nativeAutomations.get(id)
  if (!current) throw new Error('定时任务不存在或已删除')
  if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) {
    throw new Error('定时任务已被修改，请先重新查询最新配置后再更新')
  }
  const effectivePatch = prepareAutomationMcpPatch(current, input.patch, input.clearFields)
  validateNativeAutomation(mergeAutomationPatch(current as NativeAutomationInput, effectivePatch))
  if (!nativeAutomations.update(id, effectivePatch, expectedUpdatedAt)) {
    throw new Error('定时任务不存在或已删除')
  }
  const updated = nativeAutomations.get(id)
  if (!updated) throw new Error('定时任务不存在或已删除')
  return updated
}

async function deleteNativeAutomation(input: AutomationMcpDeleteInput): Promise<AutomationDetail> {
  await awaitSessionHydration()
  const id = typeof input?.id === 'string' ? input.id.trim() : ''
  if (!id || !id.startsWith('uniagent:')) {
    throw new Error('仅支持查询、修改或删除 UniAgent 原生定时任务（id 须以 uniagent: 开头）')
  }
  let expectedUpdatedAt: string | undefined
  if (input.expectedUpdatedAt !== undefined) {
    if (typeof input.expectedUpdatedAt !== 'string' || !input.expectedUpdatedAt.trim()) {
      throw new Error('expectedUpdatedAt 无效')
    }
    expectedUpdatedAt = input.expectedUpdatedAt.trim()
  }
  const current = nativeAutomations.get(id)
  if (!current) throw new Error('未找到指定的定时任务')
  if (!nativeAutomations.delete(id, expectedUpdatedAt)) {
    throw new Error('定时任务不存在或已删除')
  }
  return current
}
/**
 * 需求一/二/三 — typed surface for the scope-aware review + rewind methods the
 * orchestrator gains in a parallel change. Casting once here lets this IPC shell
 * compile and register handlers regardless of merge ordering; at runtime the real
 * orchestrator methods are invoked. Keep this in sync with orchestrator's public
 * signatures (they mirror the shared-types shapes).
 */
interface RewindCapableOrchestrator {
  reviewGetChangeSet(sessionId: string, scope?: ReviewScope): Promise<ReviewChangeSet>
  getTurnArtifactSummary(sessionId: string, turnId: string): Promise<TurnArtifactSummary | null>
  previewSessionRewind(sessionId: string, beforeTurnId: string): Promise<RewindPreview>
  rewindSession(sessionId: string, beforeTurnId: string): Promise<RewindResult>
}
const rewindOrchestrator = orchestrator as unknown as RewindCapableOrchestrator
const appSettings = new AppSettingsStore()
taskTitleConfiguration = appSettings.get().taskTitleGeneration
quickRepliesEnabled = appSettings.get().quickRepliesEnabled === true
let recoverySettings = appSettings.get().sessionRecovery || defaultRecoverySettings()
let worktreeAutoSync = appSettings.get().autoSyncWorktree === true
let defaultTaskWorktree = appSettings.get().defaultTaskWorktree === true
orchestrator.configureWorktreeSync(() => worktreeAutoSync)
orchestrator.configureWorktreeDeletion(() => projects.list().flatMap(project => [project.primaryDirectory, ...project.additionalDirectories]))
void orchestrator.configureErrorRecovery(() => recoverySettings).catch(error => {
  diagnostics.record({ category: 'app_runtime', level: 'error', source: 'recovery', agentId: 'app', code: 'recovery_load_failed', message: '自动恢复记录读取失败，未启用恢复', sample: String(error) })
})
setRequirementsEnabled(appSettings.get().requirementsEnabled === true)
let sleepBlockerId: number | undefined
const legacyFeishuWorkdir = appSettings.get().feishu?.defaultWorkdir
if (legacyFeishuWorkdir) {
  appSettings.set({ feishu: { defaultProjectId: projects.ensureProjectForDirectory(legacyFeishuWorkdir).id } })
}
const agentLifecycle = new AgentLifecycleService({
  beforeZCodeRuntimeSwitch: () => orchestrator.prepareZCodeRuntimeUpdate(),
  zcodeUpdate: (revision, beforeSwitch, onProgress) => {
    if (zcodeConfiguration.isBusy() || zcodeInstallation.isBusy()) return Promise.reject(new Error('ZCode 正在安装或检测配置，请稍后更新'))
    return updateZCodeRuntime(revision, beforeSwitch, onProgress)
  }
})
const cliAgentSetup = new CliAgentSetup({ inspect: refreshDetectedAgent, openBrowser: url => shell.openExternal(url) })
cliAgentSetup.onChanged = (id, snapshot) => mainWindow?.webContents.send('agent-setup:changed', { id, snapshot })
const presets = new PresetStore()
const roles = new RoleStore()
const teams = new TeamService(orchestrator, projects, () => agents, undefined, (config, validate) => {
  const resolved = resolveSessionConfig(config, validate)
  if (validate && requirements.get(resolved.requirementId)?.status === 'archived') throw new Error('所属需求已归档')
  return resolved
})
teams.configureDefaultWorktree(() => defaultTaskWorktree)
teams.configureArchiveCheck((session, signal) => worktreeArchive.prepare(session, signal))
teams.configureTaskArchive(async (leaderId, archived, signal) => { await taskLifecycle.archive(leaderId, archived, signal) })
teams.on('changed', () => { quickReplies.settle(); worktreeArchive.wake() })
orchestrator.on('statusChange', ({ sessionId }: { sessionId: string }) => quickReplies.settle(sessionId))
async function runAppTaskCreation<P, T>(requestId: string | undefined, kind: TaskCreationRecord['kind'], payload: P, text: string,
  execute: (payload: P, context?: TaskCreationContext) => Promise<T>, existing: (record: TaskCreationRecord) => T | Promise<T>): Promise<T> {
  if (requestId === undefined) return execute(payload)
  try {
    return await taskCreations.run(requestId, kind, payload, text, {
      execute: (record, beforeDispatch) => execute(record.payload as P, { record, beforeDispatch }),
      existing: async record => existing(record)
    })
  } finally {
    const record = await taskCreations.get(requestId)
    if (record && orchestrator.getSessionById(record.sessionId)) orchestrator.setTaskRegistration(record.sessionId, taskRegistration(record))
  }
}

async function existingCreatedSession(record: TaskCreationRecord): Promise<Session> {
  await awaitSessionHydration()
  const existing = orchestrator.getSessionById(record.sessionId)
  if (existing) return existing
  // The receipt owns the identity even if the Session index write was interrupted.
  const payload = record.payload as { config: SessionConfig }
  await awaitAgentReady(payload.config.agentId)
  const config = resolveSessionConfig(await personalAssistant.prepareConfig(payload.config), true)
  return orchestrator.registerTaskSession(config, record.inputText, record.sessionId, taskRegistration(record))
}

/** Router 决定新建任务时，需求随创建一并产生；同一 requestId 只创建一次。 */
async function routerRequirementFor(request: RouterRequest, decision: RouterDecision): Promise<string | undefined> {
  if (decision.action !== 'create_requirement_and_task') return decision.requirementId
  if (!isRequirementsEnabled()) throw new Error('需求功能已停用')
  if (!projects.get(decision.projectId!)) throw new Error('所属空间不存在')
  if (projectArchived(decision.projectId!)) throw new Error('所选项目已归档，请先恢复项目或重新选择')
  return (await requirements.createForOperation(request.requestId, { name: decision.requirementName!, projectId: decision.projectId! })).id
}

/** 团队任务只有 Leader 会话对外可见，作为 Router 请求的 targetId。 */
async function existingTeamLeaderSession(record: TaskCreationRecord): Promise<Session> {
  await awaitSessionHydration()
  const project = teams.store.project(record.teamProjectId)
  const leaderId = project.memberSessions[project.team.leaderMemberId]
  const leader = leaderId ? orchestrator.getSessionById(leaderId) : undefined
  if (!leader) throw new Error('agent 团队任务尚未完成创建，请重试')
  return leader
}

const routerContext = new RouterContextService({ projects: () => projects.list(), requirements: () => isRequirementsEnabled() ? requirements.listAsync() : Promise.resolve([]),
  routing: id => requirements.readRouting(id),
  overview: (id, document, offset) => requirements.readOverview(id, document, { limit: 16000, offset }), sessions: () => orchestrator.managedSessions(),
  events: id => orchestrator.getEvents(id), seed: session => taskTitles.store.current(session).seed })
let projectMemory: ProjectMemoryService
const router: RouterController = new RouterController(createRouterStore(join(sessionStore.directory(),'router','router.sqlite'),
  app.isPackaged ? join(process.resourcesPath, 'tokenizers', 'deepseek-v4') : join(app.getAppPath(), 'resources', 'tokenizers', 'deepseek-v4')), {
  appVersion: () => app.getVersion(),
  runtimeContext: (id, tool, args) => tool === 'uniagent_query' ? queryAssistantContext(id, args) : requirementContextForCaller(id, args as import('../shared/requirementTypes').RequirementContextRequest),
  projectMemory: (sessionId, args) => projectMemory.forSession(sessionId, args as ProjectMemoryRequest),
  reviewSaved: async feedback => { await cloudMonitor.feedback(feedback) },
  agents:()=>agents,config:()=>appSettings.get().router,saveConfig:config=>{appSettings.set({router:config})},orchestrator,
  generateDescription:(config,prompt,signal)=>generateRouterContext(agents,config,prompt,signal,false,{deepseekHost:getDeepSeekHost}),
  generateRouting:(config,prompt,signal)=>generateRouterContext(agents,config,prompt,signal,true,{deepseekHost:getDeepSeekHost}),
  changed:()=>{mainWindow?.webContents.send(ROUTER_IPC.changed);taskBoardChanged();void feishuBridge.syncRouterRequests().catch(error=>recordRuntime('feishu','routing_sync_failed',error))},error:error=>recordRuntime('router','router_operation_failed',error),
  beforeDispatch:(request,session)=>feishuBridge.prepareRoutedSession(request,session),
  objects:()=>routerContext.objects(),
  routing: requirements,
  taskObject: id => routerContext.detail(id),
  newTask:async(request,decision,execution)=>{
    const requirementId=await routerRequirementFor(request,decision)
    const {projectId:_projectId,requirementId:_requirementId,...executionConfig}=execution
    const config:SessionConfig={...executionConfig,taskScope:requirementId?{kind:'requirement',requirementId}:{kind:'space',projectId:decision.projectId!}}
    const payload={config,prompt:request.prompt,attachments:request.attachments}
    return runAppTaskCreation(request.requestId,'message',payload,request.prompt,async(saved,context)=>{
      await validateTaskAttachments(saved.attachments)
      return createWorkspaceSession(saved.config,decision.title||saved.prompt,async(runtime,id)=>{
        if(!id||!context)throw new Error('router_creation_identity_required')
        await awaitAgentReady(runtime.agentId)
        orchestrator.assertAgentCanRun(runtime.agentId)
        await context.beforeDispatch()
        orchestrator.setTaskRegistration(id,taskRegistration(context.record))
        const session=orchestrator.getSessionById(id)!
        if (decision.initialRequirementContext) orchestrator.setInitialRequirementContext(id, decision.initialRequirementContext)
        await feishuBridge.prepareRoutedSession(request,session)
        await orchestrator.acceptRoutedInput(id,request.requestId,saved.prompt,saved.attachments,routerTargetVersion(session),request.feishu?'feishu':'app')
        return session
      },{kind:'message',prompt:saved.prompt,attachments:saved.attachments},context)
    },existingCreatedSession)
  },
  // agent 团队是新建任务时的一种特殊执行方：复用链路完全不变，只有需要创建
  // 新任务时才按团队创建，并把 Leader 会话作为本次分配的目标任务。
  newTeamTask:async(request,decision,teamId)=>{
    const requirementId=await routerRequirementFor(request,decision)
    const scope=resolveTaskCreationScope({agentId:'',workdir:'',projectId:decision.projectId||'',
      taskScope:requirementId?{kind:'requirement',requirementId}:{kind:'space',projectId:decision.projectId!}},
      id=>requirements.get(id),id=>!!projects.get(id),projectArchived)
    const payload:TeamCreateProjectInput={teamId,spaceId:scope.projectId!,...(scope.requirementId?{requirementId:scope.requirementId}:{}),
      prompt:request.prompt,attachments:request.attachments,...(request.team?.workspaceSelection?{workspaceSelection:request.team.workspaceSelection}:{})}
    return runAppTaskCreation(request.requestId,'team',payload,request.prompt,async(saved,context)=>{
      await validateTaskAttachments(saved.attachments)
      const project=await createTeamProject(saved,undefined,undefined,true,context)
      const leaderId=project.memberSessions[project.team.leaderMemberId]
      await awaitSessionHydration()
      const leader=leaderId?orchestrator.getSessionById(leaderId):undefined
      if(!leader)throw new Error('team_leader_session_missing')
      return leader
    },existingTeamLeaderSession)
  },
  team:teamId=>{
    const catalog=teams.catalog(),found=catalog.teams.find(row=>row.id===teamId)
    if(!found)return undefined
    const reason=found.status!=='active'?(found.status==='archived'?'agent 团队已归档':'agent 团队未启用'):catalog.unavailableReasons?.[teamId]
    return {id:found.id,name:found.name,available:!reason,...(reason?{reason}:{})}
  },
  recoverTask:async request=>{
    const record=await taskCreations.get(request.requestId)
    if(!record||record.state==='registered')return undefined
    if(record.kind==='team'){
      let leaderId:string|undefined
      try { const project=teams.store.project(record.teamProjectId);leaderId=project.memberSessions[project.team.leaderMemberId] } catch { return undefined }
      return leaderId?orchestrator.getSessionById(leaderId):undefined
    }
    return existingCreatedSession(record)
  },
  detectAgent:async id=>{(await refreshDetectedAgent(id))}
},join(sessionStore.directory(),'router'))
projectMemory = new ProjectMemoryService(router.store, { project: id => projects.get(id), session: id => orchestrator.getSessionById(id),
  events: id => orchestrator.getEvents(id), changed: () => mainWindow?.webContents.send(PROJECT_MEMORY_CHANGED) })
configureRequirementNavigation({ project: id => projects.get(id), code: (project,links) => router.store.memoryReferences(project,links) })
configureProjectMemoryRuntime(async session => {
  try { await router.prepareProjectMemory(session) }
  catch (error) { recordRuntime('project-memory','project_memory_prepare_failed',error); orchestrator.appendSystemNotice(session.id,'本轮项目记忆暂不可用，任务继续执行；需要时请重试读取。') }
})
notifyRouterRequirementChanges = () => router.sourcesChanged()
orchestrator.on('event',(event:UAEvent)=>{routerContext.observe(event);void router.event(event).catch(error=>recordRuntime('router','router_event_failed',error))})
orchestrator.on('sessionCreated',(session:Session)=>router.trackSession(session))
configureProjectContext(async(id,config)=>{try{return await router.projectContext(id,config)}catch(error){recordRuntime('router','project_context_failed',error);orchestrator.appendSystemNotice(id,'本轮项目资料入口暂不可用，请重试读取。');return ''}})

async function createWorkspaceSession(
  input: SessionConfig,
  title: string,
  create: (config: SessionConfig, reservedSessionId?: string) => Session | Promise<Session>,
  task?: Session['worktreeTask'],
  registration?: TaskCreationContext
): Promise<Session> {
  if (input.taskScope) {
    if (input.taskScope.kind === 'requirement' && !isRequirementsEnabled()) throw new Error('需求功能已停用')
    await ensureRequirementOwnership()
    input = resolveTaskCreationScope(input, id => requirements.get(id), id => !!projects.get(id), projectArchived)
  }
  if (input.worktree !== undefined) throw new Error('工作树绑定只能由主进程创建')
  let selection = parseWorkspaceSelection(input.workspaceSelection)
  const { workspaceSelection: _selection, ...plainConfig } = input
  const config = resolveSessionConfig(plainConfig, true)
  const priorTree = registration && orchestrator.getSessionById(registration.record.sessionId)?.config.worktree
  if (!selection && priorTree) selection = { mode: 'worktree', baseRef: priorTree.baseRef, requestId: priorTree.creationRequestId }
  const sourceProject = projects.get(config.projectId)
  if (!selection && sourceProject && !config.initializationTargetAgentId && !config.managedPurpose) {
    selection = await worktrees.defaultSelection(sourceProject, selection, defaultTaskWorktree, registration?.record.requestId)
  }
  // 建会话绑定校验：功能关闭时不接受需求绑定，避免重开开关后悄悄激活。
  if (config.requirementId && !isRequirementsEnabled()) throw new Error('需求功能已停用')
  if (projectArchived(config.projectId || '')) throw new Error('所选项目已归档，请先恢复项目或重新选择')
  await awaitAgentReady(config.agentId)
  if (selection?.mode !== 'worktree') {
    if (!registration) return create(config)
    const { record } = registration
    orchestrator.registerTaskSession(config, title, record.sessionId, taskRegistration(record))
    return create(config, record.sessionId)
  }
  if (config.initializationTargetAgentId) throw new Error('初始化任务不能创建工作树')
  if (agentLifecycle.isUpdating(config.agentId)) throw new Error('agent_update_in_progress')
  if (requirements.get(config.requirementId)?.status === 'archived') throw new Error('所选需求已归档，请重新选择')
  await awaitSessionHydration()
  const project = projects.get(config.projectId)
  if (!project) throw new Error('空间不存在')
  const key = selection.requestId!
  const scope = JSON.stringify([project.id, config.agentId, config.requirementId, selection.baseRef])
  const pending = pendingWorktreeCreations.get(key)
  if (pending) {
    if (pending.scope !== scope) throw new Error('创建请求的空间或基准已变化，请重新选择工作方式')
    return pending.promise
  }
  const promise = (async (): Promise<Session> => {
    let session = registration ? orchestrator.getSessionById(registration.record.sessionId) : orchestrator.listSessions().find(item => !item.teamBinding && item.config.worktree?.creationRequestId === key)
    if (session && (session.config.projectId !== project.id || !registration && session.config.agentId !== config.agentId || session.config.requirementId !== config.requirementId || !registration && selection.baseRef !== 'HEAD' && session.config.worktree?.baseRef !== selection.baseRef)) {
      throw new Error('工作树创建请求与草稿不一致，请重新选择工作方式')
    }
    if (session && session.status !== 'draft') return session
    if (session) orchestrator.assertUserSessionEnabled(session.id)
    if (!session) {
      const worktree = await worktrees.allocate(project, selection)
      session = orchestrator.reserveWorktreeSession({ ...config, worktree }, title, registration ? undefined : task, registration?.record.sessionId, registration && taskRegistration(registration.record))
    }
    if (task && !registration) {
      if (!session.worktreeTask) orchestrator.updateWorktreeTask(session.id, task)
      void runWorktreeTask(session.id)
      return structuredClone(session)
    }
    try {
      if (session.config.worktree!.state !== 'ready') {
        const creating = { ...session.config.worktree!, state: 'creating' as const }
        delete creating.lastError
        orchestrator.updateWorktreeCreation(session.id, creating)
        orchestrator.updateWorktreeCreation(session.id, await worktrees.create(creating))
      }
      orchestrator.updateWorktreeCreation(session.id, session.config.worktree!, config)
      const runtimeConfig = resolveSessionConfig(session.config, true)
      return await create(runtimeConfig, session.id)
    } catch (error) {
      if (session.status === 'draft' && session.config.worktree?.state !== 'ready') {
        try { orchestrator.updateWorktreeCreation(session.id, { ...session.config.worktree!, state: 'failed', lastError: error instanceof Error ? error.message : String(error) }) }
        catch { /* Retain the durable creating record for the next retry. */ }
      }
      throw error
    }
  })()
  pendingWorktreeCreations.set(key, { scope, promise })
  try { return await promise }
  finally { pendingWorktreeCreations.delete(key) }
}

async function prepareWorktreeDraft(sessionId: string): Promise<void> {
  const session = orchestrator.getSessionById(sessionId)
  const tree = session?.config.worktree
  if (session?.worktreeTask && worktreeTasks.has(sessionId)) throw new Error('正在创建工作树，请稍后再发送')
  if (session?.worktreeTask && tree?.state !== 'ready') throw new Error('请先在对话中重试创建工作树')
  if (!session || session.status !== 'draft' || !tree || tree.state === 'ready') return
  const { worktree: _tree, ...config } = session.config
  await createWorkspaceSession({ ...config, workspaceSelection: { mode: 'worktree', baseRef: tree.baseRef, requestId: tree.creationRequestId } }, session.title,
    (_runtime, reservedId) => {
      const reserved = reservedId && orchestrator.getSessionById(reservedId)
      if (!reserved || reserved.id !== sessionId) throw new Error('工作树草稿已变化')
      return reserved
    })
}

function runWorktreeTask(sessionId: string): Promise<void> {
  const pending = worktreeTasks.get(sessionId)
  if (pending) return pending
  const operation = (async () => {
    const session = orchestrator.getSessionById(sessionId)
    if (!session?.worktreeTask || !session.config.worktree || session.status !== 'draft') throw new Error('待创建任务已变化，请刷新会话')
    const task = structuredClone(session.worktreeTask)
    try {
      orchestrator.updateWorktreeTask(sessionId, task)
      await awaitAgentReady(session.config.agentId)
      if (orchestrator.getSessionById(sessionId) !== session || session.status !== 'draft') return
      orchestrator.assertUserSessionEnabled(sessionId)
      if (session.config.worktree.state !== 'ready') {
        const tree = { ...session.config.worktree, state: 'creating' as const }
        delete tree.lastError
        orchestrator.updateWorktreeCreation(sessionId, tree)
        const ready = await worktrees.create(tree)
        if (orchestrator.getSessionById(sessionId) !== session) return
        orchestrator.updateWorktreeCreation(sessionId, ready)
      }
      if (session.archived) throw new Error('会话已归档，请恢复后重试')
      const config = resolveSessionConfig(session.config, true)
      if (task.kind === 'native') await orchestrator.createNativeActionSession(config, task.action, undefined, sessionId)
      else {
        const nativeContext = await resolveNativeTurnSelection(config.agentId, config.workdir, task.selection).catch(() => {
          throw new Error('请在下方重新选择技能或插件后发送，正文与附件已保留')
        })
        orchestrator.createSession(config, task.prompt, task.attachments, undefined, nativeContext, task.activatePlan ? 'plan' : undefined, undefined, sessionId)
      }
      orchestrator.updateWorktreeTask(sessionId)
    } catch (error) {
      if (orchestrator.getSessionById(sessionId) !== session) return
      const message = error instanceof Error ? error.message : String(error)
      if (session.config.worktree.state !== 'ready') orchestrator.updateWorktreeCreation(sessionId, { ...session.config.worktree, state: 'failed', lastError: message })
      // Once input has been accepted, never offer a second submission of it.
      const accepted = !!session.submittedUserMessages?.length || session.status !== 'draft'
      orchestrator.updateWorktreeTask(sessionId, accepted ? undefined : task, accepted ? undefined : message)
      if (accepted) orchestrator.appendSystemNotice(sessionId, message)
    }
  })().catch(error => {
    recordRuntime('worktree', 'worktree_task_failed', error instanceof Error ? error.message : String(error))
  }).finally(() => { worktreeTasks.delete(sessionId) })
  worktreeTasks.set(sessionId, operation)
  return operation
}

let idleAgentUpdatesReady = false
const idleAgentUpdater = new IdleAgentUpdater({
  lifecycle: agentLifecycle,
  settings: () => appSettings.get(),
  isBusy: () => isQuitting || zcodeInstallation.isBusy() || zcodeConfiguration.isBusy() || orchestrator.hasActiveAgentSessions() || comments.hasActiveWork() || teams.hasActiveWork(),
  onUpdated: (next) => {
    if (isQuitting) return
    agents = next
    publishHandoffCatalog()
    mainWindow?.webContents.send(IPC.lifecycleProgress, { agentId: '*', phase: 'completed', message: '闲时更新检查完成' })
  }
})
// 后台更新状态检查：只查版本，不安装更新；结果用于外部列表的状态展示。
const agentUpdateStatusChecker = new AgentUpdateStatusChecker({
  file: join(resolveUserDataHome(), 'agent-update-status.json'),
  lifecycle: agentLifecycle,
  onUpdated: (next) => {
    if (isQuitting) return
    agents = next
    publishHandoffCatalog()
    mainWindow?.webContents.send(IPC.lifecycleProgress, { agentId: '*', phase: 'completed', message: 'Agent 更新状态已刷新' })
  }
})
for (const event of ['statusChange', 'queueChange', 'sideStatus', 'sideState', 'detailStatus', 'sessionUpdated']) {
  orchestrator.on(event, () => { idleAgentUpdater.markActivity(); void modelSources.applyPending().catch(error => recordRuntime('model-sources', 'idle_application_failed', error, 'warn')) })
}
teams.on('changed', () => { if (teams.hasActiveWork()) idleAgentUpdater.markActivity() })
comments.on('changed', () => idleAgentUpdater.markActivity())
teams.on('changed', (semantic?: boolean) => {
  mainWindow?.webContents.send(TEAM_IPC.changed)
  if (semantic !== false) taskBoardChanged()
})
teams.on('metricsChanged', (payload: unknown) => mainWindow?.webContents.send(TEAM_IPC.metricsChanged, payload))
teams.on('boardChanged', (payload: unknown) => mainWindow?.webContents.send(TEAM_IPC.boardChanged, payload))
teams.on('errorNotice', (message: string) => recordRuntime('team', 'team_operation_failed', message))
orchestrator.on('nativeCleanupWarning', ({agentId,message}: {agentId:string;message:string}) => recordRuntime(agentId,'native_cleanup_unconfirmed',message,'warn'))

function projectRoles(): AgentRole[] {
  const current = roles.list()
  let changed = false
  const migrated = current.map((role) => {
    if (!role.projectId && !role.workdir) return role
    const validProject = role.projectId ? projects.get(role.projectId) : undefined
    if (validProject && !role.workdir) return role
    const projectId = validProject?.id || (role.workdir
      ? projects.ensureProjectForDirectory(role.workdir).id
      : DEFAULT_PROJECT_ID)
    const { workdir: _legacyWorkdir, ...rest } = role
    changed = changed || role.projectId !== projectId || !!role.workdir
    return { ...rest, projectId }
  })
  if (changed) for (const role of migrated) roles.save(role)
  return migrated
}
const e2eEnabled = app.commandLine.hasSwitch('ua-e2e') && app.commandLine.hasSwitch('remote-debugging-port')
const cloudMonitor = new CloudMonitor({ root: sessionStore.directory(),
  config: app.isPackaged && !e2eEnabled ? cloudMonitorConfig : { ...cloudMonitorConfig, publishableKey: '' },
  appVersion: app.getVersion(), distribution: INTERNAL_DISTRIBUTION ? 'internal' : 'public',
  enabledAt: Math.floor(Date.now() - process.uptime() * 1000) })
// Only the fully isolated packaged automation acceptance may mutate local fixtures.
const e2eLocalAutomationPassthrough =
  e2eEnabled && process.env.UA_E2E_AUTOMATION_PASSTHROUGH === '1'
let e2eAutomationListReadyAt = 0
const e2eHistoryCalls = new Map<string, number>()
// 需求4（飞书 Bot 远程驱动）— the main-process bridge (WSClient in / Client out)
// and its persistent session↔话题 map. It stays dormant until settings.feishu is
// enabled with credentials; index.ts wires it into the orchestrator event fan-out
// below and starts/stops it from settings changes + one-click install.
const feishuThreads = new FeishuThreadStore()
const feishuBridge: FeishuBridge = new FeishuBridge({
  orchestrator,
  router: {
    status: () => { const config = routerConfig(appSettings.get().router); return { enabled: config.enabled, ...resolveRouterConfig(config, agents) } },
    request: id => router.store.request(id),
    topic: (botAppId, chatId, rootId, parentId, threadId) => router.store.feishuTopic(botAppId, chatId, rootId, parentId, threadId),
    requests: async () => {
      const [recent, pending] = await Promise.all([router.store.requests(), router.store.pending()])
      return [...new Map([...recent, ...pending].map(request => [request.requestId, request])).values()]
    },
    submit: async input => { await startupProtocolSettled; return router.submit(input) },
    resolve: input => router.resolve(input), cancel: (id, version) => router.cancel(id, version), retry: (id, version) => router.retry(id, version),
    replaceCard: (id, expectedCardId, cardMessageId) => router.store.replaceFeishuCard(id, expectedCardId, cardMessageId)
  },
  onOpenSession: id => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow()
      mainWindow?.once('ready-to-show', () => mainWindow?.webContents.send(IPC.appNotificationOpenSession, id))
    } else {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show(); mainWindow.focus(); mainWindow.webContents.send(IPC.appNotificationOpenSession, id)
    }
  },
  teams,
  threadStore: feishuThreads,
  acceptsSession: session => acceptsFeishuAssistant(session.config) && !assistantFeishuThreads.bySession(session.id) &&
    (!!feishuThreads.bySession(session.id) || !session.config.assistantSnapshot || !appSettings.get().assistantFeishu?.enabled),
  getAssistant: async () => (await personalAssistant.store.detail()).assistant,
  assistantCommand: (id, command, requestId, selection) => personalAssistant.commands.execute(id, command, requestId, selection),
  getAgents: () => agents,
  getSettings: () => appSettings.get().feishu,
  saveNotificationTarget: target => {
    appSettings.set({ feishu: { notifyChatId: target?.chatId || '', notifyChatType: target?.kind, notifyChatName: target?.name || '' } })
  },
  getAgentPref,
  getProjects: () => projects.list(),
  getRequirements: () => requirements.list(),
  resolveProjectConfig: (config) => {
    const resolved = resolveSessionConfig(config, true)
    if (resolved.requirementId && !isRequirementsEnabled()) throw new Error('需求功能已停用')
    if (requirements.get(resolved.requirementId)?.status === 'archived') throw new Error('所选需求已归档，请先恢复需求或重新选择')
    if (projectArchived(resolved.projectId || '')) throw new Error('所选项目已归档，请先恢复项目或重新选择')
    return resolved
  },
  createTeamProject,
  onStatus: (status) => {
    mainWindow?.webContents.send(IPC.feishuInstallProgress, sessionFeishuStatus())
    if (status.phase === 'failed' && status.message) recordRuntime('feishu', 'feishu_failed', status.message)
  },
  onError: (message, context) => {
    const code = typeof context?.code === 'string' ? context.code : 'feishu_operation_failed'
    const sessionId = typeof context?.sessionId === 'string' ? context.sessionId : undefined
    recordRuntime('feishu', code, message, 'error', sessionId, 'app', context)
  },
  onLog: (sessionId, kind, data) => {
    orchestrator.logSession(sessionId || 'feishu-connection', kind, data)
  },
  // 需求4(同步) — a session started from Feishu shows up in the sidebar live, same
  // push the handoff path uses, so 飞书话题 ↔ UniAgent session stays bidirectional.
  onSessionCreated: (session) => { mainWindow?.webContents.send(IPC.sessionCreated, session) },
  onSessionUpdated: session => mainWindow?.webContents.send(IPC.sessionUpdated, { session })
})
async function personalAssistantDefaultConfig(input?: AssistantConversationSelection): Promise<SessionConfig> {
  const selection = parseAssistantConversationSelection(input)
  const { assistant } = await personalAssistant.store.detail()
  const agentId = selection?.agentId || assistant.defaultAgentId
  await awaitAgentReady(agentId)
  const agent = agents.find(a => a.id === agentId)
  return personalAssistant.prepareConfig(resolveAssistantConversationConfig(assistant, agent, getAgentPref(agentId), selection))
}

async function personalAssistantAppStartConfig(input?: AssistantAppStartSelection): Promise<SessionConfig> {
  if (!input) throw new Error('App 启动参数无效')
  const { assistant } = await personalAssistant.store.detail()
  const agentId = input.agentId || assistant.defaultAgentId
  await awaitAgentReady(agentId)
  const agent = agents.find(a => a.id === agentId)
  return personalAssistant.prepareConfig(resolveAssistantAppStartConfig(assistant, agent, getAgentPref(agentId), { ...input, agentId }))
}

async function createPersonalAssistantAppSession(config: SessionConfig, input: AssistantAppStartInput): Promise<Session> {
  await validateTaskAttachments(input.attachments)
  if (!input.nativeAction && !input.prompt.trim() && !input.attachments?.length) throw new Error('请输入任务内容或添加附件')
  if (input.nativeAction?.type === 'goal.set' && !input.nativeAction.objective.trim()) throw new Error('请输入 Goal 目标')
  if (input.nativeAction && input.attachments?.length) throw new Error('原生动作暂不支持附件')
  const effectiveConfig = applyAssistantAppStartRuntimeConfig(config, input)
  return createWorkspaceSession({ ...effectiveConfig, assistantChannel: 'app', workspaceSelection: { mode: 'local' } },
    input.nativeAction?.type === 'goal.set' ? input.nativeAction.objective : input.prompt || 'Review',
    async (runtimeConfig, reservedSessionId) => {
      if (agentLifecycle.isUpdating(runtimeConfig.agentId)) throw new Error('agent_update_in_progress')
      if (input.nativeAction) return orchestrator.createNativeActionSession(runtimeConfig, input.nativeAction, undefined, reservedSessionId)
      const nativeContext = await resolveNativeTurnSelection(runtimeConfig.agentId, runtimeConfig.workdir, input.nativeSelection)
      return orchestrator.createSession(runtimeConfig, input.prompt, input.attachments, undefined, nativeContext,
        input.activatePlan ? 'plan' : undefined, undefined, reservedSessionId)
    })
}
const assistantFeishuThreads = new FeishuThreadStore(join(resolveUserDataHome(), 'assistants', 'feishu'),
  () => mainWindow?.webContents.send(ASSISTANT_IPC.privateSessionsChanged))
const assistantFeishuBridge = new FeishuBridge({
  orchestrator,
  threadStore: assistantFeishuThreads,
  getAgents: () => agents,
  getSettings: () => appSettings.get().assistantFeishu,
  getAgentPref,
  acceptsSession: session => acceptsFeishuAssistant(session.config) && !!session.config.assistantSnapshot && !session.teamBinding && !session.handoffId && !feishuThreads.bySession(session.id),
  getAssistant: async () => (await personalAssistant.store.detail()).assistant,
  assistantCommand: (id, command, requestId, selection) => personalAssistant.commands.execute(id, command, requestId, selection),
  createAssistantDraft: async (selection, bind, assertCurrent) => {
    const config = await personalAssistantDefaultConfig(selection)
    assertCurrent()
    const session = orchestrator.createAssistantDraft(config)
    bind(session)
    return session
  },
  createAssistantSession: async (prompt, attachments, bind, assertCurrent) => {
    const config = await personalAssistantDefaultConfig()
    return createWorkspaceSession(config, prompt, runtime => {
      assertCurrent()
      const session = orchestrator.createSession(runtime, prompt, attachments, undefined, undefined, undefined, { source: 'feishu' })
      bind(session)
      mainWindow?.webContents.send(IPC.sessionCreated, session)
      return session
    })
  },
  onSessionCreated: session => mainWindow?.webContents.send(IPC.sessionCreated, session),
  onSessionUpdated: session => mainWindow?.webContents.send(IPC.sessionUpdated, { session }),
  onStatus: () => mainWindow?.webContents.send(ASSISTANT_IPC.feishuChanged),
  onError: message => recordRuntime('personal-assistant', 'assistant_feishu_error', message),
  onLog: (sessionId, kind, data) => orchestrator.logSession(sessionId || 'assistant-feishu', kind, data)
})
const assistantWeixinBridge = new WeixinBridge({
  store: new WeixinStore(join(resolveUserDataHome(), 'assistants', 'weixin.json')),
  api: new WeixinApi(), orchestrator,
  attachmentsDirectory: join(resolveUserDataHome(), 'assistants', 'weixin-attachments'),
  createSession: async (prompt, attachments, bind, assertCurrent) => {
    const config = await personalAssistantDefaultConfig()
    return createWorkspaceSession({ ...config, assistantChannel: 'weixin' }, '个人助手 · 微信', async runtime => {
      assertCurrent()
      const session = orchestrator.createAssistantDraft(runtime)
      await bind(session)
      assertCurrent()
      mainWindow?.webContents.send(IPC.sessionCreated, session)
      await orchestrator.forceSend(session.id, prompt, attachments, undefined, { source: 'weixin' }, false)
      return session
    })
  },
  command: async (id, command, requestId, selection) => {
    const session = await personalAssistant.commands.execute(id, command, requestId, selection)
    mainWindow?.webContents.send(IPC.sessionCreated, session)
    return session
  },
  onState: () => {
    mainWindow?.webContents.send(WEIXIN_IPC.changed)
    mainWindow?.webContents.send(ASSISTANT_IPC.privateSessionsChanged)
  },
  onError: message => recordRuntime('personal-assistant', 'assistant_weixin_error', message)
})
let assistantFeishuInstaller: FeishuInstaller | undefined
let assistantFeishuInstallFlight: Promise<void> | undefined
let assistantFeishuInstallProgress: FeishuInstallProgress | undefined
let assistantFeishuManualBinding = false
let sessionFeishuInstaller: FeishuInstaller | undefined
let sessionFeishuInstallFlight: Promise<void> | undefined
let sessionFeishuInstallProgress: FeishuInstallProgress | undefined
let sessionFeishuManualBinding = false
function sessionFeishuStatus(): FeishuStatus {
  const base = feishuBridge.getStatus(), progress = sessionFeishuInstallProgress
  return { ...base, ...progress, appId: progress?.appId || base.appId,
    configuring: !!sessionFeishuInstaller || sessionFeishuManualBinding }
}
function assistantFeishuState(): import('../shared/assistant').AssistantFeishuState {
  const base = assistantFeishuBridge.getStatus(), progress = assistantFeishuInstallProgress
  return { configured: !!appSettings.get().assistantFeishu?.appId, configuring: !!assistantFeishuInstaller || assistantFeishuManualBinding,
    status: progress ? { ...base,...progress, appId: progress.appId || base.appId } : base }
}
async function saveFeishuCredentials(key: 'feishu' | 'assistantFeishu', input: import('../shared/assistant').AssistantFeishuInput, signal?: AbortSignal): Promise<void> {
  if (!input || typeof input !== 'object' || Object.keys(input).some(key => !['appId','appSecret'].includes(key)) ||
    typeof input.appId !== 'string' || !/^cli_[a-zA-Z0-9]+$/.test(input.appId.trim()) || input.appId.length > 200 ||
    input.appSecret !== undefined && (typeof input.appSecret !== 'string' || input.appSecret.length > 2000)) throw new Error('请填写有效的 App ID 和 App Secret')
  const appId = input.appId.trim(), appSecret = input.appSecret?.trim()
  if (!appSecret) throw new Error('请输入机器人的 App Secret')
  const botName = await fetchFeishuBotName(appId, appSecret, signal)
  signal?.throwIfAborted()
  if (isQuitting) throw new Error('应用正在退出')
  appSettings.set({ [key]: { enabled: true, appId, appSecret, botName } })
  const saved = appSettings.get()[key]
  if (saved?.appId !== appId || saved.appSecret !== appSecret) throw new Error('机器人配置未能保存，请重试')
}
teams.on('changed', () => feishuBridge.handleTeamChanged())

const capabilitySync = new CapabilitySyncService(
  process.env.UNIAGENT_CAPABILITY_HOME || undefined,
  process.env.UNIAGENT_CAPABILITY_DATA || undefined,
  undefined,
  (['codex', 'traex', 'qoder', 'antigravity'] as const).filter(id => isDistributionAgent(id))
)
const nativeCapabilityService = new NativeCapabilityService(undefined, { discoverZCode: (workdir, sessionId) => orchestrator.discoverZCodeCapabilities(workdir, sessionId) })
const managementDocuments = new ManagementDocuments({ requirements: () => requirements.list(), sessions: () => orchestrator.managedSessions(),
  teams: () => teams.catalog().projects, capabilities: () => listManagedInventories() })
function restartActivities(excludeSessionId: string): RestartActivity[] {
  const activity: RestartActivity[] = orchestrator.managedSessions().filter(session => session.id !== excludeSessionId &&
    (orchestrator.hasActiveSessionWork(session.id) || orchestrator.pendingSessionRequests(session.id).length > 0))
    .map(session => ({ id: session.id, title: session.title, status: session.status, revision: orchestrator.restartWorkRevision(session.id) }))
  activity.push(...comments.activities())
  for (const project of teams.catalog().projects) {
    if (!project.archivedAt && ['running','waiting_members','waiting_user','stopping'].includes(project.status)) {
      activity.push({ id: project.id, title: project.name, status: project.status, revision: String(project.runId) })
    }
  }
  if (teams.hasActiveWork() && !activity.length) activity.push({ id: 'team-dispatch', title: 'agent团队调度', status: 'running', revision: 'active' })
  return activity
}
let appRestartRecovery: Promise<void> | undefined
const appRestart = new AppRestartService(join(resolveUserDataHome(), 'app-restart', 'requests.json'), {
  inspectTarget: async bundle => {
    if (!app.isPackaged || e2eEnabled) throw new Error('请在正式打包的 App 中发起重启')
    await personalAssistant.snapshot()
    return inspectRestartTarget(bundle)
  },
  caller: sessionId => {
    const session = orchestrator.getSessionById(sessionId)
    const events = orchestrator.loadedSessionEvents(sessionId)
    const completed = events.findLast(event => event.type === 'turn_completed')
    return {
      available: !!session?.config.assistantSnapshot && !session.archived && !session.readOnly && !session.teamBinding && !session.handoffId,
      busy: orchestrator.hasActiveSessionWork(sessionId) || orchestrator.pendingSessionRequests(sessionId).some(event => !String(event.payload.requestId).startsWith(MANAGE_CONFIRMATION_PREFIX)),
      lastSeq: events.at(-1)?.seq || 0,
      completed: completed ? { seq: completed.seq, success: completed.state === 'success' } : undefined
    }
  },
  activities: restartActivities,
  ask: (...args) => orchestrator.requestManagementChoice(...args),
  dismiss: (sessionId, requestId) => orchestrator.dismissManagementConfirmation(sessionId, requestId),
  replyDelivered: (sessionId, seq) => {
    const session = orchestrator.getSessionById(sessionId)
    // Only a bound enabled channel needs a delivery acknowledgement. An App-only
    // conversation has no remote reply to drain before quitting.
    if (assistantFeishuThreads.bySession(sessionId) && appSettings.get().assistantFeishu?.enabled) return assistantFeishuBridge.isTurnReplyDelivered(sessionId, seq)
    if (feishuThreads.bySession(sessionId) && appSettings.get().feishu?.enabled) return feishuBridge.isTurnReplyDelivered(sessionId, seq)
    return session?.config.assistantChannel !== 'weixin'
  },
  flush: async () => { await personalAssistant.snapshot(); await orchestrator.flushSessionLogs() },
  relaunch: (target, id) => {
    if (isQuitting) throw new Error('应用正在退出')
    relaunchApp({ execPath: target.executable, args: [RESTART_ARG + id] })
  },
  resume: async job => {
    await awaitSessionAgentReady(job.sessionId)
    await personalAssistant.snapshot()
    const deadline = Date.now() + 30000
    const bridge = assistantFeishuThreads.bySession(job.sessionId) && appSettings.get().assistantFeishu?.enabled ? assistantFeishuBridge
      : feishuThreads.bySession(job.sessionId) && appSettings.get().feishu?.enabled ? feishuBridge : undefined
    while (bridge && !bridge.getStatus().connected && Date.now() < deadline && !isQuitting) await new Promise(resolve => setTimeout(resolve, 250))
    if (isQuitting) throw new Error('恢复期间应用退出')
    const session = orchestrator.getSessionById(job.sessionId)
    if (!session?.config.assistantSnapshot || session.archived || session.readOnly || session.teamBinding || session.handoffId) throw new Error('恢复期间原助手会话已变化')
    const text = `自动重启后的继续请求（编号：${job.id}）。这是用户已通过宿主确认的重启续聊任务。当前程序版本 ${app.getVersion()}，进程 ${process.pid}，飞书连接：${bridge ? bridge.getStatus().connected ? '已连接' : '尚未连接' : '未绑定'}。\n请继续原会话任务：\n${job.prompt}\n\n这是 App 自动提交的续聊，不是新的飞书入站消息；不要伪造飞书上下文或调用 send_to_feishu。不要重复安排本次重启。`
    await orchestrator.sendMessage(job.sessionId, text, undefined, undefined, false, { source: 'app' }, false)
    if (!orchestrator.loadedSessionEvents(job.sessionId).some(event => event.type === 'user_message' && String(event.payload.text).includes(job.id))) throw new Error('未确认续聊消息已接受，请核对原会话；不会自动重发')
  },
  notice: (sessionId, text) => { if (orchestrator.getSessionById(sessionId)) orchestrator.appendSystemNotice(sessionId, text, 'app_restart') }
})
const uniagentManagement = new UniAgentManagement({
  modelSources: { read: async () => { await modelSources.start(); return modelSources.configuration() }, update: (changes, revision) => modelSources.updateConfiguration(changes, revision) },
  appRestart,
  saveRouter: (config,version) => router.saveConfig(config,version),
  recoveryErrors: async () => (await orchestrator.getRecoveryErrors()).map(error => ({value:error.key,label:error.label,agentId:error.agentId})),
  orchestrator, teams, agents: () => agents, roles: () => buildAgentRoleCatalog(projectRoles(),agents),
  saveRole: saveUniAgentRole, deleteRole: deleteUniAgentRole,
  appSettings: () => appSettings.get(), patchSettings: patchAppSettings,
  assistant: () => personalAssistant.store.detail(), saveAssistant: (input,edits,expectedConfig) => personalAssistant.save(input,edits,expectedConfig),
  documents: (operation,params) => managementDocuments.call(operation,params),
  prepareTaskUpdate: sessionId => awaitSessionAgentReady(sessionId),
  answerTask: (sessionId,requestId,answer) => respondUniAgentRequest(sessionId,requestId,answer,'mcp'),
  startTeam: input => createTeamProject(input),
  configuration: async section => {
    if (section === 'projects') return projects.list()
    if (section === 'requirements') return requirements.list()
    if (section === 'presets') return presets.list()
    if (section === 'models') return { sources: modelSources.snapshot(),  deepseek: deepseekSnapshot() }
    if (section === 'capabilities') return listManagedInventories()
    if (section === 'automations') return [...nativeAutomations.list(),...await listAutomations()]
    if (section !== 'all') throw new Error('unknown_configuration_section')
    return { app: appSettings.get(), assistant: await personalAssistant.store.detail(), projects: projects.list(), requirements: requirements.list(), presets: presets.list(),
      agents: agents.map(agent => ({ id: agent.id, name: agent.name, lifecycle: agent.lifecycle, models: agent.models.length, capabilities: agent.capabilities })),
      roles: projectRoles().map(role => ({ id: role.id, name: role.name, agentId: role.agentId, model: role.model, permissionMode: role.permissionMode })),
      teams: teams.catalog().teams.map(team => ({ id: team.id, name: team.name, status: team.status, revision: team.revision, members: team.members.length })),
      automations: [...nativeAutomations.list(),...await listAutomations()] }
  },
  createTask: async (supplied,prompt,roleId,caller) => {
    if (roleId && supplied) throw new Error('roleId 与 config 不能同时提供')
    if (supplied && Object.keys(supplied).some(key => !['agentId','model','projectId','requirementId','permissionMode','effort','workdir','workspaceSelection','fastMode','maxMode','kimiThinking','zcodeModelSelection','collaborationMode'].includes(key))) throw new Error('invalid_task_configuration')
    const config = roleId ? resolveAgentRoleInvocation({ roleId, roles: projectRoles(), agents,
      callerSessionProjectId: caller.config.projectId, callerSessionWorkdir: caller.config.workdir }).config
      : { agentId: caller.config.agentId, projectId: caller.config.projectId, permissionMode: resolveAgentPermission(agents.find(agent => agent.id === caller.config.agentId)), workdir: '', ...supplied }
    return createWorkspaceSession(config,prompt,runtime => {
      if (requirements.get(runtime.requirementId)?.status === 'archived') throw new Error('所选需求已归档')
      const session = orchestrator.createSession(runtime,prompt,undefined,undefined,undefined,undefined,{ source: 'mcp' })
      mainWindow?.webContents.send(IPC.sessionCreated,session); return session
    })
  },
  initializeAgent: async (targetId,caller) => {
    const target = agents.find(agent => agent.id === targetId)
    if (!target) throw new Error('unknown_agent')
    const executor = [agents.find(agent => agent.id === caller.config.agentId),...agents].find(agent => agent && agent.id !== targetId && agent.lifecycle?.availability === 'available' && agent.capabilities.permissionModes.some(mode => mode.id === 'full-access'))
    if (!executor) throw new Error('没有可执行初始化的 Agent，请在设置页使用现有接入流程')
    const prompt = agentInitializationPrompt(targetId,target.name)
    return createWorkspaceSession({ agentId: executor.id, permissionMode: resolveAgentPermission(executor), projectId: DEFAULT_PROJECT_ID, workdir: '', initializationTargetAgentId: targetId },prompt,runtime => {
      const jobId = appSettings.beginInitialization(targetId)
      try {
        const session = orchestrator.createSession({ ...runtime,initializationJobId: jobId },prompt)
        appSettings.attachInitialization(jobId,session.id); mainWindow?.webContents.send(IPC.sessionCreated,session)
        return session
      } catch (error) { appSettings.settleInitialization(jobId,false); throw error }
    })
  },
  detectAgents: async () => { const next = await refreshDetectedAgents('助手已重新检测 Agent'); restartConfiguredFeishuBridges(); return next },
  updateAgent: async id => { if (cliAgentSetup.busy(id) || id === 'kimi' && kimiOnboarding.busy) throw new Error('请先完成或取消该 Agent 的安装与登录'); await awaitAgentReady(id); await agentLifecycle.updateOne(id,agentId => orchestrator.hasActiveAgentSessions(agentId)); agents = agentLifecycle.snapshot(); publishHandoffCatalog(); return agents.find(agent => agent.id === id)! },
  changed: resource => mainWindow?.webContents.send(ASSISTANT_IPC.manageChanged,resource)
})
personalAssistant.configureManagement(
  async (scope,request) => { await awaitSessionHydration(); await appRestartRecovery; return uniagentManagement.call(scope,request) },
  async (scope,request) => { await awaitSessionHydration(); await appRestartRecovery; return uniagentManagement.callSettings(scope,request) }
)

let capabilityRecoveryFlight: Promise<void> | null = null
let startupSessionHydration: Promise<void> | null = null
let startupHandoffReady: Promise<void> | null = null
let startupCoreReady: Promise<AgentDef[]> | null = null
let startupProtocolSettled: Promise<AgentDef[]> | null = null
async function startFeishuBridgeWhenReady(bridge = feishuBridge): Promise<void> {
  try {
    if (startupCoreReady) await startupCoreReady
    if (!agents.some((agent) => agent.lifecycle?.availability === 'available')) {
      throw new Error('没有可接收飞书消息的 Agent')
    }
    await bridge.start()
  } catch (error) {
    bridge.setPhase('failed', error instanceof Error ? error.message : String(error))
    throw error
  }
}
function restartConfiguredFeishuBridges(): void {
  if (appSettings.get().feishu?.enabled) void startFeishuBridgeWhenReady().catch(() => {})
  if (appSettings.get().assistantFeishu?.enabled) void startFeishuBridgeWhenReady(assistantFeishuBridge).catch(() => {})
}
const CAPABILITY_SYNC_JOB_SNAPSHOT_CHANNEL = 'capabilitySync:getJobSnapshot'
const APP_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000
const APP_UPDATE_CACHE_DIR = join(resolveUserDataHome(), 'app-update-cache.git')
let appUpdateTimer: ReturnType<typeof setInterval> | null = null

function appUpdateContext(): AppUpdateContext {
  return {
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged,
    isE2E: e2eEnabled,
    cacheDir: APP_UPDATE_CACHE_DIR
  }
}

async function runAppUpdateCheck(force = false): Promise<AppUpdateState> {
  if (e2eEnabled) {
    return {
      currentVersion: app.getVersion(),
      hasUpdate: false,
      releaseUrl: RELEASE_REPOSITORY_PAGE,
      checkedAt: Date.now(),
      error: 'no_release'
    }
  }
  return checkAppUpdate(appUpdateContext(), { force, onFailure: error => {
    recordRuntime('app-update', error.code, error.code, 'warn', undefined, 'app', error.diagnostic)
  } })
}

function e2eKabooProfile(value: unknown): KabooProfileResult {
  const query = validateKabooQuery(value)
  if (!query) return { unavailable: true, reason: 'invalid-response' }
  e2eLastTokenUsageQuery = query
  e2eTokenUsageRequestCount += 1

  const periodBase = { day: 10_000, week: 20_000, month: 100_000, year: 300_000, all: 500_000 }[query.period]
  const anchor = query.start ? Number(query.start.replaceAll('-', '')) % 10_000 : 0
  const tokens = periodBase + anchor
  const trendDates: string[] = []
  if (query.period === 'all') {
    trendDates.push('2024-01-15', '2025-06-15', '2026-08-15')
  } else if (query.start && query.end) {
    const cursor = new Date(`${query.start}T00:00:00Z`)
    const end = new Date(`${query.end}T00:00:00Z`)
    while (cursor <= end) {
      trendDates.push(cursor.toISOString().slice(0, 10))
      cursor.setUTCDate(cursor.getUTCDate() + 1)
    }
  }
  const stats = {
    tokens, cost: tokens / 100_000, sessions: 8, hours: 3.5, codeLines: 640,
    inputTokens: Math.floor(tokens * 0.58), outputTokens: Math.floor(tokens * 0.25),
    cachedTokens: Math.floor(tokens * 0.13), reasoningTokens: Math.floor(tokens * 0.04)
  }
  const extraTools = Array.from({ length: 10 }, (_, index) => ({
    source: `fixture-tool-${String(index + 3).padStart(2, '0')}`,
    tokens: Math.max(1, Math.floor(tokens / (index + 4))),
    cost: 0.1,
    sessions: 1
  }))
  const extraModels = Array.from({ length: 11 }, (_, index) => ({
    model: `fixture-model-${String(index + 2).padStart(2, '0')}`,
    family: 'fixture',
    tokens: Math.max(1, Math.floor(tokens / (index + 3))),
    cost: 0.1
  }))
  const extraSkills = Array.from({ length: 11 }, (_, index) => ({
    skill: `fixture-skill-${String(index + 2).padStart(2, '0')}`,
    tokens: Math.max(1, Math.floor(tokens / (index + 5))),
    cost: 0.1,
    sessions: 1,
    invocations: index + 1
  }))
  const extraProjects = Array.from({ length: 11 }, (_, index) => ({
    project: `fixture-project-${String(index + 2).padStart(2, '0')}`,
    tokens: Math.max(1, Math.floor(tokens / (index + 3))),
    cost: 0.1,
    sessions: 1,
    models: 1
  }))
  return {
    range: query.period, reportedAt: query.now, stats,
    prevStats: { ...stats, tokens: Math.max(0, tokens - 10_000) },
    heatmap: Array.from({ length: 7 }, (_, day) =>
      Array.from({ length: 24 }, (_, hour) => periodBase + day * 24 + hour)),
    dailyTrend: trendDates.map((date, index) => ({
      date, tokens: periodBase + anchor + index + 1, cost: 0, inputTokens: 0,
      outputTokens: 0, cachedTokens: 0, cacheCreationTokens: 0, hours: 0,
      sessions: 0, messages: 0
    })),
    toolBreakdown: [
      { source: 'codex', tokens: Math.floor(tokens * 2 / 3), cost: 0.8, sessions: 5 },
      { source: 'traex', tokens: Math.ceil(tokens / 3), cost: 0.45, sessions: 3 },
      ...extraTools
    ],
    modelBreakdown: [{ model: 'gpt-5', family: 'gpt', tokens, cost: stats.cost }, ...extraModels],
    skillBreakdown: [{ skill: 'browser', tokens: Math.floor(tokens / 4), cost: 0.3, sessions: 2, invocations: 4 }, ...extraSkills],
    projectBreakdown: [{ project: 'UniAgent', tokens, cost: stats.cost, sessions: 8, models: 1 }, ...extraProjects],
    mcpBreakdown: [{ name: 'filesystem', count: 3 }]
  }
}

function configureAppUpdateChecks(runNow: boolean): void {
  if (appUpdateTimer) clearInterval(appUpdateTimer)
  appUpdateTimer = null
  if (e2eEnabled || !app.isPackaged || !appSettings.get().autoCheckUpdate) return
  const check = async (): Promise<void> => {
    const state = await runAppUpdateCheck()
    if (state.hasUpdate) mainWindow?.webContents.send(IPC.appUpdateAvailable, state)
  }
  if (runNow) void check()
  appUpdateTimer = setInterval(() => { void check() }, APP_UPDATE_INTERVAL_MS)
  appUpdateTimer.unref?.()
}

function configureIdleAgentUpdates(): void {
  if (!e2eEnabled && !isQuitting && idleAgentUpdatesReady && appSettings.get().autoUpdateAgentsWhenIdle) idleAgentUpdater.start()
  else idleAgentUpdater.stop()
}

function configurePreventSleep(enabled: boolean): void {
  if (enabled && !isQuitting) {
    if (sleepBlockerId === undefined) sleepBlockerId = powerSaveBlocker.start('prevent-app-suspension')
  } else if (sleepBlockerId !== undefined) {
    powerSaveBlocker.stop(sleepBlockerId)
    sleepBlockerId = undefined
  }
}

async function awaitSessionHydration(): Promise<void> {
  const hydration = startupSessionHydration
  if (hydration) await hydration
}

let requirementOwnershipFlight: Promise<void> | undefined
/**
 * Migration is also required when the requirements feature is switched off:
 * project archiving/startup reconciliation must not skip legacy rows merely
 * because the UI is disabled. Callers that only need feature-gated ownership
 * use the default.
 */
async function ensureRequirementOwnership(force = false): Promise<void> {
  if (!isRequirementsEnabled() && !force) return
  await awaitSessionHydration()
  if (!requirementOwnershipFlight) {
    const all = projects.list()
    requirementOwnershipFlight = requirements.migrateProjectBindings(
      orchestrator.listSessions(),
      new Set(all.map(project => project.id)),
      () => archivedProjectIds()
    ).catch(error => { requirementOwnershipFlight = undefined; throw error })
  }
  await requirementOwnershipFlight
}

/**
 * Cross-restart self-healing: a previous process may have died between the
 * projects.json and requirements.json writes, leaving active requirements under
 * an archived project. Runs per project on `projectArchiveQueue` and re-checks
 * live project state inside the requirement index lock so a concurrent restore
 * can never be overwritten by a stale startup snapshot.
 */
async function reconcileRequirementsWithArchivedProjects(): Promise<void> {
  const candidates = [...archivedProjectIds()]
  for (const projectId of candidates) {
    try {
      await projectArchiveQueue.run(projectId, async () => {
        if (!projectArchived(projectId)) return
        const archivedIds = await requirements.archiveByProjects(() => projectArchived(projectId) ? [projectId] : [])
        if (archivedIds.length) recordRuntime('requirement', 'archived_project_reconciled', new Error(`archived ${archivedIds.length} requirement(s) to match archived projects`), 'warn')
      })
    } catch (error) {
      recordRuntime('requirement', 'archived_project_reconcile_failed', error, 'warn')
    }
  }
}

function projectHasActiveSession(projectId: string): boolean {
  return orchestrator.listSessions().some((session) =>
    session.config.projectId === projectId &&
    ['running', 'queued', 'awaiting-approval', 'cancelling'].includes(session.status)
  )
}

async function awaitAgentReady(agentId: string): Promise<void> {
  await awaitSessionHydration()
  if (startupHandoffReady) await startupHandoffReady
  // Grok is probed over ACP, so it settles on the protocol barrier instead.
  const isProtocolAgent = agentId === 'antigravity' || agentId === 'qoder' || agentId === 'grok' || agentId === 'kimi' || agentId === 'deepseek' || agentId === 'mcode' || agentId === 'stepcode' || agentId === 'zcode' || agentId === 'nika'
  const readiness = isProtocolAgent ? startupProtocolSettled : startupCoreReady
  if (readiness) await readiness
  if (isProtocolAgent && !agents.some((agent) => agent.id === agentId)) {
    // A supplemental full detection can supersede the startup generation while
    // its ACP phase is still pending. Join that detection before treating the
    // provider as absent, so resumed sessions cannot race a core-only snapshot.
    await agentLifecycle.detectAll()
    agents = agentLifecycle.snapshot()
    if (!agents.some((agent) => agent.id === agentId)) throw new Error('agent_not_available')
  }
}

async function awaitSessionAgentReady(sessionId: string): Promise<void> {
  await awaitSessionHydration()
  const session = orchestrator.listSessions().find((item) => item.id === sessionId)
  if (session) await awaitAgentReady(session.config.agentId)
}

async function awaitAgentsReady(agentIds: readonly string[]): Promise<void> {
  await Promise.all([...new Set(agentIds)].map((agentId) => awaitAgentReady(agentId)))
}

async function createTeamProject(
  input: TeamCreateProjectInput,
  beforeStart?: (project: TeamProject) => void,
  initialTurn?: TeamInitialTurn,
  background = false,
  registration?: TaskCreationContext
): Promise<TeamProject> {
  const definition = teams.store.team(input.teamId)
  if (input.requirementId && !isRequirementsEnabled()) throw new Error('需求功能已停用')
  if (input.spaceId && projectArchived(input.spaceId)) throw new Error('所选项目已归档，请先恢复项目或重新选择')
  await awaitAgentsReady(definition.members.map(m => m.role.agentId))
  return teams.create(input, beforeStart, initialTurn, background, registration)
}

async function respondUniAgentRequest(sessionId: string, requestId: string, answer: unknown, source?: 'mcp'): Promise<void> {
  await awaitSessionHydration()
  if (!requestId.startsWith('plan-confirmation:') && orchestrator.getSessionById(sessionId)?.teamBinding) {
    const { p, leader } = teams.binding(sessionId)
    if (!leader) throw new Error('team_member_read_only')
    const match = /^team:(.+):(\d+)$/.exec(requestId)
    const interaction = match ? p.interactions.find(i => i.id === match[1]) : p.interactions.find(i => i.sessionId === sessionId && i.requestId === requestId && i.state === 'pending')
    if (!interaction || !teamInteractionForUser(interaction, p.team.leaderMemberId)) throw new Error('interaction_expired')
    await teams.respond(p.id,interaction.id,match ? Number(match[2]) : interaction.revision,answer,false,source)
    await orchestrator.flushSessionLogs()
    return
  }
  const result = await orchestrator.respondToRequest(sessionId,requestId,answer,source ? { source } : undefined)
  if (!result?.handled) throw new Error('请求已失效或未被 Agent 接受')
}

const CAPABILITY_SYNC_PUBLIC_ERRORS = new Set([
  'untrusted_ipc_sender',
  'invalid_capability_scan_request',
  'invalid_capability_plan_request',
  'invalid_capability_execute_request',
  'invalid_capability_inventory_sync_request',
  'invalid_capability_plugin_action',
  'invalid_job_id',
  'invalid_cancel_request',
  'invalid_transaction_id',
  'invalid_preview_request',
  'invalid_journal',
  'scan_not_found',
  'plan_not_found',
  'plan_blocked',
  'confirmation_required',
  'stale_plan',
  'target_changed_since_commit',
  'sync_in_progress',
  'preview_not_supported',
  'agents_source_empty',
  'agents_merge_conflict',
  'transaction_not_rollbackable',
  'atomic_fs_unavailable',
  'recovery_required',
  'invalid_selection',
  'plugin_target_incompatible',
  'plugin_install_failed',
  'plugin_uninstall_failed',
  'invalid_capability_inventory_manage_request',
  'capability_inventory_stale',
  'capability_inventory_read_only',
  'capability_inventory_already_exists',
  'capability_inventory_invalid_config',
  'capability_inventory_unsafe_path',
  'capability_inventory_action_unsupported',
  'capability_inventory_unavailable',
  'capability_inventory_manage_failed'
])
const CAPABILITY_SYNC_PUBLIC_JOB_STAGES = new Set([
  'validating_revisions', 'revision_changed', 'source_revision_changed', 'target_revision_changed', 'cancelled_before_write', 'cancellation_requested',
  'transaction_setup_failed', 'backing_up', 'staging', 'committing', 'static_validation',
  'native_validation_pending', 'no_target_change', 'rolling_back', 'rollback_completed',
  'recovery_required', 'unexpected_failure'
])
const CAPABILITY_SYNC_PUBLIC_JOB_ERRORS = new Set([
  'cancelled', 'stale_plan', 'backup_failed', 'stage_failed', 'stage_validation_failed',
  'commit_failed', 'verification_failed', 'startup_recovery', 'rollback_failed', 'atomic_fs_unavailable', 'internal_error'
])
const CAPABILITY_SYNC_PUBLIC_JOB_STATES = new Set([
  'idle', 'scanning', 'scanned', 'planning', 'ready', 'blocked', 'backing_up', 'staging',
  'committing', 'verifying', 'completed', 'failed_no_change', 'rolling_back', 'rolled_back',
  'rollback_failed', 'cancelled'
])

function isTrustedCapabilitySyncRenderer(
  sender: Electron.WebContents,
  frame: Electron.WebFrameMain | null
): boolean {
  const window = mainWindow
  if (!window || window.isDestroyed() || sender !== window.webContents ||
      !frame || frame !== window.webContents.mainFrame) return false
  try {
    const actual = new URL(frame.url)
    const expected = process.env.ELECTRON_RENDERER_URL
      ? new URL(process.env.ELECTRON_RENDERER_URL)
      : pathToFileURL(resolveUiPath('renderer/index.html'))
    // Dev-server routes and query/hash state may change, but their complete
    // scheme/host/port origin must match. file: has an opaque "null" origin,
    // so packaged builds additionally pin the host and exact entry pathname.
    if (actual.origin !== expected.origin || actual.protocol !== expected.protocol ||
        (expected.protocol === 'file:' &&
          (actual.host !== expected.host || actual.pathname !== expected.pathname))) return false
    return true
  } catch {
    return false
  }
}

function assertTrustedCapabilitySyncIpc(event: Electron.IpcMainInvokeEvent): void {
  if (!isTrustedCapabilitySyncRenderer(event.sender, event.senderFrame)) {
    throw new Error('untrusted_ipc_sender')
  }
}

function publicCapabilitySyncError(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  const code = message.split(':', 1)[0]
  return CAPABILITY_SYNC_PUBLIC_ERRORS.has(code) ? code : 'capability_sync_failed'
}

async function capabilitySyncIpc<T>(
  event: Electron.IpcMainInvokeEvent,
  action: () => T | Promise<T>
): Promise<T> {
  try {
    assertTrustedCapabilitySyncIpc(event)
    // The window is intentionally shown before crash recovery finishes. Keep
    // every capability mutation behind the original recovery barrier even
    // though the rest of the UI is already usable.
    if (capabilityRecoveryFlight) await capabilityRecoveryFlight
    return await action()
  } catch (error) {
    // Never serialize native filesystem errors (which can contain absolute
    // paths) or arbitrary service messages across this privilege boundary.
    throw new Error(publicCapabilitySyncError(error))
  }
}

function strictCapabilitySyncDto(
  value: unknown,
  keys: readonly string[],
  errorCode: string
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(errorCode)
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) throw new Error(errorCode)
  const dto = value as Record<string, unknown>
  const actualKeys = Object.keys(dto)
  if (actualKeys.length !== keys.length || actualKeys.some((key) => !keys.includes(key))) {
    throw new Error(errorCode)
  }
  return dto
}

function parseNativeCapabilityRequest(value: unknown): NativeCapabilityRequest & { force: boolean } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_native_capability_request')
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) throw new Error('invalid_native_capability_request')
  const dto = value as Record<string, unknown>
  if (Object.keys(dto).some((key) =>
    key !== 'agentId' && key !== 'workdir' && key !== 'sessionId' && key !== 'force'
  )) {
    throw new Error('invalid_native_capability_request')
  }
  if (typeof dto.agentId !== 'string' || !dto.agentId.trim() ||
      typeof dto.workdir !== 'string' || !dto.workdir.trim() ||
      (dto.sessionId !== undefined && (typeof dto.sessionId !== 'string' || !dto.sessionId.trim())) ||
      (dto.force !== undefined && typeof dto.force !== 'boolean')) {
    throw new Error('invalid_native_capability_request')
  }
  return {
    agentId: dto.agentId,
    workdir: dto.workdir,
    ...(typeof dto.sessionId === 'string' ? { sessionId: dto.sessionId } : {}),
    force: dto.force === true
  }
}

function parseNativeTurnSelectionRequest(value: unknown): NativeTurnSelectionRequest | undefined {
  if (value === undefined) return undefined
  const dto = strictCapabilitySyncDto(value, ['candidateIds'], 'invalid_native_turn_selection')
  if (
    !Array.isArray(dto.candidateIds) ||
    dto.candidateIds.some((candidateId) => typeof candidateId !== 'string' || !candidateId.trim())
  ) {
    throw new Error('invalid_native_turn_selection')
  }
  return { candidateIds: [...dto.candidateIds] as string[] }
}

async function resolveNativeTurnSelection(
  agentId: string,
  workdir: string,
  selection: NativeTurnSelectionRequest | undefined,
  sessionId?: string
): Promise<ResolvedNativeTurnContext | undefined> {
  if (!selection) return undefined
  const agent = agents.find((item) => item.id === agentId)
  if (!agent) throw new Error(`未找到 Agent: ${agentId}`)
  return nativeCapabilityService.resolveSelection(agent, workdir, selection, sessionId)
}

// Normalize renderer display metadata and its message reconciliation identity;
// source and execution fields remain owned by the main process.
function sanitizeTurnBubble(bubble: unknown): TurnBubbleInput | undefined {
  if (!bubble || typeof bubble !== 'object') return undefined
  const dto = bubble as { comments?: unknown; displayText?: unknown; clientTurnKey?: unknown }
  const clientTurnKey = typeof dto.clientTurnKey === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(dto.clientTurnKey) ? dto.clientTurnKey : undefined
  const comments = Array.isArray(dto.comments)
    ? dto.comments
        .filter((item): item is BubbleComment =>
          !!item && typeof item === 'object' &&
          typeof (item as BubbleComment).quote === 'string' &&
          typeof (item as BubbleComment).comment === 'string')
        .map((item) => ({ quote: String(item.quote), comment: String(item.comment) }))
    : []
  const displayText = typeof dto.displayText === 'string' && dto.displayText ? dto.displayText : undefined
  if (!comments.length && displayText === undefined && !clientTurnKey) return undefined
  return {
    ...(clientTurnKey ? { clientTurnKey } : {}),
    ...(comments.length ? { comments } : {}),
    ...(displayText === undefined ? {} : { displayText })
  }
}

function parseCapabilityJobRequest(value: unknown): { jobId: string } {
  const dto = strictCapabilitySyncDto(value, ['jobId'], 'invalid_job_id')
  if (!isUuid(dto.jobId)) throw new Error('invalid_job_id')
  return { jobId: dto.jobId }
}

function parseCapabilityCancelRequest(value: unknown): { jobId: string } {
  const dto = strictCapabilitySyncDto(value, ['jobId'], 'invalid_cancel_request')
  if (!isUuid(dto.jobId)) throw new Error('invalid_cancel_request')
  return { jobId: dto.jobId }
}

function parseCapabilityRollbackRequest(value: unknown): { transactionId: string } {
  const dto = strictCapabilitySyncDto(value, ['transactionId'], 'invalid_transaction_id')
  if (!isUuid(dto.transactionId)) throw new Error('invalid_transaction_id')
  return { transactionId: dto.transactionId }
}

function parseCapabilityPreviewDto(value: unknown): ReturnType<typeof parseCapabilityPreviewRequest> {
  const dto = strictCapabilitySyncDto(
    value, ['scanId', 'itemId', 'strategy'], 'invalid_preview_request'
  )
  return parseCapabilityPreviewRequest(dto.scanId, dto.itemId, dto.strategy)
}

function publicCapabilitySyncJob(job: CapabilitySyncJob | undefined): CapabilitySyncJob | undefined {
  const counter = (value: number): boolean => Number.isSafeInteger(value) && value >= 0
  if (!job || !isUuid(job.id) || !isUuid(job.planId) ||
      (job.operation != null && !['sync', 'remove-selected'].includes(job.operation)) ||
      (job.transactionId != null && !isUuid(job.transactionId)) ||
      !CAPABILITY_SYNC_PUBLIC_JOB_STATES.has(job.state) ||
      !Number.isSafeInteger(job.updatedAt) || job.updatedAt < 0 ||
      (job.progress != null && (!counter(job.progress.completed) || !counter(job.progress.total) ||
        job.progress.completed > job.progress.total)) ||
      (job.result != null && Object.values(job.result).some((value) => !counter(value)))) return undefined
  return {
    id: job.id,
    planId: job.planId,
    ...(job.operation ? { operation: job.operation } : {}),
    ...(job.transactionId ? { transactionId: job.transactionId } : {}),
    state: job.state,
    ...(job.stage && CAPABILITY_SYNC_PUBLIC_JOB_STAGES.has(job.stage) ? { stage: job.stage } : {}),
    ...(job.progress ? { progress: { completed: job.progress.completed, total: job.progress.total } } : {}),
    ...(job.errorCode && CAPABILITY_SYNC_PUBLIC_JOB_ERRORS.has(job.errorCode) ? { errorCode: job.errorCode } : {}),
    ...(job.result ? { result: {
      verified: job.result.verified,
      noop: job.result.noop,
      skipped: job.result.skipped,
      manualRequired: job.result.manualRequired,
      failed: job.result.failed,
      rolledBack: job.result.rolledBack,
      residualDifferences: job.result.residualDifferences
    } } : {}),
    updatedAt: job.updatedAt
  }
}

function publicCapabilityRollbackCandidate(
  job: CapabilitySyncJob | undefined
): CapabilityRollbackCandidate | undefined {
  // Project through the existing job whitelist first. Never spread a journal
  // record (or even the untrusted persisted job) directly across IPC.
  const safe = publicCapabilitySyncJob(job)
  if (!safe || safe.state !== 'completed' || !safe.transactionId) return undefined
  return { ...safe, state: 'completed', transactionId: safe.transactionId }
}

function publicCapabilityScan(result: CapabilityScanResult): CapabilityScanResult {
  return {
    id: result.id,
    source: result.source,
    target: result.target,
    sourceRevision: result.sourceRevision,
    targetRevision: result.targetRevision,
    scannedAt: result.scannedAt,
    sourceAvailable: result.sourceAvailable,
    targetAvailable: result.targetAvailable,
    executionSupported: result.executionSupported,
    ...(result.blockedReason ? { blockedReason: result.blockedReason } : {}),
    items: result.items.map((item) => ({
      id: item.id,
      kind: item.kind,
      name: item.name,
      status: item.status,
      compatible: item.compatible,
      selectable: item.selectable,
      cloneSafe: item.cloneSafe,
      defaultSelected: item.defaultSelected,
      ...(item.issueCode ? { issueCode: item.issueCode } : {})
    }))
  }
}

function publicCapabilityPlan(plan: CapabilitySyncPlan): CapabilitySyncPlan {
  return {
    id: plan.id,
    scanId: plan.scanId,
    source: plan.source,
    target: plan.target,
    sourceRevision: plan.sourceRevision,
    targetRevision: plan.targetRevision,
    mode: plan.mode,
    operations: plan.operations.map((operation) => ({
      itemId: operation.itemId,
      kind: operation.kind,
      name: operation.name,
      action: operation.action,
      destructive: operation.destructive,
      verification: operation.verification,
      ...(operation.issueCode ? { issueCode: operation.issueCode } : {})
    })),
    destructiveCount: plan.destructiveCount,
    requiresConfirmation: plan.requiresConfirmation,
    blockedReasons: [...plan.blockedReasons],
    ...(plan.agentsStrategy ? { agentsStrategy: plan.agentsStrategy } : {})
  }
}

/**
 * P5 — republish the MCP handoff catalog (agents + presets + roles) to disk so the
 * query tools always enumerate current options. Called after detection and
 * whenever a preset or role is saved/removed.
 */
function publishHandoffCatalog(): void {
  refreshTaskTitleAgentConfiguration()
  writeHandoffCatalog(agents, presets.list(), buildAgentRoleCatalog(projectRoles(), agents), projects.list(), isRequirementsEnabled() ? requirements.list() : [])
}

/**
 * Publish a committed project mutation. Every step is best-effort: the project
 * (or requirement) write already succeeded, so a throwing publisher must never
 * cascade into the IPC error path and pretend the write failed.
 */
function publishProjectMutation(): void {
  try { publishHandoffCatalog() } catch (error) { recordRuntime('projects', 'handoff_catalog_failed', error, 'warn') }
  try { router.sourcesChanged() } catch (error) { recordRuntime('router', 'sources_changed_failed', error, 'warn') }
  try { mainWindow?.webContents.send(IPC.projectsChanged) } catch { /* renderer window is gone */ }
}

function refreshTaskTitleAgentConfiguration(): void {
  taskTitleTrials.agentsChanged()
  const signature = taskTitleGeneratorSignature(taskTitleConfiguration, agents)
  if (signature === taskTitleAgentSignature) return
  taskTitleAgentSignature = signature
  taskTitles.configurationChanged()
  quickReplies.configurationChanged()
  void taskTitleRuntime.close()
}

function saveUniAgentRole(role: AgentRole) {
  const prepared = prepareAgentRoleInput(role)
  if (prepared.projectId && !projects.get(prepared.projectId)) throw new Error('role_project_unavailable')
  // A role may keep its historical archived project binding; only a NEW binding
  // to an archived project is rejected.
  if (prepared.projectId && projectArchived(prepared.projectId) &&
      projectRoles().find(entry => entry.id === prepared.id)?.projectId !== prepared.projectId) {
    throw new Error('所选项目已归档，请先恢复项目或重新选择')
  }
  const candidate = projectRoles().filter(entry => entry.id !== prepared.id).concat(prepared)
  const rejected = buildAgentRoleCatalog(candidate,agents).find(entry => entry.role.id === prepared.id)
  if (rejected && !rejected.executable) throw new Error(rejected.unavailableReason || 'role_unavailable')
  const saved = roles.save(prepared); publishHandoffCatalog(); return buildAgentRoleCatalog(saved,agents)
}
function deleteUniAgentRole(id: string) { const saved = roles.remove(id); publishHandoffCatalog(); return buildAgentRoleCatalog(saved,agents) }
function patchAppSettings(patch: AppSettingsPatch) {
  validateDefinedAppPatch(patch as Record<string,unknown>)
  if (patch.requirementCuration) {
    const selected = { ...appSettings.get().requirementCuration, ...patch.requirementCuration }
    if (selected.enabled) {
      const resolved = resolveTaskTitleConfig(selected as import('../shared/types').TaskTitleGenerationConfig, agents)
      if (!resolved.enabled) throw new Error(resolved.reason)
    }
  }
  const next = appSettings.set(patch)
  if ('requirementCuration' in patch && next.requirementCuration?.enabled) {
    for (const requirement of requirements.list()) void requirementDistiller.resume(requirement.id).catch(error => recordRuntime('agent', 'requirement_resume_failed', error))
  }
  if ('defaultTaskWorktree' in patch) defaultTaskWorktree = next.defaultTaskWorktree === true
  if ('autoSyncWorktree' in patch) worktreeAutoSync = next.autoSyncWorktree === true
  if ('taskTitleGeneration' in patch) { taskTitleConfiguration = next.taskTitleGeneration; invalidateTaskTitleConfiguration() }
  if ('quickRepliesEnabled' in patch) { quickRepliesEnabled = next.quickRepliesEnabled === true; quickReplies.configurationChanged() }
  if (patch.sessionRecovery) {
    recoverySettings = next.sessionRecovery || defaultRecoverySettings()
    orchestrator.recoverySettingsChanged()
  }
  if ('feishu' in patch) { if (next.feishu?.enabled) void startFeishuBridgeWhenReady().catch(() => {}); else void feishuBridge.stop() }
  if ('assistantFeishu' in patch) { if (next.assistantFeishu?.enabled) void startFeishuBridgeWhenReady(assistantFeishuBridge).catch(() => {}); else void assistantFeishuBridge.stop() }
  if ('autoCheckUpdate' in patch) configureAppUpdateChecks(false)
  if ('autoUpdateAgentsWhenIdle' in patch) configureIdleAgentUpdates()
  if ('preventSleep' in patch) configurePreventSleep(next.preventSleep ?? false)
  if ('requirementsEnabled' in patch) { setRequirementsEnabled(next.requirementsEnabled === true); publishHandoffCatalog() }
  if ('theme' in patch) {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send(ASSISTANT_IPC.manageChanged, 'settings')
  }
  return next
}
async function listManagedInventories() {
  return listAgentToolInventories(agentToolInventoryOptions())
}

function agentToolInventoryOptions(): AgentToolInventoryOptions {
  const fixtureHome = process.env.UNIAGENT_CAPABILITY_HOME
  const home = fixtureHome || homedir()
  return { home, agents: agents.filter(agent => agent.builtin),
    deepseekHome: fixtureHome ? join(home, '.uniagent-public/deepseek/home') : join(resolveUserDataHome(), 'deepseek/home'),
    ...(fixtureHome ? { env: { HOME: home, KIMI_CODE_HOME: join(home, '.kimi-code'), GROK_HOME: join(home, '.grok'),
      MINIMAX_DATA_DIR: join(home, '.minimax') } } : {}),
    kimiPluginRemove: async id => {
      const agent = agents.find(agent => agent.adapter === 'kimi')
      if (!agent) throw new Error('capability_inventory_unavailable')
      const lease = await acquireKimiWebService({ bin: agent.bin, cwd: home,
        ...(fixtureHome ? { env: { HOME: home, KIMI_CODE_HOME: join(home, '.kimi-code') } } : {}) })
      try { await lease.transport.request('POST', `/api/v1/plugins/${encodeURIComponent(id)}:remove`) }
      finally { await lease.release() }
    },
    zcodePlugins: () => orchestrator.listZCodeToolPlugins(home),
    zcodePluginRemove: id => orchestrator.uninstallZCodeToolPlugin(home, id),
    nativeSkills: {
      
      zcode: async () => {
        const snapshot = await orchestrator.discoverZCodeCapabilities(home)
        return { skills: snapshot.candidates.filter(candidate => candidate.kind === 'skill')
          .map(candidate => ({ name: candidate.name, path: candidate.path })), errors: snapshot.errors,
          mcps: snapshot.candidates.filter(candidate => candidate.kind === 'mcp').map(candidate => candidate.name),
          commands: snapshot.candidates.filter(candidate => candidate.kind === 'command').map(candidate => candidate.name) }
      }
    } }
}

function grokInventoryOptions() {
  const home = process.env.UNIAGENT_CAPABILITY_HOME
  return {cwd:home || homedir(),runner:readonlyGrokInventoryRunner,...(home ? {env:{HOME:home,GROK_HOME:join(home,'.grok')}} : {})}
}

async function refreshDetectedAgents(message = 'Codex 模型配置已更新'): Promise<AgentDef[]> {
  agents = await agentLifecycle.detectAll(true)
  await awaitSessionHydration()
  orchestrator.reconcileAgentConfigs()
  void reconcilePricing(agents.flatMap(agent => agent.models.map(model => ({ id: model.id, label: model.label }))))
  publishHandoffCatalog()
  mainWindow?.webContents.send(IPC.lifecycleProgress, { agentId: 'codex', phase: 'completed', message })
  return agents
}

async function refreshDetectedAgent(agentId: string): Promise<AgentDef> {
  const detected = await agentLifecycle.detectOne(agentId)
  agents = agentLifecycle.snapshot().filter(agent => agent.lifecycle?.detectionStatus !== 'detecting' || agent.lifecycle.availability === 'available')
  await awaitSessionHydration()
  orchestrator.reconcileAgentConfigs()
  publishHandoffCatalog()
  if (detected.lifecycle?.availability === 'available') orchestrator.resumePendingQueues(new Set([agentId]))
  restartConfiguredFeishuBridges()
  return detected
}

/**
 * P2-19: a successful credential change must invalidate everything derived from
 * the previous one. Idle Step Code children were spawned with the old credential,
 * and the cached quota still describes the previous access mode (Step Plan vs
 * Step Platform API share one cache key), so neither may survive the switch.
 */
function refreshStepCodeCredentialState(): void {
  void orchestrator.disposeIdleStepCodeRunners().catch(() => {})
  const agent = quotaEligibleAgents().find(item => item.adapter === 'stepcode')
  // AgentQuotaService has no dedicated cache-invalidation method; its callers
  // refresh through a forced `get`, which replaces or clears the cached entry
  // and pushes the result to the renderer.
  if (agent) void agentQuota.get(agent, true).catch(() => {})
}




const HTML_PREVIEW_CSP = "default-src 'none'; script-src 'unsafe-inline' https: http: file: data: blob:; style-src 'unsafe-inline' https: http: file:; img-src https: http: file: data: blob:; font-src https: http: file: data:; media-src https: http: file: data: blob:; connect-src https: http:; frame-src https: http: data: blob:; object-src 'none'"
const htmlPreviewCspSessions = new WeakSet<Electron.Session>()

function installHtmlPreviewCsp(session: Electron.Session, previewUrl: string): void {
  if (htmlPreviewCspSessions.has(session)) return
  htmlPreviewCspSessions.add(session)
  session.webRequest.onHeadersReceived((details, callback) => {
    if (details.url !== previewUrl) {
      callback({ responseHeaders: details.responseHeaders })
      return
    }
    const responseHeaders = { ...details.responseHeaders }
    for (const name of Object.keys(responseHeaders)) {
      if (name.toLowerCase() === 'content-security-policy') delete responseHeaders[name]
    }
    responseHeaders['Content-Security-Policy'] = [HTML_PREVIEW_CSP]
    callback({ responseHeaders })
  })
}

function createWindow(onLoaded?: () => void): void {
  const previewUrl = resolveHtmlPreviewUrl()
  const window = takeStartupWindow() || createAppWindow()
  mainWindow = window
  window.on('focus', () => sessionBadge.readVisibleSession())
  window.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => sessionBadge.handleNavigation(isMainFrame, isInPlace))
  let windowClosing = false
  window.on('close', () => { windowClosing = true })
  installHtmlPreviewCsp(window.webContents.session, previewUrl)
  window.once('ready-to-show', () => {
    if (!window.isDestroyed()) window.show()
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    window.loadFile(resolveUiPath('renderer/index.html'))
  }
  if (onLoaded) window.webContents.once('did-finish-load', onLoaded)

  // All links leave the app: deny child windows and in-place navigation, and
  // hand only trusted web protocols to the user's default system browser. Only
  // the renderer's own entry page may reload itself (stale chunk recovery).
  installExternalNavigation(window.webContents, (url) => shell.openExternal(url), {
    allowedReloadUrls: process.env.ELECTRON_RENDERER_URL
      ? [new URL(process.env.ELECTRON_RENDERER_URL).href, new URL('index.html', process.env.ELECTRON_RENDERER_URL).href]
      : [pathToFileURL(resolveUiPath('renderer/index.html')).href]
  })

  window.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[did-fail-load]', code, desc, url)
    recordRuntime('renderer', 'page_load_failed', desc, 'error')
  })
  window.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    console.log(`[renderer:${level}] ${message} (${sourceId}:${line})`)
    if (level >= 2) {
      recordRuntime(
        'renderer-console',
        level >= 3 ? 'console_error' : 'console_warning',
        message,
        level >= 3 ? 'error' : 'warn',
        undefined,
        'app',
        { line, sourceId }
      )
    }
  })
  window.webContents.on('render-process-gone', (_e, details) => {
    sessionBadge.setVisibleSession(null)
    orchestrator.setVisibleSession(null)
    console.error('[render-process-gone]', details)
    if (details.reason === 'clean-exit' || isQuitting || windowClosing) return
    performanceMonitor?.record('renderer_gone', { reason: details.reason, exitCode: details.exitCode })
    recordRuntime(
      'renderer',
      'render_process_gone',
      details.reason,
      'error',
      undefined,
      'app',
      { reason: details.reason, exitCode: details.exitCode }
    )
    // macOS jetsam can kill the renderer under memory pressure. The main
    // process (and the orchestrator's live sessions) survive, so reload the
    // window to recover the UI instead of leaving a dead page. Session state
    // is persisted and re-hydrated on load.
    if (mainWindow && !mainWindow.isDestroyed()) {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.reload()
      }, 300)
    }
  })
  window.on('unresponsive', () => performanceMonitor?.record('renderer_unresponsive', {}))
  window.on('responsive', () => performanceMonitor?.record('renderer_responsive', {}))

  window.on('closed', () => {
    if (mainWindow === window) {
      detailWindow.close()
      mainWindow = null
      sessionBadge.setVisibleSession(null)
      orchestrator.setVisibleSession(null)
    }
  })

  // Self-capture for headless render verification (bypasses OS screen-recording perms).
  if (process.env.UA_CAPTURE) {
    window.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          if (window.isDestroyed()) return
          const img = await window.webContents.capturePage()
          const fs = await import('node:fs')
          fs.writeFileSync(process.env.UA_CAPTURE!, img.toPNG())
          console.log('[UA_CAPTURE] wrote', process.env.UA_CAPTURE)
        } catch (e) {
          console.error('[UA_CAPTURE] failed', e)
        }
      }, 1500)
    })
  }
}

function showAppNotification(sessionId: string, body: string): void {
  const session = orchestrator.getSessionById(sessionId)
  const notification = new Notification({ title: session?.title || APP_NAME, body })
  notification.on('click', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow()
      mainWindow?.once('ready-to-show', () => mainWindow?.webContents.send(IPC.appNotificationOpenSession, sessionId))
      return
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
    mainWindow.webContents.send(IPC.appNotificationOpenSession, sessionId)
  })
  notification.show()
}

const failedNotificationSessions = new Set<string>()
const sessionAttentionStore = new SessionAttentionStore(join(resolveUserDataHome(), 'session-attention.json'))
let sessionAttentionReady: Promise<void> | undefined
let sessionAttentionLoaded = false
const sessionBadge = new SessionAttentionBadge(
  text => { if (process.platform === 'darwin') app.dock?.setBadge(text) },
  () => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused() && mainWindow.isVisible() && !mainWindow.isMinimized(),
  snapshot => {
    mainWindow?.webContents.send(IPC.sessionAttentionChanged, snapshot)
    if (sessionAttentionLoaded) void sessionAttentionStore.save(sessionBadge.serialize()).catch(error => recordRuntime('session', 'attention_save_failed', error))
  }
)

function restoreSessionAttention(): Promise<void> {
  return sessionAttentionReady ||= (async () => {
    await startupSessionHydration
    sessionBadge.restore(await sessionAttentionStore.load(), orchestrator.managedSessions(), badgeOwnerId, session => badgeSessionStatus(session))
    for (const id of sessionBadge.pendingSessionIds()) {
      sessionBadge.reconcileRequests(id, await orchestrator.getEvents(id), 'main')
      sessionBadge.reconcileRequests(id, orchestrator.getSideEvents(id), 'side')
    }
    sessionAttentionLoaded = true
    await sessionAttentionStore.save(sessionBadge.serialize())
  })()
}

// A team's member sessions never render as their own sidebar row: the Leader
// session row represents the whole team. Attention on a member must therefore be
// recorded, read and cleared through that row; otherwise a member failure inside
// an open team leaves a Dock badge with no session the user can read.
let teamRowIds = new Map<string, string>()
function refreshTeamRowIds(): void {
  // Shallow view: indexing must not clone whole team projects on every change.
  teamRowIds = teamRowSessionIds(teams.store.projectList())
  sessionBadge.remapOwners(badgeOwnerId)
  refreshTeamBadges()
}
teams.on('changed', refreshTeamRowIds)
refreshTeamRowIds()

function badgeOwner(session: Session | undefined): Session | undefined {
  if (!session) return undefined
  const leaderId = teamRowIds.get(session.id)
  if (!leaderId || leaderId === session.id) return session
  return orchestrator.getSessionById(leaderId) || session
}

function badgeOwnerId(sessionId: string): string {
  return badgeOwner(orchestrator.getSessionById(sessionId))?.id || sessionId
}

// Team lifecycle lives outside the native session snapshot: the project keeps working after
// the Leader's turn ends and can finish while no member reports a status. Only the whole
// project ending is a result the user still has to read.
function isTeamMemberSession(session: Session | undefined): boolean {
  return !!session?.teamBinding && !session.teamBinding.isLeader
}

function teamProjectOf(session: Session | undefined): TeamProject | undefined {
  const projectId = session?.teamBinding?.teamProjectId
  if (!projectId) return undefined
  const project = teams.store.projectList().find(item => item.id === projectId)
  return project && !project.archivedAt ? project : undefined
}

const ACTIVE_BADGE_STATUSES = ['running', 'queued', 'cancelling', 'waiting_members', 'awaiting-approval']

/** The activity the unread ledger should see for this row, with team work folded in. */
function badgeSessionStatus(session: Session | undefined, nativeStatus: Session['status'] = session?.status ?? 'idle'): string {
  if (!session?.teamBinding || isTeamMemberSession(session)) return nativeStatus
  const project = teamProjectOf(session)
  if (!project) return nativeStatus
  if (project.status === 'initializing') return 'queued'
  const activity = sessionActivityStatus({ ...session, status: nativeStatus }, project, orchestrator.managedSessions())
  if (activity !== 'idle') return activity
  return project.status === 'failed' ? 'error'
    : project.status === 'interrupted' ? 'interrupted'
      : project.status === 'completed' ? 'completed' : activity
}

/** Team changes must reach the ledger even when no session status changes. */
function refreshTeamBadges(): void {
  if (!sessionAttentionLoaded) return
  for (const project of teams.store.projectList()) {
    if (project.archivedAt) continue
    const leaderId = project.memberSessions?.[project.team?.leaderMemberId]
    const leader = leaderId ? orchestrator.getSessionById(leaderId) : undefined
    if (leader) sessionBadge.handleStatus(leader, badgeSessionStatus(leader), leader)
  }
}

/** Leader turns only end the user's task once the whole project has nothing left to do. */
function shouldRecordEventResult(session: Session | undefined, ev: UAEvent): boolean {
  if (isTeamMemberSession(session)) return false
  if (!session?.teamBinding?.isLeader) return true
  const ended: Session['status'] = ev.type === 'error' || ev.state === 'failed' ? 'error' : 'idle'
  return !ACTIVE_BADGE_STATUSES.includes(badgeSessionStatus(session, ended))
}

/** Bridge from orchestrator events to the unread ledger, team rules included. */
function recordAttentionEvent(ev: UAEvent, owner: Session | undefined): void {
  // TeamService returns member questions/elicitations to the Leader automatically, so asking
  // the user to answer one would point at nobody. A streamed async question is only an
  // `agent_message` on the wire, so classify it exactly like TeamService does before checking.
  const normalized = asInteractionRequest(ev)
  const returnedToLeader = isTeamMemberSession(owner) && normalized.type === 'approval_request' &&
    ['question', 'elicitation'].includes(normalized.payload?.kind) && !isMcpToolApproval(normalized.payload?.params)
  if (!returnedToLeader) sessionBadge.handleEvent(ev, badgeOwner(owner), 'main', { recordResult: shouldRecordEventResult(owner, ev) })
}

/** Bridge from native status transitions to the unread ledger. */
function recordAttentionStatus(session: Session | undefined, status: Session['status']): void {
  sessionBadge.handleStatus(session, badgeSessionStatus(session, status), badgeOwner(session), 'main', { recordResult: !isTeamMemberSession(session) })
}

// Fan-out orchestrator events to the renderer.
handoffTaskStore.on('end', (event: import('../shared/types').UAEvent) => {
  void orchestrator.recordHandoffEnd(event).catch(error => recordRuntime('handoff', 'handoff_end_event_failed', error))
})
orchestrator.on('eventsReset', (snapshot: ZCodeEventsSnapshot) => {
  mainWindow?.webContents.send(ZCODE_IPC.eventsReset, snapshot)
})
orchestrator.on('sessionCreated', (session: Session) => {
  sessionBadge.handleSession(session, badgeOwner(session), badgeSessionStatus(session), { recordResult: !isTeamMemberSession(session) })
  if (session.teamBinding) mainWindow?.webContents.send(IPC.sessionCreated, session)
  const id = session.handoffId
  if (!id || !handoffTaskStore.isActive(id)) return
  // Bind before createSession emits its first user/output/status event.
  handoffWaits.set(session.id, id)
  handoffSessions.set(id, session.id)
  writeHandoffResult(id, { status: session.status, text: '', sessionId: session.id, ...handoffTargetMetadata(session) })
})
orchestrator.on('sessionArchived', (sessionId: string) => sessionBadge.archiveSession(sessionId))
orchestrator.on('sessionDeleted', (sessionId: string) => {
  sessionBadge.removeSession(sessionId)
  handoffTaskStore.removeSession(sessionId)
  handoffWaits.delete(sessionId)
  for (const [taskId, targetId] of handoffSessions) {
    if (targetId === sessionId) handoffSessions.delete(taskId)
  }
})
const uiEvents = new UIEventBatcher(events => {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send(IPC.event, events)
}, 50, {
  // Background transcripts only need a coarse live preview; the visible one stays real-time.
  isVisible: sessionId => orchestrator.isSessionVisible(sessionId)
})
orchestrator.on('visibleSessionChanged', () => uiEvents.flush())
orchestrator.on('event', (ev) => {
  performanceMonitor?.event()
  if (ev.payload?.recoveryIntermediate || ev.payload?.automaticRecovery) { uiEvents.push(ev); return }
  const owner = orchestrator.getSessionById(ev.sessionId)
  recordAttentionEvent(ev, owner)
  if (owner && (!owner.config.modelSource || owner.config.modelSource.kind === 'native')) {
    const quotaAgent = quotaEligibleAgents().find(agent => agent.id === owner.config.agentId)
    if (quotaAgent) {
      const providerId = quotaAgent.adapter === 'zcode' ? owner.config.zcodeModelSelection?.providerId : undefined
      if (ev.type === 'turn_completed' && ev.payload?.nativeSubmission !== 'not-submitted') {
        agentQuota.notifyTurnCompleted(quotaAgent, providerId)
      } else if (
        ev.type === 'agent_message' ||
        ev.type === 'tool_call' ||
        ev.type === 'command_exec' ||
        (ev.type === 'system_notice' && ev.payload?.kind === 'usage')
      ) {
        agentQuota.notifyTurnActivity(quotaAgent, providerId)
      }
    }
  }
  const requirementId = owner?.config.requirementId
  if (requirementId && isRequirementsEnabled()) {
    const teamEvent = !!owner?.teamBinding && ev.type === 'system_notice' && ev.payload.kind === 'team_event'
    const sessionUpdatedAt = owner?.updatedAt ?? owner?.createdAt
    const sync = ev.type === 'user_message' || ev.type === 'goal_message' || teamEvent
      ? requirements.recordInput(requirementId, ev, owner?.teamBinding || ev.payload.source === 'mcp' ? 'team' : 'user', owner?.config.projectId, sessionUpdatedAt)
      : ev.type === 'file_change' || ev.type === 'diff_update'
        ? requirements.invalidateKnowledge(requirementId, owner?.config.projectId)
      : ev.type === 'turn_completed'
        ? requirements.finishTurn(requirementId, ev, sessionUpdatedAt)
        : undefined
    void sync?.then(() => {
      if (ev.type === 'turn_completed') requirementDistiller.schedule(requirementId, ev.sessionId)
    }).catch(error => {
      recordRuntime('agent', 'requirement_sync_failed', error, 'warn', ev.sessionId)
      orchestrator.reportRequirementSyncError(ev.sessionId, '需求上下文同步失败：' + (error instanceof Error ? error.message : String(error)))
    })
  }
  const taskId = handoffWaits.get(ev.sessionId)
  if (taskId) handoffTaskStore.recordEvent(taskId, ev)
  uiEvents.push(ev)
  // A clamped single-call wait returns while the task is still running, so the
  //「等待」line must also end when the caller's own turn closes; otherwise a poll
  // loop that stops would leave a stale status line behind.
  if (ev.type === 'turn_completed' && owner?.waitingForHandoff) {
    owner.waitingForHandoff = undefined
    mainWindow?.webContents.send(IPC.sessionUpdated, { session: owner, hasLiveStreamer: false })
  }
  const eventAgentId = orchestrator.getSessionById(ev.sessionId)?.config.agentId || 'app'
  if (ev.type === 'error') {
    recordRuntime(
      'agent', 'agent_run_error', ev.payload?.message || 'Agent 运行失败',
      'error', ev.sessionId, eventAgentId,
      { eventType: ev.type, state: ev.state, provider: ev.payload }
    )
  } else if (ev.type === 'system_notice' && ev.payload?.kind === 'warning') {
    recordRuntime('agent', 'agent_run_warning', ev.payload?.text || 'Agent 运行警告', 'warn', ev.sessionId, eventAgentId)
  }
  const body = appNotificationBody(ev, failedNotificationSessions)
  const mode = appSettings.get().notificationMode ?? 'unfocused'
  if (body && Notification.isSupported() && shouldShowAppNotification(mode, mainWindow?.isFocused() === true)) {
    showAppNotification(ev.sessionId, body)
  }
  // 需求4 — mirror terminal events / approvals into the bound Feishu 话题 (the
  // bridge itself no-ops unless connected + past the lock-screen门禁).
  feishuBridge.handleEvent(ev)
  assistantFeishuBridge.handleEvent(ev)
  assistantWeixinBridge.handleEvent(ev)
  if (ev.type === 'turn_completed' && ev.state === 'success') {
    appSettings.updateMetrics((metrics) => {
      if (metrics.firstSuccessfulTaskMs == null) metrics.firstSuccessfulTaskMs = Date.now() - metrics.firstLaunchAt
    })
  }
})
orchestrator.on('codexRateLimits', (snapshot: CodexRateLimits) => {
  const merged = rememberCodexRateLimits(snapshot)
  agentQuota.remember('codex', merged, agents)
  mainWindow?.webContents.send(IPC.codexRateLimitsChanged, merged)
})
orchestrator.on('traexRateLimits', (snapshot: CodexRateLimits) => {
  agentQuota.remember('traex', snapshot, agents)
})
orchestrator.on('claudeRateLimits', (snapshot: CodexRateLimits) => {
  const merged = rememberClaudeRateLimits(snapshot)
  agentQuota.remember('claude', merged, agents)
  mainWindow?.webContents.send(IPC.claudeRateLimitsChanged, merged)
})
orchestrator.on('statusChange', (s) => {
  recordAttentionStatus(orchestrator.getSessionById(s.sessionId), s.status)
  try {
    if (s.status === 'error') {
      void nativeAutomationError(s.sessionId).then(message => {
        nativeAutomations.handleStatus(s.sessionId, s.status, message)
      }).catch(error => recordRuntime('automations', 'native_result_write_failed', error))
    } else nativeAutomations.handleStatus(s.sessionId, s.status)
  } catch (error) {
    recordRuntime('automations', 'native_result_write_failed', error)
  }
  mainWindow?.webContents.send(IPC.statusChange, s)
  const terminal = ['idle', 'completed', 'error', 'cancelled', 'interrupted', 'archived'].includes(s.status)
  const stopRequests = handoffStops.get(s.sessionId)
  const stoppedByMcp = terminal && !!stopRequests?.length
  const handoffId = handoffWaits.get(s.sessionId)
  if (handoffId) {
    // 任务状态查询 — mirror the current status AND the latest agent reply so far so
    // get_uniagent_task returns a useful latestReply while the task is still
    // running (not only at terminal). Live rows are also the wait=true heartbeat.
    writeHandoffResult(handoffId, {
      status: stoppedByMcp ? 'interrupted' : s.status,
      text: handoffTaskStore.latestReply(handoffId) ?? orchestrator.latestAgentMessageText(s.sessionId),
      sessionId: s.sessionId,
      ...handoffTargetMetadata(orchestrator.getSessionById(s.sessionId)),
      ...(stoppedByMcp ? { stoppedBy: 'stop_uniagent_task' as const } : {})
    })
    if (terminal) {
      handoffWaits.delete(s.sessionId)
      handoffLabels.delete(handoffId)
      const done = orchestrator.getSessionById(s.sessionId)
      if (done?.handoffWaiting) {
        done.handoffWaiting = false
        mainWindow?.webContents.send(IPC.sessionUpdated, { session: done, hasLiveStreamer: false })
      }
      // Fix#4 — clear the caller session's「等待 <agent> 的 <task>」status line now
      // that the awaited handoff has finished.
      const callerId = handoffCallers.get(handoffId)
      if (callerId) {
        handoffCallers.delete(handoffId)
        const caller = orchestrator.getSessionById(callerId)
        if (caller?.waitingForHandoff) {
          caller.waitingForHandoff = undefined
          mainWindow?.webContents.send(IPC.sessionUpdated, { session: caller, hasLiveStreamer: false })
        }
      }
    }
  }
  if (stoppedByMcp && stopRequests) {
    const text = '已停止当前回合并清空待发队列；Session 未删除、未归档，可继续对话或重新交办。'
    for (const request of stopRequests) {
      writeHandoffResult(request.id, {
        status: 'interrupted',
        text,
        sessionId: s.sessionId,
        taskId: request.taskId,
        stoppedBy: 'stop_uniagent_task'
      })
    }
    handoffStops.delete(s.sessionId)
  }
  if (terminal) {
    const session = orchestrator.listSessions().find((item) => item.id === s.sessionId)
    const persisted = appSettings.pendingInitialization(s.sessionId)
    const job = persisted || (session?.config.initializationJobId && session.config.initializationTargetAgentId
      ? { id: session.config.initializationJobId, targetAgentId: session.config.initializationTargetAgentId } : undefined)
    if (job) void agentLifecycle.detectAll(true).then((next) => {
      agents = next
      publishHandoffCatalog()
      appSettings.settleInitialization(job.id, next.find((agent) => agent.id === job.targetAgentId)?.lifecycle?.availability === 'available')
      restartConfiguredFeishuBridges()
    })
  }
})
orchestrator.on('queueChange', (q) => {
  mainWindow?.webContents.send(IPC.queueChange, q)
})
// 需求2（侧边对话）— fan-out the ephemeral side branch's events / status.
orchestrator.on('sideEvent', (p: { sessionId: string; event: unknown }) => {
  sessionBadge.handleEvent(p.event as UAEvent, badgeOwner(orchestrator.getSessionById(p.sessionId)), 'side')
  mainWindow?.webContents.send(IPC.sideEvent, p)
  feishuBridge.handleSideEvent(p.event as UAEvent)
  assistantFeishuBridge.handleSideEvent(p.event as UAEvent)
  const event = p.event as UAEvent
  const agentId = orchestrator.getSessionById(p.sessionId)?.config.agentId || 'app'
  if (event?.type === 'error') {
    recordRuntime(
      'side-agent', 'side_run_error', event.payload?.message || '侧边对话运行失败',
      'error', p.sessionId, agentId,
      { eventType: event.type, state: event.state, provider: event.payload }
    )
  } else if (event?.type === 'system_notice' && event.payload?.kind === 'warning') {
    recordRuntime('side-agent', 'side_run_warning', event.payload?.text || '侧边对话运行警告', 'warn', p.sessionId, agentId)
  }
})
orchestrator.on('sideStatus', (p: { sessionId: string; status: string }) => {
  const session = orchestrator.getSessionById(p.sessionId)
  sessionBadge.handleStatus(session, p.status, badgeOwner(session), 'side')
  mainWindow?.webContents.send(IPC.sideStatus, p)
})
orchestrator.on('sideState', (p: { sessionId: string; state: SideChatState }) => {
  mainWindow?.webContents.send(IPC.sideState, p)
})
// 选中即评论 / 详情 — fan-out the ephemeral detail branch's events / status.
orchestrator.on('detailEvent', (p: { sessionId: string; event: unknown }) => {
  detailWindow.forward(IPC.detailEvent, p)
  mainWindow?.webContents.send(IPC.detailEvent, p)
  const event = p.event as UAEvent
  const agentId = orchestrator.getSessionById(p.sessionId)?.config.agentId || 'app'
  if (event?.type === 'error') {
    recordRuntime(
      'detail-agent', 'detail_run_error', event.payload?.message || '详情解释运行失败',
      'error', p.sessionId, agentId,
      { eventType: event.type, state: event.state, provider: event.payload }
    )
  } else if (event?.type === 'system_notice' && event.payload?.kind === 'warning') {
    recordRuntime('detail-agent', 'detail_run_warning', event.payload?.text || '详情解释运行警告', 'warn', p.sessionId, agentId)
  }
})
orchestrator.on('detailStatus', (p: { sessionId: string; status: string }) => {
  detailWindow.forward(IPC.detailStatus, p)
  mainWindow?.webContents.send(IPC.detailStatus, p)
})
orchestrator.on('sessionUpdated', (update) => {
  sessionBadge.handleSession(update.session, badgeOwner(update.session), badgeSessionStatus(update.session), { recordResult: !isTeamMemberSession(update.session) })
  void comments.syncPermissions(update.session).catch(error => recordRuntime('comments', 'permission_sync_failed', error))
  mainWindow?.webContents.send(IPC.sessionUpdated, update)
  feishuBridge.handleSessionUpdated(update.session)
  assistantFeishuBridge.handleSessionUpdated(update.session)
})
orchestrator.on('nativeCapabilitiesChanged', (change: { agentId: string; workdir: string; sessionId?: string }) => {
  nativeCapabilityService.invalidate(change.agentId, change.workdir)
  const window = mainWindow
  if (window && isTrustedCapabilitySyncRenderer(window.webContents, window.webContents.mainFrame)) {
    window.webContents.send(IPC.nativeCapabilitiesChanged, change)
  }
})
orchestrator.on('nativeMcpStatusChanged', (change: {
  agentId: string
  workdir: string
  name: string
  status: import('../shared/nativeCapabilities').McpStartupStatus
  statusMessage?: string
}) => {
  const changed = nativeCapabilityService.applyMcpStatus(
    change.agentId,
    change.workdir,
    change.name,
    change.status,
    change.statusMessage
  )
  const window = mainWindow
  if (changed && window && isTrustedCapabilitySyncRenderer(window.webContents, window.webContents.mainFrame)) {
    window.webContents.send(IPC.nativeCapabilitiesChanged, {
      agentId: change.agentId,
      workdir: change.workdir,
      mcpStatus: { name: change.name, status: change.status, statusMessage: change.statusMessage }
    })
  }
})
orchestrator.on('agentUpdate', (update: AgentContractUpdate) => {
  mainWindow?.webContents.send(IPC.agentUpdate, update)
})
// 跨 Agent 迁移诊断: push each newly recorded (or bumped) diagnostic so the
// sidebar entry can badge it live without a poll.
diagnostics.on('diagnostic', (entry) => {
  cloudMonitor.diagnostic(entry)
  mainWindow?.webContents.send(IPC.diagnostic, entry)
})
capabilitySync.on('progress', (job: CapabilitySyncJob) => {
  const safe = publicCapabilitySyncJob(job)
  if (safe && (safe.state === 'failed_no_change' || safe.state === 'rollback_failed')) {
    recordRuntime('capability-sync', safe.errorCode || safe.state, safe.stage || safe.errorCode || safe.state)
  }
  const window = mainWindow
  if (safe && window && isTrustedCapabilitySyncRenderer(window.webContents, window.webContents.mainFrame)) {
    window.webContents.send(IPC.capabilitySyncProgress, safe)
    if (safe.state === 'completed' || safe.state === 'rolled_back' || safe.state === 'rollback_failed') window.webContents.send(IPC.capabilityInventoryChanged)
  }
})
agentLifecycle.on('progress', (progress) => {
  agents = agentLifecycle.snapshot().filter(agent => agent.lifecycle?.detectionStatus !== 'detecting' || agent.lifecycle.availability === 'available')
  refreshTaskTitleAgentConfiguration()
  mainWindow?.webContents.send(IPC.lifecycleProgress, progress)
  if (progress.phase === 'failed') {
    recordRuntime('agent-lifecycle', 'agent_lifecycle_failed', progress.message, 'error', undefined, progress.agentId)
    appSettings.updateMetrics((metrics) => { metrics.updateFailures[progress.message] = (metrics.updateFailures[progress.message] || 0) + 1 })
  }
})

function registerIpc(): void {
  detailWindow.register()
  ipcMain.handle(IPC.sessionAttentionGet, async (event, legacy: LegacySessionAttention) => {
    assertTrustedCapabilitySyncIpc(event)
    if (!legacy || typeof legacy !== 'object' || !legacy.unread || typeof legacy.unread !== 'object' || Array.isArray(legacy.unread) ||
      !legacy.pending || typeof legacy.pending !== 'object' || Array.isArray(legacy.pending) ||
      Object.values(legacy.unread).some(source => source !== 'main' && source !== 'side') ||
      Object.values(legacy.pending).some(keys => !Array.isArray(keys) || keys.some(key => typeof key !== 'string'))) throw new Error('无效未读迁移数据')
    await restoreSessionAttention()
    if (sessionBadge.needsLegacyImport()) {
      const histories = new Map<string, readonly UAEvent[]>()
      for (const session of orchestrator.managedSessions()) if (legacy.unread[session.id] && !session.archived && !isToolSession(session) && !session.config.managedPurpose) {
        histories.set(session.id, await orchestrator.getEvents(session.id))
      }
      sessionBadge.importLegacy(legacy, orchestrator.managedSessions(), (id, source: ReplyUnreadKind) => source === 'side' ? orchestrator.getSideEvents(id) : histories.get(id) || [], badgeOwnerId)
      await sessionAttentionStore.flush()
    }
    return sessionBadge.snapshot()
  })
  ipcMain.handle(IPC.sessionBadgeVisible, (event, sessionId: unknown, transcriptSessionId?: unknown) => {
    assertTrustedCapabilitySyncIpc(event)
    let visible: string | null = null
    if (sessionId !== null) {
      const session = typeof sessionId === 'string' ? orchestrator.getSessionById(sessionId) : undefined
      if (!session) throw new Error('invalid_session_id')
      visible = badgeOwner(session)?.id ?? session.id
    }
    sessionBadge.setVisibleSession(visible)
    // A team member's transcript is displayed under the Leader's unread row, so the
    // transcript id decides which stream stays real-time.
    const transcript = typeof transcriptSessionId === 'string' ? orchestrator.getSessionById(transcriptSessionId) : undefined
    orchestrator.setVisibleSession?.(transcript?.id ?? (typeof sessionId === 'string' ? sessionId : null))
  })
  ipcMain.handle(IPC.startupState, async (event) => {
    assertTrustedCapabilitySyncIpc(event)
    try {
      await Promise.all([startupSessionHydration, startupCoreReady, startupProtocolSettled, capabilityRecoveryFlight])
      if (!startupTimings.uiReadyMs) {
        startupTimings.uiReadyMs = Math.round(process.uptime() * 1000)
        performanceMonitor?.record('startup-ui', startupTimings)
      }
      return { ready: true }
    } catch {
      return { ready: false, error: '初始化未完成，请重新启动 UniAgent。' }
    }
  })
  // User mutations share one guard; MCP execution calls the orchestrator directly.
  const handleUserSessionMutation = (channel: string, listener: Parameters<typeof ipcMain.handle>[1]): void => {
    ipcMain.handle(channel, async (event, sessionId: unknown, ...args: unknown[]) => {
      assertTrustedCapabilitySyncIpc(event)
      if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('invalid_session_id')
      await awaitSessionHydration()
      if(orchestrator.getSessionById(sessionId)?.config.managedPurpose==='router')throw new Error('Router 固定会话请使用专用入口操作')
      orchestrator.assertUserSessionEnabled(sessionId)
      return listener(event, sessionId, ...args)
    })
  }
  ipcMain.handle(ROUTER_IPC.snapshot,async event=>{assertTrustedCapabilitySyncIpc(event);return router.snapshot()})
  ipcMain.handle(ROUTER_IPC.draftImages,async(event,action,images)=>{assertTrustedCapabilitySyncIpc(event);return router.store.draftImages(action,images)})
  ipcMain.handle(ROUTER_REVIEW_IPC.list, async (event, query?: RouterReviewQuery) => { assertTrustedCapabilitySyncIpc(event); return router.reviewList(query) })
  ipcMain.handle(ROUTER_REVIEW_IPC.deletion, async (event, ids?: string[]) => { assertTrustedCapabilitySyncIpc(event); return router.reviewDeletion(ids) })
  ipcMain.handle(ROUTER_REVIEW_IPC.delete, async (event, items: RouterReviewDeletionItem[]) => { assertTrustedCapabilitySyncIpc(event); return router.deleteReviews(items) })
  ipcMain.handle(ROUTER_REVIEW_IPC.detail, async (event, id: string, attemptId?: string, includeTrace = false) => { assertTrustedCapabilitySyncIpc(event); const { trace, ...detail } = await router.reviewDetail(id, attemptId, includeTrace); return detail })
  ipcMain.handle(ROUTER_REVIEW_IPC.save, async (event, input: RouterFeedbackInput) => { assertTrustedCapabilitySyncIpc(event); return router.saveReview(input) })
  ipcMain.handle(ROUTER_REVIEW_IPC.targets, async event => { assertTrustedCapabilitySyncIpc(event); await awaitSessionHydration(); return router.reviewTargets() })
  ipcMain.handle(ROUTER_REVIEW_IPC.dismiss, async (event, id: string, attemptId: string) => { assertTrustedCapabilitySyncIpc(event); return router.dismissReview(id, attemptId) })
  ipcMain.handle(ROUTER_REVIEW_IPC.copy, async (event, id?: string) => { assertTrustedCapabilitySyncIpc(event); const result = await router.copyReview(id); clipboard.writeText(result.prompt); return { directory: result.directory, count: result.count } })
  ipcMain.handle(ROUTER_IPC.open,async event=>{assertTrustedCapabilitySyncIpc(event);await awaitSessionHydration();await startupProtocolSettled;return router.open()})
  ipcMain.handle(ROUTER_IPC.newSession,async(event,sessionId: string)=>{assertTrustedCapabilitySyncIpc(event);await awaitSessionHydration();await startupProtocolSettled;if(typeof sessionId!=='string')throw new Error('invalid_router_session');return router.newSession(sessionId)})
  ipcMain.handle(ROUTER_IPC.saveConfig,async(event,config:RouterConfig,version:number)=>{assertTrustedCapabilitySyncIpc(event);return router.saveConfig(config,version)})
  ipcMain.handle(ROUTER_IPC.submit,async(event,input:RouterInput)=>{
    assertTrustedCapabilitySyncIpc(event);await awaitSessionHydration();await validateTaskAttachments(input.attachments);return router.submit(input)
  })
  ipcMain.handle(ROUTER_IPC.resolve,async(event,input:RouterResolution)=>{assertTrustedCapabilitySyncIpc(event);await validateTaskAttachments(input.attachments);return router.resolve(input)})
  ipcMain.handle(ROUTER_IPC.cancel,async(event,id:string,version:number)=>{assertTrustedCapabilitySyncIpc(event);return router.cancel(id,version)})
  ipcMain.handle(PROJECT_MEMORY_IPC,async(event,projectId:string,input:ProjectMemoryRequest)=>{assertTrustedCapabilitySyncIpc(event);await awaitSessionHydration();return projectMemory.request(projectId,input)})
  ipcMain.handle(ROUTER_IPC.interrupt,async event=>{assertTrustedCapabilitySyncIpc(event);return router.interrupt()})
  const teamHandle = (channel: string, action: (...args: any[]) => unknown) => ipcMain.handle(channel, async (event, ...args) => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionHydration()
    return action(...args)
  })
  registerWorktreeArchiveIpc(ipcMain, worktreeArchive, { trusted: assertTrustedCapabilitySyncIpc, hydrate: awaitSessionHydration })
  registerSessionWorktreeStatusIpc(ipcMain, { trusted: assertTrustedCapabilitySyncIpc, hydrate: awaitSessionHydration, session: id => orchestrator.getSessionById(id), inspect: tree => worktrees.inspectStatus(tree) })
  registerTaskGenerationIpc(ipcMain, taskGenerationConversations, { trusted: assertTrustedCapabilitySyncIpc, hydrate: awaitSessionHydration, session: id => orchestrator.getSessionById(id) })
  handleUserSessionMutation(TASK_IPC.decisions, async (_event, id: string) => {
    await orchestrator.getEvents(id)
    await taskLifecycle.noteDecisions(id, orchestrator.taskDecisions(id)).catch(error => recordRuntime('task', 'decision_hint_write_failed', error))
    return orchestrator.taskDecisions(id)
  })
  const visibleBoardTeam = (session: Session): boolean => {
    try { return teams.binding(session.id).leader } catch { return false }
  }
  const boardSessions = (): Session[] => orchestrator.listSessions().filter(session => !deletingSessionIds.has(session.id))
  const boardQuestion = new TaskBoardQuestionService({
    sessions: boardSessions, decisions: id => orchestrator.taskDecisions(id),
    loadEvents: id => orchestrator.getEvents(id),
    visibleTeam: visibleBoardTeam, requests: () => router.store.pending()
  })
  ipcMain.handle(TASK_IPC.board, async (event, query: TaskBoardQuery = {}) => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionHydration()
    const requests = await router.store.requests()
    return projectTaskBoard(boardSessions(), id => orchestrator.taskDecisions(id), query, visibleBoardTeam, requests, teams.store.projectList())
  })
  ipcMain.handle(TASK_IPC.boardQuestion, async event => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionHydration()
    return boardQuestion.read()
  })
  ipcMain.handle(TASK_IPC.cancelAction, (event, requestId: unknown) => {
    assertTrustedCapabilitySyncIpc(event)
    taskActionCancellations.cancel(event.sender.id, requestId)
  })
  handleUserSessionMutation(TASK_IPC.state, async (event, id: string, requestId?: unknown) => {
    const scope = taskActionCancellations.begin(event.sender, requestId)
    try {
      throwIfArchiveAborted(scope.signal)
      await awaitWithAbort(orchestrator.getEvents(id), scope.signal)
      throwIfArchiveAborted(scope.signal)
      const session = orchestrator.getSessionById(id)
      if (session) {
        const failed = !!session.taskState?.error
        await awaitWithAbort(taskLifecycle.store.retry(session), scope.signal)
        throwIfArchiveAborted(scope.signal)
        if (failed) { await awaitWithAbort(taskLifecycle.inputAccepted(id), scope.signal); taskLifecycle.store.publish(session); orchestrator.publishTaskState(session) }
      }
      throwIfArchiveAborted(scope.signal)
      return taskLifecycle.snapshot(id)
    } finally { scope.end() }
  })
  handleUserSessionMutation(TASK_IPC.decide, async (event, id: string, input: TaskDecisionInput, requestId?: unknown) => {
    const scope = taskActionCancellations.begin(event.sender, requestId)
    try {
      throwIfArchiveAborted(scope.signal)
      await awaitWithAbort(orchestrator.getEvents(id), scope.signal)
      throwIfArchiveAborted(scope.signal)
      await awaitWithAbort(taskLifecycle.noteDecisions(id, orchestrator.taskDecisions(id)), scope.signal)
      throwIfArchiveAborted(scope.signal)
      return await taskLifecycle.decide(id, input, scope.signal)
    } finally { scope.end() }
  })
  const taskDecisionResolver = new TaskDecisionResolver()
  handleUserSessionMutation(TASK_IPC.resolve, async (_event, id: string, input: TaskDecisionAnswer) => {
    const session = orchestrator.getSessionById(id)
    if (!session || session.readOnly || session.archived) throw new Error('当前任务不可处理决策')
    return taskDecisionResolver.resolve(id, input, () => orchestrator.taskDecisions(id), (requestId, answer) => respondUniAgentRequest(id, requestId, answer))
  })
  teamHandle(TEAM_IPC.catalog, () => teams.catalog())
  teamHandle(TEAM_IPC.save, (input: TeamDefinitionInput) => teams.saveTeam(input))
  teamHandle(TEAM_IPC.delete, (id: string, revision: number) => teams.deleteTeam(id, revision))
  const teamRoleReceipts = new Map<string, { input: string; role: AgentRole }>()
  teamHandle(TEAM_IPC.createRole, (role: AgentRole, saveGlobal: boolean, requestId: string) => {
    if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId) || typeof saveGlobal !== 'boolean') throw new Error('invalid_role_request')
    const input = JSON.stringify([role, saveGlobal])
    const prior = teamRoleReceipts.get(requestId)
    if (prior) { if (prior.input !== input) throw new Error('request_id_conflict'); return prior.role }
    const prepared = teamMemberRole(prepareAgentRoleInput({ ...role, id: '' }))
    const entry = buildAgentRoleCatalog([prepared], agents, true)[0]
    if (!entry?.executable) throw new Error(entry?.unavailableReason || 'role_unavailable')
    if (saveGlobal) { roles.save(entry.role); publishHandoffCatalog() }
    teamRoleReceipts.set(requestId, { input, role: entry.role })
    if (teamRoleReceipts.size > 1000) teamRoleReceipts.delete(teamRoleReceipts.keys().next().value!)
    return entry.role
  })
  teamHandle(TEAM_IPC.createProject, async (input: TeamCreateProjectInput) => {
    return runAppTaskCreation(input.taskRequestId, 'team', input, input.prompt, async (payload, registration) => {
      const { taskRequestId: _requestId, ...plainInput } = payload
      input = plainInput
      await validateTaskAttachments(input.attachments)
      if (input.taskScope) {
        if (input.taskScope.kind === 'requirement' && !isRequirementsEnabled()) throw new Error('需求功能已停用')
        await ensureRequirementOwnership()
        const config = resolveTaskCreationScope({ agentId: '', workdir: '', projectId: input.spaceId, taskScope: input.taskScope }, id => requirements.get(id), id => !!projects.get(id), projectArchived)
        const { taskScope: _scope, ...plain } = input
        input = { ...plain, spaceId: config.projectId!, requirementId: config.requirementId }
      }
      return createTeamProject(input, undefined, undefined, true, registration)
    }, record => teams.store.project(record.teamProjectId))
  })
  teamHandle(TEAM_IPC.send, (id: string, prompt: string, attachments?: Attachment[]) => teams.send(id, prompt, attachments))
  teamHandle(TEAM_IPC.stop, (id: string) => teams.stop(id))
  teamHandle(TEAM_IPC.resume, (id: string) => {
    const project = teams.catalog().projects.find(item => item.id === id)
    const leader = project && orchestrator.getSessionById(project.memberSessions[project.team.leaderMemberId])
    if (leader?.worktreeTask) return teams.prepareWorktreeProject(id)
    if (project?.worktree && !Object.values(project.memberSessions).some(sid => orchestrator.getSessionById(sid))) {
      return teams.create({ teamId: project.teamId, spaceId: project.spaceId, requirementId: project.requirementId, prompt: project.goal,
        workspaceSelection: { mode: 'worktree', baseRef: project.worktree.baseRef, requestId: project.worktree.creationRequestId } })
    }
    return teams.resume(id)
  })
  teamHandle(TEAM_IPC.archive, (id: string) => teams.archive(id))
  teamHandle(TEAM_IPC.rename, async (id: string, name: string) => {
    const project = teams.store.project(id)
    const leaderId = project.memberSessions[project.team.leaderMemberId]
    const next = name.trim().slice(0, 80)
    if (!next) throw new Error('invalid_project_name')
    teams.rename(id, next)
    await taskTitles.rename(leaderId, next)
    return orchestrator.getSessionById(leaderId)
  })
  teamHandle(TEAM_IPC.session, (id: string, memberId: string) => teams.memberSession(id, memberId))
  teamHandle(TEAM_IPC.respond, (id: string, interactionId: string, revision: number, answer: unknown) => teams.respond(id, interactionId, revision, answer))
  teamHandle(TEAM_IPC.artifact, (id: string, artifactId: string) => teams.artifact(id, artifactId))
  teamHandle(TEAM_IPC.metrics, (id: string, options?: { forceRefresh?: boolean }) => teams.getProjectMetrics(id, options))
  teamHandle(TEAM_IPC.metricsOverview, (options?: { range?: TeamMetricsOverviewRange; teamId?: string; forceRefresh?: boolean }) => teams.getMetricsOverview(options))
  teamHandle(TEAM_IPC.board, (id: string) => teams.getBoard(id))
  teamHandle(TEAM_IPC.boardDetail, (id: string, entryId: string, offset?: number) => teams.getBoardDetail(id, entryId, offset))
  ipcMain.handle(IPC.e2eEnabled, () => e2eEnabled)
  ipcMain.handle(IPC.e2eInjectEvents, (event, injected: UAEvent[]) => {
    if (!e2eEnabled || !Array.isArray(injected)) return false
    for (const item of injected) event.sender.send(IPC.event, item)
    return true
  })
  ipcMain.handle(IPC.listAgents, () => e2eLifecycleAgents || (agentLifecycle.snapshot().length ? agentLifecycle.snapshot() : agents))
  ipcMain.handle('kimi:setup', () => kimiOnboarding.snapshot())
  ipcMain.handle('agent-setup:get', (_event, id: CliSetupId) => cliAgentSetup.snapshot(id))
  ipcMain.handle('agent-setup:install', (_event, id: CliSetupId) => {
    if (!isCliSetupId(id) || orchestrator.hasActiveAgentSessions(id) || agentLifecycle.isUpdating(id)) throw new Error('请先结束该 Agent 的任务或更新')
    return cliAgentSetup.install(id)
  })
  ipcMain.handle('agent-setup:login', async (_event, id: CliSetupId, input: CliSetupInput) => {
    if (!isCliSetupId(id) || orchestrator.hasActiveAgentSessions(id) || agentLifecycle.isUpdating(id)) throw new Error('请先结束该 Agent 的任务或更新')
    const result = await cliAgentSetup.signIn(id, input)
    if (result.phase === 'idle') invalidateTaskTitleSelection({ agentId: id, modelSource: { kind: 'native' } })
    return result
  })
  ipcMain.handle('agent-setup:cancel', (_event, id: CliSetupId) => cliAgentSetup.cancel(id))
  
  ipcMain.handle('agent-setup:reopen', (_event, id: CliSetupId) => cliAgentSetup.reopen(id))
  ipcMain.handle('kimi:cancel-setup', () => kimiOnboarding.cancel())
  for (const [channel, action] of [['kimi:check', 'check'], ['kimi:install', 'install'], ['kimi:sign-in', 'signIn']] as const) {
    ipcMain.handle(channel, async (_event, input?: { region?: 'cn' | 'global'; apiKey?: string }) => {
      if (action !== 'check' && (orchestrator.hasActiveAgentSessions('kimi') || agentLifecycle.isUpdating('kimi'))) throw new Error('Kimi 有任务正在运行，请结束后再安装或登录。')
      const snapshot = await (action === 'signIn' ? kimiOnboarding.signIn(input) : kimiOnboarding[action]())
      await refreshDetectedAgent('kimi')
      return snapshot
    })
  }
  ipcMain.handle('kimi:reopen', () => kimiOnboarding.reopen(url => shell.openExternal(url)))
  ipcMain.handle(DEEPSEEK_IPC.get, () => readDeepSeekConnection())
  ipcMain.handle(DEEPSEEK_IPC.check, async (_event, input: DeepSeekConnectionInput) => {
    if (orchestrator.hasActiveAgentSessions('deepseek')) throw new Error('DeepSeek 有任务正在运行，请结束后再更换连接')
    const snapshot = await checkDeepSeekConnection(input)
    await refreshDetectedAgent('deepseek')
    return snapshot
  })
  ipcMain.handle(DEEPSEEK_IPC.save, async (_event, input: DeepSeekConnectionInput) => {
    if (orchestrator.hasActiveAgentSessions('deepseek')) throw new Error('DeepSeek 有任务正在运行，请结束后再更换连接')
    const snapshot = saveDeepSeekConnection(input)
    await refreshDetectedAgent('deepseek')
    return snapshot
  })
  ipcMain.handle(DEEPSEEK_IPC.install, async () => {
    if (orchestrator.hasActiveAgentSessions('deepseek')) throw new Error('DeepSeek 有任务正在运行，请结束后再安装或更新')
    await installDeepSeek()
    const agent = await refreshDetectedAgent('deepseek')
    if (agent?.incompatible) throw new Error(agent.unavailableReason || 'DeepSeek 安装后验证失败，请重试')
    return readDeepSeekConnection()
  })
  ipcMain.handle(DEEPSEEK_IPC.cancelInstall, () => cancelDeepSeekInstall())
  ipcMain.handle(DEEPSEEK_IPC.signIn, async () => {
    if (orchestrator.hasActiveAgentSessions('deepseek')) throw new Error('DeepSeek 有任务正在运行，请结束后再更换登录')
    const snapshot = await signInDeepSeek()
    await refreshDetectedAgent('deepseek')
    return snapshot
  })
  ipcMain.handle(DEEPSEEK_IPC.cancelSignIn, () => cancelDeepSeekSignIn())
  ipcMain.handle(DEEPSEEK_IPC.reopen, () => reopenDeepSeekSignIn())
  ipcMain.handle(DEEPSEEK_IPC.signOut, async () => {
    if (orchestrator.hasActiveAgentSessions('deepseek')) throw new Error('DeepSeek 有任务正在运行，请结束后再退出登录')
    const snapshot = await signOutDeepSeek()
    await refreshDetectedAgent('deepseek')
    return snapshot
  })
  ipcMain.handle(MCODE_IPC.get, () => mcodeSnapshot())
  ipcMain.handle(MCODE_IPC.check, async (_event, input: MCodeConnectionInput) => {
    if (orchestrator.hasActiveAgentSessions('mcode')) throw new Error('MiniMax Code 有任务正在运行，请结束后再修改连接')
    const snapshot = await checkMCodeConnection(input)
    await refreshDetectedAgent('mcode')
    return snapshot
  })
  ipcMain.handle(MCODE_IPC.signIn, async (_event, region: 'cn' | 'global') => {
    if (orchestrator.hasActiveAgentSessions('mcode')) throw new Error('MiniMax Code 有任务正在运行，请结束后再登录')
    const snapshot = await signInMCode(region, url => shell.openExternal(url))
    await refreshDetectedAgent('mcode')
    return snapshot
  })
  ipcMain.handle(MCODE_IPC.cancel, () => cancelMCodeOperation())
  ipcMain.handle(MCODE_IPC.reopen, () => reopenMCodeSignIn())
  ipcMain.handle(MCODE_IPC.install, async () => {
    const snapshot = await installMCode()
    await refreshDetectedAgent('mcode')
    return snapshot
  })
  ipcMain.handle(STEPCODE_IPC.get, () => stepCodeSnapshot())
  ipcMain.handle(STEPCODE_IPC.check, async (_event, input: StepCodeConnectionInput) => {
    if (orchestrator.hasActiveAgentSessions('stepcode') || agentLifecycle.isUpdating('stepcode')) throw new Error('Step Code 有任务正在运行或正在更新，请结束后再修改连接')
    const snapshot = await checkStepCodeConnection(input)
    await refreshDetectedAgent('stepcode')
    refreshStepCodeCredentialState()
    return snapshot
  })
  ipcMain.handle(STEPCODE_IPC.signIn, async (_event, region: 'cn' | 'global') => {
    if (orchestrator.hasActiveAgentSessions('stepcode') || agentLifecycle.isUpdating('stepcode')) throw new Error('Step Code 有任务正在运行或正在更新，请结束后再登录')
    const snapshot = await signInStepCode(region, url => shell.openExternal(url))
    await refreshDetectedAgent('stepcode')
    refreshStepCodeCredentialState()
    return snapshot
  })
  ipcMain.handle(STEPCODE_IPC.cancel, () => cancelStepCodeOperation())
  ipcMain.handle(STEPCODE_IPC.reopen, () => reopenStepCodeSignIn())
  ipcMain.handle(STEPCODE_IPC.install, async () => {
    const snapshot = await installStepCode()
    await refreshDetectedAgent('stepcode')
    return snapshot
  })

  ipcMain.handle(IPC.detectAgents, async () => {
    // This IPC is an explicit user/test re-detection and intentionally retains
    // the complete contract. Renderer bootstrap uses getLifecycleSnapshot(),
    // which only waits for the fast core phase.
    await refreshDetectedAgents('Agent 重新检测完成')
    const available = new Set(agents.filter((agent) =>
      agent.lifecycle?.availability === 'available'
    ).map((agent) => agent.id))
    orchestrator.resumePendingQueues(available)
    // A successful explicit full detection repairs either failed startup
    // barrier and supersedes its older generation. The queue tails above are
    // installed before callers are released through these resolved barriers.
    startupCoreReady = Promise.resolve(agents)
    startupProtocolSettled = Promise.resolve(agents)
    restartConfiguredFeishuBridges()
    return agents
  })
  ipcMain.handle(IPC.getLifecycleSnapshot, async () => {
    if (e2eLifecycleAgents) return e2eLifecycleAgents
    const core = startupCoreReady
    if (core) await core
    return agentLifecycle.snapshot()
  })
  ipcMain.handle(IPC.detectAgent, async (_event, agentId: string) => {
    if (typeof agentId !== 'string') throw new Error('invalid_agent_id')
    return refreshDetectedAgent(agentId)
  })
  ipcMain.handle(IPC.e2eLifecycleFixture, (_event, mode: 'mixed' | 'zero' | 'same-version' = 'mixed') => {
    if (!e2eEnabled) throw new Error('e2e_disabled')
    const base = agents.length ? agents : agentLifecycle.snapshot()
    e2eLifecycleAgents = base.map((agent) => {
      const availability = mode === 'zero'
        ? (agent.id === 'traex' ? 'needs-auth' : 'not-installed')
        : (agent.id === 'codex' || agent.id === 'claude' || mode === 'same-version' && agent.id === 'traex')
          ? 'available'
          : agent.id === 'traex' ? 'needs-auth' : 'not-installed'
      return {
        ...agent,
        installed: availability !== 'not-installed',
        lifecycle: {
          availability,
          auth: availability === 'available' ? 'authenticated' : availability === 'needs-auth' ? 'required' : 'unknown',
          health: availability === 'available' ? 'healthy' : 'unknown',
          selfUpdateSupported: agent.id === 'claude' && availability === 'available' ? true : undefined,
          updateStatus: agent.id === 'codex' && mode !== 'zero' ? 'available' : mode === 'same-version' && agent.id === 'traex' ? 'current' : 'idle',
          currentVersion: agent.id === 'codex' ? '1.0.0' : agent.id === 'traex' && mode === 'same-version' ? '0.201.6-alpha.4' : undefined,
          availableVersion: agent.id === 'codex' ? '1.1.0' : agent.id === 'traex' && mode === 'same-version' ? '0.201.6-alpha.4' : undefined,
          checkedAt: Date.now()
        }
      } satisfies AgentDef
    })
    return e2eLifecycleAgents
  })
  ipcMain.handle(IPC.e2eLifecycleUpdateGuard, async () => {
    if (!e2eEnabled) throw new Error('e2e_disabled')
    try { await agentLifecycle.updateOne('codex', () => true); return 'unexpected_update' }
    catch (error) { return error instanceof Error ? error.message : 'unknown' }
  })
  ipcMain.handle(IPC.e2eLastResponse, () => (e2eEnabled ? e2eLastResponse : null))
  ipcMain.handle(IPC.e2eLastTokenUsageQuery, () => (e2eEnabled ? e2eLastTokenUsageQuery : null))
  ipcMain.handle(IPC.e2eTokenUsageRequestCount, () => (e2eEnabled ? e2eTokenUsageRequestCount : 0))
  // Fix#4 — flag/clear a session's waitingForHandoff and push the real
  // sessionUpdated so the「等待 X 的 Y」status line + jump can be CDP-verified.
  ipcMain.handle(IPC.e2eSetWaitingForHandoff, (_event, sessionId: string, info) => {
    if (!e2eEnabled) throw new Error('e2e_disabled')
    const session = orchestrator.getSessionById(sessionId)
    if (!session) return false
    session.waitingForHandoff = info || undefined
    mainWindow?.webContents.send(IPC.sessionUpdated, { session, hasLiveStreamer: false })
    return true
  })
  ipcMain.handle(IPC.checkAgentUpdate, async (_event, agentId: string) => {
    if (typeof agentId !== 'string') throw new Error('invalid_agent_id')
    await awaitAgentReady(agentId)
    const result = await agentLifecycle.checkUpdate(agentId)
    agents = agentLifecycle.snapshot()
    publishHandoffCatalog()
    return result
  })
  ipcMain.handle(IPC.updateAgent, async (_event, agentId: string) => {
    if (typeof agentId !== 'string') throw new Error('invalid_agent_id')
    if (cliAgentSetup.busy(agentId) || agentId === 'kimi' && kimiOnboarding.busy) throw new Error('请先完成或取消该 Agent 的安装与登录')
    await awaitAgentReady(agentId)
    try {
      return await agentLifecycle.updateOne(agentId, (id) => orchestrator.hasActiveAgentSessions(id))
    } finally {
      agents = agentLifecycle.snapshot()
      publishHandoffCatalog()
    }
  })
  ipcMain.handle(IPC.initializationFinished, async (_event, targetAgentId: string) => {
    if (typeof targetAgentId !== 'string') throw new Error('invalid_agent_id')
    agents = await agentLifecycle.detectAll(true)
    publishHandoffCatalog()
    restartConfiguredFeishuBridges()
    const target = agents.find((agent) => agent.id === targetAgentId)
    return { agents, success: target?.lifecycle?.availability === 'available' }
  })
  ipcMain.handle(IPC.capabilitySyncScan, (event, value: unknown) =>
    capabilitySyncIpc(event, async () => publicCapabilityScan(await capabilitySync.scan(parseCapabilityScanRequest(value))))
  )
  ipcMain.handle(IPC.getNativeCapabilities, async (event, value: unknown) => {
    assertTrustedCapabilitySyncIpc(event)
    const request = parseNativeCapabilityRequest(value)
    await awaitAgentReady(request.agentId)
    const agent = agents.find((item) => item.id === request.agentId)
    if (!agent) throw new Error(`未找到 Agent: ${request.agentId}`)
    return nativeCapabilityService.discover(
      resolveNativeCapabilityAgent(agent, request, (sessionId) => orchestrator.getSessionById(sessionId)),
      request.workdir,
      request.force,
      [],
      request.sessionId
    )
  })
  ipcMain.handle(
    IPC.createNativeActionSession,
    async (event, config: SessionConfig, value: unknown) => {
      assertTrustedCapabilitySyncIpc(event)
      if (
        !config || typeof config !== 'object' ||
        typeof config.agentId !== 'string' || !config.agentId.trim() ||
        typeof config.workdir !== 'string' || !config.workdir.trim()
      ) {
        throw new Error('invalid_native_action_config')
      }
      const action: NativeThreadAction = parseNativeThreadAction(value)
      if (action.type !== 'goal.set' && action.type !== 'review.start') throw new Error('新会话只支持设置 Goal 或启动 Review')
      return runAppTaskCreation(config.taskRequestId, 'native', { config, action }, action.type === 'goal.set' ? action.objective : 'Review', async (payload, context) => {
        const { config, action } = payload
        await awaitAgentReady(config.agentId)
        if (agentLifecycle.isUpdating(config.agentId)) throw new Error('agent_update_in_progress')
        const agent = agents.find(item => item.id === config.agentId)
        if (agent?.capabilities[action.type === 'goal.set' ? 'nativeGoal' : 'nativeReview'] !== true) throw new Error('当前执行方不支持该原生任务类型')
        return createWorkspaceSession(await personalAssistant.prepareConfig(config), action.type === 'goal.set' ? action.objective : 'Review', async (runtime, reservedId) => {
          if (context) {
            await context.beforeDispatch()
            orchestrator.setTaskRegistration(context.record.sessionId, taskRegistration(context.record))
          }
          return orchestrator.createNativeActionSession(runtime, action, undefined, reservedId)
        }, { kind: 'native', action }, context)
      }, existingCreatedSession)
    }
  )
  handleUserSessionMutation(
    IPC.runNativeAction,
    async (event, sessionId: unknown, value: unknown) => {
      assertTrustedCapabilitySyncIpc(event)
      if (typeof sessionId !== 'string' || !sessionId.trim()) {
        throw new Error('invalid_native_action_session')
      }
      const action = parseNativeThreadAction(value)
      await awaitSessionAgentReady(sessionId)
      await prepareWorktreeDraft(sessionId)
      const session = orchestrator.getSessionById(sessionId)
      if (session && agentLifecycle.isUpdating(session.config.agentId)) {
        throw new Error('agent_update_in_progress')
      }
      return orchestrator.runNativeAction(sessionId, action)
    }
  )
  ipcMain.handle(IPC.capabilitySyncPlan, (event, value: unknown) =>
    capabilitySyncIpc(event, () => publicCapabilityPlan(capabilitySync.plan(parseCapabilityPlanRequest(value))))
  )
  ipcMain.handle(IPC.capabilitySyncExecute, (event, value: unknown) =>
    capabilitySyncIpc(event, () => publicCapabilitySyncJob(capabilitySync.execute(parseCapabilityExecuteRequest(value))))
  )
  ipcMain.handle(IPC.capabilityInventoryList, (event) =>
    capabilitySyncIpc(event, () => listManagedInventories())
  )
  ipcMain.handle(IPC.capabilityInventoryDetail, (event, value: unknown) =>
    capabilitySyncIpc(event, async () => {
      const input = parseCapabilityInventoryDetailRequest(value)
      if (input.id.startsWith('grok:')) {
        const grok = agents.find(agent => agent.adapter === 'grok')
        if (!grok) throw new Error('capability_inventory_unavailable')
        if (!input.id.startsWith('grok:files:')) return getGrokInventoryDetail(grok.bin,input.id,grokInventoryOptions())
      }
      return getAgentToolDetail(input.id, agentToolInventoryOptions(), input.loadMcpTools === true)
    })
  )
  ipcMain.handle(IPC.capabilityInventoryManage, (event, value: unknown) =>
    capabilitySyncIpc(event, async () => {
      const result = await manageAgentToolInventory(value, agentToolInventoryOptions())
      mainWindow?.webContents.send(IPC.capabilityInventoryChanged)
      return result
    })
  )
  ipcMain.handle(IPC.capabilityInventoryPrepareSync, (event, value: unknown) =>
    capabilitySyncIpc(event, async (): Promise<CapabilityInventorySyncPreparation> => {
      const prepared = await capabilitySync.prepareInventorySelection(parseCapabilityInventorySyncRequest(value))
      return { scan: publicCapabilityScan(prepared.scan), selections: [...prepared.selections] }
    })
  )
  ipcMain.handle(IPC.capabilityMutationPlanRemove, (event, value: unknown) =>
    capabilitySyncIpc(event, () => {
      const input = value as { target?: unknown; selections?: unknown }
      if (!input || !['codex', 'traex', 'qoder', 'antigravity'].includes(String(input.target)) || !Array.isArray(input.selections) ||
          input.selections.length > 1000 || input.selections.some((id) => typeof id !== 'string')) throw new Error('invalid_selection')
      return capabilitySync.planRemoval(input.target as CapabilityProviderId, input.selections as string[]).then(publicCapabilityPlan)
    })
  )
  ipcMain.handle(IPC.capabilityPluginAction, (event, value: unknown) =>
    capabilitySyncIpc(event, async () => {
      const request = parseCapabilityPluginActionRequest(value)
      if (!isDistributionAgent(request.id.split(':')[0]) || request.targetAgentId && !isDistributionAgent(request.targetAgentId)) throw new Error('capability_provider_unavailable')
      if (/^(?:kimi|grok):/.test(request.id)) throw new Error('invalid_capability_inventory_manage_request')
      const result = await executePluginAction(process.env.UNIAGENT_CAPABILITY_HOME || homedir(), request)
      mainWindow?.webContents.send(IPC.capabilityInventoryChanged)
      return result
    })
  )
  ipcMain.handle(IPC.capabilitySkillLinkRemove, (event, value: unknown) =>
    capabilitySyncIpc(event, async () => {
      const input = value as { id?: unknown; agentId?: unknown; expectedFingerprint?: unknown }
      if (!input || Object.keys(input).some((key) => !['id', 'agentId', 'expectedFingerprint'].includes(key)) || typeof input.id !== 'string' || input.id.length === 0 || input.id.length > 512 ||
          !agents.some(agent => agent.builtin && agent.id === input.agentId) || input.expectedFingerprint !== undefined &&
          (typeof input.expectedFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedFingerprint))) throw new Error('invalid_selection')
      await removeAgentToolSkill(input.id, input.agentId as CapabilityAgentId, input.expectedFingerprint as string | undefined, agentToolInventoryOptions())
      mainWindow?.webContents.send(IPC.capabilityInventoryChanged)
      return { agentId: input.agentId, name: '' }
    })
  )
  ipcMain.handle(IPC.capabilitySyncGetJob, (event, value: unknown) =>
    capabilitySyncIpc(event, () => publicCapabilitySyncJob(capabilitySync.getJob(parseCapabilityJobRequest(value).jobId)))
  )
  ipcMain.handle(CAPABILITY_SYNC_JOB_SNAPSHOT_CHANNEL, (event) =>
    capabilitySyncIpc(event, () => {
      const snapshot = capabilitySync.getJobSnapshot()
      return {
        active: publicCapabilitySyncJob(snapshot.active),
        latest: publicCapabilitySyncJob(snapshot.latest),
        rollbackCandidate: publicCapabilityRollbackCandidate(snapshot.rollbackCandidate)
      }
    })
  )
  ipcMain.handle(IPC.capabilitySyncCancel, (event, value: unknown) =>
    capabilitySyncIpc(event, () => publicCapabilitySyncJob(capabilitySync.cancel(parseCapabilityCancelRequest(value).jobId)))
  )
  ipcMain.handle(IPC.capabilitySyncRollback, (event, value: unknown) =>
    capabilitySyncIpc(event, async () => publicCapabilitySyncJob(await capabilitySync.rollback(parseCapabilityRollbackRequest(value).transactionId)))
  )
  ipcMain.handle(IPC.capabilitySyncPreview, (event, value: unknown) =>
    capabilitySyncIpc(event, async () => {
      const request = parseCapabilityPreviewDto(value)
      const preview = await capabilitySync.getMarkdownPreview(request.scanId, request.itemId, request.strategy)
      return {
        itemId: 'global-instructions:agents' as const,
        lineCount: preview.lineCount,
        headingCount: preview.headingCount,
        byteCount: preview.byteCount
      }
    })
  )

  ipcMain.handle(ASSISTANT_IPC.detail, async event => { assertTrustedCapabilitySyncIpc(event); return personalAssistant.store.detail() })
  ipcMain.handle(ASSISTANT_IPC.workspace, async event => { assertTrustedCapabilitySyncIpc(event); return personalAssistant.workspace() })
  ipcMain.handle(ASSISTANT_IPC.openAppConversation, async event => {
    assertTrustedCapabilitySyncIpc(event)
    if (isQuitting) throw new Error('应用正在退出')
    await awaitSessionHydration()
    return personalAssistant.commands.openAppConversation()
  })
  ipcMain.handle(ASSISTANT_IPC.createAppTab, async (event, selection?: AssistantConversationSelection, requestId?: string) => {
    assertTrustedCapabilitySyncIpc(event)
    if (isQuitting) throw new Error('应用正在退出')
    await awaitSessionHydration()
    return personalAssistant.commands.createAppTab(selection, requestId)
  })
  ipcMain.handle(ASSISTANT_IPC.startAppTab, async (event, input: AssistantAppStartInput) => {
    assertTrustedCapabilitySyncIpc(event)
    if (isQuitting) throw new Error('应用正在退出')
    await awaitSessionHydration()
    return personalAssistant.commands.startAppTab(input)
  })
  handleUserSessionMutation(ASSISTANT_IPC.closeAppTab, async (_event, sessionId: string, options?: { createReplacement?: boolean }) => {
    if (isQuitting) throw new Error('应用正在退出')
    return personalAssistant.commands.closeAppTab(sessionId, options)
  })
  ipcMain.handle(ASSISTANT_IPC.feishu, event => { assertTrustedCapabilitySyncIpc(event); return assistantFeishuState() })
  ipcMain.handle(WEIXIN_IPC.state, event => { assertTrustedCapabilitySyncIpc(event); return assistantWeixinBridge.getState() })
  ipcMain.handle(WEIXIN_IPC.login, async event => { assertTrustedCapabilitySyncIpc(event); await awaitSessionHydration(); return assistantWeixinBridge.login() })
  ipcMain.handle(WEIXIN_IPC.verify, (event, code: string) => { assertTrustedCapabilitySyncIpc(event); return assistantWeixinBridge.verify(code) })
  ipcMain.handle(WEIXIN_IPC.disconnect, event => { assertTrustedCapabilitySyncIpc(event); return assistantWeixinBridge.disconnect() })
  ipcMain.handle(ASSISTANT_IPC.privateSessions, async event => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionHydration()
    return [...assistantFeishuBridge.getAssistantPrivateSessions().map(link => link.sessionId),
      ...(assistantWeixinBridge.getState().sessionId ? [assistantWeixinBridge.getState().sessionId!] : [])]
  })
  ipcMain.handle(ASSISTANT_IPC.installFeishu, async event => {
    assertTrustedCapabilitySyncIpc(event)
    if (isQuitting) throw new Error('应用正在退出')
    if (assistantFeishuInstaller || assistantFeishuManualBinding || appSettings.get().assistantFeishu?.appId) return assistantFeishuState()
    const installer = new FeishuInstaller({
      onProgress: progress => {
        if (assistantFeishuInstaller !== installer) return
        assistantFeishuInstallProgress = progress
        mainWindow?.webContents.send(ASSISTANT_IPC.feishuChanged)
      },
      persist: (appId,appSecret,signal) => saveFeishuCredentials('assistantFeishu', { appId,appSecret }, signal),
      startBridge: () => startFeishuBridgeWhenReady(assistantFeishuBridge)
    })
    assistantFeishuInstaller = installer
    const flight = installer.installFromBrowser()
    assistantFeishuInstallFlight = flight
    try { await flight }
    catch (error) {
      const message = error instanceof Error ? error.message : '配置失败，请重试'
      assistantFeishuBridge.setPhase(message === '已取消配置' ? 'idle' : 'failed', message === '已取消配置' ? undefined : message)
      throw error
    }
    finally {
      if (assistantFeishuInstaller === installer) {
        assistantFeishuInstaller = undefined; assistantFeishuInstallFlight = undefined; assistantFeishuInstallProgress = undefined
        mainWindow?.webContents.send(ASSISTANT_IPC.feishuChanged)
      }
    }
    if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus() }
    return assistantFeishuState()
  })
  ipcMain.handle(ASSISTANT_IPC.cancelFeishuInstall, async event => {
    assertTrustedCapabilitySyncIpc(event)
    if (assistantFeishuInstallProgress?.phase === 'awaiting-login') return assistantFeishuState()
    assistantFeishuInstaller?.cancel()
    await assistantFeishuInstallFlight?.catch(() => {})
    return assistantFeishuState()
  })
  ipcMain.handle(ASSISTANT_IPC.bindFeishu, async (event, input: import('../shared/assistant').AssistantFeishuInput | null) => {
    assertTrustedCapabilitySyncIpc(event)
    if (assistantFeishuInstaller || assistantFeishuManualBinding) throw new Error('请先完成或取消机器人配置')
    if (input === null) {
      await assistantFeishuBridge.stop()
      appSettings.set({ assistantFeishu: null })
      if (appSettings.get().assistantFeishu) throw new Error('解绑未能保存，请重试')
      assistantFeishuBridge.setPhase('idle')
    } else {
      if (appSettings.get().assistantFeishu?.appId) throw new Error('请先断开当前机器人再重新配置')
      assistantFeishuManualBinding = true
      assistantFeishuInstallProgress = { phase: 'awaiting-login', message: '正在验证机器人并连接…' }
      mainWindow?.webContents.send(ASSISTANT_IPC.feishuChanged)
      try {
        await saveFeishuCredentials('assistantFeishu', input)
        await startFeishuBridgeWhenReady(assistantFeishuBridge)
      } finally {
        assistantFeishuManualBinding = false
        assistantFeishuInstallProgress = undefined
        mainWindow?.webContents.send(ASSISTANT_IPC.feishuChanged)
      }
    }
    mainWindow?.webContents.send(ASSISTANT_IPC.feishuChanged)
    return assistantFeishuState()
  })
  ipcMain.handle(ASSISTANT_IPC.save, async (event, input: AssistantInput, edits: DocumentEdit[]) => { assertTrustedCapabilitySyncIpc(event); return personalAssistant.save(input, edits) })
  ipcMain.handle(ASSISTANT_IPC.versions, async (event, type: AssistantDocumentType) => { assertTrustedCapabilitySyncIpc(event); return personalAssistant.store.versions(type) })
  ipcMain.handle(ASSISTANT_IPC.rollback, async (event, type: AssistantDocumentType, revision: number, expectedRevision: number) => {
    assertTrustedCapabilitySyncIpc(event)
    await personalAssistant.invalidate()
    const value = await personalAssistant.store.rollback(type, revision, expectedRevision)
    mainWindow?.webContents.send(ASSISTANT_IPC.changed)
    return value
  })
  handleUserSessionMutation(ASSISTANT_IPC.command, async (event, sessionId: string, command: 'new' | 'clear', requestId: string, selection?: AssistantConversationSelection) => {
    assertTrustedCapabilitySyncIpc(event)
    if (orchestrator.getSessionById(sessionId)?.config.assistantChannel === 'app') return personalAssistant.commands.execute(sessionId, command, requestId, selection)
    return assistantWeixinBridge.owns(sessionId)
      ? assistantWeixinBridge.executeCommandFromApp(sessionId, command, requestId, selection)
      : assistantFeishuBridge.executeAssistantCommandFromApp(sessionId, command, requestId, selection)
  })

  ipcMain.handle(
    IPC.createSession,
    async (
      event,
      config: SessionConfig,
      prompt: string,
      attachments?: Attachment[],
      value?: unknown,
      activatePlan?: boolean
    ) => {
      assertTrustedCapabilitySyncIpc(event)
      const payload = { config, prompt, attachments, value, activatePlan }
      if(config.managedPurpose)throw new Error('管理会话只能从专用入口创建')
      return runAppTaskCreation(config.taskRequestId, 'message', payload, prompt, async (payload, context) => {
        const { config, prompt, attachments, value, activatePlan } = payload
        await validateTaskAttachments(attachments)
        if (!prompt.trim() && !attachments?.length) throw new Error('请输入任务内容或添加附件')
        const assistantConfig = await personalAssistant.prepareConfig(config)
        const effectiveConfig = activatePlan === true
          ? { ...assistantConfig, collaborationMode: 'plan' as const }
          : assistantConfig
        const selection = parseNativeTurnSelectionRequest(value)
        return createWorkspaceSession(effectiveConfig, prompt, async (runtimeConfig, reservedSessionId) => {
          if (agentLifecycle.isUpdating(runtimeConfig.agentId)) throw new Error('agent_update_in_progress')
          if (runtimeConfig.initializationTargetAgentId && runtimeConfig.initializationTargetAgentId === runtimeConfig.agentId) {
            throw new Error('invalid_initialization_config')
          }
          const jobId = runtimeConfig.initializationTargetAgentId ? appSettings.beginInitialization(runtimeConfig.initializationTargetAgentId) : undefined
          try {
            const nativeContext = await resolveNativeTurnSelection(runtimeConfig.agentId, runtimeConfig.workdir, selection).catch(error => {
              if (runtimeConfig.worktree && selection?.candidateIds.length) throw new Error('工作树已创建，请在新目录重新选择技能或插件后发送')
              throw error
            })
            if (requirements.get(runtimeConfig.requirementId)?.status === 'archived') {
              throw new Error('所选需求已归档，请先恢复需求或重新选择')
            }
            if (runtimeConfig.requirementId && !isRequirementsEnabled()) {
              throw new Error('需求功能已停用')
            }
            // Persist jobId in SessionConfig before Orchestrator dispatches the first turn.
            // A very fast terminal event can therefore settle the durable job even if
            // attachInitialization has not written its secondary session index yet.
            if (context) {
              await context.beforeDispatch()
              orchestrator.setTaskRegistration(context.record.sessionId, taskRegistration(context.record))
            }
            const session = orchestrator.createSession(
              jobId ? { ...runtimeConfig, initializationJobId: jobId } : runtimeConfig,
              prompt,
              attachments,
              undefined,
              nativeContext,
              activatePlan === true ? 'plan' : undefined,
              undefined,
              reservedSessionId
            )
            if (jobId) appSettings.attachInitialization(jobId, session.id)
            return session
          } catch (error) {
            if (jobId) appSettings.settleInitialization(jobId, false)
            throw error
          }
        }, { kind: 'message', prompt, attachments, selection, activatePlan: activatePlan === true }, context)
      }, existingCreatedSession)
    }
  )

  handleUserSessionMutation(
    IPC.sendMessage,
    async (_e, sessionId: string, prompt: string, attachments?: Attachment[], value?: unknown, activatePlan?: boolean, bubble?: TurnBubbleInput) => {
      await awaitSessionAgentReady(sessionId)
      await prepareWorktreeDraft(sessionId)
      const session = orchestrator.listSessions().find((item) => item.id === sessionId)
      if (session && agentLifecycle.isUpdating(session.config.agentId)) throw new Error('agent_update_in_progress')
      const selection = parseNativeTurnSelectionRequest(value)
      const nativeContext = session
        ? await resolveNativeTurnSelection(session.config.agentId, session.config.workdir, selection, session.id)
        : undefined
      return orchestrator.sendMessage(sessionId, prompt, attachments, nativeContext, activatePlan === true, sanitizeTurnBubble(bubble))
    }
  )

  handleUserSessionMutation(
    IPC.setCollaborationMode,
    async (event, sessionId: string, mode: CollaborationModeId) => {
      assertTrustedCapabilitySyncIpc(event)
      if (
        typeof sessionId !== 'string' || !sessionId ||
        (mode !== 'default' && mode !== 'plan')
      ) throw new Error('invalid_collaboration_mode')
      await awaitSessionAgentReady(sessionId)
      return orchestrator.setCollaborationMode(sessionId, mode)
    }
  )

  handleUserSessionMutation(
    IPC.forceSend,
    async (_e, sessionId: string, prompt: string, attachments?: Attachment[], value?: unknown, bubble?: TurnBubbleInput) => {
      await awaitSessionAgentReady(sessionId)
      await prepareWorktreeDraft(sessionId)
      const session = orchestrator.listSessions().find((item) => item.id === sessionId)
      const selection = parseNativeTurnSelectionRequest(value)
      const nativeContext = session
        ? await resolveNativeTurnSelection(session.config.agentId, session.config.workdir, selection, session.id)
        : undefined
      return orchestrator.forceSend(sessionId, prompt, attachments, nativeContext, sanitizeTurnBubble(bubble))
    }
  )

  handleUserSessionMutation(IPC.dequeue, async (_e, sessionId: string, itemId: string) => {
    await awaitSessionHydration()
    orchestrator.dequeue(sessionId, itemId)
  })

  handleUserSessionMutation(IPC.promoteQueueItem, async (_e, sessionId: string, itemId: string) => {
    await awaitSessionHydration()
    orchestrator.promoteQueueItem(sessionId, itemId)
  })

  handleUserSessionMutation(
    IPC.editQueueItem,
    async (_e, sessionId: string, itemId: string, prompt: string, attachments?: Attachment[], value?: unknown, bubble?: TurnBubbleInput) => {
      await awaitSessionHydration()
      const session = orchestrator.listSessions().find((item) => item.id === sessionId)
      const selection = parseNativeTurnSelectionRequest(value)
      const nativeContext = session
        ? await resolveNativeTurnSelection(session.config.agentId, session.config.workdir, selection, session.id)
        : undefined
      const ownedAttachments = session?.config.agentId === 'grok' ? await prepareGrokAttachments(attachments) : attachments
      orchestrator.editQueueItem(sessionId, itemId, prompt, ownedAttachments, nativeContext, sanitizeTurnBubble(bubble))
    }
  )

  handleUserSessionMutation(IPC.setQueueEditing, async (_e, sessionId: string, itemId: string | null) => {
    await awaitSessionHydration()
    orchestrator.setQueueEditing(sessionId, typeof itemId === 'string' ? itemId : null)
  })

  handleUserSessionMutation(IPC.interrupt, async (_e, sessionId: string) => {
    await awaitSessionHydration()
    if (orchestrator.getSessionById(sessionId)?.teamBinding) { const { p } = teams.binding(sessionId); teams.stop(p.id) }
    else orchestrator.interrupt(sessionId)
  })

  ipcMain.handle(IPC.listSessions, async () => {
    await awaitSessionHydration()
    return orchestrator.listSessions()
  })
  ipcMain.handle(REQUIREMENT_IPC.list, async event => {
    assertTrustedCapabilitySyncIpc(event)
    // 关闭时返回空列表（不抛错）：useRequirements 无条件调用，抛错会点亮错误横幅。
    if (!isRequirementsEnabled()) return []
    await ensureRequirementOwnership()
    return requirements.list()
  })
  ipcMain.handle(REQUIREMENT_IPC.create, (event, input: RequirementInput) => {
    assertTrustedCapabilitySyncIpc(event)
    if (!isRequirementsEnabled()) throw new Error('需求功能已停用')
    const assertCreateProject = (): void => {
      if (input?.projectId !== undefined && !projects.get(input.projectId)) throw new Error('所选空间不存在')
      if (input?.projectId !== undefined && projectArchived(input.projectId)) throw new Error('所选项目已归档，请重新选择')
    }
    assertCreateProject()
    return requirements.create(input, assertCreateProject)
  })
  ipcMain.handle(REQUIREMENT_IPC.overview, (event, id: string, documentId?: string, query?: import('../shared/requirementTypes').RequirementOverviewQuery) => {
    assertTrustedCapabilitySyncIpc(event)
    if (!isRequirementsEnabled()) throw new Error('需求功能已停用')
    if (typeof id !== 'string') throw new Error('需求 ID 无效')
    const session = orchestrator.listSessions().find(session => session.config.requirementId === id && !session.readOnly && !['running', 'queued', 'awaiting-approval', 'cancelling'].includes(session.status))
    if (session) requirementDistiller.scheduleReading(id, session.id, query?.refresh)
    return requirements.readOverview(id, documentId, query)
  })
  ipcMain.handle(REQUIREMENT_IPC.curation, async (event, id: string, action: string = 'read') => {
    assertTrustedCapabilitySyncIpc(event)
    if (!isRequirementsEnabled() || !requirements.get(id)) throw new Error('需求不可用')
    if (!['read','retry','retryFailed','pause','organize'].includes(action)) throw new Error('整理操作无效')
    if (action !== 'read') await awaitSessionHydration()
    if (action === 'pause') await requirementDistiller.pause(id)
    if (action === 'retry') await requirementDistiller.resume(id, true)
    if (action === 'retryFailed') await requirementDistiller.retryFailed(id)
    if (action === 'organize') {
      await requirements.organizeExisting(id)
      const sessions = orchestrator.listSessions().filter(session => session.config.requirementId === id && !session.readOnly)
      for (const session of sessions) requirementDistiller.schedule(id, session.id, true)
      if (sessions[0]) requirementDistiller.schedule(id, sessions[0].id, true, 'reading')
    }
    return requirements.readCuration(id)
  })
  ipcMain.handle(REQUIREMENT_IPC.curationConversation, async (event, id: string) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof id !== 'string' || !isRequirementsEnabled() || !requirements.get(id)) throw new Error('需求不可用')
    return requirements.readCurationConversation(id)
  })
  ipcMain.handle(REQUIREMENT_IPC.storage, async (event, id: string, token?: string) => {
    assertTrustedCapabilitySyncIpc(event)
    if (!isRequirementsEnabled() || !requirements.get(id)) throw new Error('需求不可用')
    if (token !== undefined && (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token))) throw new Error('清理预览无效')
    return requirements.maintainStorage(id, token)
  })
  ipcMain.handle(REQUIREMENT_IPC.update, async (event, id: string, patch: RequirementPatch) => {
    assertTrustedCapabilitySyncIpc(event)
    if (!isRequirementsEnabled()) throw new Error('需求功能已停用')
    await awaitSessionHydration()
    if (!patch || typeof patch !== 'object') throw new Error('需求更新无效')
    // Validate the FINAL state both upfront and inside the requirement index
    // lock so a concurrent project archive cannot race a requirement restore.
    const assertProjectAllowed = (current: Pick<import('../shared/requirementTypes').Requirement, 'projectId' | 'status'> | undefined): void => {
      if (patch.projectId !== undefined && !projects.get(patch.projectId)) throw new Error('所选空间不存在')
      const rejection = requirementProjectRejection({ current, patch, archived: projectArchived })
      if (rejection === 'archived_project_binding') throw new Error('所选项目已归档，请重新选择')
      if (rejection === 'archived_project_status') throw new Error('所属项目已归档，请先恢复项目或将需求换绑到未归档项目后再恢复')
    }
    assertProjectAllowed(requirements.get(id))
    const assertRenameIdle = (): void => {
      if (orchestrator.listSessions().some(s => s.config.requirementId === id && ['running', 'queued', 'awaiting-approval', 'cancelling'].includes(s.status))) {
        throw new Error('需求仍有运行中或排队中的会话，请结束后再改名')
      }
    }
    if (patch.name !== undefined) assertRenameIdle()
    return requirements.update(id, patch, assertRenameIdle, assertProjectAllowed)
  })
  ipcMain.handle(REQUIREMENT_IPC.openDir, async (event, id: string) => {
    assertTrustedCapabilitySyncIpc(event)
    if (!isRequirementsEnabled()) throw new Error('需求功能已停用')
    const r = requirements.get(id)
    if (!r) throw new Error('需求不存在')
    const error = await shell.openPath(r.dir)
    if (error) throw new Error(error)
  })
  ipcMain.handle(IPC.listProjects, (event) => { assertTrustedCapabilitySyncIpc(event); return projects.list() })
  ipcMain.handle(IPC.getProjectGitInfo, async (event, projectId: string, requestId?: string) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof projectId !== 'string' || (requestId !== undefined && !isUuid(requestId))) throw new Error('无效的空间查询')
    const project = projects.get(projectId)
    if (!project) throw new Error('空间不存在')
    const info = await worktrees.inspect(project)
    if (requestId) {
      const tree = orchestrator.listSessions().find(session => session.config.projectId === projectId && session.config.worktree?.creationRequestId === requestId)?.config.worktree ||
        teams.catalog().projects.find(team => team.spaceId === projectId && team.worktree?.creationRequestId === requestId)?.worktree
      if (tree) info.pendingWorktree = { ...tree }
    }
    return info
  })
  const listWorktrees = async (projectId: string) => {
    const project = projects.get(projectId)
    if (!project) throw new Error('空间不存在')
    const sessions = orchestrator.managedSessions()
    const teamProjects = teams.catalog().projects
    const saved = [...sessions.map(session => session.config.worktree), ...teamProjects.map(team => team.worktree)]
      .filter((tree): tree is NonNullable<typeof tree> => !!tree && tree.projectId === projectId)
    const rows = await worktrees.list(project, saved)
    for (const row of rows) {
      const associated = sessions.filter(session => sessionUsesWorktree(row.path, session.config))
      row.sessions = associated.map(session => ({ id: session.id, title: session.title }))
      if (associated.some(session => orchestrator.worktreeSessionBusy(session)) || teams.worktreeBusy(row.path)) {
        row.state = 'busy'; row.removalBlockedReason = '工作树仍有运行或待执行任务'
      }
      if (projects.list().some(space => space.id !== projectId && sessionUsesWorktree(row.path, { workdir: space.primaryDirectory }))) {
        row.removalBlockedReason = '该目录也是其他空间的主目录，不能删除'
      }
    }
    return rows
  }
  ipcMain.handle(IPC.listProjectWorktrees, async (event, projectId: string) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof projectId !== 'string') throw new Error('无效的空间查询')
    await awaitSessionHydration()
    return listWorktrees(projectId)
  })
  ipcMain.handle(IPC.openProjectWorktree, async (event, projectId: string, path: string) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof projectId !== 'string' || typeof path !== 'string') throw new Error('无效的工作树')
    const row = (await listWorktrees(projectId)).find(tree => tree.path === path)
    if (!row || ['missing', 'failed', 'creating'].includes(row.state)) throw new Error('工作树目录不可用')
    const error = await shell.openPath(row.path)
    if (error) throw new Error(error)
  })
  ipcMain.handle(IPC.removeProjectWorktree, async (event, projectId: string, path: string) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof projectId !== 'string' || typeof path !== 'string' || !isAbsolute(path)) throw new Error('无效的工作树')
    await awaitSessionHydration()
    if (worktreeProjectChanges.has(projectId)) throw new Error('空间正在清理工作树，请稍后再操作')
    const release = worktrees.lockRemoval(path)
    const lockedProjects = new Set([projectId])
    worktreeProjectChanges.add(projectId)
    try {
      const row = (await listWorktrees(projectId)).find(tree => tree.path === path)
      if (!row) throw new Error('工作树已不存在，请刷新列表')
      if (row.removalBlockedReason) throw new Error(row.removalBlockedReason)
      const associated = orchestrator.managedSessions().filter(session => sessionUsesWorktree(path, session.config))
      for (const session of associated) if (session.config.projectId) {
        if (session.config.projectId !== projectId && worktreeProjectChanges.has(session.config.projectId)) throw new Error('关联空间正在清理工作树，请稍后再操作')
        lockedProjects.add(session.config.projectId)
        worktreeProjectChanges.add(session.config.projectId)
      }
      await orchestrator.assertWorktreeSessionsIdle(associated)
      const replacements = new Map(associated.map(session => {
        const { worktree: _worktree, ...config } = session.config
        return [session.id, resolveSessionConfig(config, true)]
      }))
      if (teams.worktreeBusy(path) || associated.some(session => orchestrator.worktreeSessionBusy(session))) throw new Error('工作树仍有运行任务')
      await orchestrator.returnWorktreeSessions(associated, session => replacements.get(session.id)!, '原工作树已解除关联，当前使用原空间主目录。', async () => {
        const restoreTeams = teams.returnWorktree(path)
        try { await worktrees.remove(projects.get(projectId)!, path) }
        catch (error) { restoreTeams(); throw error }
      })
      return listWorktrees(projectId)
    } finally { release(); for (const id of lockedProjects) worktreeProjectChanges.delete(id) }
  })
  ipcMain.handle(IPC.retryWorktreeTask, async (event, sessionId: string) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof sessionId !== 'string') throw new Error('无效的会话')
    await awaitSessionHydration()
    orchestrator.assertUserSessionEnabled(sessionId)
    const session = orchestrator.getSessionById(sessionId)
    if (!session?.config.worktree) throw new Error('没有待创建的工作树任务')
    if (session.teamBinding) { void teams.prepareWorktreeProject(session.teamBinding.teamProjectId); return }
    if (!session.worktreeTask) {
      if (session.worktreeTaskError && session.config.worktree.state === 'ready') return orchestrator.retryWorktreePreparation(sessionId)
      return prepareWorktreeDraft(sessionId)
    }
    void runWorktreeTask(sessionId)
  })
  ipcMain.handle(IPC.createProject, (event, input: ProjectInput): Project => {
    assertTrustedCapabilitySyncIpc(event)
    assertWorktreeNotRemoving({ workdir: input.primaryDirectory })
    const project = projects.create(input)
    publishProjectMutation()
    return project
  })
  ipcMain.handle(IPC.updateProject, async (event, id: string, input: ProjectInput): Promise<Project> => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionHydration()
    if (worktreeProjectChanges.has(id)) throw new Error('空间正在清理工作树，请稍后编辑')
    assertWorktreeNotRemoving({ workdir: input.primaryDirectory })
    const current = projects.get(id)
    if (!current) throw new Error('project_not_found')
    const directoriesChanged = current.primaryDirectory !== input.primaryDirectory ||
      JSON.stringify(current.additionalDirectories) !== JSON.stringify(input.additionalDirectories)
    if (current.primaryDirectory !== input.primaryDirectory &&
        (orchestrator.listSessions().some(session => session.config.projectId === id && session.config.worktree) || teams.catalog().projects.some(team => team.spaceId === id && team.worktree))) {
      throw new Error('空间仍有工作树会话，请先处理相关会话再修改主目录')
    }
    if (directoriesChanged && teams.catalog().projects.some(p => p.spaceId === id && !p.archivedAt)) throw new Error('space_has_team_projects')
    if (directoriesChanged && projectHasActiveSession(id)) throw new Error('project_has_active_sessions')
    const updated = projects.update(id, input)
    const runtime = projects.resolveSessionConfig({ agentId: '', projectId: id, workdir: '' })
    orchestrator.reassignProject(id, runtime)
    publishProjectMutation()
    return updated
  })
  ipcMain.handle(IPC.deleteProject, async (event, id: string): Promise<Project[]> => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionHydration()
    if (worktreeProjectChanges.has(id)) throw new Error('空间正在清理工作树，请稍后删除')
    if (id === DEFAULT_PROJECT_ID) throw new Error('default_project_cannot_delete')
    if (teams.catalog().projects.some(p => p.spaceId === id && !p.archivedAt)) throw new Error('space_has_team_projects')
    if (!projects.get(id)) throw new Error('project_not_found')
    if (orchestrator.listSessions().some(session => session.config.projectId === id && session.config.worktree) || teams.catalog().projects.some(team => team.spaceId === id && team.worktree)) {
      throw new Error('空间仍有工作树会话，不能删除')
    }
    if (projectHasActiveSession(id)) throw new Error('project_has_active_sessions')
    const fallback = projects.resolveSessionConfig({ agentId: '', projectId: DEFAULT_PROJECT_ID, workdir: '' })
    orchestrator.reassignProject(id, fallback)
    const settings = appSettings.get()
    if (settings.feishu?.defaultProjectId === id) {
      appSettings.set({ feishu: { defaultProjectId: DEFAULT_PROJECT_ID } })
    }
    for (const role of projectRoles()) {
      if (role.projectId === id) roles.save({ ...role, projectId: DEFAULT_PROJECT_ID })
    }
    await requirements.clearProjectBindings(id)
    projects.delete(id)
    publishProjectMutation()
    return projects.list()
  })
  ipcMain.handle(IPC.setProjectArchived, async (event, id: string, archived: boolean): Promise<Project> => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof id !== 'string' || !id || typeof archived !== 'boolean') throw new Error('invalid_project_archive_request')
    await awaitSessionHydration()
    if (id === DEFAULT_PROJECT_ID) throw new Error('default_project_cannot_archive')
    if (!projects.get(id)) throw new Error('project_not_found')
    // Always settle legacy requirement ownership migration before any archive OR
    // restore mutation so an in-flight startup migration can never finish after
    // a restore and archive requirements under a restored project.
    await ensureRequirementOwnership(true)
    // Serialize per project: concurrent archive/unarchive calls must not
    // interleave their two durable writes.
    return projectArchiveQueue.run(id, async () => {
      const { project } = await setProjectArchivedWithCascade({
        project: (projectId) => projects.get(projectId),
        setArchived: (projectId, next) => projects.setArchived(projectId, next),
        archiveRequirements: (projectId) => requirements.archiveByProjects(() => projectArchived(projectId) ? [projectId] : [])
      }, id, archived)
      // Notifications run strictly after the transaction committed.
      publishProjectMutation()
      return project
    })
  })
  ipcMain.handle(IPC.listQueues, async () => {
    await awaitSessionHydration()
    return orchestrator.listQueues()
  })

  ipcMain.handle(IPC.getEvents, async (_e, sessionId: string) => {
    await awaitSessionAgentReady(sessionId)
    const events = await orchestrator.getEvents(sessionId)
    personalAssistant.indexEvents(sessionId, events)
    return events
  })
  ipcMain.handle(ZCODE_IPC.runtimeSnapshot, () => getZCodeRuntimeSnapshot())
  ipcMain.handle(ZCODE_IPC.installation, () => zcodeInstallation.snapshot())
  ipcMain.handle(ZCODE_IPC.cancelInstall, () => zcodeInstallation.cancel())
  ipcMain.handle(ZCODE_IPC.selectRuntime, async () => {
    const checkBusy = () => {
      if (zcodeInstallation.isBusy() || zcodeConfiguration.isBusy() || agentLifecycle.isUpdating('zcode') || orchestrator.hasActiveAgentSessions('zcode')) throw new Error('请先结束 ZCode 任务、安装、更新或配置检测')
    }
    checkBusy()
    const picked = await dialog.showOpenDialog({ title: '选择完整 ZCode CLI 程序', properties: ['openFile'] })
    if (picked.canceled || !picked.filePaths[0]) return null
    checkBusy()
    const result = await zcodeInstallation.select(picked.filePaths[0], async () => {
      if (zcodeConfiguration.isBusy() || agentLifecycle.isUpdating('zcode')) throw new Error('ZCode 配置已变化，请稍后重试')
      await orchestrator.prepareZCodeRuntimeUpdate()
    })
    await refreshDetectedAgent('zcode')
    return result
  })
  ipcMain.handle(ZCODE_IPC.install, async () => {
    await awaitAgentReady('zcode')
    if (zcodeConfiguration.isBusy() || agentLifecycle.isUpdating('zcode') || orchestrator.hasActiveAgentSessions('zcode')) {
      const trace = new ZCodeSetupTrace('installation', reportZCodeSetup)
      trace.stage(zcodeConfiguration.isBusy() ? 'configuration_busy' : agentLifecycle.isUpdating('zcode') ? 'update_busy' : 'active_session')
      trace.fail('busy')
      throw new Error('请先结束 ZCode 任务、更新或配置检测，再安装')
    }
    const result = await zcodeInstallation.install(async () => {
      if (zcodeConfiguration.isBusy() || agentLifecycle.isUpdating('zcode')) throw new Error('ZCode 配置或更新正在进行，请稍后重试')
      await orchestrator.prepareZCodeRuntimeUpdate()
    })
    if (result.phase === 'completed') await refreshDetectedAgent('zcode')
    return result
  })
  ipcMain.handle(ZCODE_IPC.configuration, () => zcodeConfiguration.snapshot())
  ipcMain.handle(ZCODE_IPC.checkConfiguration, async (_event, input: unknown) => {
    await awaitAgentReady('zcode')
    if (zcodeInstallation.isBusy() || agentLifecycle.isUpdating('zcode') || orchestrator.hasActiveAgentSessions('zcode')) {
      const trace = new ZCodeSetupTrace('configuration', reportZCodeSetup)
      trace.stage(zcodeInstallation.isBusy() ? 'installation_busy' : agentLifecycle.isUpdating('zcode') ? 'update_busy' : 'active_session')
      trace.fail('busy')
      return { ...await zcodeConfiguration.snapshot(), phase: 'failed',
        message: zcodeInstallation.isBusy() ? 'ZCode 正在安装，请完成后再检测配置' : agentLifecycle.isUpdating('zcode') ? 'ZCode 正在更新，请完成更新后再检测配置' : '请先结束 ZCode 任务，再检测或更换配置' }
    }
    const result = await zcodeConfiguration.check(input, async () => {
      if (agentLifecycle.isUpdating('zcode')) throw new Error('ZCode 正在更新，请稍后重试')
      await orchestrator.prepareZCodeRuntimeUpdate()
    })
    if (result.phase === 'ready') await refreshDetectedAgent('zcode')
    return result
  })
  ipcMain.handle(ZCODE_IPC.saveRuntime, async (_event, input: unknown) => {
    if (zcodeInstallation.isBusy()) throw new Error('ZCode 正在安装，请稍后更换运行时')
    if (zcodeConfiguration.isBusy()) throw new Error('ZCode 正在检测配置，请稍后更换运行时')
    if (agentLifecycle.isUpdating('zcode')) throw new Error('agent_update_in_progress')
    const config = await validateZCodeRuntimeConfig(input)
    await detectZCodeRuntime(config)
    await orchestrator.resetZCodeRuntime()
    const result = await saveZCodeRuntimeConfig(config)
    agents = await agentLifecycle.detectAll(true)
    orchestrator.resumePendingQueues()
    return result
  })
  ipcMain.handle(ZCODE_IPC.pickRuntimeFile, async (_event, kind: 'file' | 'directory' = 'file') => {
    if (kind !== 'file' && kind !== 'directory') throw new Error('invalid_zcode_picker_kind')
    const result = await dialog.showOpenDialog({ properties: [kind === 'directory' ? 'openDirectory' : 'openFile'] })
    return result.canceled ? null : result.filePaths[0] ?? null
  })
  ipcMain.handle(ZCODE_IPC.loadEarlier, async (_event, sessionId: string, beforeRowId?: number) => {
    if (typeof sessionId !== 'string' || beforeRowId !== undefined && (!Number.isSafeInteger(beforeRowId) || beforeRowId < 1)) throw new Error('invalid_zcode_history_request')
    await awaitSessionAgentReady(sessionId)
    return orchestrator.loadZCodeEarlier(sessionId, beforeRowId)
  })
  ipcMain.handle(IPC.getSessionForkPoints, async (_e, sessionId: string) => {
    await awaitSessionAgentReady(sessionId)
    const session = orchestrator.getSessionById(sessionId)
    if (!session?.nativeSessionId) return []
    const agent = agents.find((entry) => entry.id === session.config.agentId)
    return historyForkPoints(agent, session.nativeSessionId, await orchestrator.getEvents(sessionId))
  })
  ipcMain.handle(IPC.getSessionRuntimeState, async (_e, sessionId: string, includeEvents = true) => {
    await awaitSessionAgentReady(sessionId)
    const state = await orchestrator.getSessionRuntimeState(sessionId, includeEvents !== false)
    if (includeEvents !== false) sessionBadge.reconcileRequests(sessionId, state.events, 'main')
    return state
  })
  ipcMain.handle(IPC.getSessionInfo, async (event, sessionId: unknown) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('invalid_session_id')
    await awaitSessionHydration()
    return orchestrator.getSessionInfo(sessionId)
  })
  ipcMain.handle(IPC.revealSessionInfoFile, async (event, sessionId: unknown, fieldId: unknown) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof sessionId !== 'string' || !sessionId.trim() || typeof fieldId !== 'string') throw new Error('invalid_session_info_request')
    await awaitSessionHydration()
    const info = await orchestrator.getSessionInfo(sessionId)
    shell.showItemInFolder(sessionInfoRevealPath(info, fieldId))
  })
  ipcMain.handle(IPC.refreshNativeSession, async (_e, sessionId: string) => {
    await awaitSessionAgentReady(sessionId)
    return orchestrator.refreshNativeSession(sessionId)
  })

  ipcMain.handle(IPC.enableToolSession, async (event, sessionId: unknown) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('invalid_session_id')
    await awaitSessionHydration()
    return orchestrator.enableToolSession(sessionId)
  })

  // G2-4: archive / unarchive / permanently delete a session.
  handleUserSessionMutation(IPC.archiveSession, async (event, sessionId: string, requestId?: unknown) => {
    const scope = taskActionCancellations.begin(event.sender, requestId)
    try {
      throwIfArchiveAborted(scope.signal)
      await awaitWithAbort(awaitSessionHydration(), scope.signal)
      throwIfArchiveAborted(scope.signal)
      if (orchestrator.getSessionById(sessionId)?.teamBinding) {
        const binding = teams.binding(sessionId)
        if (!binding.leader) throw new Error('team_member_read_only')
        await teams.archive(binding.p.id, true, scope.signal)
        return orchestrator.getSessionById(sessionId)
      }
      return await orchestrator.setArchived(sessionId, true, undefined, scope.signal)
    } finally { scope.end() }
  })
  handleUserSessionMutation(IPC.unarchiveSession, async (_e, sessionId: string) => {
    await awaitSessionHydration()
    if (orchestrator.getSessionById(sessionId)?.teamBinding) { const binding = teams.binding(sessionId); if (!binding.leader) throw new Error('team_member_read_only'); await teams.archive(binding.p.id, false); return orchestrator.getSessionById(sessionId) }
    return orchestrator.setArchived(sessionId, false)
  })
  registerSessionDeletionIpc(ipcMain, { assertTrusted: assertTrustedCapabilitySyncIpc, hydrate: awaitSessionHydration,
    orchestrator, teams, deletingIds: deletingSessionIds, changed: taskBoardChanged })

  // 需求4: rename + pin/unpin a session.
  handleUserSessionMutation(IPC.renameSession, async (_e, sessionId: string, title: string) => {
    await awaitSessionHydration()
    if (orchestrator.getSessionById(sessionId)?.teamBinding) {
      const binding = teams.binding(sessionId)
      if (!binding.leader) throw new Error('team_member_read_only')
      const leaderId = binding.p.memberSessions[binding.p.team.leaderMemberId]
      const next = title.trim().slice(0, 80)
      if (!next) return orchestrator.getSessionById(leaderId)
      teams.rename(binding.p.id, next)
      await taskTitles.rename(leaderId, next)
      return orchestrator.getSessionById(leaderId)
    }
    const session = orchestrator.getSessionById(sessionId)
    if (session && isTaskTitleEligible(session) && !session.readOnly) { await taskTitles.rename(sessionId, title); return session }
    return orchestrator.renameSession(sessionId, title)
  })
  handleUserSessionMutation(IPC.pinSession, async (_e, sessionId: string, pinned: boolean) => {
    await awaitSessionHydration()
    return orchestrator.setPinned(sessionId, pinned)
  })

  handleUserSessionMutation(
    IPC.updateSessionConfig,
    async (_e, sessionId: string, patch: Partial<SessionConfig>) => {
      await awaitSessionAgentReady(sessionId)
      return orchestrator.updateSessionConfig(sessionId, patch)
    }
  )

  handleUserSessionMutation(IPC.providerSwitchPreflight, async (_e, sessionId: string, patch: Partial<SessionConfig>) => {
    await awaitSessionAgentReady(sessionId)
    return orchestrator.providerSwitchPreflight(sessionId, patch)
  })
  handleUserSessionMutation(IPC.providerSwitchExecute, async (_e, sessionId: string, patch: Partial<SessionConfig>) => {
    await awaitSessionAgentReady(sessionId)
    return orchestrator.providerSwitchWithSummary(sessionId, patch)
  })

  handleUserSessionMutation(IPC.respondRequest, async (_e, sessionId: string, requestId: string, answer: unknown) => {
    // 需求3 验证：contextBridge 把 window.uniagent 冻结，渲染层无法劫持 respondRequest
    // 来断言回复形状；e2e 下在主进程侧记录最近一次入参，供测试脚本回读。
    if (e2eEnabled) e2eLastResponse = { sessionId, requestId, answer }
    return respondUniAgentRequest(sessionId,requestId,answer)
  })

  // Doc2: history listing + import/resume.
  ipcMain.handle(IPC.listAgentHistory, async (_e, agentId: string) => {
    return sessionImport('session-list', agentId, 'history-list', async () => {
      await awaitAgentReady(agentId)
      if (e2eLocalAutomationPassthrough && agentId === 'codex') {
        const call = (e2eHistoryCalls.get(agentId) ?? 0) + 1
        e2eHistoryCalls.set(agentId, call)
        await new Promise((resolveDelay) => setTimeout(resolveDelay, call === 1 ? 100 : 250))
        return [{
          id: `e2e-history-${agentId}`,
          title: 'E2E history codex cached',
          cwd: '/tmp/e2e-history',
          updatedAt: 1_700_000_000_000 + call,
          agentId
        }] satisfies SessionSummary[]
      }
      const agent = agents.find((entry) => entry.id === agentId)
      if (agent?.adapter === 'deepseek') return listDeepSeekSessions(agent.bin, undefined, deepseekRuntimeEnv())
      return listAgentHistory(agentId, agent?.bin)
    })
  })
  ipcMain.handle(IPC.importSession, async (
    _e,
    agentId: string,
    nativeId: string,
    mode: SessionImportMode = 'snapshot',
    historyCwd?: string,
    historyTitle?: string
  ) => {
    return sessionImport('session-import', agentId, nativeId, async () => {
      await awaitAgentReady(agentId)
      return orchestrator.importSession(agentId, nativeId, mode, historyCwd, historyTitle)
    })
  })
  // 修复#2 — read-only PREVIEW of a native session: replay its normalized events
  // for a viewer WITHOUT minting an orchestrator Session (so a snapshot never
  // pollutes the sidebar / session list). Returns just the events + cwd/model.
  const warmedHistoryAgents = new Set<string>()
  ipcMain.handle(IPC.previewHistory, async (event, agentId: string, nativeId: string, historyCwd?: string, requestId?: string) => {
    const estimate = createHistoryPreviewProgress(agentId, !warmedHistoryAgents.has(agentId))
    const publish = (progress: HistoryLoadProgress & { percent: number }): void => {
      if (!event.sender.isDestroyed()) event.sender.send(IPC.previewHistoryProgress, { ...progress, requestId })
    }
    const onProgress = typeof requestId === 'string' && requestId.length > 0 && requestId.length <= 128
      ? (progress: HistoryLoadProgress): void => publish(estimate.update(progress))
      : undefined
    const timer = onProgress ? setInterval(() => publish(estimate.value()), 100) : undefined
    return sessionImport('session-preview', agentId, nativeId, async () => {
      try {
        onProgress?.({ phase: 'preparing' })
        await awaitAgentReady(agentId)
        const agent = agents.find((entry) => entry.id === agentId)
        const { events, cwd, model } = await loadSessionEvents(agentId, nativeId, agent?.bin, historyCwd, onProgress)
        onProgress?.({ phase: 'fork-points' })
        const forkPoints = await historyForkPoints(agent, nativeId, events)
        warmedHistoryAgents.add(agentId)
        onProgress?.({ phase: 'rendering' })
        return { events, cwd, model, forkPoints }
      } finally {
        clearInterval(timer)
      }
    })
  })
  // Doc2: cross-agent resume — transplant a native session into another agent's
  // on-disk history, then import + open it under that agent.
  ipcMain.handle(
    IPC.exportNativeSession,
    async (_e, sourceAgentId: string, nativeId: string, targetAgentId: string) => {
      return sessionImport('session-cross-import', sourceAgentId, nativeId, async () => {
        await awaitAgentsReady([sourceAgentId, targetAgentId])
        return orchestrator.exportNativeSession(sourceAgentId, nativeId, targetAgentId)
      })
    }
  )
  // 需求5（外部会话导入并发治理）— fork a read-only imported snapshot into a
  // writable branch, either under the same agent (lossless byte-copy) or into
  // another agent (normalized rebuild, potentially lossy).
  ipcMain.handle(IPC.forkSameSession, async (
    _e,
    agentId: string,
    nativeId: string,
    cwd?: string,
    point?: HistoryForkPoint,
    compatibilityMode?: boolean
  ) => {
    return sessionImport('session-fork', agentId, nativeId, async () => {
      await awaitAgentReady(agentId)
      return orchestrator.forkSameSession(agentId, nativeId, cwd, point, compatibilityMode === true)
    })
  })
  ipcMain.handle(
    IPC.forkCrossSession,
    async (_e, sourceAgentId: string, nativeId: string, targetAgentId: string, point?: HistoryForkPoint) => {
      return sessionImport('session-cross-fork', sourceAgentId, nativeId, async () => {
        await awaitAgentsReady([sourceAgentId, targetAgentId])
        return orchestrator.forkCrossSession(sourceAgentId, nativeId, targetAgentId, point)
      })
    }
  )

  ipcMain.handle(FORK_IPC.preflight, async (event, request: ForkRequest) => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitAgentsReady([request.sourceAgentId, request.targetAgentId])
    await awaitSessionHydration()
    return orchestrator.forkJobs.preflight(request)
  })
  ipcMain.handle(FORK_IPC.start, async (event, planId: string) => {
    assertTrustedCapabilitySyncIpc(event); return orchestrator.forkJobs.start(planId)
  })
  ipcMain.handle(FORK_IPC.get, (event, id: string) => { assertTrustedCapabilitySyncIpc(event); return orchestrator.forkJobs.get(id) })
  ipcMain.handle(FORK_IPC.list, async event => { assertTrustedCapabilitySyncIpc(event); await awaitSessionHydration(); return orchestrator.forkJobs.list() })
  ipcMain.handle(FORK_IPC.cancel, (event, id: string) => { assertTrustedCapabilitySyncIpc(event); return orchestrator.forkJobs.cancel(id) })
  ipcMain.handle(FORK_IPC.retry, (event, id: string, allowMissing: boolean, targetModel?: string) => { assertTrustedCapabilitySyncIpc(event); return orchestrator.forkJobs.retry(id, allowMissing === true, targetModel) })
  ipcMain.handle(FORK_IPC.reveal, async (event, id: string) => {
    assertTrustedCapabilitySyncIpc(event)
    const job = await orchestrator.forkJobs.get(id)
    if (!job) throw new Error('历史资料不存在')
    shell.showItemInFolder(join(job.archivePath, 'AGENTS.md'))
  })

  // Doc10: reconstruct before/after file contents for the side-by-side review.
  ipcMain.handle(IPC.reviewGetFilePair, async (event, req: ReviewFilePairReq) => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionHydration()
    return orchestrator.reviewGetFilePair(req)
  })

  // Doc11: handoff presets (reusable task templates).
  ipcMain.handle(IPC.listPresets, () => presets.list())
  ipcMain.handle(IPC.savePreset, (_e, preset: HandoffPreset) => {
    const saved = presets.save(preset)
    publishHandoffCatalog() // P5: keep the MCP catalog's preset list current.
    return saved
  })
  ipcMain.handle(IPC.deletePreset, (_e, id: string) => {
    const res = presets.remove(id)
    publishHandoffCatalog()
    return res
  })
  ipcMain.handle(IPC.listRoles, (_e, teamScope?: boolean) => buildAgentRoleCatalog(projectRoles(), agents, teamScope === true))
  ipcMain.handle(IPC.saveRole, (_e, role: AgentRole) => saveUniAgentRole(role))
  ipcMain.handle(IPC.deleteRole, (_e, id: string) => deleteUniAgentRole(id))
  // Doc11: self-test the injected handoff MCP server (used by the CDP harness to
  // prove the create_uniagent_task tool is a working MCP server without a live
  // agent). Reports the server path, inbox dir, advertised tools and adapters.
  ipcMain.handle(IPC.handoffSelfTest, () => handoffSelfTest())

  handleUserSessionMutation(IPC.compactSession, async (event, sessionId: string) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('invalid_session_id')
    await awaitSessionAgentReady(sessionId)
    return orchestrator.compactSession(sessionId)
  })

  // Doc5: fetch a sub-agent thread's items for the detail panel (lazy-loaded).
  ipcMain.handle(IPC.subagentItems, async (_e, sessionId: string, agentThreadId: string) => {
    await awaitSessionAgentReady(sessionId)
    return orchestrator.getSubAgentItems(sessionId, agentThreadId)
  })
  handleUserSessionMutation(IPC.subagentCancel, async (_e, sessionId: string, agentThreadId: string) => {
    await awaitSessionAgentReady(sessionId)
    return orchestrator.cancelSubAgent(sessionId, agentThreadId)
  })

  // 需求2（侧边对话 /side）— ephemeral side-branch chat off the main rollout.
  ipcMain.handle(IPC.sideCanOpen, async (_e, sessionId: string) => {
    if (e2eEnabled) return true
    return orchestrator.canOpenSideChat(sessionId)
  })
  handleUserSessionMutation(IPC.sideSend, async (
    _e,
    sessionId: string,
    prompt: string,
    attachments?: Attachment[],
    value?: unknown,
    activatePlan?: boolean,
    bubble?: TurnBubbleInput
  ) => {
    await awaitSessionAgentReady(sessionId)
    const state = orchestrator.getSideState(sessionId)
    const selection = parseNativeTurnSelectionRequest(value)
    const nativeContext = await resolveNativeTurnSelection(state.config.agentId, state.config.workdir, selection)
    return orchestrator.sendSideMessage(sessionId, prompt, attachments, nativeContext, activatePlan === true, sanitizeTurnBubble(bubble))
  })
  handleUserSessionMutation(IPC.sideForceSend, async (
    _e,
    sessionId: string,
    prompt: string,
    attachments?: Attachment[],
    value?: unknown,
    bubble?: TurnBubbleInput
  ) => {
    await awaitSessionAgentReady(sessionId)
    const state = orchestrator.getSideState(sessionId)
    const selection = parseNativeTurnSelectionRequest(value)
    const nativeContext = await resolveNativeTurnSelection(state.config.agentId, state.config.workdir, selection)
    return orchestrator.forceSendSideMessage(sessionId, prompt, attachments, nativeContext, sanitizeTurnBubble(bubble))
  })
  ipcMain.handle(IPC.sideGetState, async (_e, sessionId: string) => {
    return orchestrator.getSideState(sessionId)
  })
  handleUserSessionMutation(IPC.sideUpdateConfig, async (_e, sessionId: string, patch: Partial<SessionConfig>) => {
    return orchestrator.updateSideConfig(sessionId, patch)
  })
  handleUserSessionMutation(IPC.sideSetCollaborationMode, async (_e, sessionId: string, mode: CollaborationModeId) => {
    return orchestrator.setSideCollaborationMode(sessionId, mode)
  })
  handleUserSessionMutation(IPC.sideRunNativeAction, async (_e, sessionId: string, value: unknown) => {
    await awaitSessionAgentReady(sessionId)
    return orchestrator.runSideNativeAction(sessionId, parseNativeThreadAction(value))
  })
  handleUserSessionMutation(IPC.sideCompact, async (_e, sessionId: string) => {
    await awaitSessionAgentReady(sessionId)
    return orchestrator.compactSideChat(sessionId)
  })
  handleUserSessionMutation(IPC.sideRespond, async (_e, sessionId: string, requestId: string, answer: unknown) => {
    const result = await orchestrator.respondSideRequest(sessionId, requestId, answer)
    if (!result.handled) throw new Error('侧边提问已失效或未被 Agent 接受')
  })
  handleUserSessionMutation(IPC.sideDequeue, async (_e, sessionId: string, itemId: string) => {
    return orchestrator.dequeueSideMessage(sessionId, itemId)
  })
  handleUserSessionMutation(IPC.sidePromoteQueue, async (_e, sessionId: string, itemId: string) => {
    return orchestrator.promoteSideMessage(sessionId, itemId)
  })
  handleUserSessionMutation(
    IPC.sideEditQueue,
    async (_e, sessionId: string, itemId: string, prompt: string, attachments?: Attachment[], value?: unknown) => {
      const session = orchestrator.listSessions().find((item) => item.id === sessionId)
      const selection = parseNativeTurnSelectionRequest(value)
      const nativeContext = session
        ? await resolveNativeTurnSelection(session.config.agentId, session.config.workdir, selection)
        : undefined
      const ownedAttachments = session?.config.agentId === 'grok' ? await prepareGrokAttachments(attachments) : attachments
      orchestrator.editSideMessage(sessionId, itemId, prompt, ownedAttachments, nativeContext)
    }
  )
  handleUserSessionMutation(IPC.sideSetQueueEditing, async (_e, sessionId: string, itemId: string | null) => {
    orchestrator.setSideQueueEditing(sessionId, typeof itemId === 'string' ? itemId : null)
  })
  handleUserSessionMutation(IPC.sideInterrupt, async (_e, sessionId: string) => {
    return orchestrator.interruptSide(sessionId)
  })
  ipcMain.handle(IPC.sideGetEvents, async (_e, sessionId: string) => {
    return orchestrator.getSideEvents(sessionId)
  })
  ipcMain.handle(IPC.sideGetStatus, async (_e, sessionId: string) => {
    return orchestrator.getSideStatus(sessionId)
  })
  handleUserSessionMutation(IPC.sideClose, async (_e, sessionId: string) => {
    return orchestrator.closeSideChat(sessionId)
  })
  handleUserSessionMutation(IPC.sidePromote, async (_e, sessionId: string) => {
    await awaitSessionAgentReady(sessionId)
    return orchestrator.promoteSideToSession(sessionId)
  })

  handleUserSessionMutation(COMMENT_IPC.list, (_e, id) => comments.list(id))
  handleUserSessionMutation(COMMENT_IPC.create, (_e, id, selection) => comments.create(id, selection))
  handleUserSessionMutation(COMMENT_IPC.send, (_e, owner, id, text, model, clientTurnKey) => comments.send(owner, id, text, model, sanitizeTurnBubble({ clientTurnKey })?.clientTurnKey))
  handleUserSessionMutation(COMMENT_IPC.stop, (_e, owner, id) => comments.stop(owner, id))
  handleUserSessionMutation(COMMENT_IPC.remove, (_e, owner, id) => comments.remove(owner, id))
  handleUserSessionMutation(COMMENT_IPC.respond, (_e, owner, id, request, answer) => comments.respond(owner, id, request, answer))

  // 选中即评论 / 详情 — ephemeral detail-branch chat explaining a text selection.
  handleUserSessionMutation(IPC.detailExplain, async (_e, sessionId: string, context: DetailExplanationContext) => {
    return detailWindow.open(sessionId, context)
  })
  handleUserSessionMutation(IPC.detailSend, async (_e, sessionId: string, prompt: string, attachments?: Attachment[], bubble?: TurnBubbleInput) => {
    await awaitSessionAgentReady(sessionId)
    return orchestrator.sendDetailMessage(sessionId, prompt, attachments, sanitizeTurnBubble(bubble))
  })
  handleUserSessionMutation(IPC.detailInterrupt, async (_e, sessionId: string) => {
    return orchestrator.interruptDetail(sessionId)
  })
  ipcMain.handle(IPC.detailGetEvents, async (_e, sessionId: string) => {
    return orchestrator.getDetailEvents(sessionId)
  })
  ipcMain.handle(IPC.detailGetStatus, async (_e, sessionId: string) => {
    return orchestrator.getDetailStatus(sessionId)
  })
  handleUserSessionMutation(IPC.detailClose, async (_e, sessionId: string) => {
    detailWindow.close(sessionId)
    return orchestrator.closeDetail(sessionId)
  })
  handleUserSessionMutation(IPC.detailPromote, async (_e, sessionId: string) => {
    return orchestrator.promoteDetailToSide(sessionId)
  })
  handleUserSessionMutation(IPC.detailPromoteSession, async (event, sessionId: string) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('invalid_session_id')
    await awaitSessionAgentReady(sessionId)
    return orchestrator.promoteDetailToSession(sessionId)
  })

  // Doc(变更文件列表改 git-diff 驱动): the workdir's live git change set.
  // 需求一 — an optional `turn` scope returns that turn's frozen artifact instead
  // of the live workspace diff, so pre-existing dirty files never leak into a
  // turn's card/review. Scope-aware orchestrator methods land in the same change
  // set; `rewindOrchestrator` is a typed surface so this shell compiles regardless
  // of ordering (see its declaration).
  ipcMain.handle(IPC.reviewGetChangeSet, async (event, sessionId: string, scope?: ReviewScope) => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionHydration()
    return rewindOrchestrator.reviewGetChangeSet(sessionId, scope)
  })

  // 需求一 — one turn's frozen change summary (native turn id → files/lines) for
  // the change card; null when the turn has no artifact (old history / no files).
  ipcMain.handle(IPC.getTurnArtifactSummary, async (event, sessionId: string, turnId: string) => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionHydration()
    return rewindOrchestrator.getTurnArtifactSummary(sessionId, turnId)
  })

  // 需求三（会话节点回退）— read-only preflight for the confirm dialog + loading.
  ipcMain.handle(IPC.previewSessionRewind, async (event, sessionId: string, beforeTurnId: string) => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionAgentReady(sessionId)
    return rewindOrchestrator.previewSessionRewind(sessionId, beforeTurnId)
  })

  // 需求三 — execute the transactional rewind (reverse-apply files + native fork).
  // Re-validates everything internally; the shell never trusts a stale preview.
  handleUserSessionMutation(IPC.rewindSession, async (event, sessionId: string, beforeTurnId: string) => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionAgentReady(sessionId)
    return rewindOrchestrator.rewindSession(sessionId, beforeTurnId)
  })

  // An explicitly opened external file may supply its parent as the browser
  // root. Relative paths remain confined to that root by the existing guard.
  // 工具能力 → 在文件浏览器中打开：the Skill folder has no session workdir, so an
  // absolute requested root is honored on its own; the path guard still confines
  // navigation to it. (The renderer is already a trusted IPC peer.)
  const fileBrowserRoot = (workdir: string | undefined, requested?: string): string | undefined =>
    typeof requested === 'string' && isAbsolute(requested) ? requested : !workdir ? undefined : requested === undefined ? workdir : undefined
  ipcMain.handle(IPC.fsListDir, async (event, sessionId: string, path: string, requestedRoot?: string) => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionHydration()
    const workdir = orchestrator.listSessions().find((session) => session.id === sessionId)?.config.workdir
    if (e2eEnabled && process.env.UA_E2E_FILE_BROWSER_PASSTHROUGH !== '1' && workdir && !requestedRoot && path === '') {
      return {
        ok: true, root: workdir, dirPath: '',
        entries: [
          { name: 'e2e-folder', path: 'e2e-folder', kind: 'dir', isSymlink: false },
          { name: 'e2e-preview.ts', path: 'e2e-preview.ts', kind: 'file', size: 47, ext: 'ts', isSymlink: false },
          { name: 'e2e-preview.png', path: 'e2e-preview.png', kind: 'file', size: 68, ext: 'png', isSymlink: false },
          { name: 'e2e-large.txt', path: 'e2e-large.txt', kind: 'file', size: 2_000_000, ext: 'txt', isSymlink: false }
        ]
      } satisfies FileBrowserListResult
    }
    return listFileBrowserDir(fileBrowserRoot(workdir, requestedRoot), path)
  })
  ipcMain.handle(
    IPC.fsReadFile,
    async (event, sessionId: string, path: string, options?: FilePreviewOptions, requestedRoot?: string) => {
      assertTrustedCapabilitySyncIpc(event)
      await awaitSessionHydration()
      const workdir = orchestrator.listSessions().find((session) => session.id === sessionId)?.config.workdir
      if (e2eEnabled && process.env.UA_E2E_FILE_BROWSER_PASSTHROUGH !== '1' && workdir && !requestedRoot) {
        if (path === 'e2e-preview.ts') return {
          ok: true, path, kind: 'text', size: 47, language: 'typescript',
          text: 'export const e2eFileBrowser = true\n// fixture\n'
        } satisfies FilePreviewResult
        if (path === 'e2e-preview.png') return {
          ok: true, path, kind: 'image', size: 68,
          dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLzGQAAAABJRU5ErkJggg=='
        } satisfies FilePreviewResult
        if (path === 'e2e-large.txt') {
          return options?.force
            ? { ok: true, path, kind: 'text', size: 2_000_000, language: 'plaintext', text: 'bounded fixture', tooLarge: true, truncated: true, lineLimit: 1_000 }
            : { ok: true, path, kind: 'text', size: 2_000_000, language: 'plaintext', tooLarge: true } satisfies FilePreviewResult
        }
      }
      return readFileForPreview(fileBrowserRoot(workdir, requestedRoot), path, options)
    }
  )
  ipcMain.handle(IPC.fsReadAttachmentImage, async (event, sessionId: string, path: string) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof sessionId !== 'string' || typeof path !== 'string' || !isAbsolute(path)) return null
    await awaitSessionHydration()
    const recorded = isRecordedSessionImagePath(await orchestrator.getEvents(sessionId), path)
    if (!recorded) return null
    const image = await pickedFile(path, { force: true })
    return image.kind === 'image' ? image.previewDataUrl || null : null
  })
  ipcMain.handle(IPC.fsReadNativeImage, async (event, sessionId: string, selector: unknown) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof sessionId !== 'string' || !selector || typeof selector !== 'object' || Array.isArray(selector)) return null
    const value = selector as Record<string, unknown>
    if (Object.keys(value).some(key => !['eventSeq', 'blockIndex', 'toolResult', 'childSessionId'].includes(key)) ||
        !Number.isSafeInteger(value.eventSeq) || Number(value.eventSeq) < 0 ||
        !Number.isSafeInteger(value.blockIndex) || Number(value.blockIndex) < 0 ||
        value.toolResult !== undefined && typeof value.toolResult !== 'boolean' ||
        value.childSessionId !== undefined && (typeof value.childSessionId !== 'string' || !value.childSessionId.trim() ||
          value.childSessionId.trim() !== value.childSessionId || /[\u0000-\u001f\u007f]/.test(value.childSessionId))) return null
    await awaitSessionHydration()
    return orchestrator.readNativeImage(sessionId, { eventSeq: Number(value.eventSeq), blockIndex: Number(value.blockIndex),
      ...(value.toolResult === true ? { toolResult: true } : {}),
      ...(typeof value.childSessionId === 'string' ? { childSessionId: value.childSessionId } : {}) })
  })
  ipcMain.handle(IPC.fsReveal, async (event, sessionId: string, path: string, requestedRoot?: string) => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionHydration()
    const workdir = orchestrator.listSessions().find((session) => session.id === sessionId)?.config.workdir
    const target = await resolveWithinRoot(fileBrowserRoot(workdir, requestedRoot), path)
    if (!target) return
    // Packaged CDP acceptance records the already path-guarded target instead
    // of opening Finder. The opt-in is e2e-only and keeps normal behavior intact.
    if (e2eEnabled && process.env.UA_E2E_FS_REVEAL_LOG) {
      await writeFile(
        process.env.UA_E2E_FS_REVEAL_LOG,
        `${JSON.stringify({ sessionId, path, target })}\n`,
        { flag: 'a', mode: 0o600 }
      )
      return
    }
    shell.showItemInFolder(target)
  })
  ipcMain.handle(IPC.fsOpenHtml, async (event, sessionId: string, path: string, requestedRoot?: string) => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionHydration()
    const workdir = orchestrator.listSessions().find((session) => session.id === sessionId)?.config.workdir
    const target = await resolveHtmlWithinRoot(fileBrowserRoot(workdir, requestedRoot), path)
    if (!target) throw new Error('只能打开当前目录中的 HTML 文件')
    await shell.openExternal(pathToFileURL(target).href)
  })

  // Doc4 需求4: scheduled/automation tasks (local, on-disk scanners only).
  ipcMain.handle(IPC.listAutomations, async (event) => {
    assertTrustedCapabilitySyncIpc(event)
    if (e2eLocalAutomationPassthrough) {
      if (!e2eAutomationListReadyAt) e2eAutomationListReadyAt = Date.now() + 1_200
      const remaining = e2eAutomationListReadyAt - Date.now()
      if (remaining > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, remaining))
    }
    await awaitSessionHydration()
    return [...nativeAutomations.list(), ...await listAutomations()]
  })
  ipcMain.handle(IPC.createAutomation, async (event, input: NativeAutomationInput) => {
    assertTrustedCapabilitySyncIpc(event)
    return createNativeAutomation(input)
  })
  ipcMain.handle(IPC.retryAutomation, async (event, task: AutomationDetail): Promise<AutomationDetail> => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitSessionHydration()
    return nativeAutomations.retry(task)
  })
  ipcMain.handle(
    IPC.setAutomationStatus,
    async (event, target: string | AutomationTask, status: 'active' | 'paused') => {
      assertTrustedCapabilitySyncIpc(event)
      await awaitSessionHydration()
      if (typeof target === 'object' && target?.source === 'uniagent') return nativeAutomations.setStatus(target.id, status)
      return typeof target === 'string' ? setAutomationStatus(target, status) : false
    }
  )

  // 需求1（详情/编辑/删除）— lazy detail load, edit, delete. Local tasks go through
  // the on-disk scanner (path-guarded).
  ipcMain.handle(
    IPC.getAutomationDetail,
    async (event, task: AutomationTask): Promise<AutomationDetail | null> => {
      assertTrustedCapabilitySyncIpc(event)
      await awaitSessionHydration()
      if (task?.source === 'uniagent') return nativeAutomations.get(task.id)
      if (e2eEnabled && !e2eLocalAutomationPassthrough) {
        // Echo the list row back with deterministic detail fields for assertions.
        return {
          ...task,
          reasoningEffort: 'high',
          executionEnvironment: 'local',
          cwds: ['/Users/bytedance/project/cc'],
          createdAt: '1783916401864',
          updatedAt: '1784098076103',
          weekdayOnly: /1-5|MO,TU,WE,TH,FR|仅工作日/.test(task.schedule || '')
        }
      }
      if (!task.path) return null
      return getAutomationDetail(task.path)
    }
  )

  ipcMain.handle(
    IPC.updateAutomation,
    async (event, task: AutomationTask, patch: AutomationEditPatch): Promise<boolean> => {
      assertTrustedCapabilitySyncIpc(event)
      await awaitSessionHydration()
      if (task?.source === 'uniagent') {
        const previous = nativeAutomations.get(task.id)
        if (!previous) return false
        await awaitAgentReady(patch.agentId || previous.agentId)
        const current = nativeAutomations.get(task.id)
        if (!current) return false
        validateNativeAutomation(mergeAutomationPatch(current as NativeAutomationInput, patch))
        return nativeAutomations.update(task.id, patch)
      }
      if (e2eEnabled && !e2eLocalAutomationPassthrough) return true
      if (!task.path) return false
      return updateAutomation(task.path, patch)
    }
  )

  ipcMain.handle(
    IPC.deleteAutomation,
    async (event, task: AutomationTask): Promise<boolean> => {
      assertTrustedCapabilitySyncIpc(event)
      await awaitSessionHydration()
      if (task?.source === 'uniagent') return nativeAutomations.delete(task.id)
      if (e2eEnabled && !e2eLocalAutomationPassthrough) return true
      // Only local tasks (backed by an on-disk automation dir) can be removed.
      if (!task.path) return false
      return deleteAutomation(task.path)
    }
  )

  // Doc5 T2: per-agent last-choice preferences.
  const qoderByokAgent = () => {
    const agent = agents.find(agent => agent.id === 'qoder')
    if (!agent?.installed || agent.incompatible) throw new Error('请先完成 Qoder 安装和连接检测')
    return agent
  }
  ipcMain.handle(QODER_IPC.byokList, event => { assertTrustedCapabilitySyncIpc(event); return listQoderByok(qoderByokAgent().bin) })
  ipcMain.handle(QODER_IPC.byokSave, async (event, input) => {
    assertTrustedCapabilitySyncIpc(event)
    if (orchestrator.hasActiveAgentSessions('qoder')) throw new Error('Qoder 有任务正在运行，请结束后再修改来源')
    await saveQoderByok(qoderByokAgent().bin, input); await refreshDetectedAgent('qoder')
  })
  ipcMain.handle(QODER_IPC.byokDelete, async (event, input) => {
    assertTrustedCapabilitySyncIpc(event)
    if (orchestrator.hasActiveAgentSessions('qoder')) throw new Error('Qoder 有任务正在运行，请结束后再删除来源')
    await deleteQoderByok(qoderByokAgent().bin, input); await refreshDetectedAgent('qoder')
  })
  ipcMain.handle(IPC.getPrefs, async (event) => {
    assertTrustedCapabilitySyncIpc(event)
    if (startupCoreReady) await startupCoreReady
    return agentPrefs = prefs.get()
  })
  ipcMain.handle(IPC.setPrefs, async (event, agentId: string, pref: AgentPref) => {
    assertTrustedCapabilitySyncIpc(event)
    await awaitAgentReady(agentId)
    const next = agentPrefs = prefs.set(agentId, pref)
    mainWindow?.webContents.send(IPC.prefsChanged, next)
    return next
  })
  ipcMain.handle(IPC.getAppSettings, (event) => { assertTrustedCapabilitySyncIpc(event); return appSettings.get() })
  ipcMain.handle(IPC.getRecoveryErrors, (event) => { assertTrustedCapabilitySyncIpc(event); return orchestrator.getRecoveryErrors() })
  ipcMain.handle(IPC.cancelRecovery, (event, sessionId: string) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof sessionId !== 'string') throw new Error('无效会话')
    return orchestrator.cancelErrorRecovery(sessionId)
  })
  
  ipcMain.handle(MODEL_SOURCE_IPC.get, async event => { assertTrustedCapabilitySyncIpc(event); await modelSources.start(); return modelSources.snapshot() })
  ipcMain.handle(MODEL_SOURCE_IPC.quota, async (event, sourceId?: string, force?: boolean) => { assertTrustedCapabilitySyncIpc(event); return modelSources.refreshQuotas(sourceId, force) })
  ipcMain.handle(MODEL_SOURCE_IPC.saveQuota, async (event, input: import('../shared/modelSourceQuota').ModelSourceQuotaSave) => { assertTrustedCapabilitySyncIpc(event); return modelSources.saveQuota(input) })
  ipcMain.handle(MODEL_SOURCE_IPC.save, async (event, input: ModelSourceSave) => { assertTrustedCapabilitySyncIpc(event); await startupCoreReady?.catch(() => {}); return modelSources.save(input) })
  ipcMain.handle(MODEL_SOURCE_IPC.apply, async (event, sourceId?: string) => { assertTrustedCapabilitySyncIpc(event); return modelSources.apply(sourceId) })
  ipcMain.handle(MODEL_SOURCE_IPC.import, async event => { assertTrustedCapabilitySyncIpc(event); return modelSources.discoverImports() })
  ipcMain.handle(MODEL_SOURCE_IPC.query, async (event, input: ModelSourceInput, endpointId: string) => { assertTrustedCapabilitySyncIpc(event); return modelSources.query(input, endpointId) })
  ipcMain.handle(MODEL_SOURCE_IPC.test, async (event, input: ModelSourceInput, endpointId: string, modelId: string) => { assertTrustedCapabilitySyncIpc(event); return modelSources.test(input, endpointId, modelId) })
  ipcMain.handle(MODEL_SOURCE_IPC.reveal, async (event, sourceId: string, endpointId: string, expectedConnection: string) => { assertTrustedCapabilitySyncIpc(event); return modelSources.revealCredential(sourceId, endpointId, expectedConnection) })
  
  ipcMain.handle(CODEX_SOURCE_IPC.get, async event => {
    assertTrustedCapabilitySyncIpc(event)
    await startupCoreReady?.catch(() => {})
    return codexSources.refreshQuotas()
  })
  ipcMain.handle(CLAUDE_SOURCE_IPC.get, async event => {
    assertTrustedCapabilitySyncIpc(event)
    await claudeSources.start()
    return claudeSources.snapshot()
  })
  ipcMain.handle(MODEL_CREDENTIAL_IPC.list, async (event, client: ModelSourceClient) => {
    assertTrustedCapabilitySyncIpc(event)
    await startupCoreReady?.catch(() => {})
    return modelCredentials.list(client)
  })
  ipcMain.handle(MODEL_CREDENTIAL_IPC.import, async (event, client: ModelSourceClient, selection: CredentialSelection) => {
    assertTrustedCapabilitySyncIpc(event)
    await startupCoreReady?.catch(() => {})
    return codexConfigMutations.run(async () => {
      const input = await modelCredentials.resolve(client, selection)
      const service = client === 'claude' ? claudeSources : codexSources
      if (service.snapshot().sources.some(source => source.id === input.id && source.hasKey)) throw new Error('此厂商已有配置，请通过重新导入预览并保存')
      const snapshot = await service.save(input)
      await refreshDetectedAgents('模型配置已更新')
      return snapshot
    })
  })
  ipcMain.handle(CLAUDE_SOURCE_IPC.save, async (event, input: CodexSourceInput) => {
    assertTrustedCapabilitySyncIpc(event)
    await startupCoreReady?.catch(() => {})
    return codexConfigMutations.run(async () => {
      const snapshot = await claudeSources.save(await modelCredentials.input('claude', input))
      await refreshDetectedAgents('Claude 模型配置已更新')
      return snapshot
    })
  })
  ipcMain.handle(CLAUDE_SOURCE_IPC.queryModels, async (event, input: CodexSourceModelQueryInput) => {
    assertTrustedCapabilitySyncIpc(event)
    const resolved = await modelCredentials.input('claude', { ...input, enabled: true, models: ['model-query'] })
    return claudeSources.queryModels(resolved)
  })
  ipcMain.handle(CLAUDE_SOURCE_IPC.test, async (event, input: CodexSourceInput) => {
    assertTrustedCapabilitySyncIpc(event)
    return testClaudeConnection(await claudeSources.draftConnection(await modelCredentials.input('claude', input)))
  })
  ipcMain.handle(CODEX_SOURCE_IPC.refreshQuota, async event => {
    assertTrustedCapabilitySyncIpc(event)
    await startupCoreReady?.catch(() => {})
    return codexSources.refreshQuotas(true)
  })
  ipcMain.handle(CODEX_SOURCE_IPC.queryModels, async (event, value: CodexSourceModelQueryInput) => {
    assertTrustedCapabilitySyncIpc(event)
    await startupCoreReady?.catch(() => {})
    return codexSources.queryModels(await modelCredentials.input('codex', { ...value, enabled: true, models: ['model-query'] }))
  })
  for (const [channel, operation] of [
    [CODEX_SOURCE_IPC.save, (value: CodexSourceInput) => codexSources.save(value)],
    [CODEX_SOURCE_IPC.enabled, (value: boolean) => codexSources.setEnabled(value)],
    [CODEX_SOURCE_IPC.restart, () => codexSources.restart()],
    [CODEX_SOURCE_IPC.migrate, () => codexSources.migrate()]
  ] as const) {
    ipcMain.handle(channel, async (event, value) => {
      assertTrustedCapabilitySyncIpc(event)
      await startupCoreReady?.catch(() => {})
      return codexConfigMutations.run(async () => {
        const resolved = channel === CODEX_SOURCE_IPC.save ? await modelCredentials.input('codex', value) : value
        const snapshot = await (operation as (input: unknown) => ReturnType<CodexSourceService['save']>)(resolved)
        try {
          await refreshDetectedAgents('Codex 来源配置已更新')
        } catch { return { ...snapshot, message: '配置已应用，模型列表刷新失败，请重新检测 Codex' } }
        return snapshot
      })
    })
  }
  ipcMain.handle(IPC.setAppSettings, (event, patch: AppSettingsPatch) => {
    assertTrustedCapabilitySyncIpc(event)
    if('router' in patch)throw new Error('Router 配置请通过专用配置入口保存')
    return patchAppSettings(patch)
  })
  ipcMain.handle(IPC.testTaskTitleGeneration, async (event, input: TaskTitleTrialInput) => {
    assertTrustedCapabilitySyncIpc(event)
    const owner = event.sender.id
    if (!taskTitleTrialSenders.has(owner)) {
      taskTitleTrialSenders.add(owner)
      event.sender.once('destroyed', () => { taskTitleTrialSenders.delete(owner); taskTitleTrials.cancel(owner) })
      event.sender.on('did-start-navigation', (_event, _url, _inPlace, isMainFrame) => { if (isMainFrame) taskTitleTrials.cancel(owner) })
    }
    return taskTitleTrials.run(owner, input)
  })
  ipcMain.handle(IPC.cancelTaskTitleGenerationTest, (event, id: string) => {
    assertTrustedCapabilitySyncIpc(event)
    taskTitleTrials.cancel(event.sender.id, id)
  })
  ipcMain.handle(IPC.getAppVersion, (event) => {
    assertTrustedCapabilitySyncIpc(event)
    return app.getVersion()
  })
  ipcMain.handle(IPC.checkAppUpdate, (event, force: boolean) => {
    assertTrustedCapabilitySyncIpc(event)
    return runAppUpdateCheck(force === true)
  })
  
  ipcMain.handle(PLAN_QUOTA_IPC.get, (event, ...args: unknown[]) => {
    assertTrustedCapabilitySyncIpc(event)
    if (args.length) throw new Error('invalid_plan_quota_request')
    return planQuota.get(appSettings.get().planQuota ?? DEFAULT_PLAN_QUOTA_CONFIG)
  })
  ipcMain.handle(PLAN_QUOTA_IPC.refresh, (event, ...args: unknown[]) => {
    assertTrustedCapabilitySyncIpc(event)
    if (args.length) throw new Error('invalid_plan_quota_request')
    return planQuota.refresh(appSettings.get().planQuota ?? DEFAULT_PLAN_QUOTA_CONFIG)
  })
  ipcMain.handle(IPC.getNativeTokenUsage, async (event, query: KabooUsageQuery): Promise<KabooProfileResult> => {
    assertTrustedCapabilitySyncIpc(event)
    // Native usage reads real on-disk agent history; the e2e harness isolates HOME
    // so this simply returns an empty profile there rather than a fixture.
    const started = Date.now()
    const result = await getNativeTokenUsage(query)
    logTokenUsage('native', 'ipc', {
      query,
      durationMs: Date.now() - started,
      ...('unavailable' in result
        ? { unavailable: result.reason }
        : {
            stats: result.stats,
            tools: result.toolBreakdown,
            ...(query?.period === 'day' ? { hourlyTrend: result.hourlyTrend, dailyTrend: result.dailyTrend } : {})
          })
    })
    return result
  })
  ipcMain.handle(IPC.logTokenUsage, (event, entry: { event?: unknown; data?: unknown } | undefined) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof entry?.event === 'string' && entry.event.length <= 120) {
      logTokenUsage('renderer', entry.event, entry.data)
    }
  })
  ipcMain.handle(IPC.refreshNativeTokenUsage, (event) => {
    assertTrustedCapabilitySyncIpc(event)
    refreshNativeTokenUsage()
  })
  ipcMain.handle(IPC.getCodexRateLimits, async (event, force: unknown = false) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof force !== 'boolean') throw new Error('invalid_codex_quota_request')
    if (!force) return getCodexRateLimits()
    await startupCoreReady?.catch(() => {})
    if (isQuitting) return null
    const codex = agents.find(agent => agent.id === 'codex' && agent.installed !== false)
    if (!codex) return null
    const snapshot = await refreshCodexRateLimits(codex.bin)
    agentQuota.remember('codex', snapshot, agents)
    mainWindow?.webContents.send(IPC.codexRateLimitsChanged, snapshot)
    return snapshot
  })
  ipcMain.handle(IPC.getClaudeRateLimits, (event) => {
    assertTrustedCapabilitySyncIpc(event)
    return getClaudeRateLimits()
  })
  ipcMain.handle(IPC.getGrokQuota, async (event, force: unknown = false) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof force !== 'boolean') throw new Error('invalid_grok_quota_request')
    // Account billing uses Grok's official extension independently of chat capabilities.
    await startupProtocolSettled?.catch(() => {})
    if (isQuitting) return null
    const grok = agents.find(agent => agent.adapter === 'grok' && agent.installed !== false)
    return grokQuota.get(grok?.bin, force)
  })
  ipcMain.handle(IPC.getAgentQuota, async (event, agentId: unknown, force: unknown = false, providerId: unknown = undefined) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof agentId !== 'string' || !agentId || agentId.length > 512 || typeof force !== 'boolean' || providerId !== undefined && (typeof providerId !== 'string' || !providerId || providerId.length > 512)) throw new Error('invalid_agent_quota_request')
    await startupProtocolSettled?.catch(() => {})
    if (isQuitting) return null
    const agent = quotaEligibleAgents().find(item => item.id === agentId)
    return agent ? agentQuota.get(agent, force, providerId as string | undefined) : null
  })
  ipcMain.handle(IPC.getCachedAgentQuotas, async (event, providerId: unknown = undefined) => {
    assertTrustedCapabilitySyncIpc(event)
    if (providerId !== undefined && (typeof providerId !== 'string' || !providerId || providerId.length > 512)) throw new Error('invalid_agent_quota_request')
    if (isQuitting) return []
    return agentQuota.getCachedSnapshots(quotaEligibleAgents(), providerId as string | undefined)
  })
  ipcMain.handle(ZCODE_IPC.quota, async (event, force: unknown = false, providerId: unknown = undefined) => {
    assertTrustedCapabilitySyncIpc(event)
    if (typeof force !== 'boolean' || providerId !== undefined && (typeof providerId !== 'string' || !providerId || providerId.length > 512)) throw new Error('invalid_zcode_quota_request')
    await startupProtocolSettled?.catch(() => {})
    if (isQuitting || !agents.some(agent => agent.adapter === 'zcode' && agent.installed !== false)) return null
    return zcodeQuota.get(providerId as string | undefined, force)
  })
  ipcMain.handle(IPC.getLifecycleMetrics, () => appSettings.metrics())

  ipcMain.handle(IPC.feishuInstall, async event => {
    assertTrustedCapabilitySyncIpc(event)
    if (isQuitting) throw new Error('应用正在退出')
    if (sessionFeishuInstaller || sessionFeishuManualBinding || appSettings.get().feishu?.appId) return sessionFeishuStatus()
    const installer = new FeishuInstaller({
      onProgress: progress => {
        if (sessionFeishuInstaller !== installer) return
        sessionFeishuInstallProgress = progress
        mainWindow?.webContents.send(IPC.feishuInstallProgress, sessionFeishuStatus())
      },
      persist: (appId,appSecret,signal) => saveFeishuCredentials('feishu', { appId,appSecret }, signal),
      startBridge: startFeishuBridgeWhenReady
    })
    sessionFeishuInstaller = installer
    const flight = installer.installFromBrowser()
    sessionFeishuInstallFlight = flight
    try {
      await flight
    } catch (error) {
      const message = error instanceof Error ? error.message : '配置失败，请重试'
      feishuBridge.setPhase(message === '已取消配置' ? 'idle' : 'failed', message === '已取消配置' ? undefined : message)
      throw error
    } finally {
      if (sessionFeishuInstaller === installer) {
        sessionFeishuInstaller = undefined; sessionFeishuInstallFlight = undefined; sessionFeishuInstallProgress = undefined
        mainWindow?.webContents.send(IPC.feishuInstallProgress, sessionFeishuStatus())
      }
    }
    if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus() }
    return sessionFeishuStatus()
  })
  ipcMain.handle(IPC.feishuCancelInstall, async event => {
    assertTrustedCapabilitySyncIpc(event)
    if (sessionFeishuInstallProgress?.phase === 'awaiting-login') return sessionFeishuStatus()
    sessionFeishuInstaller?.cancel()
    await sessionFeishuInstallFlight?.catch(() => {})
    return sessionFeishuStatus()
  })
  ipcMain.handle(IPC.feishuBind, async (event, input: import('../shared/assistant').AssistantFeishuInput) => {
    assertTrustedCapabilitySyncIpc(event)
    if (sessionFeishuInstaller || sessionFeishuManualBinding) throw new Error('请先完成或取消机器人配置')
    if (appSettings.get().feishu?.appId) throw new Error('请先断开当前机器人再重新配置')
    sessionFeishuManualBinding = true
    sessionFeishuInstallProgress = { phase: 'awaiting-login', message: '正在验证机器人并连接…' }
    mainWindow?.webContents.send(IPC.feishuInstallProgress, sessionFeishuStatus())
    try {
      await saveFeishuCredentials('feishu', input)
      await startFeishuBridgeWhenReady()
    } finally {
      sessionFeishuManualBinding = false
      sessionFeishuInstallProgress = undefined
      mainWindow?.webContents.send(IPC.feishuInstallProgress, sessionFeishuStatus())
    }
    return sessionFeishuStatus()
  })
  ipcMain.handle(IPC.feishuStatus, event => {
    assertTrustedCapabilitySyncIpc(event)
    return sessionFeishuStatus()
  })
  ipcMain.handle(IPC.feishuStop, async event => {
    assertTrustedCapabilitySyncIpc(event)
    if (sessionFeishuInstaller || sessionFeishuManualBinding) throw new Error('请先完成或取消机器人配置')
    appSettings.set({ feishu: { enabled: false, appId: '', appSecret: '', botName: '' } })
    if (appSettings.get().feishu?.appId) throw new Error('断开未能保存，请重试')
    await feishuBridge.stop()
    feishuBridge.setPhase('idle')
    return sessionFeishuStatus()
  })
  ipcMain.handle(IPC.feishuScanGroups, () => feishuBridge.scanGroups())
  ipcMain.handle(IPC.feishuBeginNotificationBinding, (event, input: import('../shared/types').FeishuNotificationBinding) => {
    assertTrustedCapabilitySyncIpc(event)
    return feishuBridge.beginNotificationBinding(input)
  })
  ipcMain.handle(IPC.feishuCancelNotificationBinding, event => {
    assertTrustedCapabilitySyncIpc(event)
    return feishuBridge.cancelNotificationBinding()
  })
  ipcMain.handle(IPC.feishuUnbindNotificationTarget, event => {
    assertTrustedCapabilitySyncIpc(event)
    return feishuBridge.unbindNotificationTarget()
  })

  ipcMain.handle(IPC.listDiagnostics, (event) => {
    assertTrustedCapabilitySyncIpc(event)
    return diagnostics.list()
  })
  ipcMain.handle(IPC.getQueueWaitQuality, (event, query: unknown) => {
    assertTrustedCapabilitySyncIpc(event)
    return orchestrator.getQueueWaitQuality(parseQueueWaitQualityQuery(query))
  })
  ipcMain.handle(IPC.copyQueueWaitQuality, (event, query: unknown) => {
    assertTrustedCapabilitySyncIpc(event)
    const report = orchestrator.getQueueWaitQuality(parseQueueWaitQualityQuery(query))
    clipboard.writeText(JSON.stringify({
      metric: '每段首次预估与实际剩余等待比较；errorMs = 预估 - 实际，取消及缺失结果不计误差。时间单位为毫秒。',
      ...report
    }, null, 2))
  })
  ipcMain.handle(IPC.openQueueWaitQualityLogs, async (event) => {
    assertTrustedCapabilitySyncIpc(event)
    const directory = dirname(orchestrator.getQueueWaitQuality().logPath)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const error = await shell.openPath(directory)
    if (error) throw new Error(error)
  })
  ipcMain.handle(IPC.clearDiagnostics, (event) => {
    assertTrustedCapabilitySyncIpc(event)
    diagnostics.clear()
  })
  ipcMain.handle(IPC.removeDiagnostics, (event, ids: unknown) => {
    assertTrustedCapabilitySyncIpc(event)
    if (!Array.isArray(ids) || ids.length > 500 || ids.some((id) => typeof id !== 'string' || id.length > 100)) {
      throw new Error('invalid_diagnostic_ids')
    }
    diagnostics.remove(ids)
  })
  ipcMain.handle(IPC.copyDiagnosticsReport, (event, ids?: unknown) => {
    assertTrustedCapabilitySyncIpc(event)
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > 500 || ids.some((id) => typeof id !== 'string' || id.length > 100))) {
      throw new Error('invalid_diagnostic_ids')
    }
    const report = diagnostics.formatReport(ids as string[] | undefined)
    clipboard.writeText(report)
    return report
  })
  ipcMain.handle(IPC.reportDiagnostic, (event, input: unknown) => {
    assertTrustedCapabilitySyncIpc(event)
    if (!input || typeof input !== 'object' || Array.isArray(input)) return
    const issue = input as Record<string, unknown>
    if (typeof issue.source !== 'string' || typeof issue.code !== 'string' || typeof issue.message !== 'string') return
    if (issue.source === 'renderer-performance' && ['renderer_long_tasks', 'renderer_performance_snapshot'].includes(issue.code)) {
      performanceMonitor?.rendererSample(issue.sample, issue.code === 'renderer_long_tasks')
      return
    }
    diagnostics.record({
      category: 'app_runtime',
      level: issue.level === 'warn' ? 'warn' : 'error',
      source: issue.source.slice(0, 80),
      code: issue.code.slice(0, 80),
      agentId: 'app',
      message: issue.message.slice(0, 2000),
      sample: runtimeDiagnosticSample(
        issue.sample !== undefined
          ? issue.sample
          : typeof issue.stack === 'string' ? issue.stack.slice(0, 20_000) : issue.message,
        { appVersion: app.getVersion(), rendererSource: issue.source.slice(0, 80) }
      )
    })
  })

  ipcMain.handle(IPC.pickDirectory, async () => {
    const res = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openDirectory', 'createDirectory']
    })
    return res.canceled ? null : res.filePaths[0]
  })

  // 计时胶囊重构 — while the summary dock is pinned it takes real layout width,
  // so the window's minimum width grows by the dock width (clamped 0–480). When
  // the current window is narrower than the new minimum, grow it once.
  ipcMain.handle(IPC.setSummaryDockWidth, (_event, extra: unknown) => {
    const win = mainWindow
    if (!win || win.isDestroyed()) return
    const add = typeof extra === 'number' && Number.isFinite(extra)
      ? Math.min(480, Math.max(0, Math.round(extra)))
      : 0
    const minWidth = 1024 + add
    win.setMinimumSize(minWidth, 640)
    if (add > 0) {
      const [width, height] = win.getSize()
      if (width < minWidth) win.setSize(minWidth, height)
    }
  })

  // Doc4 需求3: attach files (multi-select) from disk.
  ipcMain.handle(IPC.pickFiles, async () => {
    const res = await dialog.showOpenDialog(mainWindow!, {
      properties: ['openFile', 'multiSelections']
    })
    return res.canceled ? [] : Promise.all(res.filePaths.map((path) => pickedFile(path)))
  })

  // Doc4 需求3: persist a clipboard image so it can be attached. It lives under
  // userData (not tmpdir) so a queued image survives an App restart — the queue's
  // durable FIFO now carries images, and OS temp cleanup must not orphan them.
  ipcMain.handle(IPC.saveClipboardImage, async (event, dataUrl?: unknown) => {
    assertTrustedCapabilitySyncIpc(event)
    if (dataUrl !== undefined && (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/'))) return null
    let img: Electron.NativeImage
    try {
      img = dataUrl ? nativeImage.createFromDataURL(dataUrl) : clipboard.readImage()
    } catch {
      return null
    }
    if (img.isEmpty()) return null
    const dir = join(resolveUserDataHome(), 'clipboard-images')
    await mkdir(dir, { recursive: true })
    const path = join(dir, `clip-${Date.now()}.png`)
    await writeFile(path, img.toPNG())
    return { path, name: path.split('/').pop() || 'clipboard.png', kind: 'image', mime: 'image/png' }
  })

  // 图片详情: copy the image the user is looking at onto the OS clipboard so it
  // can be pasted elsewhere. The renderer only ever hands over the data URL it is
  // already showing, so no filesystem access is involved. Returns success so the
  // menu can confirm the copy.
  ipcMain.handle(IPC.copyImageToClipboard, (event, dataUrl: unknown) => {
    assertTrustedCapabilitySyncIpc(event)
    return copyClipboardImage(dataUrl, { decode: value => nativeImage.createFromDataURL(value), write: image => clipboard.writeImage(image) }, sample => {
      performanceMonitor?.record('clipboard_image_copy', sample)
      if (sample.outcome !== 'copied') recordRuntime('clipboard', 'image_copy_failed',
        `图片复制失败（${sample.outcome}）`, 'warn', undefined, 'app', sample)
    })
  })

  ipcMain.handle(IPC.openExternal, (_e, url: string) => {
    if (!isTrustedExternalUrl(url)) throw new Error('不支持打开此链接协议')
    return shell.openExternal(url)
  })
}

/**
 * Doc11 — materialize a handoff request (dropped into the inbox by the
 * create_uniagent_task MCP tool) into a real UniAgent session. Resolves a
 * referenced preset (by id or name) for its agent/model/effort/permission/prompt
 * defaults, then falls back to the request's own fields, then to sensible
 * defaults (the request's target agent must exist / be installed). The prompt is
 * the request's prompt prefixed with the preset's template when both are present.
 */
// sessionId → handoff id for wait=true requests. Live state is refreshed so the
// MCP server can distinguish a healthy long task from a stale/crashed process.
const handoffWaits = new Map<string, string>()
// 追问 — taskId → materialized session id, so a followup create_uniagent_task
// (followupTaskId set) can resolve the original task's session and continue it.
const handoffSessions = new Map<string, string>()
// Fix#4 — handoff id → caller session id, for wait=true handoffs whose caller
// session we flagged with `waitingForHandoff`. Consumed at terminal state to
// clear the caller's "等待中" status line.
const handoffCallers = new Map<string, string>()
// taskId → first line of the dispatched prompt, so a poll-driven「等待」line can
// name the task even when the caller is not the session that created it.
const handoffLabels = new Map<string, string>()
// session id → MCP stop requests waiting for the provider to acknowledge the
// hard interrupt. Their cards are emitted only after a real terminal status.
const handoffStops = new Map<string, { id: string; taskId: string }[]>()
setInterval(() => {
  for (const [sessionId, handoffId] of handoffWaits) {
    const session = orchestrator.getSessionById(sessionId)
    if (!session) continue
    // Keep the latest reply in the heartbeat too so a get_uniagent_task poll
    // between statusChange events still sees the current最新回复 (not empty).
    writeHandoffResult(handoffId, {
      status: session.status,
      text: handoffTaskStore.latestReply(handoffId) ?? orchestrator.latestAgentMessageText(sessionId),
      sessionId,
      ...handoffTargetMetadata(session)
    })
  }
}, 30_000).unref()

/** Fix#4 — first non-empty line of a prompt, trimmed to a badge-friendly length. */
function firstLine(text: string): string {
  const line = (text || '').split('\n').map((s) => s.trim()).find(Boolean) || '任务'
  return line.length > 40 ? line.slice(0, 39) + '…' : line
}

/**
 * Publish a confirmed create/followup milestone into the CALLER's event stream.
 *
 * ACP clients never forward the MCP reply text (Antigravity completes a successful
 * tools/call with `content: null`), so the renderer cannot learn the task id from
 * the tool result. The main process already knows it, and `handoff_end` proves this
 * channel works for every provider — `handoff_start` is its counterpart.
 */
function recordHandoffStartNotice(input: {
  callerSessionId?: string
  taskId: string
  targetSessionId: string
  agentId?: string
  agentName?: string
  roleName?: string
  followup?: boolean
  prompt: string
}): void {
  if (!input.callerSessionId) return
  const caller = orchestrator.getSessionById(input.callerSessionId)
  if (!caller || caller.id === input.targetSessionId) return
  handoffLabels.set(input.taskId, firstLine(input.prompt))
  const followup = input.followup === true
  void orchestrator.recordHandoffNotice({
    sessionId: caller.id,
    seq: 0,
    ts: Date.now(),
    type: 'system_notice',
    state: 'success',
    payload: {
      id: `handoff-start:${input.taskId}`,
      kind: 'handoff_start',
      taskId: input.taskId,
      targetSessionId: input.targetSessionId,
      agentId: input.agentId,
      agentName: input.agentName,
      ...(input.roleName ? { roleName: input.roleName } : {}),
      followup,
      delivery: followup ? 'delivered' : 'started',
      prompt: firstLine(input.prompt)
    }
  }).catch(error => recordRuntime('handoff', 'handoff_start_event_failed', error))
}

/**
 * A poll-driven wait (`uniagent_task(action=get, wait=true)`) never passed through
 * the create/followup branches, so the caller was never flagged. The MCP server now
 * announces each observe window here; the terminal statusChange clears it again.
 */
function materializeHandoffObserve(req: HandoffObserveReq): void {
  if (req.active !== true) return
  const caller = req.callerSessionId ? orchestrator.getSessionById(req.callerSessionId) : undefined
  if (!caller || !req.taskId) return
  const targetSessionId = handoffSessions.get(req.taskId) || ''
  const target = targetSessionId ? orchestrator.getSessionById(targetSessionId) : undefined
  const agentId = target?.config.agentId
  caller.waitingForHandoff = {
    handoffId: req.taskId,
    awaitedSessionId: target?.id || '',
    agentId: agentId || '',
    agentName: agents.find((candidate) => candidate.id === agentId)?.name || agentId || '任务',
    label: handoffLabels.get(req.taskId) || '任务'
  }
  handoffCallers.set(req.taskId, caller.id)
  mainWindow?.webContents.send(IPC.sessionUpdated, { session: caller, hasLiveStreamer: false })
}

function handoffTargetMetadata(session?: Session): Pick<import('./handoff').HandoffResult, 'targetAgent'> {
  if (!session) return {}
  const base = agents.find((candidate) => candidate.id === session.config.agentId)
  if (!base) return {}
  const effective = agentForSession(base, session)
  const capabilities = effective.capabilities
  return {
    targetAgent: {
      id: effective.id,
      name: effective.name,
      adapter: effective.adapter,
      protocol: capabilities.protocol,
      capabilities: {
        steer: capabilities.steer === true,
        followup: capabilities.followup === true,
        sessionFork: capabilities.sessionFork === true,
        sessionForkAtTurn: capabilities.sessionForkAtTurn === true,
        crossAgentFork: capabilities.crossAgentFork === true,
        sideChat: capabilities.sideChat === true,
        structuredSubagents: capabilities.structuredSubagents === true,
        formElicitation: capabilities.formElicitation === true,
        freeTextElicitation: capabilities.freeTextElicitation === true,
        nativeGoal: capabilities.nativeGoal === true,
        nativeReview: capabilities.nativeReview === true,
        structuredUsage: capabilities.structuredUsage === true,
        capabilityInventory: capabilities.capabilityInventory === true,
        additionalDirectoriesNew: capabilities.additionalDirectoriesNew === true,
        additionalDirectoriesResume: capabilities.additionalDirectoriesResume === true
      }
    }
  }
}

function materializeHandoffStop(req: HandoffStopReq): void {
  const fail = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error)
    writeHandoffResult(req.id, { status: 'error', text: message, sessionId: req.targetSessionId, taskId: req.taskId })
    recordRuntime('handoff', 'handoff_stop_failed', error)
  }
  try {
    if (!req.id || !req.taskId || !req.targetSessionId) throw new Error('invalid_stop_request')
    const targetSessionId = handoffSessions.get(req.taskId) || req.targetSessionId
    const target = orchestrator.getSessionById(targetSessionId)
    if (!target) throw new Error(`stop_task_not_found: ${req.taskId}`)
    if (!['running', 'queued', 'awaiting-approval'].includes(target.status)) {
      throw new Error(`stop_task_not_running: ${req.taskId} (status=${target.status})`)
    }
    const requests = handoffStops.get(target.id) || []
    requests.push({ id: req.id, taskId: req.taskId })
    handoffStops.set(target.id, requests)
    writeHandoffResult(req.id, {
      status: 'stopping',
      text: '',
      sessionId: target.id,
      taskId: req.taskId
    })
    orchestrator.interrupt(target.id)
  } catch (error) {
    const pending = handoffStops.get(req.targetSessionId)
    if (pending) {
      const next = pending.filter((request) => request.id !== req.id)
      if (next.length) handoffStops.set(req.targetSessionId, next)
      else handoffStops.delete(req.targetSessionId)
    }
    fail(error)
  }
}

function materializeHandoff(req: HandoffInboxReq): void {
  // Only some inbox variants carry a target session; team ownership still has
  // to be rejected before any variant-specific work happens.
  const targetSessionId = 'targetSessionId' in req && typeof req.targetSessionId === 'string' ? req.targetSessionId : ''
  if (orchestrator.getSessionById(req.callerSessionId || '')?.teamBinding || orchestrator.getSessionById(targetSessionId)?.teamBinding) {
    if (req.id) writeHandoffResult(req.id, { status: 'error', text: 'team_session_requires_team_tools', sessionId: targetSessionId })
    return
  }
  if (req.action === 'observe') {
    materializeHandoffObserve(req)
    return
  }
  if (req.action === 'stop') {
    materializeHandoffStop(req)
    return
  }
  const waiting = req.wait === true && !!req.id
  // 需求(任务状态查询) — every handoff with an id gets its status/最新回复 mirrored to
  // the results file so get_uniagent_task can be polled even for fire-and-forget
  // (wait=false) tasks. `waiting` still gates the caller-blocking behaviors below.
  const tracked = !!req.id
  const failMaterialize = (error: unknown): never => {
    const message = error instanceof Error ? error.message : String(error)
    if (tracked && req.id) {
      writeHandoffResult(req.id, { status: 'error', text: message, sessionId: req.targetSessionId || '' })
      for (const [sessionId, taskId] of handoffWaits) {
        if (taskId === req.id) handoffWaits.delete(sessionId)
      }
    }
    throw error instanceof Error ? error : new Error(message)
  }

  try {
    validateHandoffTaskRequest(req)
    if (req.id && !req.force && !handoffTaskStore.begin(req.id, req.followupTaskId, req.targetSessionId, req.callerSessionId)) return

    // 追问 — continue an existing task's session with prompt as a follow-up turn
    // instead of creating a new session. Ignores all config fields.
    if (req.followupTaskId) {
      if (!req.id) throw new Error('followup_request_id_missing')
      const targetSessionId = handoffSessions.get(req.followupTaskId) || req.targetSessionId
      const target = targetSessionId ? orchestrator.getSessionById(targetSessionId) : undefined
      if (!target) throw new Error(`followup_task_not_found: ${req.followupTaskId}`)
      if (req.force) {
        if (target.status !== 'running') {
          throw new Error(`force_send_requires_running_task: ${req.followupTaskId} (status=${target.status})`)
        }
        void orchestrator.forceSendStrict(target.id, req.prompt).then(() => {
          writeHandoffResult(req.id!, {
            status: 'delivered',
            text: '',
            sessionId: target.id,
            taskId: req.followupTaskId,
            ...handoffTargetMetadata(target),
            delivery: 'force-delivered'
          })
        }).catch((error) => {
          writeHandoffResult(req.id!, {
            status: 'error',
            text: error instanceof Error ? error.message : String(error),
            sessionId: target.id,
            taskId: req.followupTaskId,
            ...handoffTargetMetadata(target)
          })
          recordRuntime('handoff', 'handoff_force_send_failed', error)
        })
        return
      }
      const finished = ['idle', 'completed', 'error', 'cancelled', 'interrupted'].includes(target.status)
      if (!finished || handoffWaits.has(target.id)) {
        throw new Error(`followup_task_not_finished: ${req.followupTaskId} (status=${target.status})`)
      }
      const agent = agents.find((a) => a.id === target.config.agentId)
      handoffWaits.set(target.id, req.id)
      handoffSessions.set(req.id, target.id)
      writeHandoffResult(req.id, { status: 'queued', text: '', sessionId: target.id, ...handoffTargetMetadata(target) })
      if (waiting && req.id && req.callerSessionId) {
        const caller = orchestrator.getSessionById(req.callerSessionId)
        if (caller) {
          handoffCallers.set(req.id, caller.id)
          caller.waitingForHandoff = {
            handoffId: req.id,
            awaitedSessionId: target.id,
            agentId: target.config.agentId,
            agentName: agent?.name || target.config.agentId,
            label: firstLine(req.prompt)
          }
          mainWindow?.webContents.send(IPC.sessionUpdated, { session: caller, hasLiveStreamer: false })
        }
      }
      mainWindow?.webContents.send(IPC.sessionUpdated, { session: target, hasLiveStreamer: false })
      void orchestrator.sendMessage(target.id, req.prompt, undefined, undefined, false, { source: 'mcp' }, false).then(() => {
        writeHandoffResult(req.id!, {
          status: target.status,
          text: handoffTaskStore.latestReply(req.id!) ?? orchestrator.latestAgentMessageText(target.id),
          sessionId: target.id,
          ...handoffTargetMetadata(target),
          delivery: 'delivered',
          label: firstLine(req.prompt)
        })
        recordHandoffStartNotice({
          callerSessionId: req.callerSessionId,
          taskId: req.id!,
          targetSessionId: target.id,
          agentId: target.config.agentId,
          agentName: agent?.name,
          followup: true,
          prompt: req.prompt
        })
      }).catch((error) => {
        if (req.id && handoffWaits.get(target.id) === req.id) handoffWaits.delete(target.id)
        if (req.id) {
          const callerId = handoffCallers.get(req.id)
          handoffCallers.delete(req.id)
          const caller = callerId ? orchestrator.getSessionById(callerId) : undefined
          if (caller?.waitingForHandoff?.handoffId === req.id) {
            caller.waitingForHandoff = undefined
            mainWindow?.webContents.send(IPC.sessionUpdated, { session: caller, hasLiveStreamer: false })
          }
          writeHandoffResult(req.id, {
            status: 'error',
            text: error instanceof Error ? error.message : String(error),
            sessionId: target.id,
            ...handoffTargetMetadata(target)
          })
        }
        recordRuntime('handoff', 'handoff_followup_failed', error)
      })
      return
    }

    const preset = req.preset
      ? presets.list().find((p) => p.id === req.preset || p.name === req.preset)
      : undefined

    if (req.role) {
      const callerSession = req.callerSessionId
        ? orchestrator.getSessionById(req.callerSessionId)
        : undefined
      const { agent, config } = resolveAgentRoleInvocation({
        roleId: req.role,
        roles: projectRoles(),
        agents,
        callerSessionProjectId: callerSession?.config.projectId,
        callerSessionWorkdir: callerSession?.config.workdir,
        callerWorkdir: req.callerWorkdir
      })
      // Resolve the FINAL target (fixed role project or caller fallback) before
      // creating anything, then apply the same archived-project/requirement guard
      // as the plain handoff path.
      const roleTarget = resolveSessionConfig({ ...config, requirementId: callerSession?.config.requirementId }, true)
      assertHandoffTargetAvailable(roleTarget, { project: (projectId) => projects.get(projectId), requirement: (requirementId) => requirements.get(requirementId) })
      const session = orchestrator.createSession(roleTarget, req.prompt, undefined, {
        handoffId: req.id,
        handoffWaiting: waiting
      })
      if (tracked && req.id) {
        handoffSessions.set(req.id, session.id)
        writeHandoffResult(req.id, {
          status: session.status,
          text: handoffTaskStore.latestReply(req.id) ?? orchestrator.latestAgentMessageText(session.id),
          sessionId: session.id,
          ...handoffTargetMetadata(session),
          delivery: 'started',
          label: firstLine(req.prompt)
        })
        recordHandoffStartNotice({
          callerSessionId: req.callerSessionId,
          taskId: req.id,
          targetSessionId: session.id,
          agentId: agent.id,
          agentName: agent.name,
          roleName: config.roleSnapshot?.name,
          prompt: req.prompt
        })
      }
      if (waiting && req.id && req.callerSessionId) {
        const caller = orchestrator.getSessionById(req.callerSessionId)
        if (caller) {
          handoffCallers.set(req.id, caller.id)
          caller.waitingForHandoff = {
            handoffId: req.id,
            awaitedSessionId: session.id,
            agentId: agent.id,
            agentName: agent.name,
            label: firstLine(req.prompt)
          }
          mainWindow?.webContents.send(IPC.sessionUpdated, { session: caller, hasLiveStreamer: false })
        }
      }
      mainWindow?.webContents.send(IPC.sessionCreated, session)
      return
    }

    // Resolve the target agent: explicit req.agent → preset.agentId → first
    // installed agent. Reject explicitly if nothing is installed.
    const wantId = req.agent || preset?.agentId
    const installed = agents.filter((a) => a.lifecycle?.availability === 'available')
    const agent = wantId
      ? installed.find((a) => a.id === wantId || a.adapter === wantId)
      : installed[0]
    if (!agent) throw new Error(wantId ? `agent_unavailable: ${wantId}` : 'no_available_agent')

    // Prompt = preset template (if any) + the request's prompt.
    const parts = [preset?.prompt?.trim(), req.prompt.trim()].filter(Boolean)
    const prompt = parts.join('\n\n')

    const wantPerm = req.permission || preset?.permissionMode
    const permissionMode = resolveAgentPermission(agent, wantPerm)

    const model = agent.capabilities.modelSelect
      ? req.model || preset?.model || agent.defaultModel || agent.models[0]?.id
      : undefined
    const depth = req.effort || preset?.effort
    const chosenModel = agent.models.find(candidate => candidate.id === model)
    if (agent.adapter === 'zcode' && (!chosenModel?.zcodeSelection || depth && !chosenModel.thinkingOptions?.includes(depth))) throw new Error('ZCode 模型或思考深度已不可用')
    const config: SessionConfig = {
      agentId: agent.id,
      model,
      effort: agent.adapter === 'zcode' ? undefined : depth as SessionConfig['effort'],
      ...(agent.adapter === 'zcode' && chosenModel?.zcodeSelection ? { zcodeModelSelection: { ...chosenModel.zcodeSelection,
        ...(depth ? { options: { reasoningLevel: depth } } : {}) } } : {}),
      ...(req.projectId ? { projectId: req.projectId } : {}),
      workdir: req.workdir || '',
      permissionMode
    }
    // 需求5 — a wait=true handoff blocks its caller until this session ends. Mark
    // the session so the sidebar shows a clickable「等待中」badge, and record the
    // handoff id so the terminal statusChange writes the result回传 file.
    const targetConfig = resolveSessionConfig({ ...config, requirementId: req.callerSessionId ? orchestrator.getSessionById(req.callerSessionId)?.config.requirementId : undefined }, true)
    assertHandoffTargetAvailable(targetConfig, { project: (projectId) => projects.get(projectId), requirement: (requirementId) => requirements.get(requirementId) })
    const session = orchestrator.createSession(targetConfig, prompt, undefined, {
      handoffId: req.id,
      handoffWaiting: waiting
    })
    if (tracked && req.id) {
      handoffSessions.set(req.id, session.id)
      writeHandoffResult(req.id, {
        status: session.status,
        text: handoffTaskStore.latestReply(req.id) ?? orchestrator.latestAgentMessageText(session.id),
        sessionId: session.id,
        ...handoffTargetMetadata(session),
        delivery: 'started',
        label: firstLine(req.prompt)
      })
      recordHandoffStartNotice({
        callerSessionId: req.callerSessionId,
        taskId: req.id,
        targetSessionId: session.id,
        agentId: agent.id,
        agentName: agent.name,
        roleName: session.config.roleSnapshot?.name,
        prompt: req.prompt
      })
    }
    // Fix#4 — attribute a wait=true handoff back to its issuing (caller) session so
    // its turn shows「等待 <agent> 的 <task>」(instead of a generic「思考中」) and can
    // click through to this new session. Record the link so the terminal
    // statusChange can clear it.
    if (waiting && req.id && req.callerSessionId) {
      const caller = orchestrator.getSessionById(req.callerSessionId)
      if (caller) {
        handoffCallers.set(req.id, caller.id)
        caller.waitingForHandoff = {
          handoffId: req.id,
          awaitedSessionId: session.id,
          agentId: agent.id,
          agentName: agent.name,
          label: firstLine(req.prompt)
        }
        mainWindow?.webContents.send(IPC.sessionUpdated, { session: caller, hasLiveStreamer: false })
      }
    }
    // Surface the newly-created handoff session in the sidebar immediately (the
    // renderer prepends it and can switch to it).
    mainWindow?.webContents.send(IPC.sessionCreated, session)
  } catch (error) {
    recordRuntime('handoff', 'handoff_materialize_failed', error)
    failMaterialize(error)
  }
}

function sendMcpPayloadToFeishu(req: FeishuSendReq): void {
  const fail = (error: unknown): void => {
    if (!(error instanceof FeishuSendValidationError)) {
      recordRuntime('feishu', 'outbound_message_failed', error)
    }
    if (typeof req?.id !== 'string') return
    writeFeishuSendResult(req.id, {
      ok: false,
      error: error instanceof Error ? error.message : String(error)
    })
  }
  if (!req || typeof req !== 'object' ||
      typeof req.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(req.id) ||
      typeof req.ts !== 'number' || !Number.isFinite(req.ts) || req.ts <= 0 ||
      typeof req.callerSessionId !== 'string' || !req.callerSessionId ||
      (req.text !== undefined && typeof req.text !== 'string') ||
      !Array.isArray(req.paths) || req.paths.length > 10 ||
      req.paths.some((path) => typeof path !== 'string' || !path.trim()) ||
      (!(req.text?.trim()) && req.paths.length === 0)) {
    fail(new FeishuSendValidationError('无效的飞书发送请求'))
    return
  }
  if (req.channel !== undefined && req.channel !== 'weixin' && req.channel !== 'feishu') { fail(new FeishuSendValidationError('无效的消息渠道')); return }
  const bridge = req.channel === 'weixin' ? assistantWeixinBridge : assistantFeishuThreads.bySession(req.callerSessionId) ? assistantFeishuBridge : feishuBridge
  void bridge.sendToSession(req.callerSessionId, req.text, req.paths, req.ts).then(
    (sent) => writeFeishuSendResult(req.id, { ok: true, sent }),
    fail
  )
}

app.whenReady().then(() => {
  startupTimings.backendLoadedMs = Math.round(process.uptime() * 1000)
  performanceMonitor = new PerformanceMonitor(sessionStore.directory(), () => ({ ...orchestrator.performanceStats(), ...uiEvents.stats() }),
    (kind, data, at) => cloudMonitor.performance(kind, data, at))
  setFrameHealthReporter((kind, data) => performanceMonitor?.record(kind, data))
  registerIpc()
  // Render the app shell immediately. Slow login-shell startup, crash recovery,
  // and deep CLI/ACP probes continue in the background with visible progress.
  let resolveRendererReady: (() => void) | null = null
  let rendererReadySettled = false
  const rendererReady = new Promise<void>((resolve) => {
    resolveRendererReady = () => {
      if (rendererReadySettled) return
      rendererReadySettled = true
      resolve()
    }
  })
  const showStartupProgress = (): void => {
    startupTimings.rendererLoadedMs = Math.round(process.uptime() * 1000)
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(IPC.lifecycleProgress, {
        agentId: '*',
        phase: 'detecting',
        message: '正在初始化 Agent，已保存的会话仍可浏览…'
      })
    }
    resolveRendererReady?.()
  }
  createWindow(showStartupProgress)
  const acpRecovery = prepareACPConnections(join(resolveUserDataHome(), 'acp-processes'), rendererReady)
  void acpRecovery.catch(error => recordRuntime('acp', 'startup_recovery_failed', error, 'warn'))
  void rendererReady.then(() => configurePreventSleep(appSettings.get().preventSleep ?? false))
  const recovery = rendererReady.then(() => capabilitySync.recover())
  capabilityRecoveryFlight = recovery
  // Defer synchronous disk setup until the renderer has produced its first
  // document. IPC readers join this promise, so they never observe partial
  // persisted-session state.
  startupSessionHydration = rendererReady.then(() => new Promise<void>((resolve, reject) => {
    setImmediate(async () => {
      try {
        await orchestrator.loadPersisted()
        await taskLifecycle.store.hydrate(orchestrator.managedSessions())
        await taskTitles.store.hydrate(orchestrator.managedSessions())
        startupTimings.sessionsHydratedMs = Math.round(process.uptime() * 1000)
        await teams.recover()
        startupTimings.teamsRecoveredMs = Math.round(process.uptime() * 1000)
        resolve()
      } catch (error) {
        reject(error)
      }
    })
  }))
  void restoreSessionAttention().catch(error => recordRuntime('session', 'attention_restore_failed', error))
  void startupSessionHydration.then(async () => {
    // Repair any half-archive left by a crash between the project and
    // requirement writes, and archive legacy requirements newly inferred to
    // belong to an archived project. Runs even when the feature is off.
    await ensureRequirementOwnership(true).catch(error => recordRuntime('requirement', 'ownership_migration_failed', error, 'warn'))
    await reconcileRequirementsWithArchivedProjects()
    if (!isRequirementsEnabled()) return
    const requirementsById = new Map(requirements.list().map(requirement => [requirement.id, requirement]))
    for (const session of orchestrator.listSessions()) {
      const id = session.config.requirementId
      if (!id || !shouldRecoverRequirementSession(session, requirementsById.get(id))) continue
      try {
        if (await requirements.recoverSession(id, session.id, { sessionUpdatedAt: session.updatedAt ?? session.createdAt })) {
          requirementDistiller.schedule(id, session.id)
        }
      }
      catch (error) {
        recordRuntime('agent', 'requirement_recovery_failed', error, 'warn', session.id)
        await requirements.setBackgroundStatus(id, { status: 'failed', reason: '来源恢复未完成，现有快照可能尚未包含最近输入' }).catch(() => {})
      }
    }
    const curation = appSettings.get().requirementCuration
    if (curation?.enabled && curation.agentId) await awaitAgentReady(curation.agentId)
    for (const requirement of requirements.list()) {
      if (requirement.status !== 'archived') await requirementDistiller.resume(requirement.id)
    }
  }).finally(() => { requirementRecoveryPending = false }).catch(() => {})
  // Make the handoff endpoint available early; its inbox is drained only after
  // Agent discovery, when queued tasks can be routed safely. Keep this failure
  // isolated so it cannot prevent session hydration or Agent detection.
  startupHandoffReady = rendererReady.then(() => new Promise<void>((resolve, reject) => {
    setImmediate(() => {
      try {
        ensureHandoffServer()
        stopRequirementInbox = watchRequirementInbox(async req => {
          await awaitSessionHydration()
          const caller = requirementCaller(req.sessionId, req.token)
          return readRequirementContext(caller.id, req.args)
        })
        handoffTaskStore.recover()
        resolve()
      } catch (error) {
        reject(error)
      }
    })
  }))
  // PATH hydration must precede every CLI spawn. Once it is ready, launch the
  // core and ACP provider probes together but publish them through independent
  // barriers so the slower ACP handshake cannot hold the rest of the app.
  const detectionFlights = rendererReady.then(async () => {
    await hydratePathFromLoginShell()
    await claudeSources.start()
    await modelSources.start()
    const detection = agentLifecycle.detectStartup()
    void Promise.all([detection.core, detection.protocol]).then(() => modelSources.apply()).catch(error => recordRuntime('model-sources', 'startup_reconciliation_failed', error, 'warn'))
    // Supplemental probes have no place in the native readiness barrier.
    void Promise.allSettled([ codexSources.start()]).then(async () => {
      await detection.core
      await refreshDetectedAgent('codex')
    }).catch(error => recordRuntime('local-models', 'startup_reconciliation_failed', error, 'warn'))
    return detection
  })
  const coreDetection = detectionFlights.then((flight) => flight.core)
  const protocolDetection = Promise.all([detectionFlights.then((flight) => flight.protocol), acpRecovery.catch(() => undefined)]).then(([snapshot]) => snapshot)

  startupCoreReady = Promise.all([startupSessionHydration, coreDetection])
    .then(([, detected]) => {
      agents = (agentLifecycle.snapshot().length ? agentLifecycle.snapshot() : detected)
        .filter(agent => agent.lifecycle?.detectionStatus !== 'detecting' || agent.lifecycle.availability === 'available')
      orchestrator.migrateLegacyPlanSessions()
      orchestrator.reconcileAgentConfigs()
      const readyCoreIds = new Set(agents.filter((agent) =>
        agent.id !== 'grok' && agent.id !== 'kimi' && agent.id !== 'deepseek' && agent.id !== 'mcode' && agent.id !== 'stepcode' && agent.id !== 'nika' && agent.lifecycle?.availability === 'available'
      ).map((agent) => agent.id))
      // Register recovered FIFO tails before releasing core IPC callers.
      orchestrator.resumePendingQueues(readyCoreIds)
      for (const job of appSettings.pendingInitializations()) {
        if (job.targetAgentId === 'grok' || job.targetAgentId === 'kimi' || job.targetAgentId === 'deepseek' || job.targetAgentId === 'mcode' || job.targetAgentId === 'stepcode' || job.targetAgentId === 'nika') continue
        const session = job.sessionId ? orchestrator.listSessions().find((item) => item.id === job.sessionId) : undefined
        if (!session || ['idle', 'error', 'cancelled', 'archived'].includes(session.status)) {
          appSettings.settleInitialization(job.id, agents.find((agent) => agent.id === job.targetAgentId)?.lifecycle?.availability === 'available')
        }
      }
      void reconcilePricing(agents.flatMap((agent) => agent.models.map((model) => ({ id: model.id, label: model.label }))))
      publishHandoffCatalog()
      mainWindow?.webContents.send(IPC.lifecycleProgress, {
        agentId: '*',
        phase: 'detecting',
        message: '基础 Agent 已就绪，ACP Agent 正在后台检查…'
      })
      return agents
    })
  void startupCoreReady.then(() => taskTitles.recover(orchestrator.managedSessions()))
    .catch(error => recordRuntime('task-title', 'recovery_failed', error, 'warn'))
  void Promise.all([startupCoreReady,startupProtocolSettled]).then(()=>router.recover()).catch(error=>recordRuntime('router','router_recovery_failed',error))
  void startupCoreReady.catch(() => {
    mainWindow?.webContents.send(IPC.lifecycleProgress, {
      agentId: '*',
      phase: 'failed',
      message: '基础 Agent 初始化未完成，可在设置中重新检测'
    })
  })

  // ACP probe failures settle this barrier instead of rejecting it: core
  // sessions remain usable, while protocol-provider operations fail normally as
  // agent_not_available and its durable queue stays untouched. Hydration
  // failures still reject so no persisted session mutation can race recovery.
  const protocolResult = protocolDetection.then(
    (snapshot) => ({ snapshot, error: null as unknown }),
    (error: unknown) => ({ snapshot: agentLifecycle.snapshot(), error })
  )
  void Promise.all([startupSessionHydration, coreDetection, protocolResult])
    .then(() => { if (!isQuitting) nativeAutomations.start() })
    .catch(error => recordRuntime('automations', 'native_scheduler_start_failed', error))
  startupProtocolSettled = Promise.all([startupSessionHydration, protocolResult])
    .then(([, result]) => {
      agents = agentLifecycle.snapshot().length ? agentLifecycle.snapshot() : result.snapshot
      orchestrator.reconcileAgentConfigs()
      const readyProtocolIds = new Set(agents.filter((agent) =>
        (agent.id === 'grok' || agent.id === 'kimi' || agent.id === 'deepseek' || agent.id === 'mcode' || agent.id === 'stepcode' || agent.id === 'nika') && agent.lifecycle?.availability === 'available'
      ).map((agent) => agent.id))
      orchestrator.resumePendingQueues(readyProtocolIds)
      for (const job of appSettings.pendingInitializations()) {
        if (job.targetAgentId !== 'grok' && job.targetAgentId !== 'kimi' && job.targetAgentId !== 'deepseek' && job.targetAgentId !== 'mcode' && job.targetAgentId !== 'stepcode' && job.targetAgentId !== 'nika') continue
        const session = job.sessionId ? orchestrator.listSessions().find((item) => item.id === job.sessionId) : undefined
        if (!session || ['idle', 'error', 'cancelled', 'archived'].includes(session.status)) {
          appSettings.settleInitialization(job.id, readyProtocolIds.has(job.targetAgentId))
        }
      }
      void reconcilePricing(agents.flatMap((agent) => agent.models.map((model) => ({ id: model.id, label: model.label }))))
      publishHandoffCatalog()
      mainWindow?.webContents.send(IPC.lifecycleProgress, result.error ? {
        agentId: '*',
        phase: 'failed',
        message: 'ACP Agent 后台检查失败；其他 Agent 可正常使用，可在设置中重试'
      } : {
        agentId: '*',
        phase: 'completed',
        message: 'ACP Agent 初始化完成'
      })
      return agents
    })

  void Promise.all([startupCoreReady, startupProtocolSettled]).then(() => personalAssistant.enforceAgentSupport(agents))
    .then(detached => { for (const id of detached) assistantFeishuThreads.remove(id) })
    .catch(error => recordRuntime('personal-assistant', 'assistant_agent_support_failed', error, 'warn'))
  void Promise.allSettled([startupCoreReady, startupProtocolSettled, capabilityRecoveryFlight]).then(() => cloudMonitor.start())
  void Promise.all([startupCoreReady, startupProtocolSettled, capabilityRecoveryFlight]).then(() => {
    startupTimings.initializedMs = Math.round(process.uptime() * 1000)
    performanceMonitor?.record('startup', startupTimings)
  }).catch(() => { /* background failures have their own lifecycle and recovery feedback */ })

  // App release checks are deliberately outside the startup critical path.
  void startupProtocolSettled.then(() => orchestrator.recoverGrokForks()).catch(error => recordRuntime('grok','fork_recovery_failed',error,'warn'))
  void startupProtocolSettled.then(() => configureAppUpdateChecks(true)).catch(() => {})

  // Handoff inbox files are removed as they are consumed. Wait until ACP agents
  // have settled so an explicitly-targeted request is never misrouted to
  // a core fallback while the background probe is merely pending.
  void Promise.all([startupHandoffReady, startupSessionHydration, startupProtocolSettled])
    .then(() => {
      watchHandoffInbox(materializeHandoff)
      watchContextInbox(currentAssistantContext)
      watchAutomationInbox({
        list: async () => { await awaitSessionHydration(); return nativeAutomations.list() },
        get: async (id) => { await awaitSessionHydration(); return nativeAutomations.get(id) },
        create: createNativeAutomation,
        update: updateNativeAutomation,
        delete: deleteNativeAutomation
      })
      watchFeishuSendInbox(sendMcpPayloadToFeishu)
      watchTeamInbox((req, signal) => teams.handleTool(req.token, req.tool, req.args, signal))
    })
    .catch(() => { /* handoff setup is optional; core startup remains usable */ })

  // Auto-update performs a forced full re-detection. Start it only after the
  // startup protocol generation settles so the two cache commits cannot race.
  void startupProtocolSettled.then(() => {
    idleAgentUpdatesReady = true
    configureIdleAgentUpdates()
  }).catch(() => { /* idle updates wait for startup readiness */ })
  void startupProtocolSettled.then(async () => {
    if (e2eEnabled || !appSettings.get().autoUpdateAgentsOnLaunch) return
    const checked = await agentLifecycle.checkAllUpdates()
    const ids = checked.filter((agent) =>
      agent.lifecycle?.availability === 'available' &&
      agent.lifecycle.updateStatus === 'available' &&
      agent.lifecycle.selfUpdateSupported !== false
    ).map((agent) => agent.id)
    if (!ids.length) return
    void agentLifecycle.updateAll(ids, (id) => orchestrator.hasActiveAgentSessions(id)).then((next) => {
      agents = next
      publishHandoffCatalog()
      const failures = agentLifecycle.lastBatchFailures()
      mainWindow?.webContents.send(IPC.lifecycleProgress, { agentId: '*', phase: failures.length ? 'failed' : 'completed', message: failures.length ? `启动更新完成，${failures.length} 项失败，可重试或跳过` : '启动更新完成' })
    }).catch(() => {
      mainWindow?.webContents.send(IPC.lifecycleProgress, { agentId: '*', phase: 'failed', message: '启动更新失败，可稍后重试' })
    })
  }).catch(() => { /* session hydration failure is already surfaced above */ })
  // 后台刷新 Agent 更新状态：外部列表展示更新结论，更新状态
  // 必须在后台保持真实，不能依赖用户手动点「重新探测」。按间隔节流，避免每次
  // 启动都访问各家注册表；检查本身静默，不阻塞启动，也不打断任何界面。
  void startupProtocolSettled.then(() => {
    if (e2eEnabled) return
    void agentUpdateStatusChecker.run().catch(() => { /* 后台检查失败不影响其它功能 */ })
  }).catch(() => { /* startup readiness failure is already surfaced above */ })
  void startupProtocolSettled.then(() => {
    if (e2eEnabled || isQuitting) return
    quotaWarmUpTimer = setTimeout(() => {
      quotaWarmUpTimer = undefined
      if (!isQuitting) void agentQuota.warmUp(quotaEligibleAgents()).catch(() => {})
    }, 1_500)
    quotaWarmUpTimer.unref?.()
  }).catch(() => {})
  void recovery.catch(() => {
    mainWindow?.webContents.send(IPC.lifecycleProgress, {
      agentId: '*', phase: 'failed', message: '能力恢复失败；同步功能暂不可用'
    })
  })

  // 需求4 — bring the Feishu long connection up (if configured) once sessions are
  // hydrated and core Agents are available, so restored session↔话题 maps resolve
  // and a new private message always has an Agent to accept it.
  // e2e runs skip it so the harness never opens a real WS.
  void startupCoreReady?.then(async () => {
    if (e2eEnabled) return
    await Promise.allSettled([
      appSettings.get().feishu?.enabled ? startFeishuBridgeWhenReady() : Promise.resolve(),
      appSettings.get().assistantFeishu?.enabled ? startFeishuBridgeWhenReady(assistantFeishuBridge) : Promise.resolve(),
      assistantWeixinBridge.restore()
    ])
  }).catch(() => { /* bridge is optional; core startup remains usable */ })

  // Recovery is background work after hydration; it never delays window creation
  // or the first useful frame. A native restart argument can consume one intent.
  appRestartRecovery = startupCoreReady.then(async () => {
    if (e2eEnabled) return
    await appRestart.recover(process.argv.find(arg => arg.startsWith(RESTART_ARG))?.slice(RESTART_ARG.length), process.execPath)
    appRestart.start()
  }).catch(error => recordRuntime('app', 'restart_recovery_failed', error))

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow(rendererReadySettled ? undefined : showStartupProgress)
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// Tear down every runner before exit.
let appQuitPending = false
let appQuitReady = false
app.on('before-quit', (event) => {
  if (appQuitReady) return
  if (appQuitPending) { event.preventDefault(); return }
  event.preventDefault()
  appQuitPending = true
  requirementDistiller.dispose()
  isQuitting = true
  sessionStore.flush()
  detailWindow.close()
  worktreeArchive.close()
  const restartClosing = Promise.allSettled([appRestart.close(), comments.close(), taskLifecycle.store.flush(), taskTitles.close(), taskTitleTrials.close(), quickReplies.close(), taskTitleRuntime.close(), router.close(), sessionAttentionStore.flush(), teams.flushMetrics()]).then(() => taskGenerationConversations.close())
  const acpClosing = closeACPConnections().catch(error => recordRuntime('acp', 'shutdown_failed', error, 'warn'))
  configurePreventSleep(false)
  assistantFeishuInstaller?.cancel()
  sessionFeishuInstaller?.cancel()
  nativeAutomations.stop()
  idleAgentUpdater.stop()
  teams.close()
  if (appUpdateTimer) clearInterval(appUpdateTimer)
  if (quotaWarmUpTimer) {
    clearTimeout(quotaWarmUpTimer)
    quotaWarmUpTimer = undefined
  }
  stopRequirementInbox?.()
  handoffTaskStore.close()
  handoffWaits.clear()
  
  orchestrator.disposeAll()
  uiEvents.flush()
  diagnostics.flush()
  feishuBridge.dispose()
  assistantFeishuBridge.dispose()
  const weixinClosing = assistantWeixinBridge.close()
  // Electron does not await before-quit promises. Restore Codex configuration
  // and clean up only the helpers owned by this application before exiting.
  void Promise.allSettled([restartClosing, acpClosing, weixinClosing, closeAntigravityHistoryWorker(), modelSources.close(),  cliAgentSetup.close(), cancelMCodeOperation(), cancelStepCodeOperation(),  zcodeInstallation.cancel(), assistantFeishuInstallFlight?.catch(() => {}), sessionFeishuInstallFlight?.catch(() => {}), uniagentManagement.close(), personalAssistant.close(), kimiOnboarding.close(), closeKimiLoginAttempts(), closeKimiWebServices(), closeDeepSeekHost(), codexSources.close(), closeClaudeSourceRuntimes(), grokQuota.close(), agentQuota.close().finally(() => planQuota.close()), orchestrator.closeZCodeRuntime(), orchestrator.disposeAllAndWait(), orchestrator.closeSessionLogs(), performanceMonitor?.close(), cloudMonitor.close()]).finally(() => {
    // Shutdown handlers may still change session metadata (canceled recovery, interruption);
    // flush once more after all of them settle, before the process exits.
    sessionStore.flush()
    appQuitReady = true; app.quit()
  })
})
