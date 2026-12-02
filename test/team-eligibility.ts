import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import type { AgentDef, AgentRole } from '../src/shared/types'
import { TEAM_MCP_ADAPTERS, inspectTeamDraftIssues, teamAgentUnavailableReason, teamDraftMemberUnavailableReason, teamEligibilityShortLabel, teamRoleUnavailableReason } from '../src/shared/teamEligibility'
import { buildAgentRoleCatalog } from '../src/main/agentRoles'
import { TeamService } from '../src/main/teamService'
import { TeamStore } from '../src/main/teamStore'
import { ProjectStore } from '../src/main/projectStore'
import { Orchestrator } from '../src/main/orchestrator'
import { SessionStore } from '../src/main/sessionStore'
import { DEFAULT_TEAM_LIMITS, DEFAULT_TEAM_RULES } from '../src/shared/teamTypes'
import { ANTIGRAVITY_PERMISSION_MODES } from '../src/shared/antigravity'
import { renderComponent } from './regression/render-component.mjs'

const modes = [{ id: 'read-only', label: '只读' }, { id: 'full-access', label: '完全访问' }]
const codex = (extra: Partial<AgentDef> = {}): AgentDef => ({
  id: 'codex', name: 'Codex', bin: 'codex', adapter: 'codex', icon: '', builtin: true, installed: true, models: [],
  capabilities: { modelSelect: true, reasoningEffort: true, streaming: true, steer: true, permissionModes: modes },
  ...extra
})
const antigravity = (extra: Partial<AgentDef> = {}): AgentDef => ({
  id: 'antigravity', name: 'Antigravity', bin: 'agy', adapter: 'antigravity', installed: true, models: [],
  capabilities: { protocol: 'acp', startupSystemPrompt: true, steer: true, permissionModes: ANTIGRAVITY_PERMISSION_MODES },
  ...extra
})
const role = (agentId: string, extra: Partial<AgentRole> = {}): AgentRole => ({ id: 'role_' + agentId, name: agentId, agentId, permissionMode: 'full-access', ...extra })

// 1. Agent gate: every rejection reason is user-facing Chinese, in a stable order.
assert.equal(teamAgentUnavailableReason(undefined), '未安装该 Agent')
assert.equal(teamAgentUnavailableReason(codex({ installed: false })), '未安装该 Agent')
assert.equal(teamAgentUnavailableReason(codex({ adapter: 'generic' })), '通用 Agent 暂不支持加入团队')
assert.equal(teamAgentUnavailableReason(codex({ incompatible: true })), '当前 Agent 版本或协议不兼容')
assert.equal(teamAgentUnavailableReason(codex({ incompatible: true, unavailableReason: '协议版本过旧' })), '协议版本过旧')
assert.equal(teamAgentUnavailableReason(codex({ authenticationRequired: true })), '尚未完成登录或 API 配置')
assert.equal(teamAgentUnavailableReason(codex({ lifecycle: { availability: 'needs-auth' } })), '当前 Agent 处于不可用状态')
assert.equal(teamAgentUnavailableReason(codex({ adapter: 'kimi' })), '当前 Agent 暂不支持团队 MCP 协作')
assert.equal(teamAgentUnavailableReason(antigravity({ capabilities: { protocol: 'acp', startupSystemPrompt: false, steer: true, permissionModes: ANTIGRAVITY_PERMISSION_MODES } })), 'Antigravity 当前版本不支持启动系统指令')
assert.equal(teamAgentUnavailableReason(codex({ capabilities: { ...codex().capabilities, steer: false } })), '当前 Agent 不支持运行中补充（steer），暂不可加入团队')
assert.equal(teamAgentUnavailableReason(codex()), undefined)
for (const adapter of TEAM_MCP_ADAPTERS) {
  assert.notEqual(teamAgentUnavailableReason(codex({ adapter: adapter as AgentDef['adapter'] })), '当前 Agent 暂不支持团队 MCP 协作', adapter + ' is a supported team adapter')
}
assert.deepEqual(TEAM_MCP_ADAPTERS, ['codex', 'traex', 'claude', 'qoder', 'zcode', 'antigravity', 'deepseek'])
console.log('PASS team agent eligibility covers install, adapter, auth, startup prompt and steer gates')

// 2. Role-level reasons combine the Agent gate and friendly internal-code mapping.
const agents = [codex(), antigravity(), codex({ id: 'deepseek', adapter: 'deepseek', capabilities: { ...codex().capabilities, steer: false } })]
assert.equal(teamRoleUnavailableReason(role('deepseek'), agents), '当前 Agent 不支持运行中补充（steer），暂不可加入团队')
assert.equal(teamRoleUnavailableReason(role('codex'), agents, 'role_model_unavailable: gpt-9'), '模型「gpt-9」不可用，请重新选择')
assert.equal(
  teamRoleUnavailableReason(role('codex'), agents, 'role_model_unavailable: ["uniagent-src","trae-8943"]', id => id.includes('trae-8943') ? 'DeepSeek-V4.1-Flash Max' : undefined),
  '模型「DeepSeek-V4.1-Flash Max」不可用，请重新选择'
)
assert.equal(teamRoleUnavailableReason(role('codex'), agents, 'role_model_unavailable: ["uniagent-src","trae-8943"]'), '模型「trae-8943」不可用，请重新选择')
assert.equal(teamRoleUnavailableReason(role('codex'), agents, 'role_model_unavailable: uniagent-model:third-party:src:trae-8943'), '模型「trae-8943」不可用，请重新选择')
assert.equal(teamRoleUnavailableReason(role('codex'), agents, 'role_effort_unsupported: ultra'), '推理深度「ultra」不受当前模型支持')
assert.equal(teamRoleUnavailableReason(role('codex'), agents, 'role_permission_unsupported: plan'), '权限「plan」不受当前 Agent 支持')
assert.equal(teamRoleUnavailableReason(role('codex'), agents, 'role_skills_unsupported'), '当前 Agent 不支持角色 Skills 限制')
assert.equal(teamRoleUnavailableReason(role('codex'), agents, 'Antigravity 当前程序未声明会话系统指令追加能力。'), 'Antigravity 当前程序未声明会话系统指令追加能力。')
assert.equal(teamRoleUnavailableReason(role('codex'), agents, 'unexpected_internal_code'), '角色配置不可用：unexpected_internal_code')
assert.equal(teamRoleUnavailableReason(role('codex'), agents), undefined)
assert.equal(teamRoleUnavailableReason(role('ghost'), agents), '未安装该 Agent', 'the Agent gate wins over the role reason')
assert.equal(teamEligibilityShortLabel('当前 Agent 不支持运行中补充（steer），暂不可加入团队'), '不支持 steer')
assert.equal(teamEligibilityShortLabel('当前 Agent 暂不支持团队 MCP 协作'), '不支持团队 MCP')
assert.equal(teamEligibilityShortLabel('尚未完成登录或 API 配置'), '未登录')
console.log('PASS role eligibility maps internal codes and keeps the Agent gate first')

