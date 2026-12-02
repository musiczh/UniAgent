import assert from 'node:assert/strict'
import { resolveSelectableTeamId } from '../src/renderer/components/NewTaskPanel'
import { renderEventStream } from './regression/render-event-stream.mjs'

const teamDef = (id: string, name: string, status: 'active' | 'draft' | 'archived' = 'active') => ({
  id,
  revision: 1,
  name,
  description: '',
  rules: '',
  leaderMemberId: 'leader',
  status,
  createdAt: 1,
  updatedAt: 1,
  limits: { concurrency: 0, maxAssignments: 0, taskMinutes: 0, runMinutes: 0 },
  members: [{ id: 'leader', role: { id: 'r-' + id, name: '架构师', agentId: 'codex', permissionMode: 'ask' as const } }]
})

assert.equal(
  resolveSelectableTeamId(
    [teamDef('t-draft', '草案', 'draft'), teamDef('t-down', '不可用'), teamDef('t-ok', '研发团队'), teamDef('t-alt', '评审团队')],
    { 't-down': 'Leader 不可用' },
    't-down',
    't-alt'
  ),
  't-alt',
  'preferred usable fallback picks last valid team over disabled/unavailable team'
)
assert.equal(
  resolveSelectableTeamId(
    [teamDef('t-draft', '草案', 'draft'), teamDef('t-arch', '归档', 'archived'), teamDef('t-ok', '研发团队')],
    {},
    'missing',
    't-draft'
  ),
  't-ok',
  'falls back to first active and available team when preferred ids are invalid'
)
assert.equal(
  resolveSelectableTeamId(
    [teamDef('t-draft', '草案', 'draft'), teamDef('t-down', '不可用')],
    { 't-down': 'Agent 离线' },
    't-down'
  ),
  '',
  'returns empty string when no active team is available'
)

