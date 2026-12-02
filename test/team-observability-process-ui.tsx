import assert from 'node:assert/strict'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { TeamProject } from '../src/shared/teamTypes'
import type { TeamBoardIndexEntry, TeamBoardView } from '../src/shared/teamBoard'
import { projectTopologyAtSeq } from '../src/shared/teamBoard'
import { recomputeTeamProjectMetrics } from '../src/shared/teamMetrics'
import { TeamMetricsBoard } from '../src/renderer/components/TeamMetricsBoard'
import { TeamProcessView } from '../src/renderer/components/TeamProcessView'
import { renderComponent } from './regression/render-component.mjs'

const team = {
  id: 'team_proc',
  revision: 1,
  name: '多Agent开发团队',
  description: '',
  rules: '',
  leaderMemberId: 'leader',
  members: [
    { id: 'leader', role: { id: 'r1', name: '北美大豆包', agentId: 'antigravity', permissionMode: 'full-access' } },
    { id: 'alpha', role: { id: 'r2', name: '代码执行员', agentId: 'codex', permissionMode: 'full-access' } },
    { id: 'beta', role: { id: 'r3', name: '代码审查员', agentId: 'codex', permissionMode: 'full-access' } },
    { id: 'gamma', role: { id: 'r4', name: '回归验证员', agentId: 'claude', permissionMode: 'full-access' } }
  ],
  limits: { maxRelayRounds: 2 },
  status: 'active' as const,
  createdAt: 0,
  updatedAt: 0
}

const project = {
  id: 'tp_proc', name: 'Agent Team 轻量通信', goal: 'Implement', spaceId: 'space', spaceRoots: ['/tmp'],
  teamId: team.id, team, memberSessions: { leader: 's-leader', alpha: 's-alpha', beta: 's-beta', gamma: 's-gamma' },
  runId: 1, status: 'running', phase: '', summary: '', sharedContext: { brief: '', decisions: [], openQuestions: [] },
  assignments: [], inbox: [], inboxSeq: 0, handledInboxSeq: 0, interactions: [], artifacts: [], messages: [],
  previousResults: [], createdAt: 0, updatedAt: 0, activeMs: 0
} as unknown as TeamProject

const entries: TeamBoardIndexEntry[] = [
  { seq: 1, id: 'b1', runId: 1, roundIndex: 1, ts: 1000, category: 'communication', kind: 'dispatch', fromMemberId: 'leader', toMemberId: 'alpha', assignmentId: 'a1', attempt: 1, title: '实现组员通信与两级面板', hasDetail: true },
  { seq: 2, id: 'b2', runId: 1, roundIndex: 1, ts: 2000, category: 'activity', kind: 'member_started', toMemberId: 'alpha', assignmentId: 'a1', attempt: 1, title: '实现组员通信与两级面板', hasDetail: false },
  { seq: 3, id: 'b3', runId: 1, roundIndex: 1, ts: 3000, category: 'communication', kind: 'ask_leader', fromMemberId: 'alpha', toMemberId: 'leader', questionId: 'q1', title: '旧配置缺省互派上限时是否默认回退为 2 轮？', hasDetail: true },
  { seq: 4, id: 'b4', runId: 1, roundIndex: 1, ts: 4000, category: 'communication', kind: 'leader_steer', fromMemberId: 'leader', toMemberId: 'alpha', questionId: 'q1', title: '确认默认 2 轮，0 为不限制，已实时注入', hasDetail: true },
  { seq: 5, id: 'b5', runId: 1, roundIndex: 1, ts: 5000, category: 'activity', kind: 'member_finished', toMemberId: 'alpha', assignmentId: 'a1', attempt: 1, title: '实现组员通信与两级面板', status: 'succeeded', hasDetail: true },
  { seq: 6, id: 'b6', runId: 1, roundIndex: 1, ts: 6000, category: 'communication', kind: 'peer_dispatch', fromMemberId: 'alpha', toMemberId: 'beta', assignmentId: 'a2', attempt: 1, relayRound: 0, title: '独立审查组员通信改动，通过后直接交付 Leader', hasDetail: true },
  { seq: 7, id: 'b7', runId: 1, roundIndex: 1, ts: 7000, category: 'activity', kind: 'member_started', toMemberId: 'beta', assignmentId: 'a2', attempt: 1, title: '独立审查组员通信改动', hasDetail: false },
  { seq: 8, id: 'b8', runId: 1, roundIndex: 1, ts: 8000, category: 'communication', kind: 'ask_leader', fromMemberId: 'gamma', toMemberId: 'leader', questionId: 'q2', title: '是否需要补充旧版团队数据的兼容回归用例？', hasDetail: true }
]

const metricsFixture = recomputeTeamProjectMetrics({
  project: { ...project, team: { ...team } } as unknown as TeamProject,
  rounds: [{ roundIndex: 1, runId: 1, promptPreview: '团队观测', startedAt: 0, endedAt: 60_000, status: 'completed', waitingUserMs: 0 }],
  executions: [],
  now: 60_000
})

const board: TeamBoardView = {
  projectId: project.id,
  runId: 1,
  members: [
    { memberId: 'leader', name: '北美大豆包', isLeader: true, sessionId: 's-leader' },
    { memberId: 'alpha', name: '代码执行员', isLeader: false, sessionId: 's-alpha' },
    { memberId: 'beta', name: '代码审查员', isLeader: false, sessionId: 's-beta' },
    { memberId: 'gamma', name: '回归验证员', isLeader: false, sessionId: 's-gamma' }
  ],
  entries,
  lastSeq: 8
}