// 3. The role catalog uses the same rule for team seats only.
const catalog = buildAgentRoleCatalog([role('codex'), role('deepseek'), role('antigravity')], agents, true)
assert.deepEqual(catalog.map(entry => entry.executable), [true, false, true])
assert.equal(catalog[1].unavailableReason, '当前 Agent 不支持运行中补充（steer），暂不可加入团队')
const globalCatalog = buildAgentRoleCatalog([role('deepseek')], agents, false)
assert.equal(globalCatalog[0].executable, true, 'ordinary role catalogs are not gated by team capabilities')
console.log('PASS team role catalogs mark steer-less agents as unavailable')

// 4. Saving an active team validates every seat; drafts and old projects stay editable.
const root = mkdtempSync(join(tmpdir(), 'team-eligibility-'))
const previousUserData = process.env.UNIAGENT_USER_DATA
try {
  process.env.UNIAGENT_USER_DATA = root
  mkdirSync(join(root, 'model-sources'), { recursive: true })
  writeFileSync(join(root, 'model-sources', 'settings.json'), JSON.stringify({
    version: 1,
    revision: 'r1',
    sources: [{ id: 'src-trae', name: 'Trae', models: [{ id: 'trae-8943', label: 'DeepSeek-V4.1-Flash Max' }] }],
    bindings: []
  }))
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const spaces = new ProjectStore(root)
  const space = spaces.create({ name: 'Eligibility', primaryDirectory: workspace, additionalDirectories: [] })
  const orchestrator = new Orchestrator(id => agents.find(candidate => candidate.id === id), new SessionStore(join(root, 'sessions.json')), join(root, 'artifacts'), join(root, 'logs'), (cfg, validate) => spaces.resolveSessionConfig(cfg, validate))
  const store = new TeamStore(root)
  const service = new TeamService(orchestrator, spaces, () => agents, store)
  const base = {
    name: 'Eligibility team', description: '', rules: DEFAULT_TEAM_RULES, limits: { ...DEFAULT_TEAM_LIMITS },
    leaderMemberId: 'leader',
    members: [
      { id: 'leader', role: role('codex', { name: 'Leader' }) },
      { id: 'alpha', role: role('codex', { name: 'Alpha' }) }
    ]
  }
  const active = service.saveTeam({ ...base, status: 'active' })
  assert.equal(service.catalog().unavailableReasons[active.id], undefined)
  const withSteerless = { ...base, members: [base.members[0], { id: 'alpha', role: role('deepseek', { name: 'Alpha' }) }] }
  assert.throws(() => service.saveTeam({ ...withSteerless, status: 'active' }), /Alpha: 当前 Agent 不支持运行中补充（steer），暂不可加入团队/)
  const draft = service.saveTeam({ ...withSteerless, status: 'draft' })
  assert.match(service.catalog().unavailableReasons[draft.id] || '', /^Alpha: /)
  assert.ok(!/^Error:/.test(service.catalog().unavailableReasons[draft.id] || ''), 'catalog unavailableReasons must not expose raw Error: prefix')
  const withMissingSourceModel = service.saveTeam({
    ...base,
    name: 'Missing model team',
    status: 'draft',
    members: [base.members[0], { id: 'alpha', role: role('antigravity', { name: 'Alpha', model: '["uniagent-src-trae","trae-8943"]' }) }]
  })
  assert.equal(service.catalog().unavailableReasons[withMissingSourceModel.id], 'Alpha: 模型「DeepSeek-V4.1-Flash Max」不可用，请重新选择')
  const withMissingCodexSourceModel = service.saveTeam({
    ...base,
    name: 'Missing codex source model team',
    status: 'draft',
    members: [base.members[0], { id: 'alpha', role: role('codex', { name: 'Alpha', model: 'uniagent-model:third-party:src-trae:trae-8943' }) }]
  })
  assert.equal(service.catalog().unavailableReasons[withMissingCodexSourceModel.id], 'Alpha: 模型「DeepSeek-V4.1-Flash Max」不可用，请重新选择')
  const singleMemberDraft = service.saveTeam({
    ...base,
    name: 'Single member draft',
    status: 'draft',
    members: [base.members[0]]
  })
  assert.equal(service.catalog().unavailableReasons[singleMemberDraft.id], '团队至少需要 1 位 Leader 和 1 位成员')
  const multiBrokenInput = {
    ...base,
    name: 'Multi broken draft',
    members: [
      { id: 'alpha', role: role('deepseek', { name: 'Alpha' }) },
      { id: 'beta', role: role('codex', { name: 'Beta', model: 'uniagent-model:third-party:src-trae:trae-8943' }) }
    ],
    leaderMemberId: 'alpha'
  }
  const multiBrokenDraft = service.saveTeam({ ...multiBrokenInput, status: 'draft' })
  const multiCatalog = service.catalog()
  assert.equal(
    multiCatalog.unavailableReasons?.[multiBrokenDraft.id],
    'Alpha: 当前 Agent 不支持运行中补充（steer），暂不可加入团队；Beta: 模型「DeepSeek-V4.1-Flash Max」不可用，请重新选择'
  )
  assert.deepEqual(multiCatalog.memberUnavailableReasons?.[multiBrokenDraft.id], {
    alpha: '当前 Agent 不支持运行中补充（steer），暂不可加入团队',
    beta: '模型「DeepSeek-V4.1-Flash Max」不可用，请重新选择'
  })
  assert.throws(() => service.saveTeam({ ...multiBrokenInput, status: 'active' }), /Alpha: /)
  // The team is still openable, but it can never create a project while invalid.
  assert.equal(store.team(draft.id).status, 'draft')
  await assert.rejects(service.create({ teamId: draft.id, spaceId: space.id, prompt: 'Blocked' }), /team_not_active/)
  // A historical project with an unavailable member still loads and stays readable.
  const project = await service.create({ teamId: active.id, spaceId: space.id, prompt: 'Readable project' })
  store.change(project.id, p => { p.team.members[1] = { id: 'alpha', role: role('deepseek', { name: 'Alpha' }) } })
  assert.equal(service.catalog().projects.find(item => item.id === project.id)!.team.members.length, 2)
  service.close()
} finally {
  if (previousUserData === undefined) delete process.env.UNIAGENT_USER_DATA
  else process.env.UNIAGENT_USER_DATA = previousUserData
  rmSync(root, { recursive: true, force: true })
}
// 4b. Old teams.json files still load: the four retired limits are kept as
//     compatibility data and maxRelayRounds falls back to the 2-round default.
try {
  const legacyRoot = mkdtempSync(join(tmpdir(), 'team-legacy-limits-'))
  try {
    mkdirSync(legacyRoot, { recursive: true })
    writeFileSync(join(legacyRoot, 'teams.json'), JSON.stringify([{
      id: 'team_legacy', revision: 1, name: 'Legacy team', description: '', rules: DEFAULT_TEAM_RULES, leaderMemberId: 'leader',
      members: [
        { id: 'leader', role: { id: 'role_leader', name: 'Leader', agentId: 'codex', permissionMode: 'full-access' } },
        { id: 'alpha', role: { id: 'role_alpha', name: 'Alpha', agentId: 'codex', permissionMode: 'full-access' } }
      ],
      limits: { concurrency: 2, maxAssignments: 10, taskMinutes: 30, runMinutes: 60 },
      status: 'active', createdAt: 1, updatedAt: 1
    }]))
    const legacyStore = new TeamStore(legacyRoot)
    assert.deepEqual(legacyStore.catalog().errors, [], 'a legacy teams.json loads without errors')
    assert.deepEqual(legacyStore.team('team_legacy').limits, { maxRelayRounds: 2, concurrency: 2, maxAssignments: 10, taskMinutes: 30, runMinutes: 60 }, 'retired limits load but the relay default is applied')
  } finally { rmSync(legacyRoot, { recursive: true, force: true }) }
} finally { /* keeps the outer fixture free of extra cleanup paths */ }
console.log('PASS active teams validate every seat while drafts, old projects and legacy limits stay compatible')