const result = await renderEventStream([], 'idle', 'new-task-agent-team-ui', {
  setup: `
    import { NewTaskPanel } from './src/renderer/components/NewTaskPanel';
    import { RunConfigPicker } from './src/renderer/components/RunConfigPicker';
    import { emptyNativeCapabilitySnapshot } from './src/shared/nativeCapabilities';
    import { installMarkdownInputDriver } from './test/fixtures/markdown-input-driver.mjs';
    installMarkdownInputDriver();

    localStorage.clear();
    const agents = [
      {
        id: 'codex', name: 'Codex', adapter: 'codex', installed: true, defaultModel: 'gpt-5',
        models: [{ id: 'gpt-5', label: 'GPT-5', efforts: ['low', 'high'], defaultEffort: 'high', supportsFast: true }],
        capabilities: { modelSelect: true, reasoningEffort: true, startupSystemPrompt: true, imageAttachments: true, fileAttachments: true, permissionModes: [{ id: 'ask', label: '询问' }, { id: 'full-access', label: '完全访问' }] },
        lifecycle: { availability: 'available' }
      },
      {
        id: 'claude', name: 'Claude Code', adapter: 'claude', installed: true, defaultModel: 'sonnet',
        models: [{ id: 'sonnet', label: 'Sonnet', efforts: ['medium'], defaultEffort: 'medium' }],
        capabilities: { modelSelect: true, reasoningEffort: true, startupSystemPrompt: true, permissionModes: [{ id: 'ask', label: '询问' }] },
        lifecycle: { availability: 'available' }
      }
    ];
    const mkTeam = (id, name, status = 'active') => ({
      id, revision: 1, name, description: '', rules: '', leaderMemberId: 'leader', status,
      createdAt: 1, updatedAt: 1, limits: { concurrency: 0, maxAssignments: 0, taskMinutes: 0, runMinutes: 0 },
      members: [
        { id: 'leader', role: { id: 'role-' + id + '-l', name: '架构师', agentId: 'codex', permissionMode: 'ask' } },
        { id: 'worker', role: { id: 'role-' + id + '-w', name: '开发', agentId: 'claude', permissionMode: 'ask' } }
      ]
    });
    let teams = [
      mkTeam('team-draft', '草稿团队', 'draft'),
      mkTeam('team-bad', '不可用团队', 'active'),
      mkTeam('team-alpha', '产品研发团队', 'active'),
      mkTeam('team-beta', '内容评审团队', 'active')
    ];
    let teamUnavailableReasons = { 'team-bad': 'Leader 角色对应的 Agent 不可用' };
    let manageCalls = 0;
    const prefs = { lastAgentId: 'codex', lastByAgent: { codex: { model: 'gpt-5', effort: 'high', permissionMode: 'ask' } } };
    window.uniagent = new Proxy({
      homeDir: '/fixture',
      getPrefs: async () => prefs,
      setPrefs: async () => prefs,
      getAppSettings: async () => ({ defaultTaskWorktree: false }),
      listProjects: async () => [{ id: 'default', name: '默认空间', isDefault: true, primaryDirectory: '/fixture', additionalDirectories: [] }],
      listRequirements: async () => [],
      listPresets: async () => [],
      getPersonalAssistant: async () => ({ assistant: { enabled: true, defaultAgentId: 'codex', defaultModel: 'gpt-5', defaultPermissionMode: 'ask' } }),
      getAssistantWorkspace: async () => ({ id: 'assistant-ws', name: '个人助手空间', primaryDirectory: '/fixture/assistant', additionalDirectories: [] }),
      getRouterSnapshot: async () => ({ config: { enabled: false }, available: false }),
      getProjectGitInfo: async () => ({ canCreateWorktree: false, branches: [] }),
      getNativeCapabilities: async input => emptyNativeCapabilitySnapshot(input.agentId, input.workdir)
    }, { get: (target, key) => key in target ? target[key] : String(key).startsWith('on') ? () => () => {} : async () => [] });

    const host = document.body.appendChild(document.createElement('div'));
    host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column';
    const root = createRoot(host);
    function Harness() {
      const [list, setList] = React.useState(teams);
      const [reasons, setReasons] = React.useState(teamUnavailableReasons);
      const [pickerVal, setPickerVal] = React.useState({ agentId: 'codex', model: 'gpt-5', effort: 'high' });
      window.setTeamState = (nextTeams, nextReasons) => { setList(nextTeams); setReasons(nextReasons); };
      return React.createElement(React.Fragment, null,
        React.createElement(NewTaskPanel, {
          agents,
          enabledAgentIds: ['codex', 'claude'],
          teams: list,
          teamUnavailableReasons: reasons,
          onCreateTeam: async () => {},
          onManageTeams: () => { manageCalls++; },
          onCreate: async () => ({ id: 's1', title: 'S1', status: 'idle', createdAt: 1, config: { agentId: 'codex', workdir: '/fixture' } }),
          onCommitCreatedSession: () => {}
        }),
        React.createElement('div', { id: 'picker-host' },
          React.createElement(RunConfigPicker, { agents, value: pickerVal, onChange: setPickerVal })
        )
      );
    }
    root.render(React.createElement(Harness));
    window.teamUiFixture = { host, getManageCalls: () => manageCalls };
  `,
  inspect: `(async () => {
    const f = window.teamUiFixture;
    const tick = () => new Promise(resolve => setTimeout(resolve, 15));
    const wait = async predicate => {
      for (let i = 0; i < 160; i++) { if (predicate()) return; await tick(); }
      throw new Error('new-task-agent-team-ui timeout: ' + f.host.textContent);
    };
    const q = sel => f.host.querySelector(sel);
    const details = () => q('.new-task .sb-agent');
    const entryTitle = el => el?.querySelector('.sb-entry-body')?.firstChild?.textContent?.trim();
    const entries = () => [...details().querySelectorAll('.nt-mode-menu .sb-sub-entry')];
    const entry = label => entries().find(el => entryTitle(el) === label);
    const subMenu = () => details().querySelector('.sb-sub-menu');
    const subOptions = () => [...(subMenu()?.querySelectorAll('[role=option]') || [])];

    await wait(() => q('.new-task .nt-mode-trigger') && q('.new-task .nt-mode-trigger').textContent.includes('GPT-5'));
    const checks = {};

    // 1. Initial main menu: no standalone top-level 专家团/agent团队 entry; Agent first, 模型 second.
    details().querySelector('summary').click();
    await wait(() => entries().length >= 2);
    checks.noTopLevelTeamEntry = entryTitle(entries()[0]) === 'Agent' && entryTitle(entries()[1]) === '模型' && !details().querySelector('.nt-mode-menu').textContent.includes('专家团');

    // 2. Open Agent submenu: ONLY agent团队 sits above first separator; no 个人助手 or 个人助手设置.
    entry('Agent').click();
    await wait(() => subOptions().length >= 3);
    const agentChildren = [...subMenu().children];
    const firstSepIndex = agentChildren.findIndex(el => el.classList.contains('sb-menu-sep'));
    const topGroupText = agentChildren.slice(0, firstSepIndex).map(el => el.textContent).join('|');
    checks.topGroupHasTeamOnly = topGroupText.includes('agent团队') && !topGroupText.includes('个人助手');
    checks.noAssistantOption = !subMenu().textContent.includes('个人助手') && !subMenu().textContent.includes('个人助手设置');

    // 3. Clicking option inside submenu does NOT close details, and selecting agent团队 activates team mode.
    const teamOption = subOptions().find(el => el.textContent.includes('agent团队'));
    teamOption.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    teamOption.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    teamOption.click();
    await wait(() => details().dataset.executor === 'team');
    await tick();
    checks.optionClickKeepsPopoverOpen = details().open && !!subMenu();
    checks.agentTeamSelectedInList = teamOption.getAttribute('aria-selected') === 'true' && teamOption.classList.contains('is-sel');
    checks.persistedTeamModeAndAutoTeam = localStorage.getItem('uniagent.mode') === 'team' && localStorage.getItem('ua.lastTeamId') === 'team-alpha';
    checks.agentRowShowsTeam = entry('Agent')?.querySelector('small')?.textContent?.trim() === 'agent团队';
    checks.modelReplacedWithTeamSelect = !entry('模型') && entry('agent团队选择')?.querySelector('small')?.textContent?.trim() === '产品研发团队';
    checks.singleAgentControlsHidden = !entry('推理强度') && !details().querySelector('.sb-switch-row') && ![...f.host.querySelectorAll('.new-task label.cfg')].some(el => el.textContent.includes('权限'));
    checks.triggerAndPlaceholderRenamed = details().querySelector('summary').textContent.includes('产品研发团队') && details().querySelector('summary').textContent.includes('agent团队') && !f.host.querySelector('.new-task').textContent.includes('专家团');

    // 4. Open agent团队选择 submenu, verify active/draft/unavailable states, switch team, verify 管理agent团队.
    entry('agent团队选择').click();
    await wait(() => subMenu()?.querySelector('.sb-sub-title')?.textContent === 'agent团队选择');
    const draftOpt = subOptions().find(el => el.textContent.includes('草稿团队'));
    const badOpt = subOptions().find(el => el.textContent.includes('不可用团队'));
    const betaOpt = subOptions().find(el => el.textContent.includes('内容评审团队'));
    checks.disabledStates = draftOpt?.disabled === true && draftOpt.textContent.includes('草稿 · 请先启用') && badOpt?.disabled === true && badOpt.textContent.includes('Leader 角色对应的 Agent 不可用');
    const badWrap = badOpt?.closest('.sb-sub-opt-team-wrap');
    const betaTopBefore = betaOpt.getBoundingClientRect().top;
    badWrap?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await wait(() => {
      const tip = document.querySelector('.sb-team-hover-tip[role="tooltip"]');
      return !!tip && tip.parentElement === document.body;
    });
    const hoverTipText = document.querySelector('.sb-team-hover-tip[role="tooltip"]')?.textContent || '';
    const betaTopDuring = betaOpt.getBoundingClientRect().top;
    badWrap?.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
    await wait(() => !document.querySelector('.sb-team-hover-tip[role="tooltip"]'));
    checks.unavailableHoverTooltip = hoverTipText.includes('当前团队不可用') &&
      hoverTipText.includes('Leader 角色对应的 Agent 不可用') &&
      Math.abs(betaTopDuring - betaTopBefore) < 1;
    betaOpt.click();
    await wait(() => localStorage.getItem('ua.lastTeamId') === 'team-beta');
    checks.switchedTeamUpdatesTrigger = details().querySelector('summary').textContent.includes('内容评审团队') && entry('agent团队选择')?.querySelector('small')?.textContent?.trim() === '内容评审团队';

    // 5. Blank-space click (pointerdown on .hero) dismisses popover AND clears activeSub synchronously.
    q('.new-task .hero').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    await wait(() => !details().open && !subMenu());
    details().querySelector('summary').click();
    await wait(() => details().open);
    checks.reopenAfterPointerDownHasNoStaleSubmenu = !subMenu();

    // 6. Blank-space mousedown (without pointerdown) inside composer-box (.sb-spacer) also dismisses popover & submenu.
    entry('agent团队选择').click();
    await wait(() => !!subMenu());
    q('.new-task .sb-spacer').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    await wait(() => !details().open && !subMenu());
    checks.mousedownInsideBlankComposerDismisses = true;

    // 7. Escape key dismisses popover & submenu.
    details().querySelector('summary').click();
    await wait(() => details().open);
    entry('agent团队选择').click();
    await wait(() => !!subMenu());
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(() => !details().open && !subMenu());
    checks.escapeDismisses = true;

    // 8. 管理agent团队 closes popover and invokes onManageTeams.
    details().querySelector('summary').click();
    await wait(() => details().open);
    entry('agent团队选择').click();
    await wait(() => !!subMenu());
    const manageBtn = [...subMenu().querySelectorAll('button')].find(el => el.textContent.includes('管理agent团队'));
    manageBtn.click();
    await wait(() => f.getManageCalls() === 1 && !details().open);
    checks.manageButtonWorks = true;

    // 9. Empty/no-active-team state keeps entry, shows empty state, disables send button.
    window.__markdownInput.fill(f.host, '发送文本检查禁用态');
    await tick();
    window.setTeamState([
      { id: 'team-draft', revision: 1, name: '草稿团队', description: '', rules: '', leaderMemberId: 'l', status: 'draft', createdAt: 1, updatedAt: 1, limits: { concurrency: 0, maxAssignments: 0, taskMinutes: 0, runMinutes: 0 }, members: [] }
    ], {});
    await wait(() => q('.new-task-send-btn').disabled);
    details().querySelector('summary').click();
    await wait(() => details().open);
    entry('agent团队选择').click();
    await wait(() => subMenu()?.textContent.includes('暂无已启用的agent团队'));
    checks.emptyTeamStateShowsAndDisablesSend = q('.new-task-send-btn').disabled && subMenu().textContent.includes('管理agent团队');

    // 10. Switching from agent团队 back to single Agent restores 模型 / 推理强度 / 权限 without 个人助手.
    entry('Agent').click();
    await wait(() => subOptions().some(el => el.textContent.includes('Codex')));
    subOptions().find(el => el.textContent.includes('Codex')).click();
    await wait(() => details().dataset.executor === 'agent' && !!entry('模型'));
    checks.singleAgentRestoresFields = localStorage.getItem('uniagent.mode') === 'session' && !!entry('模型') && !!entry('推理强度') && !entry('agent团队选择') && !details().querySelector('summary').textContent.includes('个人助手');
    checks.singleAgentRestoresPermission = [...f.host.querySelectorAll('.new-task label.cfg')].some(el => el.textContent.includes('权限'));
    q('.new-task .hero').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await wait(() => !details().open);

    // 11. RunConfigPicker outside-click closes its popover too.
    const pickerDetails = q('#picker-host details');
    pickerDetails.querySelector('summary').click();
    await wait(() => pickerDetails.open && !!q('#picker-host .sb-menu-pop'));
    q('.new-task .hero').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    await wait(() => !pickerDetails.open);
    checks.runConfigPickerDismissesOnBlankClick = true;

    return { checks, errors: window.__fixtureErrors };
  })()`
})

assert.deepEqual(result.errors, [])
assert.deepEqual(
  Object.entries(result.checks).filter(([, ok]) => !ok).map(([name]) => name),
  []
)
console.log('PASS new-task-agent-team-ui: Agent menu placement, agent团队选择, rename, no 个人助手设置, and outside-click dismiss')
