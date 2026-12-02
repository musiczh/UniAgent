import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { recomputeTeamProjectMetrics, type TeamExecutionMetrics, type TeamMetricsOverview, type TeamUsageSample } from '../src/shared/teamMetrics'
import type { TeamProject } from '../src/shared/teamTypes'
import { TeamMetricsBoard } from '../src/renderer/components/TeamMetricsBoard'
import { TeamSessionContext, TeamSummary } from '../src/renderer/components/TeamSessionExtras'
import { renderEventStream } from './regression/render-event-stream.mjs'

const noop = () => {}
const source = {
  id: 'tp_metrics',
  name: '给 agent team 增加观测指标',
  teamId: 'team_metrics',
  status: 'completed',
  team: {
    id: 'team_metrics', name: '多 Agent 开发团队', leaderMemberId: 'leader',
    members: [
      { id: 'leader', role: { name: '北美大豆包', agentId: 'antigravity', model: 'gemini-neon' } },
      { id: 'alpha', role: { name: '代码执行员', agentId: 'codex', model: 'gpt-6.2-sol' } }
    ]
  },
  memberSessions: { leader: 's-leader', alpha: 's-alpha' }
}

function sample(key: string, input: number, output: number, cost: number | null, extra: Partial<TeamUsageSample> = {}): TeamUsageSample {
  return { sampleKey: key, inputTokens: input, outputTokens: output, cachedInputTokens: Math.floor(input / 2), totalTokens: input + output, costUsd: cost, tokensAvailable: true, ts: 1000, ...extra }
}

function execution(input: Partial<TeamExecutionMetrics> & Pick<TeamExecutionMetrics, 'id' | 'memberId' | 'roundIndex' | 'runId' | 'kind' | 'startedAt' | 'endedAt'>): TeamExecutionMetrics {
  return {
    id: input.id, roundIndex: input.roundIndex, runId: input.runId, memberId: input.memberId,
    sessionId: input.memberId === 'leader' ? 's-leader' : 's-alpha', kind: input.kind,
    status: 'succeeded', startedAt: input.startedAt, endedAt: input.endedAt,
    intervals: [{ start: input.startedAt, end: input.endedAt }], activeMs: input.endedAt - input.startedAt,
    usageSamples: {}, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0,
    reasoningTokens: 0, totalTokens: 0, costUsd: 0, costStatus: 'exact', unpricedModels: [], credits: 0,
    tokensUnavailableCount: 0, missingUsageCount: 0, incompleteUsageCount: 0, ...input
  }
}

const metrics = recomputeTeamProjectMetrics({
  project: source,
  rounds: [
    { roundIndex: 1, runId: 1, promptPreview: '先梳理方案与设计稿', startedAt: 0, endedAt: 80_000, status: 'completed', waitingUserMs: 5000 },
    { roundIndex: 2, runId: 2, promptPreview: '按方案执行并独立审查', startedAt: 90_000, endedAt: 150_000, status: 'completed', waitingUserMs: 2000 }
  ],
  executions: [
    execution({ id: 'leader:1', memberId: 'leader', roundIndex: 1, runId: 1, kind: 'leader_turn', startedAt: 0, endedAt: 62_000, modelId: 'gemini-neon', agentId: 'antigravity', usageSamples: { a: sample('a', 1000, 200, 0.1) } }),
    execution({ id: 'alpha:1', memberId: 'alpha', roundIndex: 1, runId: 1, kind: 'assignment', startedAt: 20_000, endedAt: 50_000, title: '实现指标采集', attempt: 1, assignmentId: 'assignment_1', modelId: 'gpt-6.2-sol', agentId: 'codex', usageSamples: { b: sample('b', 900, 300, 0.05) } }),
    execution({ id: 'alpha:2', memberId: 'alpha', roundIndex: 2, runId: 2, kind: 'assignment', startedAt: 100_000, endedAt: 145_000, title: '补充回归测试', attempt: 2, assignmentId: 'assignment_1', modelId: 'gpt-6.2-sol', agentId: 'codex', usageSamples: { d: sample('d', 500, 300, 0.02), c: sample('c', 0, 0, null, { modelId: 'qoder-unmetered', tokensAvailable: false, credits: 2.5 }) } })
  ],
  now: 150_000
})

