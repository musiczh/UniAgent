import assert from 'node:assert/strict'
import { renderEventStream } from './regression/render-event-stream.mjs'

// 首页「发送到 RouterAgent」按钮 + RouterAgent 输入框的执行方/模型记忆。
const result = await renderEventStream([], 'idle', 'router-composer-controls', {
  setup: `
    import { NewTaskPanel } from './src/renderer/components/NewTaskPanel';
    import { emptyNativeCapabilitySnapshot } from './src/shared/nativeCapabilities';
    import { installMarkdownInputDriver } from './test/fixtures/markdown-input-driver.mjs';
    installMarkdownInputDriver();
    localStorage.clear();

    const errors = [];
    window.addEventListener('error', event => errors.push(event.message));
    window.addEventListener('unhandledrejection', event => errors.push(String(event.reason)));

    const agents = [
      { id: 'codex', name: 'Codex', adapter: 'codex', installed: true, defaultModel: 'gpt-a',
        models: [
          { id: 'gpt-a', label: 'GPT-A', efforts: ['low', 'high'], defaultEffort: 'low' },
          { id: 'gpt-b', label: 'GPT-B', efforts: ['medium'], defaultEffort: 'medium' }
        ],
        capabilities: { modelSelect: true, reasoningEffort: true, imageAttachments: true, fileAttachments: true,
          permissionModes: [{ id: 'ask', label: '询问' }, { id: 'full-access', label: '完全访问' }] },
        lifecycle: { availability: 'available' } },
      { id: 'claude', name: 'Claude Code', adapter: 'claude', installed: true, defaultModel: 'sonnet-a',
        models: [
          { id: 'sonnet-a', label: 'Sonnet A', efforts: ['low', 'high'], defaultEffort: 'low' },
          { id: 'sonnet-b', label: 'Sonnet B', efforts: ['low', 'high'], defaultEffort: 'high' }
        ],
        capabilities: { modelSelect: true, reasoningEffort: true, permissionModes: [{ id: 'ask', label: '询问' }] },
        lifecycle: { availability: 'available' } }
    ];
    const mkTeam = (id, name, status) => ({
      id, revision: 1, name, description: '', rules: '', leaderMemberId: 'leader', status: status || 'active',
      createdAt: 1, updatedAt: 1, limits: { concurrency: 0, maxAssignments: 0, taskMinutes: 0, runMinutes: 0 },
      members: [{ id: 'leader', role: { id: 'role-' + id, name: '架构师', agentId: 'codex', permissionMode: 'ask' } }]
    });
    const teams = [mkTeam('team-alpha', '产品研发团队'), mkTeam('team-beta', '内容评审团队')];

    let projects = [
      { id: 'default', name: '默认空间', primaryDirectory: '/fixture/default', additionalDirectories: [], isDefault: true },
      { id: 'active', name: '活跃空间', primaryDirectory: '/fixture/active', additionalDirectories: [] }
    ];
    let requirements = [];
    const basePrefs = {
      lastAgentId: 'codex',
      lastByAgent: {
        codex: { model: 'gpt-a', effort: 'low', permissionMode: 'ask', defaultModel: 'gpt-a', defaultEffort: 'low' },
        claude: { model: 'sonnet-a', effort: 'low', permissionMode: 'ask', defaultModel: 'sonnet-a', defaultEffort: 'low' }
      }
    };
    let prefs = basePrefs;
    const setPrefsCalls = [];
    let defaultWorktree = false;
    const gitInfo = { canCreateWorktree: true, currentBranch: 'main', branches: [{ name: 'main', ref: 'refs/heads/main' }, { name: 'feature/x', ref: 'refs/heads/feature/x' }] };
    let routerState = { config: { enabled: true, version: 1, agentId: 'deepseek', model: 'm' }, available: true, sessionId: 'router-session', requests: [] };
    const routerInputs = [];
    const created = [], createdTeams = [];
    const routerListeners = new Set(), settingsListeners = new Set();

    window.uniagent = new Proxy({
      homeDir: '/fixture',
      getPrefs: async () => prefs,
      setPrefs: async (agentId, patch) => { setPrefsCalls.push({ agentId, patch }); return prefs },
      getAppSettings: async () => ({ defaultTaskWorktree: defaultWorktree }),
      onUniAgentManagementChanged: callback => { settingsListeners.add(callback); return () => settingsListeners.delete(callback) },
      listProjects: async () => projects,
      listRequirements: async () => requirements,
      listPresets: async () => [],
      getPersonalAssistant: async () => undefined,
      getRouterSnapshot: async () => routerState,
      onRouterChanged: callback => { routerListeners.add(callback); return () => routerListeners.delete(callback) },
      getRouterDraftImages: async () => [],
      saveRouterDraftImages: async () => {},
      clearRouterDraftImages: async () => {},
      getProjectGitInfo: async () => gitInfo,
      getNativeCapabilities: async input => ({ ...emptyNativeCapabilitySnapshot(input.agentId, input.workdir), actions: { goal: true, plan: null, review: false } }),
      submitRouterInput: input => new Promise((resolve, reject) => routerInputs.push({ input, resolve: () => resolve(input), reject }))
    }, { get: (target, key) => key in target ? target[key] : String(key).startsWith('on') ? () => () => {} : async () => [] });

    const homeHost = document.body.appendChild(document.createElement('div'));
    homeHost.style.cssText = 'position:fixed;inset:0';
    const routerHost = document.body.appendChild(document.createElement('div'));
    routerHost.style.cssText = 'position:fixed;inset:0';
    let homeRoot = createRoot(homeHost);
    let routerRoot = createRoot(routerHost);

    const baseProps = () => ({ agents, enabledAgentIds: ['codex', 'claude'], teams, teamUnavailableReasons: {}, onOpenSettings: () => {} });
    const homeExtras = () => ({
      onCreate: async (config, prompt, attachments) => { created.push({ config, prompt, attachments }); return { id: 'task-' + created.length, config, status: 'idle', createdAt: 1, title: 'T' } },
      onCreateTeam: async input => { createdTeams.push(input) },
      onCommitCreatedSession: () => {}
    });
    const mountHome = (overrides = {}) => homeRoot.render(React.createElement(NewTaskPanel, { ...baseProps(), ...homeExtras(), ...overrides }));
    const remountHome = (overrides = {}) => { homeRoot.unmount(); homeRoot = createRoot(homeHost); mountHome(overrides); };
    const mountRouter = (overrides = {}) => routerRoot.render(React.createElement(NewTaskPanel, { ...baseProps(), ...overrides, routerMode: overrides.routerMode || routerState }));
    const remountRouter = (overrides = {}) => { routerRoot.unmount(); routerRoot = createRoot(routerHost); mountRouter(overrides); };

    const storageMethods = Object.fromEntries(['getItem', 'setItem', 'removeItem'].map(name => [name, Storage.prototype[name]]));
    window.routerComposerFixture = {
      homeHost, routerHost, routerInputs, created, createdTeams, setPrefsCalls, errors,
      mountHome, remountHome, mountRouter, remountRouter,
      setRouter: next => { routerState = { ...routerState, ...next }; routerListeners.forEach(callback => callback()) },
      setDefaultWorktree: value => { defaultWorktree = value; settingsListeners.forEach(callback => callback('settings')) },
      setPrefs: value => { prefs = value },
      resetPrefs: () => { prefs = basePrefs },
      setProjects: value => { projects = value; window.dispatchEvent(new Event('uniagent-projects-changed')) },
      resetInputs: () => { routerInputs.length = 0 },
      resetHomeMode: () => { localStorage.removeItem('uniagent.mode'); localStorage.removeItem('ua.lastTeamId') },
      readRouterMemory: () => { try { return JSON.parse(localStorage.getItem('ua.router-task-executor') || 'null') } catch { return null } },
      writeRouterMemory: value => localStorage.setItem('ua.router-task-executor', typeof value === 'string' ? value : JSON.stringify(value)),
      breakRouterStorage: () => {
        for (const name of Object.keys(storageMethods)) Storage.prototype[name] = function (key, ...args) {
          if (key === 'ua.router-task-executor') throw Error('storage unavailable')
          return storageMethods[name].call(this, key, ...args)
        }
      },
      restoreStorage: () => Object.assign(Storage.prototype, storageMethods)
    };
  `,
  inspect: `(async () => {
    const f = window.routerComposerFixture;
    const tick = () => new Promise(resolve => setTimeout(resolve, 20));
    const wait = async (predicate, label) => {
      for (let index = 0; index < 240; index++) { if (predicate()) return; await tick(); }
      throw new Error('composer controls timeout (' + label + '): ' + f.errors + ' | home: ' + f.homeHost.textContent.slice(0, 240) + ' | router: ' + f.routerHost.textContent.slice(0, 240));
    };
    const checks = {};
    let step = 'init';
    const hq = selector => f.homeHost.querySelector(selector);
    const rq = selector => f.routerHost.querySelector(selector);
    const homeSend = () => hq('.new-task-send-btn');
    const routerSend = () => hq('.new-task-router-send-btn');
    const homeFill = async value => { window.__markdownInput.fill(f.homeHost, value); await tick(); };
    const routerFill = async value => { window.__markdownInput.fill(f.routerHost, value); await tick(); };
    const subEntry = (host, label) => [...host.querySelectorAll('.nt-mode-menu .sb-sub-entry')].find(el => el.querySelector('.sb-entry-body')?.firstChild?.textContent.trim() === label);
    const subOptions = host => [...(host.querySelector('.sb-sub-menu')?.querySelectorAll('[role=option]') || [])];
    const openExecutor = async host => { if (!host.open) host.querySelector('summary').click(); await wait(() => host.open, 'executor menu'); };
    // 二级菜单是「点一下开、再点一下关」的切换，所以已经展示目标项时不再点入口。
    const openSub = async (host, label, expected) => {
      await openExecutor(host);
      if (subOptions(host).some(el => el.textContent.includes(expected))) return;
      const row = subEntry(host, label);
      if (!row) throw new Error('missing submenu entry: ' + label + ' / ' + host.textContent.slice(0, 200));
      row.click();
      await wait(() => subOptions(host).some(el => el.textContent.includes(expected)), label + ' options');
    };
    const pickAgent = async (host, name) => {
      await openSub(host, 'Agent', name);
      subOptions(host).find(el => el.textContent.includes(name)).click();
      await tick();
    };
    const pickModel = async (host, label) => {
      await openSub(host, '模型', label);
      subOptions(host).find(el => el.textContent.includes(label)).click();
      await tick();
    };
    const permSelect = host => [...host.querySelectorAll('label.cfg')].find(el => el.textContent.includes('权限'))?.querySelector('select');
    const choosePermission = async (host, mode) => {
      const select = permSelect(host);
      select.value = mode;
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await tick();
    };
    try {

    // ---------- 首页：发送到 RouterAgent 按钮 ----------
    step = 'home-disabled';
    f.setRouter({ config: { enabled: false, version: 1, agentId: 'deepseek', model: 'm' }, available: true });
    f.mountHome();
    await wait(() => homeSend(), 'home mounted');
    await tick();
    checks.hiddenWhenRouterDisabled = !routerSend();

    step = 'home-unavailable';
    f.setRouter({ config: { enabled: true, version: 1, agentId: 'deepseek', model: 'm' }, available: false, reason: '路由连接暂不可用' });
    await wait(() => routerSend(), 'router button rendered');
    await homeFill('请把这个需求交给 RouterAgent');
    checks.unavailableRenderedDisabled = routerSend().disabled === true;
    checks.unavailableTitle = routerSend().title.includes('路由连接暂不可用');

    step = 'home-available';
    f.setRouter({ available: true, reason: undefined });
    await wait(() => routerSend().disabled === false, 'router button enabled');
    checks.routerButtonIsIndependentClass = routerSend().classList.contains('new-task-router-send-btn') && !routerSend().classList.contains('btn-send');
    checks.routerButtonShowsSendIcon = !!routerSend().querySelector('svg');
    checks.routerButtonTitle = routerSend().title.includes('RouterAgent');
    checks.routerButtonPairedWithMain = !!hq('.new-task-send-actions')
      && hq('.new-task-send-actions').contains(routerSend())
      && hq('.new-task-send-actions').contains(homeSend())
      && routerSend().nextElementSibling === homeSend();
    const routerStyle = getComputedStyle(routerSend());
    checks.routerButtonCircular = Math.round(routerSend().getBoundingClientRect().width) === 30 && routerStyle.borderRadius === '50%';

    step = 'home-agent-submit';
    routerSend().click();
    await wait(() => f.routerInputs.length === 1, 'home router submission');
    const homeAgentInput = f.routerInputs[0].input;
    checks.homeAgentGlobalScope = homeAgentInput.scope.kind === 'global' && homeAgentInput.prompt === '请把这个需求交给 RouterAgent';
    checks.homeAgentExecution = homeAgentInput.execution?.agentId === 'codex'
      && homeAgentInput.execution.requirementId === undefined
      && homeAgentInput.execution.projectId === undefined
      && homeAgentInput.execution.taskScope === undefined;
    checks.homeAgentNoDirectCreate = f.created.length === 0 && f.createdTeams.length === 0;
    f.routerInputs[0].resolve();
    await wait(() => homeSend().getAttribute('aria-label') === '开始', 'home agent settled');

    step = 'home-team-submit';
    await pickAgent(hq('.new-task .sb-agent'), 'agent团队');
    await wait(() => hq('.new-task .sb-agent').dataset.executor === 'team', 'home team executor');
    hq('.new-task .sb-agent').removeAttribute('open');
    await homeFill('让团队处理这个需求');
    await wait(() => routerSend().disabled === false, 'team router button enabled');
    routerSend().click();
    await wait(() => f.routerInputs.length === 2, 'home team router submission');
    const homeTeamInput = f.routerInputs[1].input;
    checks.homeTeamPayload = homeTeamInput.scope.kind === 'global'
      && homeTeamInput.team?.teamId === 'team-alpha'
      && homeTeamInput.execution === undefined;
    checks.homeTeamNoDirectCreate = f.createdTeams.length === 0 && f.created.length === 0;
    f.routerInputs[1].resolve();
    await wait(() => homeSend().getAttribute('aria-label') === '开始', 'home team settled');

    step = 'home-archived-project';
    f.resetHomeMode();
    f.remountHome({ quickCreateSeed: { projectId: 'active' } });
    await wait(() => hq('.project-picker-trigger')?.textContent.includes('活跃空间'), 'archived fixture project');
    f.setProjects([
      { id: 'default', name: '默认空间', primaryDirectory: '/fixture/default', additionalDirectories: [], isDefault: true },
      { id: 'active', name: '活跃空间', primaryDirectory: '/fixture/active', additionalDirectories: [], archived: true }
    ]);
    await wait(() => hq('.project-picker-trigger')?.textContent.includes('已归档'), 'archived selection shown');
    await homeFill('归档项目也要能交给 RouterAgent');
    await wait(() => homeSend().disabled === true, 'main send blocked by archived project');
    checks.archivedBlocksMainSend = homeSend().disabled === true;
    checks.archivedKeepsRouterSend = routerSend().disabled === false;
    routerSend().click();
    await wait(() => f.routerInputs.length === 3, 'archived router submission');
    checks.archivedRouterSubmission = f.routerInputs[2].input.scope.kind === 'global'
      && f.routerInputs[2].input.execution?.projectId === undefined;
    f.routerInputs[2].resolve();
    await wait(() => homeSend().getAttribute('aria-label') === '开始', 'archived settled');

    step = 'home-native-command';
    f.resetHomeMode();
    f.setProjects([
      { id: 'default', name: '默认空间', primaryDirectory: '/fixture/default', additionalDirectories: [], isDefault: true },
      { id: 'active', name: '活跃空间', primaryDirectory: '/fixture/active', additionalDirectories: [] }
    ]);
    f.remountHome();
    await wait(() => hq('.new-task-send-btn'), 'home remounted');
    await homeFill('带原生命令的输入');
    hq('.sb-add summary').click();
    await wait(() => [...hq('.sb-add').querySelectorAll('button')].some(row => row.textContent.includes('Goal')), 'native goal command');
    [...hq('.sb-add').querySelectorAll('button')].find(row => row.textContent.includes('Goal')).click();
    await wait(() => !!hq('.composer-command-chip'), 'command chip');
    await wait(() => routerSend() && routerSend().disabled === false, 'command router button enabled');
    routerSend().click();
    await wait(() => f.homeHost.textContent.includes('自动归属支持普通任务输入'), 'native command guard');
    checks.nativeCommandGuard = f.homeHost.textContent.includes('自动归属支持普通任务输入，请先移除原生命令或能力选择')
      && f.routerInputs.length === 3;
    checks.nativeCommandKeepsDraft = window.__markdownInput.text(f.homeHost) === '带原生命令的输入';

    step = 'home-worktree-branch';
    f.resetHomeMode();
    f.setDefaultWorktree(true);
    f.remountHome();
    await wait(() => hq('.new-task-send-btn') && hq('.project-picker-trigger'), 'worktree home mounted');
    await tick();
    hq('.project-picker-trigger').click();
    await wait(() => hq('[aria-label="新工作树的基准分支"]'), 'branch selector');
    const branch = hq('[aria-label="新工作树的基准分支"]');
    branch.value = 'refs/heads/feature/x';
    branch.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    hq('.project-picker').removeAttribute('open');
    await homeFill('自定义分支也要交给 RouterAgent');
    await wait(() => routerSend() && routerSend().disabled === false, 'worktree router button enabled');
    routerSend().click();
    await wait(() => f.routerInputs.length === 4, 'worktree router submission');
    const worktreeInput = f.routerInputs[3].input;
    checks.routerWorktreeUsesHead = worktreeInput.execution.workspaceSelection.mode === 'worktree'
      && worktreeInput.execution.workspaceSelection.baseRef === 'HEAD'
      && worktreeInput.execution.workdir === '/fixture';
    const worktreeRequestId = worktreeInput.execution.workspaceSelection.requestId;
    f.routerInputs[3].reject(Error('提交连接失败'));
    await wait(() => f.homeHost.textContent.includes('提交连接失败'), 'worktree failure surfaced');
    // 失败后切换首页当前项目再重试，全局路由的 workdir 与 requestId 仍应保持一致以保证防重。
    hq('.project-picker-trigger').click();
    await wait(() => hq('.project-picker-pop [role=option]'), 'project picker options for retry');
    [...hq('.project-picker-list').querySelectorAll('[role=option]')].find(el => el.textContent.includes('活跃空间')).click();
    await wait(() => hq('.project-picker-trigger').textContent.includes('活跃空间'), 'switched home project to 活跃空间');
    hq('.project-picker').removeAttribute('open');
    await wait(() => routerSend().disabled === false, 'worktree retry enabled');
    routerSend().click();
    await wait(() => f.routerInputs.length === 5, 'worktree retry');
    checks.worktreeRetryIdempotent = f.routerInputs[4].input.requestId === worktreeInput.requestId
      && f.routerInputs[4].input.execution.workspaceSelection.requestId === worktreeRequestId;
    checks.worktreeRetrySurvivesProjectSwitch = f.routerInputs[4].input.requestId === worktreeInput.requestId
      && f.routerInputs[4].input.execution.workdir === '/fixture';
    f.routerInputs[4].resolve();
    await wait(() => homeSend().getAttribute('aria-label') === '开始', 'worktree settled');
    f.setDefaultWorktree(false);

    // ---------- RouterAgent 输入框 ----------
    step = 'router-mount';
    const homeModeBefore = localStorage.getItem('uniagent.mode');
    const homeTeamBefore = localStorage.getItem('ua.lastTeamId');
    f.resetInputs();
    f.mountRouter();
    await wait(() => rq('.new-task .sb-agent')?.dataset.agentId === 'codex', 'router mounted');
    await tick();
    checks.routerHasNoProjectPicker = !rq('.project-picker') && !rq('.project-picker-trigger');
    checks.routerHasNoScopeMenu = !rq('.scope-picker-auto');

    step = 'router-memory';
    const rExecutor = () => rq('.new-task .sb-agent');
    await pickModel(rExecutor(), 'GPT-B');
    await wait(() => rExecutor().dataset.model === 'gpt-b', 'router model gpt-b');
    rExecutor().removeAttribute('open');
    await openSub(rExecutor(), '推理强度', '中');
    subOptions(rExecutor()).find(el => el.textContent.includes('中')).click();
    await tick();
    rExecutor().removeAttribute('open');
    await choosePermission(rq('.new-task'), 'full-access');
    await wait(() => permSelect(rq('.new-task')).value === 'full-access', 'router permission');
    checks.routerMemoryRecorded = (() => {
      const memory = f.readRouterMemory();
      return memory?.executor === 'agent' && memory?.agentId === 'codex' && memory?.byAgent?.codex?.model === 'gpt-b';
    })();
    f.remountRouter();
    await wait(() => rq('.new-task .sb-agent')?.dataset.agentId === 'codex', 'router remounted');
    await tick();
    await tick();
    checks.routerRestoresAgent = rq('.new-task .sb-agent').dataset.agentId === 'codex';
    checks.routerRestoresModel = rq('.new-task .sb-agent').dataset.model === 'gpt-b';
    checks.routerRestoresEffort = rq('.new-task .sb-agent').dataset.effort === 'medium';
    checks.routerRestoresPermission = permSelect(rq('.new-task'))?.value === 'full-access';
    checks.routerMemoryBeatsSettingsDefault = rq('.new-task .nt-mode-trigger').textContent.includes('GPT-B');

    step = 'router-per-agent-1';
    await pickAgent(rq('.new-task .sb-agent'), 'Claude Code');
    await wait(() => rq('.new-task .sb-agent').dataset.agentId === 'claude', 'router claude');
    await tick();
    checks.routerSecondAgentUsesOwnDefault = rq('.new-task .sb-agent').dataset.model === 'sonnet-a';
    step = 'router-per-agent-2';
    await pickModel(rq('.new-task .sb-agent'), 'Sonnet B');
    await wait(() => rq('.new-task .sb-agent').dataset.model === 'sonnet-b', 'router sonnet b');
    rq('.new-task .sb-agent').removeAttribute('open');
    step = 'router-per-agent-3';
    await pickAgent(rq('.new-task .sb-agent'), 'Codex');
    await wait(() => rq('.new-task .sb-agent').dataset.agentId === 'codex', 'router back to codex');
    await wait(() => rq('.new-task .sb-agent').dataset.model === 'gpt-b', 'codex model memory');
    checks.routerPerAgentMemory = rq('.new-task .sb-agent').dataset.model === 'gpt-b';
    step = 'router-per-agent-4';
    await pickAgent(rq('.new-task .sb-agent'), 'Claude Code');
    await wait(() => rq('.new-task .sb-agent').dataset.agentId === 'claude', 'router claude again');
    await wait(() => rq('.new-task .sb-agent').dataset.model === 'sonnet-b', 'claude model memory');
    checks.routerSecondAgentMemory = rq('.new-task .sb-agent').dataset.model === 'sonnet-b';
    rq('.new-task .sb-agent').removeAttribute('open');

    step = 'router-submit';
    f.setPrefsCalls.length = 0;
    await routerFill('RouterAgent 提交不写首页 prefs');
    await wait(() => rq('.new-task-send-btn').disabled === false, 'router send enabled');
    rq('.new-task-send-btn').click();
    await wait(() => f.routerInputs.length === 1, 'router submission');
    const routerSubmitInput = f.routerInputs[0].input;
    checks.routerOnlyGlobalScope = routerSubmitInput.scope.kind === 'global';
    checks.routerOnlyExecutionScope = routerSubmitInput.execution.agentId === 'claude'
      && routerSubmitInput.execution.projectId === undefined
      && routerSubmitInput.execution.requirementId === undefined;
    checks.routerOnlyMemoryWritten = (() => {
      const memory = f.readRouterMemory();
      return memory?.executor === 'agent' && memory?.agentId === 'claude' && memory?.byAgent?.claude?.model === 'sonnet-b';
    })();
    f.routerInputs[0].resolve();
    await wait(() => rq('.new-task-send-btn').getAttribute('aria-label') === '新建任务', 'router settled');
    checks.routerOnlyNoPrefsWrite = f.setPrefsCalls.length === 0;
    checks.routerKeepsHomeStorage = localStorage.getItem('uniagent.mode') === homeModeBefore
      && localStorage.getItem('ua.lastTeamId') === homeTeamBefore;

    step = 'router-stale-receipt';
    await pickAgent(rq('.new-task .sb-agent'), 'Codex');
    await wait(() => rq('.new-task .sb-agent').dataset.agentId === 'codex', 'router switched to codex');
    rq('.new-task .sb-agent').removeAttribute('open');
    await routerFill('切走前发出的旧提交');
    await wait(() => rq('.new-task-send-btn').disabled === false, 'codex send enabled');
    rq('.new-task-send-btn').click();
    await wait(() => f.routerInputs.length === 2, 'pending codex submission');
    f.remountRouter();
    await wait(() => rq('.new-task .sb-agent')?.dataset.agentId === 'codex', 'remounted before stale receipt');
    await pickAgent(rq('.new-task .sb-agent'), 'Claude Code');
    await wait(() => rq('.new-task .sb-agent').dataset.agentId === 'claude', 'user chose claude while codex in flight');
    rq('.new-task .sb-agent').removeAttribute('open');
    f.routerInputs[1].resolve();
    await tick();
    await tick();
    await tick();
    const memoryAfterStaleReceipt = f.readRouterMemory();
    f.remountRouter();
    await wait(() => rq('.new-task .sb-agent')?.dataset.agentId, 'remounted after stale receipt');
    checks.staleReceiptDoesNotOverwriteLatestChoice = memoryAfterStaleReceipt?.agentId === 'claude'
      && rq('.new-task .sb-agent').dataset.agentId === 'claude';

    step = 'router-team';
    await pickAgent(rq('.new-task .sb-agent'), 'agent团队');
    await wait(() => rq('.new-task .sb-agent').dataset.executor === 'team', 'router team');
    await openSub(rq('.new-task .sb-agent'), 'agent团队选择', '内容评审团队');
    subOptions(rq('.new-task .sb-agent')).find(el => el.textContent.includes('内容评审团队')).click();
    await wait(() => rq('.new-task .sb-agent').dataset.teamId === 'team-beta', 'router team beta');
    rq('.new-task .sb-agent').removeAttribute('open');
    f.remountRouter();
    await wait(() => rq('.new-task .sb-agent')?.dataset.executor === 'team' && rq('.new-task .sb-agent')?.dataset.teamId === 'team-beta', 'team memory after remount');
    checks.routerTeamMemory = rq('.new-task .nt-mode-trigger').textContent.includes('内容评审团队');

    step = 'router-home-prefs-isolation';
    // 首页写入自己的模式与 prefs 后，RouterAgent 的记忆仍然是唯一来源。
    localStorage.setItem('uniagent.mode', 'team');
    localStorage.setItem('ua.lastTeamId', 'team-alpha');
    f.setPrefs({ lastAgentId: 'codex', lastByAgent: { claude: { model: 'sonnet-a', effort: 'low', permissionMode: 'ask', defaultModel: 'sonnet-a', defaultEffort: 'low' } } });
    f.remountRouter();
    await wait(() => rq('.new-task .sb-agent')?.dataset.executor === 'team' && rq('.new-task .sb-agent')?.dataset.teamId === 'team-beta', 'router memory beats home prefs');
    checks.routerMemorySurvivesHomePrefs = true;
    await pickAgent(rq('.new-task .sb-agent'), 'Claude Code');
    await wait(() => rq('.new-task .sb-agent').dataset.agentId === 'claude', 'router claude after home prefs');
    await tick();
    await tick();
    checks.routerModelSurvivesHomePrefs = rq('.new-task .sb-agent').dataset.model === 'sonnet-b';
    rq('.new-task .sb-agent').removeAttribute('open');

    step = 'router-stale-memory';
    f.resetPrefs();
    f.writeRouterMemory({ executor: 'team', teamId: 'gone-team', agentId: 'gone-agent', byAgent: { codex: { model: 'gone-model', effort: 'ultra', permissionMode: 'gone-mode', maxMode: true } } });
    f.remountRouter();
    await wait(() => rq('.new-task .sb-agent')?.dataset.executor === 'team', 'stale team mount');
    await wait(() => rq('.new-task .sb-agent')?.dataset.teamId === 'team-alpha', 'stale team fallback');
    checks.staleTeamFallsBack = rq('.new-task .sb-agent').dataset.teamId === 'team-alpha';
    await pickAgent(rq('.new-task .sb-agent'), 'Codex');
    await wait(() => rq('.new-task .sb-agent').dataset.agentId === 'codex', 'stale agent fallback');
    await tick();
    await tick();
    checks.staleAgentFallsBack = rq('.new-task .sb-agent').dataset.agentId === 'codex';
    checks.staleModelFallsBack = rq('.new-task .sb-agent').dataset.model === 'gpt-a';
    checks.staleEffortFallsBack = rq('.new-task .sb-agent').dataset.effort === 'low';
    checks.stalePermissionFallsBack = permSelect(rq('.new-task'))?.value === 'ask';
    rq('.new-task .sb-agent').removeAttribute('open');
    checks.staleMemoryNoErrors = f.errors.length === 0;

    step = 'router-storage-failure';
    f.breakRouterStorage();
    f.remountRouter();
    await wait(() => rq('.new-task-send-btn'), 'router mounted with broken storage');
    await routerFill('存储不可用仍可编辑');
    await wait(() => rq('.new-task-send-btn').disabled === false, 'router usable with broken storage');
    checks.brokenStorageKeepsComposer = window.__markdownInput.text(f.routerHost) === '存储不可用仍可编辑';
    checks.brokenStorageNoErrors = f.errors.length === 0;
    f.restoreStorage();

    return { checks, errors: f.errors };
    } catch (error) {
      return { checks, errors: f.errors, step, error: String(error) };
    }
  })()`
})