// 5. Config UI increment: only 互派返工上限 remains in 执行限制, and unavailable
//    members/agents are greyed out with a hoverable reason.
const previewAgent = (id: string, name: string, adapter: AgentDef['adapter'], steer: boolean): AgentDef => ({
  id, name, bin: id, adapter, icon: '', builtin: true, installed: true, models: [],
  capabilities: { modelSelect: true, reasoningEffort: true, streaming: true, steer, permissionModes: modes }
})
const configAgents = [previewAgent('codex', 'Codex', 'codex', true), previewAgent('deepseek', 'DeepSeek Harness', 'deepseek', false), previewAgent('kimi', 'Kimi Code', 'kimi', true)]
const uiSetup = `
  const agents = ${JSON.stringify(configAgents)};
  const entries = [
    { role: { id: 'role_ok', name: '资料调研员', agentId: 'codex', permissionMode: 'full-access' }, executable: true },
    { role: { id: 'role_steerless', name: '文本员', agentId: 'deepseek', permissionMode: 'full-access' }, executable: false, unavailableReason: '当前 Agent 不支持运行中补充（steer），暂不可加入团队' }
  ];
  window.uniagent = {
    listRoles: async () => entries,
    createTeamRole: async (role) => role,
    saveTeam: async (team) => team,
    deleteTeam: async () => {},
    teamMetrics: async () => ({}),
    teamMetricsOverview: async () => ({ range: 'all', generatedAt: 0, summary: {}, projects: [] }),
    onTeamMetricsChanged: () => () => {}
  };
  window.__componentProps = { kind: 'teams', teams: [], agents, spaces: [], onChanged: () => {} };
`
const management = await renderComponent({
  component: { path: './src/renderer/components/TeamManagement.tsx', name: 'TeamManagement' },
  setup: uiSetup,
  waitMs: 400,
  inspect: `(async()=>{
    const tick=(ms=120)=>new Promise(resolve=>setTimeout(resolve,ms));
    const host=window.__componentHost;
    const button=(text)=>[...host.querySelectorAll('button')].find(node=>node.textContent.includes(text));
    button('创建团队').click(); await tick();
    const limits=host.querySelector('.limit-settings');
    const limitSummaryEl=limits.querySelector('summary');
    const limitBody=limits.querySelector('.limit-settings-body');
    const limitCaret=limits.querySelector('.limit-settings-caret');
    const limitCaretSvg=limitCaret?.querySelector('svg');
    const closedLabel=limits.querySelector('.limit-settings-label-closed');
    const openLabel=limits.querySelector('.limit-settings-label-open');
    const pillText=()=>limits.querySelector('.limit-settings-pill')?.textContent?.trim() || '';
    const limitCss=getComputedStyle(limits);
    const summaryCss=getComputedStyle(limitSummaryEl);
    limitSummaryEl.focus();
    const limitClosed={
      open:limits.open,
      focusable:document.activeElement===limitSummaryEl,
      border:parseFloat(limitCss.borderTopWidth),
      radius:parseFloat(limitCss.borderTopLeftRadius),
      background:limitCss.backgroundColor,
      summaryHeight:limitSummaryEl.getBoundingClientRect().height,
      cursor:summaryCss.cursor,
      caretVisible:!!limitCaretSvg?.checkVisibility(),
      caretTransform:limitCaret ? getComputedStyle(limitCaret).transform : '',
      pill:pillText(),
      closedLabelVisible:!!closedLabel && getComputedStyle(closedLabel).display !== 'none',
      closedLabelText:closedLabel?.textContent?.trim() || '',
      openLabelVisible:!!openLabel && getComputedStyle(openLabel).display !== 'none',
      bodyVisible:!!limitBody?.checkVisibility(),
    };
    limitSummaryEl.click(); await tick(260);
    const limitFields=[...limits.querySelectorAll('.team-limit-grid .team-field')].map(node=>node.querySelector('input')?.getAttribute('aria-label'));
    const limitSummary=limitSummaryEl.textContent;
    const limitValue=limits.querySelector('.team-limit-grid input')?.value;
    const limitOpened={
      open:limits.open,
      bodyVisible:!!limitBody?.checkVisibility(),
      bodyBorder:limitBody ? parseFloat(getComputedStyle(limitBody).borderTopWidth) : 0,
      caretTransform:limitCaret ? getComputedStyle(limitCaret).transform : '',
      closedLabelVisible:!!closedLabel && getComputedStyle(closedLabel).display !== 'none',
      openLabelVisible:!!openLabel && getComputedStyle(openLabel).display !== 'none',
      openLabelText:openLabel?.textContent?.trim() || '',
    };
    const unlimitedSwitch=limits.querySelector('[aria-label="互派返工上限不限制"]');
    unlimitedSwitch?.click(); await tick();
    const limitUnlimited={
      pill:pillText(),
      disabled:!!limits.querySelector('.team-limit-grid input')?.disabled,
    };
    unlimitedSwitch?.click(); await tick();
    const limitRestored={
      pill:pillText(),
      disabled:!!limits.querySelector('.team-limit-grid input')?.disabled,
      value:limits.querySelector('.team-limit-grid input')?.value,
    };
    limitSummaryEl.click(); await tick(260);
    const limitReclosed={
      open:limits.open,
      bodyVisible:!!limitBody?.checkVisibility(),
      caretTransform:limitCaret ? getComputedStyle(limitCaret).transform : '',
      closedLabelVisible:!!closedLabel && getComputedStyle(closedLabel).display !== 'none',
      openLabelVisible:!!openLabel && getComputedStyle(openLabel).display !== 'none',
    };
    button('＋ 添加成员').click(); await tick(200);
    const picker=host.querySelector('[aria-label="添加成员"]');
    const rowEls=[...picker.querySelectorAll('.team-role-option')];
    const rows=rowEls.map(row=>({
      text:row.textContent, title:row.getAttribute('title'), unavailable:row.classList.contains('is-unavailable'),
      buttonDisabled:row.querySelector('button')?.disabled, tip:row.querySelector('.team-role-tip')?.textContent
    }));
    const blockedEl=rowEls.find(row=>row.classList.contains('is-unavailable'));
    blockedEl.dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));
    await tick(80);
    const tipVisible=blockedEl.querySelector('.team-role-tip') ? getComputedStyle(blockedEl.querySelector('.team-role-tip')).display : 'none';
    const okButton=rowEls.find(row=>!row.classList.contains('is-unavailable')).querySelector('button');
    okButton.click(); await tick(200);
    const members=[...host.querySelectorAll('.team-member-row .team-member-label strong')].map(node=>node.textContent);
    return {limitFields, limitSummary, limitValue, limitClosed, limitOpened, limitUnlimited, limitRestored, limitReclosed, rows, tipVisible, members, errors:window.__fixtureErrors};
  })()`,
  screenshot: { path: process.cwd() + '/out/test/team-config-increment.png', width: 1180, height: 900 }
})
assert.deepEqual(management.limitFields, ['互派返工上限'], 'only the relay round guard remains in 执行限制')
assert.match(management.limitSummary, /互派返工 2 轮/, 'the summary defaults to 2 rounds')
assert.equal(management.limitValue, '2')
assert.equal(management.limitClosed.open, false, '执行限制 defaults to collapsed')
assert.equal(management.limitClosed.focusable, true, '执行限制 summary is keyboard-focusable')
assert.ok(management.limitClosed.border > 0 && management.limitClosed.radius > 0, '执行限制 renders a visible bordered card')
assert.notEqual(management.limitClosed.background, 'rgba(0, 0, 0, 0)', '执行限制 renders a visible surface background')
assert.ok(management.limitClosed.summaryHeight >= 40, 'summary header maintains a generous clickable row height')
assert.equal(management.limitClosed.cursor, 'pointer')
assert.equal(management.limitClosed.caretVisible, true, 'collapsed 执行限制 displays a visible disclosure chevron')
assert.equal(management.limitClosed.caretTransform, 'none')
assert.equal(management.limitClosed.pill, '互派返工 2 轮')
assert.equal(management.limitClosed.closedLabelVisible, true)
assert.equal(management.limitClosed.closedLabelText, '展开设置')
assert.equal(management.limitClosed.openLabelVisible, false)
assert.equal(management.limitClosed.bodyVisible, false, 'collapsed 执行限制 hides its body')
assert.equal(management.limitOpened.open, true, 'clicking summary expands 执行限制')
assert.equal(management.limitOpened.bodyVisible, true)
assert.ok(management.limitOpened.bodyBorder > 0, 'expanded body is separated from the header')
assert.equal(management.limitOpened.caretTransform, 'matrix(0, 1, -1, 0, 0, 0)', 'expanded chevron rotates 90 degrees')
assert.equal(management.limitOpened.closedLabelVisible, false)
assert.equal(management.limitOpened.openLabelVisible, true)
assert.equal(management.limitOpened.openLabelText, '收起')
assert.deepEqual(management.limitUnlimited, { pill: '互派返工 不限制', disabled: true }, 'toggling 不限制 updates summary pill and disables input')
assert.deepEqual(management.limitRestored, { pill: '互派返工 2 轮', disabled: false, value: '2' }, 'toggling 不限制 off restores limit pill and input')
assert.deepEqual(management.limitReclosed, { open: false, bodyVisible: false, caretTransform: 'none', closedLabelVisible: true, openLabelVisible: false }, 'clicking summary again collapses 执行限制 cleanly')
assert.equal(management.rows.length, 2)
assert.equal(management.rows[0].unavailable, false)
assert.equal(management.rows[1].unavailable, true, 'unavailable roles are greyed out')
assert.equal(management.rows[1].buttonDisabled, true, 'the row button is disabled')
assert.equal(management.rows[1].title, '当前 Agent 不支持运行中补充（steer），暂不可加入团队', 'the non-disabled wrapper carries the hover reason')
assert.match(management.rows[1].tip, /steer/, 'a styled tooltip repeats the reason')
assert.equal(management.tipVisible, 'block', 'hovering the wrapper reveals the tooltip even though the button is disabled')
assert.deepEqual(management.members, ['资料调研员'])
assert.deepEqual(management.errors, [])