// 1. Projection: only the newest edge into a busy target survives; finished
//    stages drop their old edges, answered questions stop driving the Leader,
//    and a member that hands the chain onward stops being the driven node.
const topology = projectTopologyAtSeq(project, entries)
assert.deepEqual(topology.edges.map(edge => [edge.fromMemberId, edge.toMemberId, edge.verb]).sort(), [
  ['alpha', 'beta', '互派'],
  ['gamma', 'leader', '提问']
], 'only the current active, mutually unrelated edges are projected')
assert.equal(topology.nodes.find(node => node.memberId === 'alpha')!.state, 'completed')
assert.equal(topology.nodes.find(node => node.memberId === 'beta')!.state, 'running')
assert.equal(topology.nodes.find(node => node.memberId === 'gamma')!.state, 'idle')
assert.equal(topology.nodes.find(node => node.memberId === 'leader')!.state, 'running', 'an async question puts the Leader in its reply state')
const beforeReply = projectTopologyAtSeq(project, entries, 3)
assert.deepEqual(beforeReply.edges.map(edge => edge.entryId).sort(), ['b1', 'b3'], 'before the reply both the dispatch and the open question drive their targets')
const afterReply = projectTopologyAtSeq(project, entries, 4)
assert.deepEqual(afterReply.edges.map(edge => edge.entryId), ['b4'], 'the answered question stops driving the Leader and the reply drives the member')
const afterFinish = projectTopologyAtSeq(project, entries, 5)
assert.deepEqual(afterFinish.edges, [], 'a finished member keeps no incoming edge')
const afterHandoff = projectTopologyAtSeq(project, entries, 6)
assert.deepEqual(afterHandoff.edges.map(edge => edge.fromMemberId), ['alpha'], 'a member that hands work to a peer stops being the driven node')
assert.equal(afterHandoff.edges[0].assignmentId, 'a2', 'the edge keeps the chain assignment it drives')
// A new user round resets the star: the previous round edges never resurrect.
const secondRun = [...entries, {
  seq: 9, id: 'b9', runId: 2, roundIndex: 2, ts: 9000, category: 'activity' as const, kind: 'leader_started', fromMemberId: 'leader', title: '北美大豆包', hasDetail: false
}, {
  seq: 10, id: 'b10', runId: 2, roundIndex: 2, ts: 10000, category: 'activity' as const, kind: 'leader_finished', fromMemberId: 'leader', title: '北美大豆包', hasDetail: false
}]
const secondRound = projectTopologyAtSeq(project, secondRun)
assert.deepEqual(secondRound.edges, [], 'a new run does not revive the previous round edges')
assert.equal(secondRound.nodes.find(node => node.memberId === 'beta')!.state, 'idle', 'node states restart with the new run')
const secondReplay = projectTopologyAtSeq(project, secondRun, 8)
assert.deepEqual(secondReplay.edges.map(edge => edge.entryId).sort(), ['b6', 'b8'], 'replay before the new run still shows that run edges')
console.log('PASS process topology projection keeps only current active edges, converges answered/handed-off edges and isolates runs')