const overview: TeamMetricsOverview = {
  range: 'all', generatedAt: 150_000,
  summary: {
    projectCount: 2, teamCount: 1, roundCount: 3, executionCount: 7, assignmentCount: 4, activeMemberCount: 4,
    wallActiveMs: 180_000, memberTotalMs: 260_000, waitingUserMs: 7000, parallelism: 260_000 / 180_000,
    inputTokens: 4200, outputTokens: 1100, cachedInputTokens: 2100, cacheCreationInputTokens: 20,
    reasoningTokens: 300, totalTokens: 5300, costUsd: 0.17, costStatus: 'partial', unpricedModels: ['qoder-unmetered'],
    credits: 2.5, tokensUnavailableCount: 1, missingUsageCount: 1, incompleteUsageCount: 0, updatedAt: 150_000, lastActivityAt: 150_000
  },
  projects: [
    {
      projectId: 'tp_metrics', projectName: '给 agent team 增加观测指标', teamId: 'team_metrics', teamName: '多 Agent 开发团队',
      status: 'completed', leaderSessionId: 's-leader', roundCount: 2, executionCount: 4, assignmentCount: 2,
      activeMemberCount: 2, wallActiveMs: 117_000, memberTotalMs: 147_000, waitingUserMs: 7000, parallelism: 147 / 117,
      inputTokens: 2400, outputTokens: 800, cachedInputTokens: 1200, cacheCreationInputTokens: 0, reasoningTokens: 0,
      totalTokens: 3200, costUsd: 0.17, costStatus: 'partial', unpricedModels: ['qoder-unmetered'], credits: 2.5,
      tokensUnavailableCount: 1, missingUsageCount: 1, incompleteUsageCount: 0, updatedAt: 150_000, lastActivityAt: 150_000
    },
    {
      projectId: 'tp_other', projectName: '优化多 Agent 派单体验', teamId: 'team_metrics', teamName: '多 Agent 开发团队',
      status: 'completed', leaderSessionId: 's-other', roundCount: 1, executionCount: 3, assignmentCount: 2,
      activeMemberCount: 2, wallActiveMs: 63_000, memberTotalMs: 113_000, waitingUserMs: 0, parallelism: 113 / 63,
      inputTokens: 1800, outputTokens: 300, cachedInputTokens: 900, cacheCreationInputTokens: 20, reasoningTokens: 300,
      totalTokens: 2100, costUsd: 0, costStatus: 'exact', unpricedModels: [], credits: 0,
      tokensUnavailableCount: 0, missingUsageCount: 0, incompleteUsageCount: 0, updatedAt: 140_000, lastActivityAt: 140_000
    }
  ]
}

const project = {
  id: 'tp_metrics', name: source.name, goal: 'Measure', spaceId: 'space', spaceRoots: ['/tmp'], teamId: source.teamId,
  team: { ...source.team, revision: 1, description: '', rules: '', limits: { concurrency: 0, maxAssignments: 0, taskMinutes: 0, runMinutes: 0 }, status: 'active', createdAt: 0, updatedAt: 0 },
  memberSessions: source.memberSessions, runId: 2, status: 'completed', phase: '', summary: '',
  sharedContext: { brief: '', decisions: [], openQuestions: [] }, assignments: [], inbox: [], inboxSeq: 0, handledInboxSeq: 0,
  interactions: [], artifacts: [], messages: [], previousResults: [], createdAt: 0, updatedAt: 150_000, activeMs: 0,
  metricsSummary: metrics.summary
} as unknown as TeamProject

const summaryHtml = renderToStaticMarkup(
  <TeamSessionContext.Provider value={{ project, sessions: [], agents: [], onOpenMember: noop, openArtifact: noop, onOpenMetrics: noop }}>
    <TeamSummary onOpenTeam={noop} />
  </TeamSessionContext.Provider>
)
assert.ok(summaryHtml.includes('team-summary-metrics') && summaryHtml.includes('活跃耗时') && summaryHtml.includes('总 Token') && summaryHtml.includes('估算费用'))
assert.ok(summaryHtml.includes('打开观测看板（每轮 / 成员明细）'))
assert.ok(summaryHtml.includes('team-member-micro-metrics') && summaryHtml.includes('北美大豆包') && summaryHtml.includes('代码执行员'))
assert.ok(summaryHtml.includes('~$0.1700') && summaryHtml.includes('1m 47s'))
console.log('PASS TeamSummary compact cumulative strip, board link and member micro metrics')