const roleDetail = await renderComponent({
  component: { path: './src/renderer/components/SettingsPanel.tsx', name: 'RoleDetail' },
  setup: `
    const agents = ${JSON.stringify(configAgents)};
    window.uniagent = new Proxy({}, { get: (_, key) => String(key).startsWith('on') ? () => () => {} : async () => null });
    window.__componentProps = { agents, projects: [], entry: null, role: { id: '', name: '审查员', agentId: '', permissionMode: 'full-access' }, teamScope: true, onBack: () => {}, onSave: () => {} };
  `,
  waitMs: 350,
  inspect: `(async()=>{
    const tick=(ms=100)=>new Promise(resolve=>setTimeout(resolve,ms));
    const host=window.__componentHost;
    const trigger=host.querySelector('.team-agent-trigger');
    const closed={menu:!!document.querySelector('.team-agent-menu'), text:trigger.textContent};
    trigger.click(); await tick(150);
    const options=[...document.querySelectorAll('.team-agent-option')].map(node=>({
      id: node.getAttribute('data-agent-id'), disabled: node.getAttribute('aria-disabled'),
      reason: node.getAttribute('title'), role: node.getAttribute('role'), meta: node.querySelector('.team-agent-meta')?.textContent,
      tip: node.querySelector('.team-agent-tip')?.textContent
    }));
    const blocked=document.querySelector('.team-agent-option[data-agent-id="deepseek"]');
    blocked.dispatchEvent(new MouseEvent('mouseover',{bubbles:true})); await tick(60);
    const tipVisible=getComputedStyle(blocked.querySelector('.team-agent-tip')).display;
    blocked.dispatchEvent(new MouseEvent('click',{bubbles:true})); await tick(80);
    const afterBlockedClick={menu:!!document.querySelector('.team-agent-menu'), text:host.querySelector('.team-agent-trigger').textContent};
    document.querySelector('.team-agent-option[data-agent-id="codex"]').click(); await tick(120);
    const afterSelect={menu:!!document.querySelector('.team-agent-menu'), text:host.querySelector('.team-agent-trigger').textContent};
    return {closed, options, tipVisible, afterBlockedClick, afterSelect, errors:window.__fixtureErrors};
  })()`,
})
assert.deepEqual(roleDetail.closed, { menu: false, text: '选择 Agent' })
assert.deepEqual(roleDetail.options.map(option => option.id), ['codex', 'deepseek', 'kimi'])
assert.equal(roleDetail.options.find(option => option.id === 'codex')!.role, 'option')
assert.equal(roleDetail.options.find(option => option.id === 'deepseek')!.role, 'option', 'unavailable agents keep listbox semantics')
assert.equal(roleDetail.options.find(option => option.id === 'deepseek')!.disabled, 'true')
assert.equal(roleDetail.options.find(option => option.id === 'deepseek')!.reason, '当前 Agent 不支持运行中补充（steer），暂不可加入团队')
assert.equal(roleDetail.options.find(option => option.id === 'kimi')!.reason, '当前 Agent 暂不支持团队 MCP 协作')
assert.match(roleDetail.options.find(option => option.id === 'deepseek')!.meta, /不支持 steer/)
assert.match(roleDetail.options.find(option => option.id === 'kimi')!.meta, /不支持团队 MCP/)
assert.equal(roleDetail.tipVisible, 'block', 'the disabled option shows its reason on hover')
assert.deepEqual(roleDetail.afterBlockedClick, { menu: true, text: '选择 Agent' }, 'a disabled agent cannot be selected')
assert.deepEqual(roleDetail.afterSelect, { menu: false, text: 'Codex' }, 'choosing an available agent closes the menu')
assert.deepEqual(roleDetail.errors, [])