// 2. Static contract: two primary tabs, star nodes with short state words, an
//    active-edge overlay, the replay bar and the quiet two-level feed.
const processHtml = renderToStaticMarkup(<TeamProcessView projectId={project.id} project={project} initialBoard={board} />)
assert.ok(processHtml.includes('data-edge-id="b6:edge"') && processHtml.includes('data-edge-id="b8:edge"'), 'active edges are rendered as clickable SVG groups')
assert.match(processHtml, /<g[^>]*data-edge-id="b6:edge"[^>]*role="button"[\s\S]*?tabindex="0"/, 'the whole edge group is a keyboard accessible button')
assert.ok(processHtml.includes('代码审查员') && processHtml.includes('运行中') && processHtml.includes('已完成') && processHtml.includes('待命'), 'nodes carry member names and short status words')
assert.ok(processHtml.includes('team-process-node state-running'), 'running members use the breathing ring state')
assert.ok(processHtml.includes('aria-label="回放进度"') && processHtml.includes('实时') && processHtml.includes('aria-label="开始回放"'), 'the replay bar exposes play, slider and live controls')
assert.ok(processHtml.includes('协作动态') && processHtml.includes('>沟通<') && processHtml.includes('>状态<'), 'the stream has quiet 全部/沟通/状态 filters')
assert.ok(processHtml.includes('独立审查组员通信改动') && processHtml.includes('是否需要补充旧版团队数据的兼容回归用例？'), 'communication rows summarize both routes')
assert.ok(processHtml.includes('代码执行员') && processHtml.includes('开始运行'), 'activity lines are rendered as plain status sentences')
assert.ok(/team-process-status is-expandable[^"]*"[^>]*data-entry-id="b5"/.test(processHtml), 'activity rows with a level-2 detail are clickable')

const metricsTabHtml = renderToStaticMarkup(<TeamMetricsBoard projectId={project.id} project={project} initialView="project" initialTab="metrics" />)
assert.ok(metricsTabHtml.includes('运行过程') && metricsTabHtml.includes('数据看板'), 'the project header shows both primary tabs')
assert.ok(metricsTabHtml.includes('aria-label="观测看板视图"') && metricsTabHtml.includes('team-metrics-kpi-grid'), 'the metrics tab keeps the existing data board')
const processTabHtml = renderToStaticMarkup(<TeamMetricsBoard projectId={project.id} project={project} initialView="project" initialTab="process" />)
assert.ok(processTabHtml.includes('team-process') && !processTabHtml.includes('team-metrics-kpi-grid'), 'the process tab replaces the data board content')
assert.ok(/team-metrics-primary-tabs[\s\S]*运行过程[\s\S]*数据看板/.test(processTabHtml), 'the process tab is selected by default')
console.log('PASS observation board exposes the 运行过程/数据看板 tabs and the Google-style process layout')

// 3. Real DOM: whole-edge clicks (curve, dot and verb pill), activity detail
//    expansion, filter auto-switch, paginated level-2 text, replay and refresh.
const pageOne = 'A'.repeat(16000)
const pageTwo = 'B'.repeat(1200)
const detailStub = `
  window.__boardCalls = 0;
  window.__detailCalls = [];
  const pageOne = ${JSON.stringify(pageOne)};
  const pageTwo = ${JSON.stringify(pageTwo)};
  window.__opened = [];
  window.uniagent = {
    teamBoard: async () => { window.__boardCalls++; return ${JSON.stringify(board)}; },
    teamBoardDetail: async (_id, entryId, offset) => {
      window.__detailCalls.push([entryId, offset === undefined ? 0 : offset]);
      if (entryId === 'b6') return offset ? { entryId, prompt: pageTwo, nextOffset: null } : { entryId, prompt: pageOne, expectedOutput: '审查结论', nextOffset: 16000 };
      const map = {
        b1: { entryId: 'b1', prompt: '实现组员通信与两级面板', nextOffset: null },
        b3: { entryId: 'b3', question: '旧配置缺省互派上限时是否默认回退为 2 轮？', prompt: '旧团队数据', nextOffset: null },
        b4: { entryId: 'b4', answer: '确认默认 2 轮，0 为不限制，已实时注入', nextOffset: null },
        b5: { entryId: 'b5', finalMessage: '已完成通信工具与两级面板实现并通过单测。', summary: '成员执行完毕', nextOffset: null },
        b8: { entryId: 'b8', question: '是否需要补充旧版团队数据的兼容回归用例？', nextOffset: null }
      };
      return map[entryId] || { entryId, nextOffset: null };
    },
    onTeamBoardChanged: () => () => {},
    teamMetrics: async () => (${JSON.stringify(metricsFixture)}),
    teamMetricsOverview: async () => ({ range: 'all', generatedAt: 1, summary: {}, projects: [] }),
    onTeamMetricsChanged: () => () => {}
  };
  window.__componentProps = { projectId: '${project.id}', project: ${JSON.stringify(project)}, onOpenSession: (sessionId, projectId) => window.__opened.push([sessionId, projectId]) };
`
const inspected = await renderComponent({
  component: { path: './src/renderer/components/TeamMetricsBoard.tsx', name: 'TeamMetricsBoard' },
  setup: detailStub,
  waitMs: 450,
  inspect: `(async()=>{
    const tick=(ms=140)=>new Promise(resolve=>setTimeout(resolve,ms));
    const host=window.__componentHost;
    const q=(selector)=>host.querySelector(selector);
    const tabs=[...host.querySelectorAll('[role="tab"]')].map(tab=>({text:tab.textContent.trim(),selected:tab.getAttribute('aria-selected')}));
    const edges=[...host.querySelectorAll('[data-edge-id]')].map(node=>node.getAttribute('data-edge-id'));
    const before={nodes:host.querySelectorAll('.team-process-node').length,
      statuses:[...host.querySelectorAll('.team-process-node')].map(node=>node.dataset.state),
      items:host.querySelectorAll('.team-process-item').length,
      statusLines:host.querySelectorAll('.team-process-status').length,
      expandable:host.querySelectorAll('.team-process-status.is-expandable').length,
      meta:q('.team-process-scrubber-meta').textContent};
    // Curve click (pointer-events:none makes a real click land on the group hit area).
    q('[data-edge-id="b6:edge"] .team-process-edge-hit').dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(300);
    const afterCurve={selected:q('.team-process-item.is-selected')?.dataset.entryId,
      title:q('.team-process-detail-label')?.textContent,
      fields:[...host.querySelectorAll('.team-process-detail-label')].map(node=>node.textContent),
      prompt:q('.team-process-detail')?.textContent.length,
      more:!!q('.team-process-more'), foot:q('.team-process-detail-foot')?.textContent||''};
    const open=q('.team-process-open'); open&&open.dispatchEvent(new MouseEvent('click',{bubbles:true})); await tick(80);
    const opened=[...window.__opened];
    // Load more appends the second page and removes the button.
    q('.team-process-more').dispatchEvent(new MouseEvent('click',{bubbles:true})); await tick(320);
    const more={detailCalls:window.__detailCalls.slice(), text:q('.team-process-detail-fields .team-process-detail')?.textContent||'', more:!!q('.team-process-more')};
    // Verb pill click selects another edge entry.
    q('[data-edge-id="b8:edge"] .team-process-edge-label text').dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(260);
    const labelClick={selected:q('.team-process-item.is-selected')?.dataset.entryId, question:[...host.querySelectorAll('.team-process-detail-field')].some(node=>node.textContent.includes('补充旧版团队数据'))};
    // Filter to 状态 hides communication rows, then an edge click must fall back to 全部.
    [...host.querySelectorAll('.team-process-filters button')].find(button=>button.textContent==='状态').dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(160);
    const filtered={items:host.querySelectorAll('.team-process-item').length, statusLines:host.querySelectorAll('.team-process-status').length};
    q('[data-edge-id="b6:edge"] .team-process-edge-label text').dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(320);
    const afterFilterEdge={filter:[...host.querySelectorAll('.team-process-filters button')].find(button=>button.getAttribute('aria-pressed')==='true')?.textContent,
      selected:q('.team-process-item.is-selected')?.dataset.entryId, items:host.querySelectorAll('.team-process-item').length};
    // Activity row with hasDetail expands its level-2 fields.
    q('[role="button"][data-entry-id="b5"]').dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(260);
    const activity={selected:q('.team-process-status.is-selected')?.dataset.entryId,
      labels:[...host.querySelectorAll('.team-process-status.is-selected .team-process-detail-label')].map(node=>node.textContent),
      body:q('.team-process-status.is-selected')?.textContent||''};
    // Playback + live reset still work.
    q('.team-process-play').dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(1250);
    const afterPlay={meta:q('.team-process-scrubber-meta').textContent, live:q('.team-process-live-toggle').getAttribute('aria-pressed')};
    q('.team-process-live-toggle').dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(120);
    const liveMeta=q('.team-process-scrubber-meta').textContent;
    // Header refresh reloads the process tab too.
    const boardCallsBefore=window.__boardCalls;
    q('button[title="刷新观测数据"]').dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(360);
    const refresh={before:boardCallsBefore, after:window.__boardCalls};
    // 数据看板 switches to the existing metrics content and back.
    [...host.querySelectorAll('[role="tab"]')].find(tab=>tab.textContent.trim()==='数据看板').dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(460);
    const metricsTabState={kpi:!!q('.team-metrics-kpi-grid'), process:!!q('.team-process'), selected:[...host.querySelectorAll('[role="tab"]')].map(tab=>tab.getAttribute('aria-selected'))};
    [...host.querySelectorAll('[role="tab"]')].find(tab=>tab.textContent.trim()==='运行过程').dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(320);
    return {tabs,edges,before,afterCurve,opened,more,labelClick,filtered,afterFilterEdge,activity,afterPlay,liveMeta,refresh,metricsTabState,processBack:!!q('.team-process'),errors:window.__fixtureErrors};
  })()`,
  screenshot: { path: process.cwd() + '/out/test/team-observability-process.png', width: 1280, height: 860 }
})

assert.deepEqual(inspected.tabs, [{ text: '运行过程', selected: 'true' }, { text: '数据看板', selected: 'false' }], 'the process tab is active by default')
assert.deepEqual(inspected.edges.sort(), ['b6:edge', 'b8:edge'], 'only the two unrelated active edges reach the DOM')
assert.equal(inspected.before.nodes, 4)
assert.deepEqual(inspected.before.statuses.sort(), ['completed', 'idle', 'running', 'running'])
assert.equal(inspected.before.items, 5, 'every communication row is rendered')
assert.equal(inspected.before.statusLines, 3, 'activity rows stay as quiet single lines')
assert.equal(inspected.before.expandable, 1, 'only activity rows with a level-2 detail become clickable')
assert.match(inspected.before.meta, /8 \/ 8/, 'the scrubber starts live at the last step')
assert.equal(inspected.afterCurve.selected, 'b6', 'clicking the visible edge area selects its stream entry')
assert.deepEqual(inspected.afterCurve.fields, ['派单正文', '预期交付'], 'every non-empty level-2 field is shown')
assert.equal(inspected.afterCurve.prompt, 16000, 'the first detail page is rendered')
assert.equal(inspected.afterCurve.more, true, 'long detail offers 加载更多')
assert.match(inspected.afterCurve.foot, /查看会话/)
assert.deepEqual(inspected.opened, [['s-beta', project.id]], '查看会话 opens the receiving member session')
assert.deepEqual(inspected.more.detailCalls.map(call => call[1]), [0, 16000], '加载更多 requests the next offset')
assert.equal(inspected.more.text.length, 16000 + 1200, 'the paged chunks are appended')
assert.equal(inspected.more.more, false, 'the button disappears once the detail is complete')
assert.deepEqual(inspected.labelClick.selected, 'b8', 'clicking the verb pill also selects the edge entry')
assert.equal(inspected.labelClick.question, true, 'the question detail renders')
assert.deepEqual(inspected.filtered, { items: 0, statusLines: 3 }, 'the 状态 filter keeps only activity lines')
assert.deepEqual(inspected.afterFilterEdge, { filter: '全部', selected: 'b6', items: 5 }, 'clicking an edge hidden by the filter falls back to 全部 and selects it')
assert.equal(inspected.activity.selected, 'b5', 'an activity row expands its detail')
assert.deepEqual(inspected.activity.labels, ['摘要', '最终输出'], 'every non-empty activity detail field is labeled')
assert.match(inspected.activity.body, /已完成通信工具与两级面板实现/)
assert.match(inspected.afterPlay.meta, /[2-9] \/ 8/, 'playback advances through the timeline')
assert.equal(inspected.afterPlay.live, 'false', 'playback leaves live mode')
assert.match(inspected.liveMeta, /8 \/ 8/, 'the 实时 button returns to the live step')
assert.ok(inspected.refresh.after > inspected.refresh.before, 'the header refresh reloads the process tab')
assert.deepEqual(inspected.metricsTabState, { kpi: true, process: false, selected: ['false', 'true'] }, '数据看板 switches to the existing metrics content')
assert.equal(inspected.processBack, true, 'switching back restores the process view')
assert.deepEqual(inspected.errors, [])
console.log('PASS process view DOM: whole-edge focus, activity detail, paging, filter fallback, replay, refresh and tab switching')

// 4. Metrics tab: a change landing during a request or inside the suppression
//    window still ends with a fresh snapshot (never loses the last update).
const pendingSetup = `
  window.__metricsCalls = 0;
  window.__listeners = [];
  const metrics = ${JSON.stringify(metricsFixture)};
  window.uniagent = {
    teamMetrics: async () => {
      window.__metricsCalls++;
      if (window.__metricsCalls === 1) return await new Promise(resolve => { window.__resolveMetrics = () => resolve(metrics) });
      return metrics;
    },
    teamMetricsOverview: async () => ({ range: 'all', generatedAt: 1, summary: {}, projects: [] }),
    onTeamMetricsChanged: (listener) => { window.__listeners.push(listener); return () => {}; },
    teamBoard: async () => (${JSON.stringify(board)}),
    teamBoardDetail: async () => ({ nextOffset: null }),
    onTeamBoardChanged: () => () => {}
  };
  window.__componentProps = { projectId: '${project.id}', project: ${JSON.stringify(project)}, initialView: 'project', initialTab: 'metrics' };
`
const pending = await renderComponent({
  component: { path: './src/renderer/components/TeamMetricsBoard.tsx', name: 'TeamMetricsBoard' },
  setup: pendingSetup,
  waitMs: 300,
  inspect: `(async()=>{
    const tick=(ms=160)=>new Promise(resolve=>setTimeout(resolve,ms));
    const host=window.__componentHost;
    const start={calls:window.__metricsCalls, kpi:!!host.querySelector('.team-metrics-kpi-grid')};
    window.__listeners.forEach(listener => listener({ projectId: '${project.id}', summary: {} }));
    window.__resolveMetrics();
    await tick(520);
    const afterPending={calls:window.__metricsCalls, kpi:!!host.querySelector('.team-metrics-kpi-grid')};
    window.__listeners.forEach(listener => listener({ projectId: '${project.id}', summary: {} }));
    await tick(900);
    const afterWindow={calls:window.__metricsCalls, kpi:!!host.querySelector('.team-metrics-kpi-grid')};
    return {start, afterPending, afterWindow, errors:window.__fixtureErrors};
  })()`
})
assert.deepEqual(pending.start, { calls: 1, kpi: true })
assert.deepEqual(pending.afterPending, { calls: 2, kpi: true }, 'a change during the request triggers one follow-up fetch')
assert.deepEqual(pending.afterWindow, { calls: 3, kpi: true }, 'a change inside the suppression window still triggers a later refresh')
assert.deepEqual(pending.errors, [])
console.log('PASS metrics board never drops the last change during a request or the suppression window')

// 5. Live calibration: a project that is genuinely running must never render as
//    全员待命 because the adapter has not written its next board entry yet, and
//    the historical scrubber must stay exactly as recorded.
const liveTail: TeamBoardIndexEntry[] = [
  { seq: 1, id: 'l1', runId: 1, roundIndex: 1, ts: 1000, category: 'communication', kind: 'dispatch', fromMemberId: 'leader', toMemberId: 'alpha', assignmentId: 'la1', attempt: 1, title: '实现直播拓扑', hasDetail: true },
  { seq: 2, id: 'l2', runId: 1, roundIndex: 1, ts: 2000, category: 'activity', kind: 'member_started', toMemberId: 'alpha', assignmentId: 'la1', attempt: 1, title: '实现直播拓扑', hasDetail: false },
  { seq: 3, id: 'l3', runId: 1, roundIndex: 1, ts: 3000, category: 'activity', kind: 'member_finished', toMemberId: 'alpha', assignmentId: 'la1', attempt: 1, title: '实现直播拓扑', status: 'succeeded', hasDetail: true },
  { seq: 4, id: 'l4', runId: 1, roundIndex: 1, ts: 4000, category: 'activity', kind: 'leader_finished', fromMemberId: 'leader', title: '北美大豆包', status: 'succeeded', hasDetail: false },
  { seq: 5, id: 'l5', runId: 1, roundIndex: 1, ts: 5000, category: 'communication', kind: 'dispatch', fromMemberId: 'leader', toMemberId: 'beta', assignmentId: 'lb1', attempt: 1, title: '等待启动的审查', hasDetail: true }
]
const liveBoard: TeamBoardView = {
  projectId: project.id, runId: 1, entries: liveTail, lastSeq: 5,
  members: board.members.map(member => member.memberId === 'leader'
    ? { ...member, liveState: 'running' as const }
    : { ...member, liveState: 'idle' as const })
}
const liveProject = { ...project, status: 'running' } as unknown as TeamProject
const staticTail = projectTopologyAtSeq(liveProject, liveTail)
assert.equal(staticTail.nodes.find(node => node.memberId === 'leader')!.state, 'idle', 'the recorded tail alone leaves the Leader 待命')
assert.equal(staticTail.nodes.find(node => node.memberId === 'beta')!.state, 'waiting', 'the recorded tail alone leaves the dispatched member 等待中')
const calibratedTail = projectTopologyAtSeq(liveProject, liveTail, undefined, { liveMembers: liveBoard.members })
assert.equal(calibratedTail.nodes.find(node => node.memberId === 'leader')!.state, 'running', 'the live runtime state revives the running Leader')
assert.equal(calibratedTail.nodes.find(node => node.memberId === 'beta')!.state, 'idle', 'a live idle state cleans a zombie waiting node')
assert.equal(calibratedTail.nodes.find(node => node.memberId === 'alpha')!.state, 'completed', 'a live idle state never overwrites the member result')
assert.deepEqual(calibratedTail.edges, [], 'a calibrated idle target drops its stale edge')
assert.equal(projectTopologyAtSeq(liveProject, liveTail, 4).nodes.find(node => node.memberId === 'leader')!.state, 'idle', 'replay before the live calibration stays historical')

const liveStub = `
  window.uniagent = {
    teamBoard: async () => (${JSON.stringify(liveBoard)}),
    teamBoardDetail: async () => ({ nextOffset: null }),
    onTeamBoardChanged: () => () => {},
    teamMetrics: async () => (${JSON.stringify(metricsFixture)}),
    teamMetricsOverview: async () => ({ range: 'all', generatedAt: 1, summary: {}, projects: [] }),
    onTeamMetricsChanged: () => () => {}
  };
  window.__componentProps = { projectId: '${project.id}', project: ${JSON.stringify(liveProject)}, initialBoard: ${JSON.stringify(liveBoard)} };
`
const liveView = await renderComponent({
  component: { path: './src/renderer/components/TeamProcessView.tsx', name: 'TeamProcessView' },
  setup: liveStub,
  waitMs: 400,
  inspect: `(async()=>{
    const tick=(ms=180)=>new Promise(resolve=>setTimeout(resolve,ms));
    const host=window.__componentHost;
    const snapshot=()=>({
      pill:host.querySelector('.team-process-live-pill')?.textContent||'',
      states:Object.fromEntries([...host.querySelectorAll('.team-process-node')].map(node=>[node.dataset.memberId,node.dataset.state]))
    });
    const live=snapshot();
    const slider=host.querySelector('input[type="range"]');
    const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;
    setter.call(slider,'3');
    slider.dispatchEvent(new Event('input',{bubbles:true}));
    await tick(260);
    const replay=snapshot();
    host.querySelector('.team-process-live-toggle').dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(240);
    const back=snapshot();
    return {live,replay,back,errors:window.__fixtureErrors};
  })()`,
  screenshot: { path: process.cwd() + '/out/test/team-observability-live-topology.png', width: 1280, height: 860 }
})
assert.equal(liveView.live.pill, '1 个成员运行中', 'the live overlay counts the calibrated running members')
assert.deepEqual(liveView.live.states, { leader: 'running', alpha: 'completed', beta: 'idle', gamma: 'idle' }, 'live state calibrates the topology without losing member results')
assert.equal(liveView.replay.pill, '暂无成员运行', 'scrubbing back applies no live state')
assert.deepEqual(liveView.replay.states, { leader: 'idle', alpha: 'completed', beta: 'idle', gamma: 'idle' }, 'replay stays exactly as the board recorded it')
assert.equal(liveView.back.pill, '1 个成员运行中', 'the 实时 button re-applies the live state')
assert.equal(liveView.back.states.leader, 'running')
assert.deepEqual(liveView.errors, [])
console.log('PASS live topology: runtime state revives a lagging board tail, while replay stays historical')

// 6. Header status always comes from the live project, even after the 数据看板
//    snapshot (which is not refreshed on the process tab) went stale.
const headerStub = `
  const metrics = { ...${JSON.stringify(metricsFixture)}, status: 'running' };
  window.uniagent = {
    teamMetrics: async () => metrics,
    teamMetricsOverview: async () => ({ range: 'all', generatedAt: 1, summary: {}, projects: [] }),
    onTeamMetricsChanged: () => () => {},
    teamBoard: async () => (${JSON.stringify(board)}),
    teamBoardDetail: async () => ({ nextOffset: null }),
    onTeamBoardChanged: () => () => {}
  };
  window.__componentProps = { projectId: '${project.id}', project: ${JSON.stringify(project)}, initialView: 'project', initialTab: 'process' };
`
const header = await renderComponent({
  component: { path: './src/renderer/components/TeamMetricsBoard.tsx', name: 'TeamMetricsBoard' },
  setup: headerStub,
  waitMs: 400,
  inspect: `(async()=>{
    const tick=(ms=240)=>new Promise(resolve=>setTimeout(resolve,ms));
    const host=window.__componentHost;
    const badge=()=>{const node=host.querySelector('.team-metrics-status');return {text:node?.textContent||'',cls:node?.className||''}};
    const tab=(name)=>[...host.querySelectorAll('[role="tab"]')].find(item=>item.textContent.trim()===name).dispatchEvent(new MouseEvent('click',{bubbles:true}));
    const start=badge();
    tab('数据看板');
    await tick(460);
    const metricsTab=badge();
    window.__rerender({ ...window.__componentProps, project: { ...window.__componentProps.project, status: 'waiting_user', revision: 7 } });
    await tick(260);
    const waitingOnMetrics=badge();
    tab('运行过程');
    await tick(360);
    const waitingOnProcess=badge();
    window.__rerender({ ...window.__componentProps, project: { ...window.__componentProps.project, status: 'completed', revision: 9 } });
    await tick(260);
    const completed=badge();
    return {start,metricsTab,waitingOnMetrics,waitingOnProcess,completed,errors:window.__fixtureErrors};
  })()`
})
assert.match(header.start.text, /运行中/, 'the project header starts from the live project status')
assert.match(header.metricsTab.text, /运行中/, 'the metrics tab still shows the loaded snapshot status')
assert.match(header.waitingOnMetrics.text, /等待用户/, 'the live project status wins over a stale metrics snapshot')
assert.equal(header.waitingOnProcess.text, '等待用户', '回到运行过程后顶部状态不会回退成旧的 metrics 运行中')
assert.equal(header.completed.text, '已完成', 'a completed project is reported immediately')
assert.deepEqual(header.errors, [])
console.log('PASS project header status: the live project always wins over a stale metrics snapshot')

// 7. P1: a runtime-only board change must refresh an already open 运行过程 view.
//    The project status/revision and the board entries stay untouched; only a
//    `boardChanged` with `runtimeChanged: true` announces the new member state.
const runtimeEntries: TeamBoardIndexEntry[] = [
  { seq: 1, id: 'r1', runId: 1, roundIndex: 1, ts: 1000, category: 'activity', kind: 'project_created', fromMemberId: 'leader', title: '建立团队项目', hasDetail: true }
]
const runtimeBoard = (leaderState: 'waiting' | 'running'): TeamBoardView => ({
  projectId: project.id, runId: 1, entries: runtimeEntries, lastSeq: 1,
  members: board.members.map(member => member.memberId === 'leader'
    ? { ...member, liveState: leaderState }
    : { ...member, liveState: 'idle' as const })
})
const runtimeProject = { ...project, status: 'running', revision: 1 } as unknown as TeamProject
const runtimeStub = `
  window.__boardCalls = 0;
  window.__boardListeners = [];
  window.__leaderState = 'waiting';
  const boards = { waiting: ${JSON.stringify(runtimeBoard('waiting'))}, running: ${JSON.stringify(runtimeBoard('running'))} };
  window.uniagent = {
    teamBoard: async () => { window.__boardCalls++; return boards[window.__leaderState]; },
    teamBoardDetail: async () => ({ nextOffset: null }),
    onTeamBoardChanged: (listener) => { window.__boardListeners.push(listener); return () => {}; },
    teamMetrics: async () => (${JSON.stringify(metricsFixture)}),
    teamMetricsOverview: async () => ({ range: 'all', generatedAt: 1, summary: {}, projects: [] }),
    onTeamMetricsChanged: () => () => {}
  };
  window.__componentProps = { projectId: '${project.id}', project: ${JSON.stringify(runtimeProject)} };
`
const runtimeView = await renderComponent({
  component: { path: './src/renderer/components/TeamProcessView.tsx', name: 'TeamProcessView' },
  setup: runtimeStub,
  waitMs: 420,
  inspect: `(async()=>{
    const tick=(ms=220)=>new Promise(resolve=>setTimeout(resolve,ms));
    const host=window.__componentHost;
    const snapshot=()=>({
      pill:host.querySelector('.team-process-live-pill')?.textContent||'',
      states:Object.fromEntries([...host.querySelectorAll('.team-process-node')].map(node=>[node.dataset.memberId,node.dataset.state])),
      calls:window.__boardCalls
    });
    await tick(180);
    const initial=snapshot();
    window.__leaderState='running';
    window.__boardListeners.forEach(listener => listener({ projectId: '${project.id}', runtimeChanged: true }));
    await tick(360);
    const refreshed=snapshot();
    return {initial,refreshed,listeners:window.__boardListeners.length,props:window.__componentProps,errors:window.__fixtureErrors};
  })()`
})
assert.equal(runtimeView.initial.pill, '暂无成员运行', 'a queued Leader turn starts as 暂无成员运行')
assert.equal(runtimeView.initial.states.leader, 'waiting', 'the queued Leader node reads 等待中')
assert.equal(runtimeView.initial.calls, 1, 'the open board fetched its first snapshot once')
assert.equal(runtimeView.props.project.status, 'running')
assert.equal(runtimeView.props.project.revision, 1, 'the scenario keeps the project status/revision untouched')
assert.equal(runtimeView.listeners, 1, 'the process view subscribes to the live board channel')
assert.equal(runtimeView.refreshed.calls, 2, 'a runtime-only boardChanged refetches the board')
assert.equal(runtimeView.refreshed.pill, '1 个成员运行中', 'the refreshed topology finally counts the running Leader')
assert.equal(runtimeView.refreshed.states.leader, 'running', 'the Leader node moves from 等待中 to 运行中 without any new entry')
assert.deepEqual(runtimeView.errors, [])
console.log('PASS runtime-only board change: the open live view refetches and moves the Leader to 运行中')

// 8. all_idle_wakeup is a communication row: the board stores the undelivered
//    list as a JSON string and historical boards persisted it as `activity`, so
//    the view must read the kind metadata instead of the stored category. It
//    still renders as the same structured task list as the event card (member
//    fallback, inline rework round, one status dot) — never raw JSON.
const wakeupEntries: TeamBoardIndexEntry[] = [
  { seq: 1, id: 'w1', runId: 1, roundIndex: 1, ts: 1000, category: 'communication', kind: 'dispatch', fromMemberId: 'leader', toMemberId: 'alpha', assignmentId: 'wa1', attempt: 1, title: '实现直播拓扑', hasDetail: true },
  { seq: 2, id: 'w2', runId: 1, roundIndex: 1, ts: 2000, category: 'activity', kind: 'all_idle_wakeup', toMemberId: 'leader', title: '全员空闲，等待 Leader 推进', hasDetail: true }
]
const wakeupBoard: TeamBoardView = {
  projectId: project.id, runId: 1, entries: wakeupEntries, lastSeq: 2, members: board.members
}
const wakeupSummary = JSON.stringify([
  { assignmentId: 'assignment_3768b53c', member: '代码执行员', memberId: 'alpha', title: '修复末尾连续非旁白回复被补充确认覆盖的问题', status: 'cancelled' },
  { assignmentId: 'assignment_9f2a1c', memberId: 'beta', title: '独立审查补充确认与历史回合投影改动', status: 'failed', relayRound: 1 }
])
const wakeupStub = `
  window.__wakeupDetailCalls = 0;
  window.__opened = [];
  window.uniagent = {
    teamBoard: async () => (${JSON.stringify(wakeupBoard)}),
    teamBoardDetail: async () => { window.__wakeupDetailCalls++; return { entryId: 'w2', summary: ${JSON.stringify(wakeupSummary)}, nextOffset: null }; },
    onTeamBoardChanged: () => () => {},
    teamMetrics: async () => (${JSON.stringify(metricsFixture)}),
    teamMetricsOverview: async () => ({ range: 'all', generatedAt: 1, summary: {}, projects: [] }),
    onTeamMetricsChanged: () => () => {}
  };
  window.__componentProps = {
    projectId: '${project.id}', project: ${JSON.stringify(project)}, initialBoard: ${JSON.stringify(wakeupBoard)},
    onOpenSession: (sessionId, projectId) => window.__opened.push([sessionId, projectId])
  };
`
const wakeupView = await renderComponent({
  component: { path: './src/renderer/components/TeamProcessView.tsx', name: 'TeamProcessView' },
  setup: wakeupStub,
  waitMs: 380,
  inspect: `(async()=>{
    const tick=(ms=200)=>new Promise(resolve=>setTimeout(resolve,ms));
    const host=window.__componentHost;
    const text=node=>(node?.textContent||'').replace(/\\s+/g,' ').trim();
    const row=()=>host.querySelector('[data-entry-id="w2"]');
    const before={
      item:!!host.querySelector('.team-process-item[data-entry-id="w2"]'),
      status:!!host.querySelector('.team-process-status[data-entry-id="w2"]'),
      route:text(row()?.querySelector('.team-process-route')),
      verb:text(row()?.querySelector('.team-process-verb'))
    };
    // A historical row was stored as category 'activity'; 沟通 must still show it.
    [...host.querySelectorAll('.team-process-filters button')].find(button=>button.textContent==='沟通').dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(180);
    const filtered={items:host.querySelectorAll('.team-process-item').length,visible:!!row(),statusLines:host.querySelectorAll('.team-process-status').length};
    row().dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(360);
    const selected=host.querySelector('.team-process-item.is-selected');
    const open=host.querySelector('.team-process-open');
    open&&open.dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(80);
    return {
      before, filtered,
      selected: selected?.dataset.entryId,
      calls: window.__wakeupDetailCalls,
      hasTaskList: !!selected?.querySelector('.te-task-list'),
      label: text(selected?.querySelector('.team-process-detail-label')),
      rows: [...(selected?.querySelectorAll('.te-task-row')||[])].map(text),
      members: [...(selected?.querySelectorAll('.te-member-pill')||[])].map(text),
      statuses: [...(selected?.querySelectorAll('.te-status')||[])].map(text),
      relay: [...(selected?.querySelectorAll('.te-task-inline-note')||[])].map(text),
      opened: [...window.__opened],
      body: text(selected),
      errors: window.__fixtureErrors
    };
  })()`,
  screenshot: { path: process.cwd() + '/out/test/team-observability-wakeup.png', width: 1280, height: 860 }
})
assert.deepEqual(wakeupView.before, { item: true, status: false, route: '系统→北美大豆包', verb: '空闲唤醒' }, '空闲唤醒渲染为沟通行：系统 → Leader，动词为空闲唤醒')
assert.deepEqual(wakeupView.filtered, { items: 2, visible: true, statusLines: 0 }, '历史 category: activity 的空闲唤醒在沟通筛选下仍可见')
assert.equal(wakeupView.selected, 'w2', '全员空闲条目可展开二级详情')
assert.equal(wakeupView.calls, 1, '展开时加载一次二级详情')
assert.equal(wakeupView.hasTaskList, true, '二级详情复用结构化任务列表')
assert.equal(wakeupView.members.length, 2)
assert.equal(wakeupView.members[0], '代码执行员', '保留事件自带的成员名')
assert.equal(wakeupView.members[1], '代码审查员', '缺少成员名时用看板成员映射兜底')
assert.deepEqual(wakeupView.statuses, ['已取消', '执行失败'], '每行只展示唯一状态点')
assert.deepEqual(wakeupView.relay, ['返工第 1 轮'], '返工轮次内联在任务标题后')
assert.ok(wakeupView.body.includes('修复末尾连续非旁白回复被补充确认覆盖的问题'))
assert.ok(wakeupView.body.includes('独立审查补充确认与历史回合投影改动'))
assert.ok(!wakeupView.body.includes('assignmentId') && !wakeupView.body.includes('{"'), '二级详情不再显示裸 JSON')
assert.ok(!wakeupView.body.includes('assignment_3768b53c') && !wakeupView.body.includes('assignment_9f2a1c'))
assert.deepEqual(wakeupView.opened, [['s-leader', project.id]], '空闲唤醒的查看会话打开 Leader 会话')
assert.deepEqual(wakeupView.errors, [])
console.log('PASS wakeup detail: a system wakeup is a communication row with the shared structured task list')

// 9. Truncated board storage: the wakeup detail summary is cut at 4000 chars.
//    The level-2 view must keep the safely parseable tasks plus a light hint and
//    never print the corrupt JSON tail; genuinely plain summaries stay text.
const manyTasks = Array.from({ length: 24 }, (_, index) => ({
  assignmentId: `assignment_${String(index).padStart(8, '0')}-1111-4222-8333-${String(index).padStart(12, '0')}`,
  member: index % 2 ? '代码审查员' : '代码执行员',
  memberId: index % 2 ? 'beta' : 'alpha',
  title: `第 ${index + 1} 项任务：` + '修复末尾连续非旁白回复被补充确认覆盖的问题并补充回归测试'.repeat(6),
  status: ['cancelled', 'failed', 'succeeded'][index % 3]
}))
const manyTasksJson = JSON.stringify(manyTasks)
const truncatedBoardSummary = manyTasksJson.slice(0, 4000)
assert.ok(manyTasksJson.length > 4000, '回归夹具必须真的触发看板 4000 字符截断')
const truncatedEntries: TeamBoardIndexEntry[] = [
  { seq: 1, id: 'd1', runId: 1, roundIndex: 1, ts: 1000, category: 'communication', kind: 'dispatch', fromMemberId: 'leader', toMemberId: 'alpha', assignmentId: 'da1', attempt: 1, title: '实现直播拓扑', hasDetail: true },
  { seq: 2, id: 'd2', runId: 1, roundIndex: 1, ts: 2000, category: 'activity', kind: 'all_idle_wakeup', toMemberId: 'leader', title: '全员空闲，等待 Leader 推进', hasDetail: true },
  { seq: 3, id: 'd3', runId: 1, roundIndex: 1, ts: 3000, category: 'activity', kind: 'all_idle_wakeup', toMemberId: 'leader', title: '全员空闲（历史文本）', hasDetail: true },
  { seq: 4, id: 'd4', runId: 1, roundIndex: 1, ts: 4000, category: 'activity', kind: 'all_idle_wakeup', toMemberId: 'leader', title: '全员空闲（空列表）', hasDetail: true }
]
const truncatedBoard: TeamBoardView = {
  projectId: project.id, runId: 1, entries: truncatedEntries, lastSeq: 4, members: board.members
}
const truncatedStub = `
  window.uniagent = {
    teamBoard: async () => (${JSON.stringify(truncatedBoard)}),
    teamBoardDetail: async (_id, entryId) => entryId === 'd2'
      ? { entryId, summary: ${JSON.stringify(truncatedBoardSummary)}, nextOffset: null }
      : { entryId, summary: entryId === 'd3' ? '[旧版] 全员空闲，等待 Leader 推进' : '[]', nextOffset: null },
    onTeamBoardChanged: () => () => {},
    teamMetrics: async () => (${JSON.stringify(metricsFixture)}),
    teamMetricsOverview: async () => ({ range: 'all', generatedAt: 1, summary: {}, projects: [] }),
    onTeamMetricsChanged: () => () => {}
  };
  window.__componentProps = { projectId: '${project.id}', project: ${JSON.stringify(project)}, initialBoard: ${JSON.stringify(truncatedBoard)} };
`
const truncatedView = await renderComponent({
  component: { path: './src/renderer/components/TeamProcessView.tsx', name: 'TeamProcessView' },
  setup: truncatedStub,
  waitMs: 380,
  inspect: `(async()=>{
    const tick=(ms=220)=>new Promise(resolve=>setTimeout(resolve,ms));
    const host=window.__componentHost;
    const text=node=>(node?.textContent||'').replace(/\\s+/g,' ').trim();
    const open=async id=>{
      host.querySelector('[data-entry-id="'+id+'"]').dispatchEvent(new MouseEvent('click',{bubbles:true}));
      await tick(360);
      const selected=host.querySelector('.team-process-item.is-selected');
      return {
        id:selected?.dataset.entryId,
        rows:selected?.querySelectorAll('.te-task-row').length||0,
        hint:text(selected?.querySelector('.te-hint')),
        body:text(selected),
        taskList:!!selected?.querySelector('.te-task-list'),
        plain:text(selected?.querySelector('.team-process-detail'))
      };
    };
    const truncated=await open('d2');
    const plain=await open('d3');
    const empty=await open('d4');
    return {truncated,plain,empty,errors:window.__fixtureErrors};
  })()`,
  screenshot: { path: process.cwd() + '/out/test/team-observability-truncated-wakeup.png', width: 1280, height: 860 }
})
assert.equal(truncatedView.truncated.id, 'd2')
assert.equal(truncatedView.truncated.taskList, true, '截断的看板 JSON 仍渲染结构化任务列表')
assert.ok(truncatedView.truncated.rows > 0 && truncatedView.truncated.rows < manyTasks.length, '只保留可安全解析的完整任务')
assert.equal(truncatedView.truncated.hint, '部分任务信息未完整保存', '给出轻量提示且不推断丢失数量')
assert.ok(!truncatedView.truncated.body.includes('assignmentId') && !truncatedView.truncated.body.includes('{"'), '截断 JSON 不进入二级详情正文')
assert.ok(!truncatedView.truncated.body.includes('assignment_'), '不泄漏内部派单编号')
assert.equal(truncatedView.plain.taskList, false, '普通文本摘要不伪造任务列表')
assert.equal(truncatedView.plain.plain, '[旧版] 全员空闲，等待 Leader 推进', '带方括号前缀的历史文字仍然按正文显示')
assert.equal(truncatedView.empty.plain, '暂无未交付任务明细', '空列表 JSON 使用可读说明')
assert.deepEqual(truncatedView.errors, [])
console.log('PASS truncated wakeup detail: salvaged tasks + hint, corrupt JSON never rendered, plain history preserved')

// 10. deliver_rejected: an undeclared member's delivery is refused, yet the
//     refusal must be observable in the 沟通 feed with the reason read first.
const rejectedEntries: TeamBoardIndexEntry[] = [
  { seq: 1, id: 'x1', runId: 1, roundIndex: 1, ts: 1000, category: 'communication', kind: 'dispatch', fromMemberId: 'leader', toMemberId: 'alpha', assignmentId: 'xa1', attempt: 1, title: '实现团队交付校验', hasDetail: true },
  { seq: 2, id: 'x2', runId: 1, roundIndex: 1, ts: 2000, category: 'communication', kind: 'deliver_rejected', fromMemberId: 'beta', toMemberId: 'leader', assignmentId: 'xa2', attempt: 1, title: '需由「代码执行员」交付：提前交付', status: 'rejected', hasDetail: true }
]
const rejectedBoard: TeamBoardView = {
  projectId: project.id, runId: 1, entries: rejectedEntries, lastSeq: 2, members: board.members
}
const rejectedDetail = {
  entryId: 'x2',
  error: '本链路已指定由「代码执行员」（alpha）交付，当前成员「代码审查员」无权直接交付',
  summary: '我提前交付',
  finalMessage: '提前的结果正文',
  nextOffset: null
}
const rejectedStub = `
  window.__opened = [];
  window.uniagent = {
    teamBoard: async () => (${JSON.stringify(rejectedBoard)}),
    teamBoardDetail: async () => (${JSON.stringify(rejectedDetail)}),
    onTeamBoardChanged: () => () => {},
    teamMetrics: async () => (${JSON.stringify(metricsFixture)}),
    teamMetricsOverview: async () => ({ range: 'all', generatedAt: 1, summary: {}, projects: [] }),
    onTeamMetricsChanged: () => () => {}
  };
  window.__componentProps = {
    projectId: '${project.id}', project: ${JSON.stringify(project)}, initialBoard: ${JSON.stringify(rejectedBoard)},
    onOpenSession: (sessionId, projectId) => window.__opened.push([sessionId, projectId])
  };
`
const rejectedView = await renderComponent({
  component: { path: './src/renderer/components/TeamProcessView.tsx', name: 'TeamProcessView' },
  setup: rejectedStub,
  waitMs: 380,
  inspect: `(async()=>{
    const tick=(ms=200)=>new Promise(resolve=>setTimeout(resolve,ms));
    const host=window.__componentHost;
    const text=node=>(node?.textContent||'').replace(/\\s+/g,' ').trim();
    const row=()=>host.querySelector('[data-entry-id="x2"]');
    const rendered={
      item:!!host.querySelector('.team-process-item[data-entry-id="x2"]'),
      status:!!host.querySelector('.team-process-status[data-entry-id="x2"]'),
      route:text(row()?.querySelector('.team-process-route')),
      verb:text(row()?.querySelector('.team-process-verb')),
      summary:text(row()?.querySelector('.team-process-item-summary'))
    };
    // The 沟通 filter must keep the refusal visible.
    [...host.querySelectorAll('.team-process-filters button')].find(button=>button.textContent==='沟通').dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(180);
    const filtered={items:host.querySelectorAll('.team-process-item').length,visible:!!row(),statusLines:host.querySelectorAll('.team-process-status').length};
    row().dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(360);
    const selected=host.querySelector('.team-process-item.is-selected');
    const labels=[...host.querySelectorAll('.team-process-item.is-selected .team-process-detail-label')].map(text);
    const values=[...host.querySelectorAll('.team-process-item.is-selected .team-process-detail')].map(text);
    const open=host.querySelector('.team-process-open');
    open&&open.dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await tick(80);
    return {
      rendered, filtered,
      selected:selected?.dataset.entryId,
      labels, values,
      opened:[...window.__opened],
      errors:window.__fixtureErrors
    };
  })()`,
  screenshot: { path: process.cwd() + '/out/test/team-observability-deliver-rejected.png', width: 1280, height: 860 }
})
assert.deepEqual(rejectedView.rendered, {
  item: true,
  status: false,
  route: '代码审查员→北美大豆包',
  verb: '交付被拒',
  summary: '需由「代码执行员」交付：提前交付'
}, '交付被拒渲染为沟通行，并保留被拒成员与 Leader 的路由')
assert.deepEqual(rejectedView.filtered, { items: 2, visible: true, statusLines: 0 }, '交付被拒在沟通筛选下可见')
assert.equal(rejectedView.selected, 'x2', '交付被拒可展开二级详情')
assert.deepEqual(rejectedView.labels, ['错误', '摘要', '最终输出'], '拒收原因排在最前面，其次是摘要与最终输出')
assert.match(rejectedView.values[0], /无权直接交付/)
assert.equal(rejectedView.values[1], '我提前交付')
assert.equal(rejectedView.values[2], '提前的结果正文')
assert.deepEqual(rejectedView.opened, [['s-beta', project.id]], '交付被拒的查看会话打开被拒成员会话')
assert.deepEqual(rejectedView.errors, [])
console.log('PASS deliver_rejected: the refusal is a 沟通 row whose detail leads with the reason')