const defaultProjectHtml = renderToStaticMarkup(<TeamMetricsBoard initialMetrics={metrics} initialView="project" project={project} />)
assert.ok(defaultProjectHtml.includes('运行过程') && defaultProjectHtml.includes('数据看板'), 'the project board exposes both primary tabs')
assert.ok(defaultProjectHtml.includes('team-process') && defaultProjectHtml.includes('协作动态'), 'the project board opens on 运行过程')
const projectHtml = renderToStaticMarkup(<TeamMetricsBoard initialMetrics={metrics} initialView="project" project={project} initialTab="metrics" />)
assert.ok(projectHtml.includes('团队观测看板') && projectHtml.includes('累计活跃耗时') && projectHtml.includes('成员观测明细'))
assert.ok(projectHtml.includes('每轮对比趋势') && projectHtml.includes('成员消耗占比') && projectHtml.includes('每轮执行明细'))
assert.ok(projectHtml.includes('部分计价') && projectHtml.includes('Credits') && projectHtml.includes('qoder-unmetered'))
assert.ok(projectHtml.includes('第 1 轮') && projectHtml.includes('第 2 轮'))
assert.ok(projectHtml.includes('team-metrics-scope-trigger') && projectHtml.includes('2 轮') && !projectHtml.includes('team-metrics-scope-select'))
const overviewHtml = renderToStaticMarkup(<TeamMetricsBoard initialOverview={overview} initialView="overview" />)
assert.ok(overviewHtml.includes('全部团队项目') && overviewHtml.includes('团队项目数') && overviewHtml.includes('查看详情'))
assert.ok(overviewHtml.includes('给 agent team 增加观测指标') && overviewHtml.includes('优化多 Agent 派单体验'))
console.log('PASS single-project and all-project board static contracts')

const setup = `
  import { TeamMetricsBoard } from './src/renderer/components/TeamMetricsBoard';
  import { TeamSessionContext, TeamSummary } from './src/renderer/components/TeamSessionExtras';
  const metrics = ${JSON.stringify(metrics)};
  const overview = ${JSON.stringify(overview)};
  const project = ${JSON.stringify(project)};
  window.uniagent = {
    teamMetrics: async (_id, options) => { window.__teamMetricsCalls = (window.__teamMetricsCalls || 0) + 1; window.__teamMetricsArgs = options; return metrics; },
    teamMetricsOverview: async () => overview,
    onTeamMetricsChanged: (listener) => { (window.__teamMetricsListeners ||= []).push(listener); return () => {}; }
  };
  const host = document.body.appendChild(document.createElement('div'));
  host.className = 'fixture-project-board';
  host.style.cssText = 'position:fixed;inset:0 0 auto 0;height:720px;overflow:auto;background:var(--bg);z-index:1000';
  createRoot(host).render(React.createElement(TeamMetricsBoard, { initialMetrics: metrics, initialView: 'project', project, initialTab: 'metrics',
    onOpenSession: (id) => { window.__openedSession = id; } }));
  const overviewHost = document.body.appendChild(document.createElement('div'));
  overviewHost.className = 'fixture-overview-board';
  overviewHost.style.cssText = 'position:fixed;left:0;right:0;top:720px;height:420px;overflow:auto;background:var(--bg);z-index:1000';
  createRoot(overviewHost).render(React.createElement(TeamMetricsBoard, { initialOverview: overview, initialView: 'overview',
    onOpenProject: (id) => { window.__openedProject = id; }, onOpenSession: (id) => { window.__openedOverviewSession = id; } }));
  const summaryHost = document.body.appendChild(document.createElement('div'));
  summaryHost.className = 'fixture-summary';
  summaryHost.style.cssText = 'position:fixed;left:0;right:0;top:1140px;height:260px;overflow:auto;background:var(--bg);z-index:1000';
  createRoot(summaryHost).render(React.createElement(TeamSessionContext.Provider, {
    value: { project, sessions: [], agents: [], onOpenMember: () => {}, openArtifact: () => {}, onOpenMetrics: (id) => { window.__openedMetrics = id; } }
  }, React.createElement(TeamSummary, { onOpenTeam: () => {} })));
  window.__fixtureHosts = { host, overviewHost, summaryHost };
`