const modalAgents: AgentDef[] = [
  previewAgent('antigravity', 'Antigravity', 'antigravity', true),
  previewAgent('nika', 'Nika', 'nika', true),
  previewAgent('deepseek', 'DeepSeek Harness', 'deepseek', false),
  previewAgent('minimax', 'MiniMax Code', 'mcode', true),
  previewAgent('codex', 'Codex', 'codex', true),
  previewAgent('claude', 'Claude Code', 'claude', true),
  previewAgent('kimi', 'Kimi Code', 'kimi', true),
  previewAgent('qoder', 'Qoder CN', 'qoder', true),
  previewAgent('zcode', 'ZCode', 'zcode', true),
  previewAgent('traex', 'TraeX', 'traex', true)
].map(item => item.adapter === 'antigravity' ? { ...item, capabilities: { ...item.capabilities, startupSystemPrompt: true } } : item)

const modalMenuShot = process.cwd() + '/out/test/team-role-modal-agent-menu.png'
const roleModalMenu = await renderComponent({
  component: { path: './src/renderer/components/TeamManagement.tsx', name: 'TeamManagement' },
  setup: `
    document.getElementById('root').classList.add('settings-inner');
    const agents = ${JSON.stringify(modalAgents)};
    window.uniagent = new Proxy({
      listRoles: async () => [],
      createTeamRole: async (role) => role,
      saveTeam: async (team) => team,
      deleteTeam: async () => {},
      getPrefs: async () => ({ lastByAgent: {} }),
      teamMetrics: async () => ({}),
      teamMetricsOverview: async () => ({ range: 'all', generatedAt: 0, summary: {}, projects: [] }),
      onTeamMetricsChanged: () => () => {}
    }, {
      get(target, key) {
        if (key in target) return target[key];
        return String(key).startsWith('on') ? () => () => {} : async () => null;
      }
    });
    window.__componentProps = { kind: 'teams', teams: [], agents, spaces: [], onChanged: () => {} };
  `,
  waitMs: 400,
  inspect: `(async()=>{
    const tick=(ms=120)=>new Promise(resolve=>setTimeout(resolve,ms));
    const host=window.__componentHost;
    const button=(text)=>[...host.querySelectorAll('button')].find(node=>node.textContent.includes(text));
    button('创建团队').click(); await tick();
    button('＋ 添加成员').click(); await tick(160);
    button('＋ 创建团队专属角色').click(); await tick(200);
    const modal=host.querySelector('.team-role-modal');
    const trigger=modal.querySelector('.team-agent-trigger');
    trigger.click(); await tick(180);
    const menu=document.querySelector('.team-agent-menu');
    const menuRect=menu ? menu.getBoundingClientRect() : null;
    let clipTop=0, clipBottom=window.innerHeight, clipLeft=0, clipRight=window.innerWidth;
    for (let el=menu?.parentElement; el; el=el.parentElement) {
      const style=getComputedStyle(el);
      if (style.overflow !== 'visible' || style.overflowX !== 'visible' || style.overflowY !== 'visible') {
        const r=el.getBoundingClientRect();
        if (style.overflowY !== 'visible' || style.overflow !== 'visible') {
          clipTop=Math.max(clipTop, r.top);
          clipBottom=Math.min(clipBottom, r.bottom);
        }
        if (style.overflowX !== 'visible' || style.overflow !== 'visible') {
          clipLeft=Math.max(clipLeft, r.left);
          clipRight=Math.min(clipRight, r.right);
        }
      }
    }
    const visibleTop=menuRect ? Math.max(menuRect.top, clipTop) : 0;
    const visibleBottom=menuRect ? Math.min(menuRect.bottom, clipBottom) : 0;
    const visibleLeft=menuRect ? Math.max(menuRect.left, clipLeft) : 0;
    const visibleRight=menuRect ? Math.min(menuRect.right, clipRight) : 0;
    const visibleHeight=Math.max(0, visibleBottom - visibleTop);
    const visibleWidth=Math.max(0, visibleRight - visibleLeft);
    const optionRects=[...document.querySelectorAll('.team-agent-menu .team-agent-option')].map(el=>el.getBoundingClientRect());
    const visibleOptionCount=optionRects.filter(r=>r.bottom > visibleTop + 8 && r.top < visibleBottom - 8).length;
    const minOptionHeight=optionRects.length ? Math.min(...optionRects.map(r=>r.height)) : 0;

    const blocked=document.querySelector('.team-agent-option[data-agent-id="deepseek"]');
    blocked.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await tick(60);
    const tipDisplay=getComputedStyle(blocked.querySelector('.team-agent-tip')).display;
    blocked.click(); await tick(80);
    const afterBlocked={
      menuOpen: !!document.querySelector('.team-agent-menu'),
      modalOpen: !!host.querySelector('.team-role-modal'),
      triggerText: trigger.textContent.trim()
    };

    document.querySelector('.team-agent-option[data-agent-id="codex"]').click();
    await tick(140);
    const afterSelect={
      menuOpen: !!document.querySelector('.team-agent-menu'),
      modalOpen: !!host.querySelector('.team-role-modal'),
      triggerText: trigger.textContent.trim()
    };

    trigger.click(); await tick(160);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick(140);
    const afterEscape={
      menuOpen: !!document.querySelector('.team-agent-menu'),
      modalOpen: !!host.querySelector('.team-role-modal'),
      triggerFocused: document.activeElement === trigger
    };

    // Re-open the menu if modal is still open so the screenshot captures the expanded dropdown.
    host.querySelector('.team-role-modal .team-agent-trigger')?.click();
    await tick(180);
    return {
      menuFound: !!menu,
      menuRect: menuRect ? { left: menuRect.left, top: menuRect.top, right: menuRect.right, bottom: menuRect.bottom, width: menuRect.width, height: menuRect.height } : null,
      visibleHeight,
      visibleWidth,
      visibleOptionCount,
      minOptionHeight,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      afterEscape,
      tipDisplay,
      afterBlocked,
      afterSelect,
      errors: window.__fixtureErrors
    };
  })()`,
  screenshot: { path: modalMenuShot, width: 1180, height: 760 }
})

