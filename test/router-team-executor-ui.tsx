import assert from 'node:assert/strict'
import { renderEventStream } from './regression/render-event-stream.mjs'

const result = await renderEventStream([], 'idle', 'router-team-executor-ui', {
  setup: `
    import { NewTaskPanel } from './src/renderer/components/NewTaskPanel';
    import { emptyNativeCapabilitySnapshot } from './src/shared/nativeCapabilities';
    import { installMarkdownInputDriver } from './test/fixtures/markdown-input-driver.mjs';
    installMarkdownInputDriver();

    localStorage.clear();
    const agents = [
      { id: 'codex', name: 'Codex', adapter: 'codex', installed: true, defaultModel: 'gpt-5',
        models: [{ id: 'gpt-5', label: 'GPT-5', efforts: ['low', 'high'], defaultEffort: 'high' }],
        capabilities: { modelSelect: true, reasoningEffort: true, permissionModes: [{ id: 'ask', label: '询问' }] },
        lifecycle: { availability: 'available' } },
      { id: 'claude', name: 'Claude Code', adapter: 'claude', installed: true, defaultModel: 'sonnet',
        models: [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'], defaultEffort: 'medium' }],
        capabilities: { modelSelect: true, reasoningEffort: true, permissionModes: [{ id: 'ask', label: '询问' }] },
        lifecycle: { availability: 'available' } }
    ];
    const mkTeam = (id, name, status = 'active') => ({
      id, revision: 1, name, description: '', rules: '', leaderMemberId: 'leader', status,
      createdAt: 1, updatedAt: 1, limits: { concurrency: 0, maxAssignments: 0, taskMinutes: 0, runMinutes: 0 },
      members: [
        { id: 'leader', role: { id: 'role-' + id + '-l', name: '架构师', agentId: 'codex', permissionMode: 'ask' } },
        { id: 'worker', role: { id: 'role-' + id + '-w', name: '开发', agentId: 'claude', permissionMode: 'ask' } }
      ]
    });
    const teams = [mkTeam('team-alpha', '产品研发团队'), mkTeam('team-beta', '内容评审团队')];
    const projects = [{ id: 'default', name: '默认空间', isDefault: true, primaryDirectory: '/fixture', additionalDirectories: [] }];
    const requirements = [{ id: 'req-1', name: '界面优化需求', projectId: 'default', status: 'active' }];
    const prefs = { lastAgentId: 'codex', lastByAgent: { codex: { model: 'gpt-5', effort: 'high', permissionMode: 'ask' } } };
    const routed = [], submitted = [], errors = [];
    window.addEventListener('error', event => errors.push(event.message));
    window.addEventListener('unhandledrejection', event => errors.push(String(event.reason)));
    const router = { config: { enabled: true, version: 1, agentId: 'deepseek', model: 'm' }, available: true, sessionId: 'router-session', requests: [] };
    window.uniagent = new Proxy({
      homeDir: '/fixture',
      getPrefs: async () => prefs,
      setPrefs: async () => prefs,
      getAppSettings: async () => ({ defaultTaskWorktree: false }),
      listProjects: async () => projects,
      listRequirements: async () => requirements,
      listPresets: async () => [],
      getPersonalAssistant: async () => undefined,
      getRouterSnapshot: async () => router,
      getRouterDraftImages: async () => [],
      getProjectGitInfo: async () => ({ canCreateWorktree: false, branches: [] }),
      getNativeCapabilities: async input => emptyNativeCapabilitySnapshot(input.agentId, input.workdir),
      submitRouterInput: async input => { routed.push(input); return input }
    }, { get: (target, key) => key in target ? target[key] : String(key).startsWith('on') ? () => () => {} : async () => [] });

    const host = document.body.appendChild(document.createElement('div'));
    host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column';
    let root = createRoot(host);
    const props = {
      agents, enabledAgentIds: ['codex', 'claude'], teams, teamUnavailableReasons: {},
      requirementsEnabled: true, routerMode: router, onRouterSubmitted: () => submitted.push(1),
      onOpenSettings: () => {}, onManageTeams: () => {}
    };
    function Harness() {
      const [reasons, setReasons] = React.useState({});
      window.setTeamReasons = next => setReasons(next);
      return React.createElement(NewTaskPanel, { ...props, teamUnavailableReasons: reasons });
    }
    root.render(React.createElement(Harness));
    window.routerTeamFixture = { host, routed, submitted, errors,
      render: overrides => root.render(React.createElement(NewTaskPanel, { ...props, ...overrides })),
      // 真实卸载重挂载：验证选择持久化，而不是同一实例内的状态残留。
      remount: () => { root.unmount(); root = createRoot(host); root.render(React.createElement(Harness)); } };
  `,
  inspect: `(async () => {
    const f = window.routerTeamFixture;
    const tick = () => new Promise(resolve => setTimeout(resolve, 15));
    const wait = async predicate => {
      for (let i = 0; i < 200; i++) { if (predicate()) return; await tick(); }
      throw new Error('router-team-executor-ui timeout: ' + f.host.textContent + ' / ' + f.errors);
    };
    const q = sel => f.host.querySelector(sel);
    const details = () => q('.new-task .sb-agent');
    const entryTitle = el => el?.querySelector('.sb-entry-body')?.firstChild?.textContent?.trim();
    const entries = () => [...details().querySelectorAll('.nt-mode-menu .sb-sub-entry')];
    const entry = label => entries().find(el => entryTitle(el) === label);
    const subMenu = () => details().querySelector('.sb-sub-menu');
    const subOptions = () => [...(subMenu()?.querySelectorAll('[role=option]') || [])];
    const openMenu = async () => { if (!details().open) details().querySelector('summary').click(); await wait(() => details().open); };
    const triggerText = () => details().querySelector('summary').textContent;
    const fill = async text => { window.__markdownInput.fill(f.host, text); await tick(); };
    const checks = {};
    let step = 'init';
    try {

    step = 'boot'; await wait(() => q('.new-task .nt-mode-trigger')?.textContent.includes('GPT-5'));

    step = '1'; // 1. RouterAgent 的执行方 Agent 列表现在也能选择 agent 团队。
    await openMenu();
    await wait(() => entries().length >= 3);
    checks.modelAndEffortRows = entryTitle(entries()[1]) === '模型' && entryTitle(entries()[2]) === '推理强度';
    entry('Agent').click();
    await wait(() => subOptions().length >= 3);
    const teamOption = subOptions().find(el => el.textContent.includes('agent团队'));
    checks.teamOptionOffered = !!teamOption && !teamOption.disabled;

    step = '2'; // 2. 选中团队：模型/推理强度隐藏，出现团队选择行，触发器与状态提示更新。
    teamOption.click();
    await wait(() => details().dataset.executor === 'team');
    checks.agentRowShowsTeam = entry('Agent')?.querySelector('small')?.textContent?.trim() === 'agent团队';
    checks.teamRowShowsSelection = !!entry('agent团队选择') && entry('agent团队选择').querySelector('small')?.textContent?.includes('产品研发团队');
    checks.modelEffortHidden = !entry('模型') && !entry('推理强度');
    checks.triggerShowsTeam = triggerText().includes('产品研发团队') && triggerText().includes('agent团队');
    details().removeAttribute('open');
    // RouterAgent 已移除项目/需求选择器：归属固定交给路由器。
    checks.noProjectPicker = !q('.project-picker') && !q('.project-picker-trigger');
    checks.noScopeMenu = !q('.scope-picker-auto');
    checks.permissionHidden = ![...f.host.querySelectorAll('.new-task label.cfg')].some(el => el.textContent.includes('权限'));

    step = '3'; // 3. 提交：团队随路由请求发送，不传单 Agent 执行配置，范围固定 global。
    q('.new-task .sb-agent').removeAttribute('open');
    await fill('排查 Android 模板商业化拦截');
    q('.new-task-send-btn').click();
    await wait(() => f.routed.length === 1);
    const routed = f.routed[0];
    checks.teamPayload = routed.team?.teamId === 'team-alpha' && routed.execution === undefined;
    checks.globalScope = routed.scope.kind === 'global' && routed.prompt === '排查 Android 模板商业化拦截';
    checks.workspaceSelection = routed.team?.workspaceSelection?.mode === 'local';
    await wait(() => f.submitted.length === 1);

    step = '4'; // 4. 团队选择跨重挂载持久化，且不写首页的团队/模式偏好。
    f.remount();
    await wait(() => q('.new-task .sb-agent')?.dataset.executor === 'team' && q('.new-task .sb-agent')?.dataset.teamId === 'team-alpha');
    checks.teamSurvivesRemount = triggerText().includes('产品研发团队');
    checks.routerKeepsHomePrefs = localStorage.getItem('uniagent.mode') === null && localStorage.getItem('ua.lastTeamId') === null;
    checks.routerMemoryWritten = (() => {
      try {
        const memory = JSON.parse(localStorage.getItem('ua.router-task-executor') || '{}');
        return memory.executor === 'team' && memory.teamId === 'team-alpha';
      } catch { return false; }
    })();

    step = '5'; // 5. 切回普通 Agent：模型/推理强度恢复，提交不再携带团队，范围仍为 global。
    await openMenu();
    entry('Agent').click();
    await wait(() => subOptions().some(el => el.textContent.includes('Claude Code')));
    subOptions().find(el => el.textContent.includes('Claude Code')).click();
    await wait(() => details().dataset.executor === 'agent');
    checks.agentRestored = entries().map(entryTitle).join('|') === 'Agent|模型|推理强度' && triggerText().includes('Sonnet');
    await fill('用普通 Agent 继续');
    q('.new-task-send-btn').click();
    await wait(() => f.routed.length === 2);
    checks.agentPayload = f.routed[1].team === undefined && f.routed[1].execution?.agentId === 'claude';
    checks.agentGlobalScope = f.routed[1].scope.kind === 'global' && f.routed[1].execution.projectId === undefined && f.routed[1].execution.requirementId === undefined;
    await wait(() => f.submitted.length === 2);

    step = '6'; // 6. Agent 选择同样跨重挂载持久化。
    f.remount();
    await wait(() => q('.new-task .sb-agent')?.dataset.agentId === 'claude' && q('.new-task .sb-agent')?.dataset.executor === 'agent');
    checks.agentSurvivesRemount = q('.new-task .nt-mode-trigger')?.textContent.includes('Sonnet') === true;

    step = '7'; // 7. 团队不可用时禁用提交并保留原因，不静默改投单 Agent。
    f.render({ teamUnavailableReasons: { 'team-alpha': 'Leader 角色对应的 Agent 不可用' } });
    await tick();
    await openMenu();
    entry('Agent').click();
    await wait(() => subOptions().some(el => el.textContent.includes('agent团队')));
    subOptions().find(el => el.textContent.includes('agent团队')).click();
    await wait(() => !!q('.new-task .sb-agent')?.textContent.includes('agent团队'));
    checks.unavailableDisablesSend = q('.new-task-send-btn').disabled === true;
    return { checks, errors: f.errors };
    } catch (error) {
      return { checks, errors: f.errors, step, error: String(error) };
    }

  })()`
})