const inspected = await renderEventStream([], 'idle', 'team-metrics-ui', {
  setup,
  screenshot: { path: process.cwd() + '/out/test/team-metrics-board.png', width: 1280, height: 1200 },
  inspect: `(async()=>{
    let step = 'start';
    try {
    const tick = () => new Promise(resolve => setTimeout(resolve, 120));
    const { host, overviewHost, summaryHost } = window.__fixtureHosts;
    for (let i=0;i<80 && !host.querySelector('.team-metrics-board');i++) await tick();
    for (let i=0;i<80 && !overviewHost.querySelector('.team-metrics-board');i++) await tick();
    const metricButtons = [...host.querySelectorAll('.team-metrics-seg button')];
    const tokenButton = metricButtons.find(button => button.textContent.trim() === 'Token');
    step = 'token';
    tokenButton.click(); await tick();
    const chartTextAfterToken = host.querySelector('.team-metrics-chart').textContent;
    const sharePanel = [...host.querySelectorAll('.team-metrics-panel')].find(panel => panel.textContent.includes('成员消耗占比'));
    const inlineScopeSeg = sharePanel.querySelector('.team-metrics-seg');
    const scopeTrigger = sharePanel.querySelector('.team-metrics-scope-trigger');
    step = 'round-scope-open';
    if (!scopeTrigger) return { inspectError: 'missing scope trigger', step, shareText: sharePanel.textContent, errors: window.__fixtureErrors };
    const triggerTextInitial = scopeTrigger.textContent.trim();
    scopeTrigger.click(); await tick();
    const scopePopover = sharePanel.querySelector('.team-metrics-scope-popover');
    const scopeOptionsText = [...(scopePopover?.querySelectorAll('[role="option"]') || [])].map(option => option.textContent.trim());
    const roundTwo = [...(scopePopover?.querySelectorAll('[role="option"]') || [])].find(option => option.textContent.includes('第 2 轮'));
    step = 'round-two';
    if (!roundTwo) return { inspectError: 'missing round two option', step, scopeOptionsText, errors: window.__fixtureErrors };
    roundTwo.click(); await tick();
    const scopePopoverClosedAfterSelect = !sharePanel.querySelector('.team-metrics-scope-popover');
    const triggerTextRoundTwo = scopeTrigger.textContent.trim();
    const triggerScopedRoundTwo = scopeTrigger.classList.contains('is-scoped');
    const scopeText = [...host.querySelectorAll('.team-metrics-section-head')].map(item => item.textContent).join(' | ');
    const tableText = host.querySelector('.team-metrics-table-panel .team-metrics-table').textContent;
    // Re-open dropdown and verify Escape closes it, then reset back to all and back to round 2.
    scopeTrigger.click(); await tick();
    const openedAgain = !!sharePanel.querySelector('.team-metrics-scope-popover');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await tick();
    const closedOnEscape = !sharePanel.querySelector('.team-metrics-scope-popover');
    scopeTrigger.click(); await tick();
    const allOption = [...sharePanel.querySelectorAll('[role="option"]')].find(option => option.textContent.includes('全部累计'));
    allOption?.click(); await tick();
    const triggerTextBackToAll = scopeTrigger.textContent.trim();
    const triggerScopedAfterAll = scopeTrigger.classList.contains('is-scoped');
    scopeTrigger.click(); await tick();
    [...sharePanel.querySelectorAll('[role="option"]')].find(option => option.textContent.includes('第 2 轮'))?.click();
    await tick();
    const details = host.querySelector('.team-metrics-round-card');
    step = 'details';
    details.querySelector('summary').click(); await tick();
    const detailOpen = details.open && details.querySelector('.team-metrics-round-detail').checkVisibility();
    const detailText = details.querySelector('.team-metrics-round-detail').textContent;
    const sessionLink = [...host.querySelectorAll('.team-metrics-link')].find(button => button.textContent.includes('查看会话'));
    step = 'session-link';
    sessionLink.click(); await tick();
    const summaryLink = summaryHost.querySelector('.team-summary-board-link');
    step = 'summary-link';
    summaryLink.click(); await tick();
    const overviewDetail = [...overviewHost.querySelectorAll('.team-metrics-row-actions button')].find(button => button.textContent.includes('查看详情'));
    step = 'overview-detail';
    overviewDetail.click(); await tick();
    const overviewSession = [...overviewHost.querySelectorAll('.team-metrics-row-actions button')].find(button => button.textContent.includes('打开对话'));
    step = 'overview-session';
    overviewSession.click(); await tick();
    const projectRefresh = host.querySelector('.team-metrics-head button[aria-label="刷新观测数据"]');
    projectRefresh.click(); await tick();
    const roundTwoBar = [...host.querySelectorAll('.team-metrics-bar-col')].find(bar => bar.textContent.includes('第 2 轮'));
    const roundOneBar = [...host.querySelectorAll('.team-metrics-bar-col')].find(bar => bar.textContent.includes('第 1 轮'));
    const alphaLegend = [...host.querySelectorAll('.team-metrics-legend span')].find(item => item.textContent.includes('代码执行员'));
    const segmentClass = roundTwoBar.querySelector('.team-metrics-bar-stack i')?.className;
    const legendClass = alphaLegend.querySelector('i')?.className;
    // Switch back to duration and verify stacked segment heights normalize to 100% under parallel execution.
    const durationButton = metricButtons.find(button => button.textContent.trim() === '耗时');
    durationButton.click(); await tick();
    const roundOneSegments = [...roundOneBar.querySelectorAll('.team-metrics-bar-stack i')];
    const roundOneSegmentSum = roundOneSegments.reduce((sum, el) => sum + parseFloat(el.style.height || '0'), 0);
    // Hover round 1 bar and a specific member segment to verify the rich hover tooltip.
    step = 'hover-round-1';
    roundOneBar.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await tick();
    const tipOnBar = host.querySelector('.team-metrics-chart-tooltip');
    const tipOnBarText = tipOnBar?.textContent || '';
    const tipVisibleOnBar = !!tipOnBar && tipOnBar.checkVisibility();
    const boundedOnHover = document.documentElement.scrollWidth <= innerWidth + 1 && host.scrollWidth <= host.clientWidth + 1;
    const roundOneFirstSegment = roundOneBar.querySelector('.team-metrics-bar-stack i');
    roundOneFirstSegment.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await tick();
    const highlightedMemberText = host.querySelector('.team-metrics-chart-tooltip .tm-tip-member.is-highlight')?.textContent || '';
    // Leave bars container -> tooltip hides.
    host.querySelector('.team-metrics-bars').dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: host.querySelector('.team-metrics-legend') }));
    await tick();
    const tipGoneAfterLeave = !host.querySelector('.team-metrics-chart-tooltip');
    // Keyboard focus (focusin/focusout) also opens tooltip with cost/credits details and closes on blur.
    const costButton = metricButtons.find(button => button.textContent.trim() === '费用');
    costButton.click(); await tick();
    roundTwoBar.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await tick();
    const tipOnFocusText = host.querySelector('.team-metrics-chart-tooltip')?.textContent || '';
    const activeStatOnCost = host.querySelector('.team-metrics-chart-tooltip .tm-tip-stat.is-active')?.textContent || '';
    roundTwoBar.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: document.body }));
    await tick();
    const tipGoneAfterBlur = !host.querySelector('.team-metrics-chart-tooltip');
    await new Promise(resolve => setTimeout(resolve, 700));
    for (const listener of window.__teamMetricsListeners) listener({ projectId: 'tp_metrics', summary: null });
    await new Promise(resolve => setTimeout(resolve, 250));
    const style = getComputedStyle(host.querySelector('.team-metrics-kpi'));
    return {
      kpiCount: host.querySelectorAll('.team-metrics-kpi').length,
      chartTextAfterToken,
      inlineScopeSeg: !!inlineScopeSeg,
      triggerTextInitial,
      scopeOptionsText,
      scopePopoverClosedAfterSelect,
      triggerTextRoundTwo,
      triggerScopedRoundTwo,
      openedAgain,
      closedOnEscape,
      triggerTextBackToAll,
      triggerScopedAfterAll,
      scopeText,
      tableText,
      detailOpen,
      detailText,
      openedSession: window.__openedSession,
      openedMetrics: window.__openedMetrics,
      openedProject: window.__openedProject,
      openedOverviewSession: window.__openedOverviewSession,
      teamMetricsCalls: window.__teamMetricsCalls,
      teamMetricsArgs: window.__teamMetricsArgs,
      partial: host.textContent.includes('部分计价') && host.textContent.includes('2.50 Credits'),
      bounded: document.documentElement.scrollWidth <= innerWidth + 1 && host.scrollWidth <= host.clientWidth + 1,
      boundedOnHover,
      themeSurface: style.backgroundColor !== 'rgba(0, 0, 0, 0)',
      overviewRows: overviewHost.querySelectorAll('.team-metrics-table tbody tr').length,
      segmentClass,
      legendClass,
      roundOneSegmentSum,
      tipVisibleOnBar,
      tipOnBarText,
      highlightedMemberText,
      tipGoneAfterLeave,
      tipOnFocusText,
      activeStatOnCost,
      tipGoneAfterBlur,
      errors: window.__fixtureErrors
    };
    } catch (error) {
      return { inspectError: String(error), step, errors: window.__fixtureErrors };
    }
  })()`
})