assert.equal(roleModalMenu.menuFound, true)
assert.ok(roleModalMenu.menuRect && roleModalMenu.menuRect.width >= 260, `agent menu should be wide enough to show status tags, got ${roleModalMenu.menuRect?.width}`)
assert.ok(roleModalMenu.visibleHeight >= 220, `agent menu should not be clipped by .set-card/.team-modal, got visibleHeight=${roleModalMenu.visibleHeight}`)
assert.ok(roleModalMenu.menuRect!.top >= 10 && roleModalMenu.menuRect!.bottom <= roleModalMenu.viewport.height - 10, 'agent menu should stay vertically within viewport')
assert.ok(roleModalMenu.menuRect!.left >= 10 && roleModalMenu.menuRect!.right <= roleModalMenu.viewport.width - 10, 'agent menu should stay horizontally within viewport')
assert.ok(roleModalMenu.minOptionHeight >= 28, `options should not shrink inside flex scroll container, got ${roleModalMenu.minOptionHeight}`)
assert.ok(roleModalMenu.visibleOptionCount >= 6, `expected at least 6 visible options in expanded menu, got ${roleModalMenu.visibleOptionCount}`)
assert.deepEqual(roleModalMenu.afterEscape, { menuOpen: false, modalOpen: true, triggerFocused: true }, 'Escape should close only the agent menu and restore trigger focus')
assert.equal(roleModalMenu.tipDisplay, 'block', 'hovering a blocked option shows its eligibility reason')
assert.deepEqual(roleModalMenu.afterBlocked, { menuOpen: true, modalOpen: true, triggerText: '选择 Agent' }, 'clicking an unavailable agent leaves the menu and modal open')
assert.deepEqual(roleModalMenu.afterSelect, { menuOpen: false, modalOpen: true, triggerText: 'Codex' }, 'selecting an available agent closes the menu while keeping the modal open')
assert.deepEqual(roleModalMenu.errors, [])
console.log('PASS config UI: relay-round limit only, greyed members with hover reasons, custom team agent picker')