if (result.error) { console.error('router-composer-controls-ui failed at step ' + result.step + ': ' + result.error); process.exit(1) }
assert.equal(result.checks.hiddenWhenRouterDisabled, true, 'RouterAgent 未开启时不渲染发送按钮')
assert.equal(result.checks.unavailableRenderedDisabled, true, 'RouterAgent 不可用时按钮渲染但禁用')
assert.equal(result.checks.unavailableTitle, true, '不可用时 title 显示原因')
assert.equal(result.checks.routerButtonIsIndependentClass, true, '发送按钮使用独立类名，不挂 .btn-send')
assert.equal(result.checks.routerButtonShowsSendIcon, true, '发送按钮带 SendIcon')
assert.equal(result.checks.routerButtonTitle, true, '可用时 title 含 RouterAgent')
assert.equal(result.checks.routerButtonPairedWithMain, true, '两个发送按钮在同一容器内成对靠右')
assert.equal(result.checks.routerButtonCircular, true, '发送按钮保持 30px 圆形')
assert.equal(result.checks.homeAgentGlobalScope, true, '首页单 Agent 交给 RouterAgent 时使用 global 范围')
assert.equal(result.checks.homeAgentExecution, true, '首页单 Agent 交给 RouterAgent 时携带 execution 且不带首页项目/需求绑定')
assert.equal(result.checks.homeAgentNoDirectCreate, true, '首页单 Agent 交给 RouterAgent 时不直接创建任务')
assert.equal(result.checks.homeTeamPayload, true, '首页 agent团队 交给 RouterAgent 时携带 team 且不携带 execution')
assert.equal(result.checks.homeTeamNoDirectCreate, true, '首页 agent团队 交给 RouterAgent 时不直接创建团队任务')
assert.equal(result.checks.archivedBlocksMainSend, true, '选中已归档项目时主发送按钮禁用')
assert.equal(result.checks.archivedKeepsRouterSend, true, '选中已归档项目时 RouterAgent 发送按钮仍可用')
assert.equal(result.checks.archivedRouterSubmission, true, '选中已归档项目时仍能成功交给 RouterAgent')
assert.equal(result.checks.nativeCommandGuard, true, '原生命令输入提示先移除')
assert.equal(result.checks.nativeCommandKeepsDraft, true, '原生命令提示后草稿保留')
assert.equal(result.checks.routerWorktreeUsesHead, true, '自定义分支下交给 RouterAgent 仍固定从 HEAD 起工作树')
assert.equal(result.checks.worktreeRetryIdempotent, true, '工作树请求重试保持幂等')
assert.equal(result.checks.worktreeRetrySurvivesProjectSwitch, true, '失败后切换首页项目再重试仍复用同一 requestId 与稳定 workdir')
assert.equal(result.checks.routerHasNoProjectPicker, true, 'RouterAgent 不渲染项目/需求选择器')
assert.equal(result.checks.routerHasNoScopeMenu, true, 'RouterAgent 不渲染手动归属菜单')
assert.equal(result.checks.routerMemoryRecorded, true, 'RouterAgent 记录执行方与模型')
assert.equal(result.checks.routerRestoresAgent, true, '重挂载后恢复 Agent')
assert.equal(result.checks.routerRestoresModel, true, '重挂载后恢复模型')
assert.equal(result.checks.routerRestoresEffort, true, '重挂载后恢复推理强度')
assert.equal(result.checks.routerRestoresPermission, true, '重挂载后恢复权限')
assert.equal(result.checks.routerMemoryBeatsSettingsDefault, true, '记忆优先于设置页固定默认模型')
assert.equal(result.checks.routerSecondAgentUsesOwnDefault, true, '第二个 Agent 未记忆时使用设置页默认')
assert.equal(result.checks.routerPerAgentMemory, true, '切回第一个 Agent 恢复它自己的模型')
assert.equal(result.checks.routerSecondAgentMemory, true, '再切到第二个 Agent 恢复它自己的模型')
assert.equal(result.checks.routerOnlyGlobalScope, true, 'RouterAgent 以 global 范围提交')
assert.equal(result.checks.routerOnlyExecutionScope, true, 'RouterAgent 提交的执行配置不带项目/需求绑定')
assert.equal(result.checks.routerOnlyNoPrefsWrite, true, 'RouterAgent 提交回执完成后仍不写首页 prefs')
assert.equal(result.checks.routerOnlyMemoryWritten, true, 'RouterAgent 提交后把实际执行方写回自己的记忆')
assert.equal(result.checks.routerKeepsHomeStorage, true, 'RouterAgent 选择与提交不污染首页模式与团队')
assert.equal(result.checks.staleReceiptDoesNotOverwriteLatestChoice, true, '旧异步提交回执返回后不覆盖 RouterAgent 最新执行方选择')
assert.equal(result.checks.routerTeamMemory, true, '团队选择跨重挂载恢复')
assert.equal(result.checks.routerMemorySurvivesHomePrefs, true, '首页修改模式后 RouterAgent 记忆不被覆盖')
assert.equal(result.checks.routerModelSurvivesHomePrefs, true, '首页修改 prefs 后 RouterAgent 模型记忆不被覆盖')
assert.equal(result.checks.staleTeamFallsBack, true, '失效团队安全降级到可用团队')
assert.equal(result.checks.staleAgentFallsBack, true, '失效 Agent 安全降级')
assert.equal(result.checks.staleModelFallsBack, true, '失效模型安全降级')
assert.equal(result.checks.staleEffortFallsBack, true, '失效推理强度安全降级')
assert.equal(result.checks.stalePermissionFallsBack, true, '失效权限安全降级')
assert.equal(result.checks.staleMemoryNoErrors, true, '失效记忆降级不报错')
assert.equal(result.checks.brokenStorageKeepsComposer, true, 'localStorage 异常时输入框仍可用')
assert.equal(result.checks.brokenStorageNoErrors, true, 'localStorage 异常不报错')
assert.deepEqual(result.errors, [])
console.log('PASS Router composer controls: home send-to-RouterAgent button, global-scope payloads, settings-driven worktree, RouterAgent memory for agent/model/effort/permission/team and safe degradation')