assert.equal(inspected.inspectError, undefined, JSON.stringify(inspected))

assert.equal(inspected.kpiCount, 4)
assert.equal(inspected.inlineScopeSeg, false, 'member share header uses a compact dropdown instead of laid-out round buttons')
assert.ok(inspected.triggerTextInitial.includes('全部累计') && inspected.triggerTextInitial.includes('2 轮'), 'initial dropdown trigger shows cumulative scope and round count: ' + inspected.triggerTextInitial)
assert.equal(inspected.scopeOptionsText.length, 3, 'dropdown lists cumulative option plus every round: ' + JSON.stringify(inspected.scopeOptionsText))
assert.ok(inspected.scopeOptionsText[0].includes('全部累计') && inspected.scopeOptionsText[0].includes('共 2 轮'))
assert.ok(inspected.scopeOptionsText[2].includes('第 2 轮') && inspected.scopeOptionsText[2].includes('800'), 'dropdown round option previews current metric value: ' + inspected.scopeOptionsText[2])
assert.equal(inspected.scopePopoverClosedAfterSelect, true, 'selecting a round closes the dropdown popover')
assert.equal(inspected.triggerTextRoundTwo, '第 2 轮')
assert.equal(inspected.triggerScopedRoundTwo, true, 'scoped trigger highlights active round state')
assert.equal(inspected.openedAgain, true)
assert.equal(inspected.closedOnEscape, true, 'Escape closes the round scope popover')
assert.ok(inspected.triggerTextBackToAll.includes('全部累计') && inspected.triggerScopedAfterAll === false, 'selecting 全部累计 resets trigger state')
assert.ok(inspected.chartTextAfterToken.includes('2.4K') && inspected.chartTextAfterToken.includes('800'), 'Token mode updates round stacked bars: ' + inspected.chartTextAfterToken)
assert.ok(inspected.scopeText.includes('口径：第 2 轮'), 'round scope updates the member table caption')
assert.ok(inspected.tableText.includes('代码执行员') && !inspected.tableText.includes('北美大豆包'), 'round scope filters member rows: ' + inspected.tableText)
assert.equal(inspected.detailOpen, true)
assert.ok(inspected.detailText.includes('补充回归测试') && inspected.detailText.includes('派单 #2'))
assert.equal(inspected.openedSession, 's-alpha')
assert.equal(inspected.openedMetrics, 'tp_metrics')
assert.equal(inspected.openedProject, 'tp_metrics')
assert.equal(inspected.openedOverviewSession, 's-leader')
assert.ok(inspected.teamMetricsCalls >= 2, 'metricsChanged pushes refresh the active project board: ' + inspected.teamMetricsCalls)
assert.notEqual(inspected.teamMetricsArgs?.forceRefresh, true, 'the ordinary refresh button never triggers a destructive rebuild')
assert.equal(inspected.partial, true)
assert.equal(inspected.bounded, true, 'desktop board keeps document and host bounds without horizontal page overflow')
assert.equal(inspected.themeSurface, true)
assert.equal(inspected.overviewRows, 2)
assert.equal(inspected.segmentClass, inspected.legendClass, 'selected-round bar and legend use the same stable member color')
assert.ok(Math.abs(inspected.roundOneSegmentSum - 100) < 0.01, 'parallel stacked segments normalize to 100%: ' + inspected.roundOneSegmentSum)
assert.equal(inspected.tipVisibleOnBar, true, 'hovering a round bar opens the detailed tooltip')
assert.ok(
  inspected.tipOnBarText.includes('第 1 轮') &&
  inspected.tipOnBarText.includes('先梳理方案与设计稿') &&
  inspected.tipOnBarText.includes('活跃耗时') &&
  inspected.tipOnBarText.includes('总 Token') &&
  inspected.tipOnBarText.includes('估算费用') &&
  inspected.tipOnBarText.includes('北美大豆包') &&
  inspected.tipOnBarText.includes('代码执行员'),
  'hover tooltip displays round summary and per-member breakdown: ' + inspected.tipOnBarText
)
assert.ok(inspected.highlightedMemberText.includes('北美大豆包') || inspected.highlightedMemberText.includes('代码执行员'), 'hovering a member segment highlights the matching tooltip row: ' + inspected.highlightedMemberText)
assert.equal(inspected.boundedOnHover, true, 'tooltip stays inside desktop viewport without horizontal overflow')
assert.equal(inspected.tipGoneAfterLeave, true, 'leaving the chart bars closes the hover tooltip')
assert.ok(inspected.tipOnFocusText.includes('第 2 轮') && inspected.tipOnFocusText.includes('2.50 Credits'), 'focusing a round bar opens the tooltip with credits details: ' + inspected.tipOnFocusText)
assert.ok(inspected.activeStatOnCost.includes('估算费用'), 'cost mode highlights the cost summary tile in tooltip: ' + inspected.activeStatOnCost)
assert.equal(inspected.tipGoneAfterBlur, true, 'blurring the round bar closes the tooltip')
assert.deepEqual(inspected.errors, [])
console.log('PASS board interactions: metric switch, round scope, accordion, session drilldown, overview and theme surface')