if (result.error) { console.error('router-team-executor-ui failed at step ' + result.step + ': ' + result.error); process.exit(1) }
assert.equal(result.checks.modelAndEffortRows, true, 'RouterAgent 保留 Agent / 模型 / 推理强度三项')
assert.equal(result.checks.teamOptionOffered, true, 'RouterAgent 的 Agent 列表提供 agent团队选项')
assert.equal(result.checks.agentRowShowsTeam, true, '选中团队后 Agent 行显示 agent团队')
assert.equal(result.checks.teamRowShowsSelection, true, '团队模式提供换团队入口')
assert.equal(result.checks.modelEffortHidden, true, '团队模式隐藏模型与推理强度')
assert.equal(result.checks.triggerShowsTeam, true, '触发器显示团队名与 agent团队')
assert.equal(result.checks.noProjectPicker, true, 'RouterAgent 不再渲染项目/需求选择器')
assert.equal(result.checks.noScopeMenu, true, 'RouterAgent 不再渲染手动归属菜单')
assert.equal(result.checks.permissionHidden, true, '团队模式沿用 Leader 权限设置')
assert.equal(result.checks.teamPayload, true, '提交路由请求携带 team，且不携带单 Agent 执行配置')
assert.equal(result.checks.globalScope, true, 'RouterAgent 以 global 范围交给路由器')
assert.equal(result.checks.workspaceSelection, true, '团队创建沿用全局工作区设置')
assert.equal(result.checks.teamSurvivesRemount, true, '团队选择跨重挂载持久化')
assert.equal(result.checks.routerKeepsHomePrefs, true, 'RouterAgent 不写首页的团队与模式偏好')
assert.equal(result.checks.routerMemoryWritten, true, 'RouterAgent 用自己的 key 记录执行方')
assert.equal(result.checks.agentRestored, true, '切回普通 Agent 后恢复模型/推理强度')
assert.equal(result.checks.agentPayload, true, '普通 Agent 提交不带团队')
assert.equal(result.checks.agentGlobalScope, true, '单 Agent 提交同样以 global 范围且不带项目/需求绑定')
assert.equal(result.checks.agentSurvivesRemount, true, 'Agent 选择跨重挂载持久化')
assert.equal(result.checks.unavailableDisablesSend, true, '团队不可用时禁用提交')
assert.deepEqual(result.errors, [])
console.log('PASS Router team executor: team option in RouterAgent without a scope picker, global-scope team/agent payloads, cross-remount persistence and unavailable guard')