// 6. Client-side draft issue inspection & unavailable card -> detail -> RoleDetail recovery flow.
const codexWithModels = codex({
  defaultModel: 'gpt-5',
  models: [{ id: 'gpt-5', label: 'GPT-5', efforts: ['medium', 'high'], defaultEffort: 'high' }]
})
const draftInspectAgents = [codexWithModels, codex({ id: 'deepseek', adapter: 'deepseek', capabilities: { ...codex().capabilities, steer: false } })]
const savedBrokenTeam = {
  id: 'team-bad',
  revision: 1,
  name: 'traex代码审查团',
  description: '代码审阅团队',
  rules: DEFAULT_TEAM_RULES,
  leaderMemberId: 'leader',
  limits: { ...DEFAULT_TEAM_LIMITS },
  status: 'active' as const,
  createdAt: 1,
  updatedAt: 1,
  members: [
    { id: 'leader', role: role('codex', { id: 'role_leader', name: 'Leader', model: 'gpt-5' }) },
    { id: 'reviewer', role: role('codex', { id: 'role_reviewer', name: 'opus审查', model: 'openrouter/sonnet' }) }
  ]
}
assert.equal(teamDraftMemberUnavailableReason(savedBrokenTeam.members[1].role, []), undefined, 'empty agent list skips draft error until discovery loads')
const unchangedIssues = inspectTeamDraftIssues(
  savedBrokenTeam,
  draftInspectAgents,
  savedBrokenTeam,
  { reviewer: '模型「OpenRouter Sonnet」不可用，请重新选择' }
)
assert.deepEqual(unchangedIssues.memberReasons, { reviewer: '模型「OpenRouter Sonnet」不可用，请重新选择' })
assert.deepEqual(unchangedIssues.summaryItems, ['opus审查: 模型「OpenRouter Sonnet」不可用，请重新选择'])
const fixedDraftIssues = inspectTeamDraftIssues(
  {
    ...savedBrokenTeam,
    members: [
      savedBrokenTeam.members[0],
      { id: 'reviewer', role: role('codex', { id: 'role_reviewer', name: 'opus审查', model: 'gpt-5' }) }
    ]
  },
  draftInspectAgents,
  savedBrokenTeam,
  { reviewer: '模型「OpenRouter Sonnet」不可用，请重新选择' }
)
assert.deepEqual(fixedDraftIssues.memberReasons, {}, 'editing broken member clears stale server error')
assert.deepEqual(fixedDraftIssues.summaryItems, [])
const newlyBrokenIssues = inspectTeamDraftIssues(
  {
    ...savedBrokenTeam,
    members: [
      { id: 'leader', role: role('deepseek', { id: 'role_leader', name: 'Leader' }) },
      { id: 'reviewer', role: role('codex', { id: 'role_reviewer', name: 'opus审查', model: 'gpt-5' }) }
    ]
  },
  draftInspectAgents,
  savedBrokenTeam,
  { reviewer: '模型「OpenRouter Sonnet」不可用，请重新选择' }
)
assert.deepEqual(newlyBrokenIssues.memberReasons, { leader: '当前 Agent 不支持运行中补充（steer），暂不可加入团队' })