const narrow = await renderEventStream([], 'idle', 'team-metrics-ui-narrow', {
  setup: `
    import { TeamMetricsBoard } from './src/renderer/components/TeamMetricsBoard';
    const metrics = ${JSON.stringify(metrics)};
    const project = ${JSON.stringify(project)};
    window.uniagent = { teamMetrics: async () => metrics, teamMetricsOverview: async () => (${JSON.stringify(overview)}), onTeamMetricsChanged: () => () => {} };
    const host = document.body.appendChild(document.createElement('div'));
    host.style.cssText = 'position:fixed;inset:0;overflow:auto;background:var(--bg)';
    createRoot(host).render(React.createElement(TeamMetricsBoard, { initialMetrics: metrics, initialView: 'project', project, initialTab: 'metrics' }));
    window.__narrowHost = host;
  `,
  screenshot: { path: process.cwd() + '/out/test/team-metrics-board-narrow.png', width: 720, height: 1000 },
  inspect: `(async()=>{
    const tick = () => new Promise(resolve => setTimeout(resolve, 120));
    for (let i=0;i<80 && !window.__narrowHost.querySelector('.team-metrics-board');i++) await tick();
    const host = window.__narrowHost;
    const kpi = host.querySelector('.team-metrics-kpi-grid');
    const two = host.querySelector('.team-metrics-two-col');
    return {
      kpiColumns: getComputedStyle(kpi).gridTemplateColumns.split(' ').length,
      twoColumns: getComputedStyle(two).gridTemplateColumns.split(' ').length,
      bounded: document.documentElement.scrollWidth <= innerWidth + 1 && host.scrollWidth <= host.clientWidth + 1,
      tableContained: host.querySelector('.team-metrics-table-panel').scrollWidth >= host.querySelector('.team-metrics-table-panel').clientWidth,
      errors: window.__fixtureErrors
    };
  })()`
})
assert.equal(narrow.kpiColumns, 1)
assert.equal(narrow.twoColumns, 1)
assert.equal(narrow.bounded, true)
assert.equal(narrow.tableContained, true)
assert.deepEqual(narrow.errors, [])
console.log('PASS narrow board: KPI and trend panels collapse to one column without page overflow')

