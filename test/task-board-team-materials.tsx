import assert from 'node:assert/strict'
import { renderEventStream } from './regression/render-event-stream.mjs'

// Historical team questions no longer carry decision materials: the board and the
// conversation must still render the question read-only-compatible and answerable.
const result = await renderEventStream([], 'idle', 'task-board-team-materials', {
  setup: `
    import { App } from './src/renderer/App';
    import { projectTaskBoard } from './src/shared/taskBoard';
    import { projectTaskDecisions } from './src/shared/taskDecisions';
    const role = { id: 'role', name: '开发 Leader', agentId: 'codex' };
    const team = { id: 'team', name: '开发团队', leaderMemberId: 'leader', members: [{ id: 'leader', role }] };
    const interaction = {
      id: 'design-review', revision: 2, kind: 'leader_question', sessionId: 'leader-session',
      memberId: 'leader', runId: 1, state: 'pending', createdAt: 4,
      decision: {
        title: '新会话设计确认', purpose: 'information',
        materials: [],
        questions: [{ id: 'confirm', type: 'single', question: '是否按设计继续？', options: [{ label: '继续开发', description: '按原设计实施' }] }],
      },
    };
    const project = { id: 'tp', revision: 3, name: '新会话卡片', goal: '评审新会话设计', spaceRoots: ['/fixture'],
      team, memberSessions: { leader: interaction.sessionId }, runId: 1, status: 'waiting_user',
      assignments: [], inbox: [], interactions: [interaction], artifacts: [], messages: [], createdAt: 1, updatedAt: 4 };
    const config = { agentId: 'codex', workdir: '/fixture', projectId: 'p', requirementId: 'r' };
    const sessions = [
      { id: interaction.sessionId, title: project.name, status: 'awaiting-approval', createdAt: 4, config, teamBinding: { teamProjectId: project.id, memberId: 'leader', isLeader: true } },
      { id: 'solo', title: '普通任务', status: 'awaiting-approval', createdAt: 1, config },
    ];
    const event = (sessionId, seq, type, payload, state = 'success') => ({ sessionId, seq, ts: seq, type, payload, state });
    const logs = {
      [interaction.sessionId]: [
        event(interaction.sessionId, 1, 'user_message', { text: '评审新会话设计' }),
        event(interaction.sessionId, 2, 'agent_message', { text: '请先看开发组员的方案。' }),
        event(interaction.sessionId, 3, 'approval_request', { kind: 'question', method: 'team/askUser', teamQuestion: true,
          requestId: 'team:design-review:2', teamInteractionId: interaction.id, teamRevision: interaction.revision,
          params: { questions: [{ id: 'confirm', type: 'single', question: '是否按设计继续？', options: [{ label: '继续开发', description: '按原设计实施' }], multiSelect: false, allowOther: true }] }, delivery: 'blocking' }, 'pending'),
      ],
      solo: [event('solo', 1, 'approval_request', { kind: 'question', requestId: 'solo-question',
        params: { questions: [{ id: 'scope', question: '普通任务问题', options: [{ label: '继续' }] }] } }, 'pending')],
    };
    const decisions = id => projectTaskDecisions(sessions.find(session => session.id === id), logs[id]);
    const listeners = new Map();
    const emit = (name, value) => listeners.get(name)?.forEach(listener => listener(value));
    const resolved = [];
    const requirement = { id: 'r', name: '测试需求', status: 'active', projectId: 'p' };
    const methods = {
      startupState: async () => ({ ready: true }),
      getWorktreeArchiveReviews: async () => [],
      teamCatalog: async () => ({ teams: [team], projects: [project], errors: [] }),
      getLifecycleSnapshot: async () => [{ id: 'codex', adapter: 'codex', name: 'Codex', installed: true, lifecycle: { availability: 'available' }, capabilities: { permissionModes: [] }, models: [] }],
      getAppSettings: async () => ({ requirementsEnabled: true, spaceRequirementSidebar: true }),
      listSessions: async () => sessions, getAssistantPrivateSessions: async () => [], listQueues: async () => ({}),
      listProjects: async () => [{ id: 'p', name: '测试项目', primaryDirectory: '/fixture', additionalDirectories: [], isDefault: true }],
      listRequirements: async () => [requirement],
      listPresets: async () => [], listForkJobs: async () => [], getPrefs: async () => ({ lastByAgent: {} }), e2eEnabled: async () => false,
      getEvents: async id => logs[id], getTaskDecisions: async id => decisions(id),
      getTaskBoard: async query => projectTaskBoard(sessions, decisions, query, () => true, [], [project]),
      getTaskBoardQuestion: async () => true,
      getSessionRuntimeState: async id => ({ events: logs[id], hasLiveStreamer: false, nativeSessionOccupancy: { state: 'unknown' } }),
      resolveTaskDecision: async (id, input) => {
        resolved.push({ id, input, requestId: decisions(id).find(item => item.id === input.id)?.requestId });
        const log = logs[id].at(-1);
        log.state = 'success';
        log.payload.submittedAnswer = input.answer;
        interaction.state = 'answered';
        project.status = 'ready';
        sessions.find(session => session.id === id).status = 'idle';
        emit('onEvent', structuredClone(log));
        emit('onTeamChanged');
        emit('onTaskBoardChanged');
      },
    };
    window.uniagent = new Proxy(methods, { get: (target, key) => target[key] || (String(key).startsWith('on') ? callback => {
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(callback);
      return () => listeners.get(key).delete(callback);
    } : async () => null) });
    localStorage.clear();
    const host = document.body.appendChild(document.createElement('div'));
    createRoot(host).render(React.createElement(App));
    window.fixture = { host, resolved };
  `,
  inspect: `(async () => {
    const { host, resolved } = window.fixture;
    const query = selector => host.querySelector(selector);
    const wait = async (condition, label) => {
      for (let i = 0; i < 120; i++) {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw Error(label + ': ' + host.textContent);
    };
    const boardButton = () => [...host.querySelectorAll('.sidebar-nav-item')].find(button => button.textContent.includes('任务看板'));
    const panel = () => query('.task-focus-panel:not([hidden]) .interaction-panel:not([hidden])');
    const card = element => ({
      materials: element.querySelector('.team-decision-materials')?.textContent,
      previews: [...element.querySelectorAll('.html-preview-frame')].map(frame => frame.title),
      question: element.querySelector('.question-form')?.textContent,
    });
    await wait(boardButton, 'App ready');
    boardButton().click();
    await wait(() => panel()?.querySelector('input[type=radio]:enabled'), '看板问题可回答');
    const board = card(panel());
    if (board.materials) throw Error('团队提问不再展示已移除的决策材料');
    if (board.previews.length) throw Error('团队提问不再加载已移除的材料预览');
    if (!board.question?.includes('是否按设计继续')) throw Error('看板缺少团队提问正文');
    const other = query('.task-focus-more');
    other.open = true;
    other.querySelector('button').click();
    await wait(() => panel()?.textContent.includes('普通任务问题'), '切换到普通任务');
    const unrelated = card(panel()).materials;
    query('.task-focus-more').open = true;
    query('.task-focus-more button').click();
    await wait(() => panel()?.textContent.includes('是否按设计继续'), '切回团队提问');
    query('[title=打开当前任务]').click();
    const dock = () => query('.interaction-dock-slot .interaction-panel:not([hidden])');
    await wait(() => dock()?.textContent.includes('是否按设计继续'), '会话回答卡片已加载');
    const conversation = card(dock());
    boardButton().click();
    await wait(() => panel()?.querySelector('input[type=radio]:enabled'), '看板问题可重新回答');
    panel().querySelector('input[type=radio]').click();
    panel().querySelector('.approval-actions .btn-send').click();
    await wait(() => resolved.length === 1, '提交团队提问');
    return { board, conversation, unrelated, resolved };
  })()`,
})

assert.deepEqual(result.board, result.conversation, '全局看板和会话显示同一份历史团队提问（无材料）')
assert.equal(result.board.materials, undefined, '决策材料 UI 已移除')
assert.deepEqual(result.board.previews, [], '材料预览已移除')
assert.match(result.board.question, /是否按设计继续/)
assert.equal(result.unrelated, undefined, '普通任务不继承团队提问材料')
assert.equal(result.resolved[0].id, 'leader-session')
assert.equal(result.resolved[0].requestId, 'team:design-review:2')
assert.deepEqual(result.resolved[0].input.answer, { answers: { confirm: { answers: ['继续开发'] } } })
console.log('PASS historical team questions remain answerable in both boards without the removed decision materials')