const healthyTeam = {
  id: 'team-ok',
  revision: 1,
  name: '健康研发团',
  description: '正常协作',
  rules: DEFAULT_TEAM_RULES,
  leaderMemberId: 'leader2',
  limits: { ...DEFAULT_TEAM_LIMITS },
  status: 'active' as const,
  createdAt: 1,
  updatedAt: 1,
  members: [
    { id: 'leader2', role: role('codex', { id: 'role_leader2', name: 'Leader', model: 'gpt-5' }) },
    { id: 'dev2', role: role('codex', { id: 'role_dev2', name: '开发', model: 'gpt-5' }) }
  ]
}
const unavailableFlow = await renderComponent({
  component: { path: './src/renderer/components/TeamManagement.tsx', name: 'TeamManagement' },
  setup: `
    const agents = ${JSON.stringify([codexWithModels])};
    const teams = ${JSON.stringify([savedBrokenTeam, healthyTeam])};
    window.uniagent = new Proxy({
      listRoles: async () => [],
      createTeamRole: async (value) => value,
      saveTeam: async (team) => team,
      deleteTeam: async () => {},
      getPrefs: async () => ({ lastByAgent: {} }),
      teamMetrics: async () => ({}),
      teamMetricsOverview: async () => ({ range: 'all', generatedAt: 0, summary: {}, projects: [] }),
      onTeamMetricsChanged: () => () => {}
    }, {
      get(target, key) {
        if (key in target) return target[key];
        return String(key).startsWith('on') ? () => () => {} : async () => null;
      }
    });
    window.__componentProps = {
      kind: 'teams',
      teams,
      teamUnavailableReasons: { 'team-bad': 'opus审查: 模型「openrouter/sonnet」不可用，请重新选择' },
      teamMemberUnavailableReasons: { 'team-bad': { reviewer: '模型「openrouter/sonnet」不可用，请重新选择' } },
      agents,
      spaces: [],
      onChanged: () => {}
    };
  `,
  waitMs: 400,
  inspect: `(async()=>{
    const tick=(ms=120)=>new Promise(resolve=>setTimeout(resolve,ms));
    const host=window.__componentHost;
    const tiles=[...host.querySelectorAll('.team-tile')];
    const badTile=tiles.find(el=>el.textContent.includes('traex代码审查团'));
    const okTile=tiles.find(el=>el.textContent.includes('健康研发团'));
    const cards={
      badHasUnavailableClass:!!badTile?.classList.contains('is-unavailable'),
      badStatusBadge:badTile?.querySelector('.team-status.unavailable')?.textContent?.trim() || '',
      badBrokenAvatarCount:badTile?.querySelectorAll('.team-avatar.broken').length || 0,
      badTileError:badTile?.querySelector('.team-tile-error')?.textContent?.trim() || '',
      okHasUnavailableClass:!!okTile?.classList.contains('is-unavailable'),
      okHasUnavailableBadge:!!okTile?.querySelector('.team-status.unavailable'),
      okHasTileError:!!okTile?.querySelector('.team-tile-error'),
      okBrokenAvatarCount:okTile?.querySelectorAll('.team-avatar.broken').length || 0
    };

    badTile.click(); await tick(160);
    const detailAlert=host.querySelector('.team-alert-error');
    const memberRows=[...host.querySelectorAll('.team-member-row')];
    const leaderRow=memberRows.find(el=>el.textContent.includes('Leader'));
    const brokenRow=memberRows.find(el=>el.textContent.includes('opus审查'));
    const detail={
      alertTitle:detailAlert?.querySelector('.team-alert-title')?.textContent?.trim() || '',
      alertText:detailAlert?.querySelector('.team-alert-reasons')?.textContent?.trim() || '',
      brokenRowUnavailable:!!brokenRow?.classList.contains('is-unavailable'),
      brokenIssuePill:brokenRow?.querySelector('.team-member-issue-pill')?.textContent?.trim() || '',
      brokenRowError:brokenRow?.querySelector('.team-member-error')?.textContent?.trim() || '',
      leaderRowUnavailable:!!leaderRow?.classList.contains('is-unavailable')
    };

    brokenRow.querySelector('.team-member-label').click(); await tick(240);
    const roleAlert=host.querySelector('.team-role-form .team-alert-error');
    const saveBtn=host.querySelector('.team-role-form .set-save-btn');
    const roleEdit={
      alertTitle:roleAlert?.querySelector('.team-alert-title')?.textContent?.trim() || '',
      alertReason:roleAlert?.querySelector('.team-alert-reason')?.textContent?.trim() || '',
      saveEnabled:!!saveBtn && !saveBtn.disabled
    };

    saveBtn.click(); await tick(200);
    const afterRecover={
      backToTeamDetail:!!host.querySelector('.team-form') && !host.querySelector('.team-role-form'),
      alertCount:host.querySelectorAll('.team-alert-error').length,
      unavailableRowCount:host.querySelectorAll('.team-member-row.is-unavailable').length
    };
    return { cards, detail, roleEdit, afterRecover, errors:window.__fixtureErrors };
  })()`
})
assert.deepEqual(unavailableFlow.cards, {
  badHasUnavailableClass: true,
  badStatusBadge: '不可用',
  badBrokenAvatarCount: 1,
  badTileError: 'opus审查: 模型「openrouter/sonnet」不可用，请重新选择',
  okHasUnavailableClass: false,
  okHasUnavailableBadge: false,
  okHasTileError: false,
  okBrokenAvatarCount: 0
})
assert.deepEqual(unavailableFlow.detail, {
  alertTitle: '当前团队不可用',
  alertText: 'opus审查: 模型「openrouter/sonnet」不可用，请重新选择',
  brokenRowUnavailable: true,
  brokenIssuePill: '异常',
  brokenRowError: '模型「openrouter/sonnet」不可用，请重新选择',
  leaderRowUnavailable: false
})
assert.deepEqual(unavailableFlow.roleEdit, {
  alertTitle: '当前成员配置不可用',
  alertReason: '模型「openrouter/sonnet」不可用，请重新选择',
  saveEnabled: true
})
assert.deepEqual(unavailableFlow.afterRecover, {
  backToTeamDetail: true,
  alertCount: 0,
  unavailableRowCount: 0
})
assert.deepEqual(unavailableFlow.errors, [])
console.log('PASS unavailable card, detail banner/member highlight and RoleDetail live recovery')