const openBase = Date.now() - 5000
const openMetrics = recomputeTeamProjectMetrics({
  project: source,
  rounds: [{ roundIndex: 1, runId: 1, promptPreview: 'Open interval', startedAt: openBase, status: 'running' }],
  executions: [execution({ id: 'open-execution', memberId: 'leader', roundIndex: 1, runId: 1, kind: 'leader_turn', startedAt: openBase, endedAt: openBase + 5000, intervals: [{ start: openBase }], activeMs: 5000, usageSamples: { open: sample('open', 10, 5, 0.01) } })],
  now: openBase + 5000,
  updatedAt: openBase + 5000,
  lastActivityAt: openBase + 5000
})
const openBoard = await renderEventStream([], 'idle', 'team-metrics-ui-open', {
  setup: `
    import { TeamMetricsBoard } from './src/renderer/components/TeamMetricsBoard';
    const metrics = ${JSON.stringify(openMetrics)};
    const project = ${JSON.stringify(project)};
    window.__clock = ${openBase + 5000};
    Date.now = () => window.__clock;
    window.uniagent = { teamMetrics: async () => metrics, teamMetricsOverview: async () => (${JSON.stringify(overview)}), onTeamMetricsChanged: () => () => {} };
    const host = document.body.appendChild(document.createElement('div'));
    host.style.cssText = 'position:fixed;inset:0;overflow:auto;background:var(--bg)';
    createRoot(host).render(React.createElement(TeamMetricsBoard, { initialMetrics: metrics, initialView: 'project', project, initialTab: 'metrics' }));
    window.__openBoardHost = host;
  `,
  inspect: `(async()=>{
    const tick = () => new Promise(resolve => setTimeout(resolve, 100));
    for (let i=0;i<80 && !window.__openBoardHost.querySelector('.team-metrics-board');i++) await tick();
    const host = window.__openBoardHost;
    const kpi = () => host.querySelectorAll('.team-metrics-kpi')[0].textContent;
    const initial = kpi();
    window.__clock += 1000;
    await new Promise(resolve => setTimeout(resolve, 1100));
    const afterSecond = kpi();
    const scopeTrigger = host.querySelector('.team-metrics-scope-trigger');
    scopeTrigger?.click();
    await tick();
    const roundOption = [...host.querySelectorAll('.team-metrics-scope-popover [role="option"]')].find(option => option.textContent.includes('第 1 轮'));
    roundOption?.click();
    await tick();
    const afterScope = kpi();
    return { initial, afterSecond, afterScope, errors: window.__fixtureErrors };
  })()`
})
assert.match(openBoard.initial, /5s/, 'snapshot and live display share the same updatedAt baseline')
assert.match(openBoard.afterSecond, /6s/, 'one second extends the open interval exactly once')
assert.doesNotMatch(openBoard.afterSecond, /10s|11s/)
assert.match(openBoard.afterScope, /6s/, 'selecting a round does not add a round delta to cumulative KPI')
assert.deepEqual(openBoard.errors, [])
console.log('PASS open-interval timing: 5s snapshot, 6s after one second, no double counting or scope contamination')

const manyRoundsMetrics = recomputeTeamProjectMetrics({
  project: source,
  rounds: Array.from({ length: 12 }, (_, idx) => ({
    roundIndex: idx + 1,
    runId: idx + 1,
    promptPreview: `第 ${idx + 1} 轮迭代任务`,
    startedAt: idx * 20_000,
    endedAt: idx * 20_000 + 12_000,
    status: 'completed',
    waitingUserMs: 0
  })),
  executions: Array.from({ length: 12 }, (_, idx) =>
    execution({
      id: `leader:${idx + 1}`,
      memberId: 'leader',
      roundIndex: idx + 1,
      runId: idx + 1,
      kind: 'leader_turn',
      startedAt: idx * 20_000,
      endedAt: idx * 20_000 + 12_000,
      modelId: 'gemini-neon',
      agentId: 'antigravity',
      usageSamples: { [`u${idx + 1}`]: sample(`u${idx + 1}`, 400 + idx * 50, 100, 0.02) }
    })
  ),
  now: 300_000
})

const manyRounds = await renderEventStream([], 'idle', 'team-metrics-ui-many-rounds', {
  setup: `
    import { TeamMetricsBoard } from './src/renderer/components/TeamMetricsBoard';
    const metrics = ${JSON.stringify(manyRoundsMetrics)};
    const project = ${JSON.stringify(project)};
    window.uniagent = { teamMetrics: async () => metrics, teamMetricsOverview: async () => (${JSON.stringify(overview)}), onTeamMetricsChanged: () => () => {} };
    const host = document.body.appendChild(document.createElement('div'));
    host.style.cssText = 'position:fixed;inset:0;overflow:auto;background:var(--bg)';
    createRoot(host).render(React.createElement(TeamMetricsBoard, { initialMetrics: metrics, initialView: 'project', project, initialTab: 'metrics' }));
    window.__manyRoundsHost = host;
  `,
  inspect: `(async()=>{
    const tick = () => new Promise(resolve => setTimeout(resolve, 100));
    for (let i=0;i<80 && !window.__manyRoundsHost.querySelector('.team-metrics-board');i++) await tick();
    const host = window.__manyRoundsHost;
    const sharePanel = [...host.querySelectorAll('.team-metrics-panel')].find(panel => panel.textContent.includes('成员消耗占比'));
    const trigger = sharePanel.querySelector('.team-metrics-scope-trigger');
    const triggerRect = trigger.getBoundingClientRect();
    trigger.click(); await tick();
    const list = sharePanel.querySelector('.team-metrics-scope-list');
    const optionCount = sharePanel.querySelectorAll('.team-metrics-scope-popover [role="option"]').length;
    const listScrollable = !!list && list.scrollHeight > list.clientHeight;
    const round12 = [...sharePanel.querySelectorAll('[role="option"]')].find(option => option.textContent.includes('第 12 轮'));
    round12?.click(); await tick();
    const scopeHead = [...host.querySelectorAll('.team-metrics-section-head')].map(el => el.textContent).join(' | ');
    return {
      hasInlineSeg: !!sharePanel.querySelector('.team-metrics-seg'),
      triggerWidth: Math.round(triggerRect.width),
      optionCount,
      listScrollable,
      triggerAfterSelect: trigger.textContent.trim(),
      scopeHead,
      bounded: document.documentElement.scrollWidth <= innerWidth + 1 && host.scrollWidth <= host.clientWidth + 1,
      errors: window.__fixtureErrors
    };
  })()`
})
assert.equal(manyRounds.hasInlineSeg, false)
assert.ok(manyRounds.triggerWidth > 0 && manyRounds.triggerWidth < 180, 'trigger stays compact with 12 rounds: ' + manyRounds.triggerWidth)
assert.equal(manyRounds.optionCount, 13, 'dropdown renders 全部累计 + 12 rounds')
assert.equal(manyRounds.listScrollable, true, '12-round dropdown list scrolls inside max-height container')
assert.equal(manyRounds.triggerAfterSelect, '第 12 轮')
assert.ok(manyRounds.scopeHead.includes('口径：第 12 轮'))
assert.equal(manyRounds.bounded, true)
assert.deepEqual(manyRounds.errors, [])
console.log('PASS many-rounds scope picker: stays compact, scrolls 12 rounds and updates scope cleanly')
