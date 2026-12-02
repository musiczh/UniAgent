import assert from 'node:assert/strict'
import type { UAEvent } from '../src/shared/types'
import { renderEventStream } from './regression/render-event-stream.mjs'

const sessionId = 'stream-redesign'
const baseTs = Date.UTC(2026, 10, 29, 6, 30, 0)
const paragraph = '这是用于验证对话信息流精修排版、滚动边缘渐隐与回到底部交互的真实长度段落。'.repeat(12)

const multiTurnEvents: UAEvent[] = [
  { sessionId, seq: 1, ts: baseTs, type: 'user_message', payload: { text: '排查点击看板任务触发整窗黑屏', comments: [{ quote: 'ErrorBoundary', comment: '确认异常降级' }] } },
  { sessionId, seq: 2, ts: baseTs + 1_000, type: 'agent_message', state: 'success', payload: { id: 'step-1', phase: 'commentary', text: '定位看板点击链路与异常栈' } },
  { sessionId, seq: 3, ts: baseTs + 2_000, type: 'tool_call', state: 'success', payload: { id: 'tool-1', name: 'read_file', input: { path: 'src/renderer/components/TaskDetail.tsx' }, durationMs: 320 } },
  { sessionId, seq: 4, ts: baseTs + 3_000, type: 'command_exec', state: 'success', payload: { id: 'cmd-1', command: 'rg ErrorBoundary src/renderer', output: '0 matches', exitCode: 1, durationMs: 180 } },
  { sessionId, seq: 5, ts: baseTs + 18_000, type: 'agent_message', state: 'success', payload: { id: 'reply-1', phase: 'final_answer', text: `${paragraph}\n\n${paragraph}` } },
  {
    sessionId,
    seq: 6,
    ts: baseTs + 19_000,
    type: 'diff_update',
    payload: {
      diff: [
        'diff --git a/src/renderer/components/ErrorBoundary.tsx b/src/renderer/components/ErrorBoundary.tsx',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/src/renderer/components/ErrorBoundary.tsx',
        '@@ -0,0 +1,2 @@',
        '+export function ErrorBoundary() {}',
        '+export default ErrorBoundary',
        'diff --git a/src/renderer/App.tsx b/src/renderer/App.tsx',
        '--- a/src/renderer/App.tsx',
        '+++ b/src/renderer/App.tsx',
        '@@ -1 +1 @@',
        '-const oldVal = 1',
        '+const newVal = 2',
      ].join('\n'),
    },
  },
  { sessionId, seq: 7, ts: baseTs + 20_000, type: 'turn_completed', state: 'success', payload: { turnId: 'turn-1' } },
  { sessionId, seq: 8, ts: baseTs + 120_000, type: 'user_message', payload: { text: '顺便复核中断回合卡片样式' } },
  { sessionId, seq: 9, ts: baseTs + 121_000, type: 'command_exec', state: 'success', payload: { id: 'cmd-2', command: 'git status --short', durationMs: 120 } },
  { sessionId, seq: 10, ts: baseTs + 125_000, type: 'turn_completed', state: 'cancelled', payload: { turnId: 'turn-2', interruption: { kind: 'user', reason: '用户主动中止本轮验证' } } },
  { sessionId, seq: 11, ts: baseTs + 240_000, type: 'user_message', payload: { text: '继续输出最终总结' } },
  { sessionId, seq: 12, ts: baseTs + 241_000, type: 'agent_message', state: 'success', payload: { id: 'reply-3', phase: 'final_answer', text: `${paragraph}\n\n${paragraph}` } },
  { sessionId, seq: 13, ts: baseTs + 245_000, type: 'turn_completed', state: 'success', payload: { turnId: 'turn-3' } },
]

const result = await renderEventStream([], 'idle', sessionId, {
  setup: `
    import { COLOR_THEMES } from './src/shared/colorThemes';
    import { applyColorTheme } from './src/renderer/colorTheme';
    import './src/renderer/commentStyles.css';
    window.__themes = COLOR_THEMES;
    window.__applyTheme = applyColorTheme;
    window.__reviews = [];
    const style = document.head.appendChild(document.createElement('style'));
    style.textContent = '#root { display: none }';
    const host = document.body.appendChild(document.createElement('div'));
    host.id = 'redesign-host';
    host.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;background:var(--bg)';
    const initialEvents = ${JSON.stringify(multiTurnEvents)};
    function Fixture() {
      const [state, setState] = React.useState({ events: initialEvents, status: 'idle', short: false });
      window.__fixture = {
        setRunning: () => setState(prev => ({
          ...prev,
          status: 'running',
          events: [
            ...prev.events,
            { sessionId: '${sessionId}', seq: 20, ts: ${baseTs + 300_000}, type: 'user_message', payload: { text: '实时流式验证' } },
            { sessionId: '${sessionId}', seq: 21, ts: ${baseTs + 301_000}, type: 'agent_message', state: 'running', payload: { id: 'live-reply', phase: 'final_answer', text: '正在输出流式正文' } },
          ],
        })),
        appendDone: () => setState(prev => ({
          ...prev,
          status: 'idle',
          events: [
            ...prev.events,
            { sessionId: '${sessionId}', seq: 22, ts: ${baseTs + 305_000}, type: 'agent_message', state: 'success', payload: { id: 'live-reply', phase: 'final_answer', text: '正在输出流式正文，已完成追加。' + '${paragraph}' } },
            { sessionId: '${sessionId}', seq: 23, ts: ${baseTs + 306_000}, type: 'turn_completed', state: 'success', payload: { turnId: 'turn-4' } },
          ],
        })),
        setShort: () => setState({
          status: 'idle',
          short: true,
          events: [
            { sessionId: '${sessionId}', seq: 1, ts: 1000, type: 'user_message', payload: { text: '短消息一' } },
            { sessionId: '${sessionId}', seq: 2, ts: 2000, type: 'turn_completed', state: 'success', payload: {} },
            { sessionId: '${sessionId}', seq: 3, ts: 3000, type: 'user_message', payload: { text: '短消息二' } },
            { sessionId: '${sessionId}', seq: 4, ts: 4000, type: 'turn_completed', state: 'success', payload: {} },
          ],
        }),
      };
      return React.createElement('div', { style: { display: 'flex', height: 540, width: 960, flexDirection: 'column' } },
        React.createElement('div', { className: 'session-view', style: { flex: 1, minHeight: 0 } },
          React.createElement('div', { className: 'session-body' },
            React.createElement(EventStream, {
              sessionId: state.short ? 'short-session' : '${sessionId}',
              status: state.status,
              events: state.events,
              onOpenTurnReview: (arg) => window.__reviews.push(arg),
            })
          )
        ),
        React.createElement('div', { className: 'ai-comment-conversation', style: { height: 120 } },
          React.createElement(EventStream, {
            sessionId: 'comment-thread',
            status: 'idle',
            events: [
              { sessionId: 'comment-thread', seq: 1, ts: ${baseTs}, type: 'user_message', payload: { text: '侧边评论气泡保持无框' } },
            ],
          })
        )
      );
    }
    createRoot(host).render(React.createElement(Fixture));
  `,
  inspect: `(async () => {
    const tick = (ms = 60) => new Promise(resolve => setTimeout(resolve, ms));
    await tick(120);
    const body = document.querySelector('#redesign-host .session-body');
    const area = body.querySelector('.stream-area');
    const stream = body.querySelector('.event-stream');
    const jump = () => area.querySelector('.stream-jump-pill');

    // 1. Initial load sits at bottom: top fade on, bottom fade & jump pill hidden
    const atBottomInitial = {
      overflows: stream.scrollHeight > stream.clientHeight + 120,
      hasTop: area.classList.contains('has-scroll-top'),
      hasBottom: area.classList.contains('has-scroll-bottom'),
      jumpVisible: jump().classList.contains('visible'),
      jumpHiddenAttr: jump().getAttribute('aria-hidden'),
      jumpTabIndex: jump().tabIndex,
    };

    // 2. Turn rhythm dividers on main session user bubbles
    const userMsgs = [...stream.querySelectorAll('.user-msg')];
    const dividers = userMsgs.map(node => ({
      divider: node.getAttribute('data-turn-divider'),
      time: node.getAttribute('data-turn-time'),
    }));

    // 3. Processed fold whisper pill & flat timeline calls + interrupted card
    const folds = [...stream.querySelectorAll('.processed-fold')];
    const foldHeads = folds.map(fold => {
      const head = fold.querySelector('.processed-head');
      return {
        tag: head.tagName,
        expanded: head.getAttribute('aria-expanded'),
        radius: getComputedStyle(head).borderRadius,
        meta: head.querySelector('.processed-meta')?.textContent || '',
        interruptedDot: !!head.querySelector('.processed-ok-dot.is-interrupted'),
        iconCheck: !!head.querySelector('.processed-ok-dot .ui-icon-check'),
        iconWarn: !!head.querySelector('.processed-ok-dot .ui-icon-warn'),
      };
    });
    folds[0].querySelector('.processed-head').click();
    await tick(100);
    const expandedFold = folds[0].querySelector('.processed-head').getAttribute('aria-expanded');
    const stepMeta = folds[0].querySelector('.process-step-meta');
    stepMeta.click();
    await tick(100);
    const callsTray = folds[0].querySelector('.process-step-calls');
    const callsTrayBorder = callsTray ? getComputedStyle(callsTray).borderTopWidth : null;
    const interruptedCard = stream.querySelector('.turn-interrupted-body');
    const interruptedStyle = {
      border: getComputedStyle(interruptedCard).borderTopWidth,
      bg: getComputedStyle(interruptedCard).backgroundColor,
    };
    const oversizedIcons = [...stream.querySelectorAll('svg')]
      .filter(node => node.getBoundingClientRect().width > 0 && !node.closest('.user-msg,.agent-msg'))
      .filter(node => node.getBoundingClientRect().width > parseFloat(getComputedStyle(node).fontSize) + 0.5)
      .map(node => node.outerHTML.slice(0, 120));

    // 4. TurnChangeCard visual & keyboard review
    const tcc = stream.querySelector('.turn-change-card');
    const firstFile = tcc.querySelector('.tcc-file');
    firstFile.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    const changeCard = {
      border: getComputedStyle(tcc).borderTopWidth,
      hasIcon: !!tcc.querySelector('.tcc-icon'),
      dir: firstFile.querySelector('.tcc-dir')?.textContent,
      fullPath: firstFile.querySelector('.tcc-path')?.textContent,
      tabIndex: firstFile.tabIndex,
      reviews: window.__reviews.map(item => item.filePath),
    };

    // 5. Scroll up: jump pill appears with '回到底部'; switch to running -> '回到最新输出' + pulsing dot + slim stream cursor + status spinner
    stream.dispatchEvent(new WheelEvent('wheel', { deltaY: -180, bubbles: true }));
    stream.scrollTop = 0;
    stream.dispatchEvent(new Event('scroll'));
    await tick(80);
    const scrolledUpIdle = {
      hasTop: area.classList.contains('has-scroll-top'),
      hasBottom: area.classList.contains('has-scroll-bottom'),
      jumpVisible: jump().classList.contains('visible'),
      jumpLabel: jump().textContent.trim(),
      hasDot: !!jump().querySelector('.stream-jump-dot'),
      jumpTabIndex: jump().tabIndex,
    };

    window.__fixture.setRunning();
    await tick(120);
    const scrolledUpRunning = {
      jumpVisible: jump().classList.contains('visible'),
      jumpLabel: jump().textContent.trim(),
      hasDot: !!jump().querySelector('.stream-jump-dot'),
      cursorWidth: stream.querySelector('.stream-cursor') ? parseFloat(getComputedStyle(stream.querySelector('.stream-cursor')).width) : 0,
      hasStatusSpinner: !!stream.querySelector('.status-line .status-line-spin'),
    };

    // Click jump pill -> smoothly lands at bottom & resumes auto-following for new messages
    jump().click();
    await tick(450);
    const afterJumpGap = stream.scrollHeight - stream.scrollTop - stream.clientHeight;
    const jumpHiddenAfterClick = !jump().classList.contains('visible');
    window.__fixture.appendDone();
    await tick(120);
    const followedAfterJumpGap = stream.scrollHeight - stream.scrollTop - stream.clientHeight;

    // 6. All 9 themes: user bubble tinted surface & comment legibility + AI comment thread isolation
    const themeChecks = [];
    const commentBubble = document.querySelector('.ai-comment-conversation .user-msg .bubble');
    const commentJump = document.querySelector('.ai-comment-conversation .stream-jump-pill');
    for (const theme of window.__themes) {
      window.__applyTheme(theme.id);
      const bubble = stream.querySelector('.user-msg .bubble');
      const note = stream.querySelector('.bubble-comment-note');
      const bStyle = getComputedStyle(bubble);
      const cStyle = getComputedStyle(commentBubble);
      themeChecks.push({
        theme: theme.id,
        border: bStyle.borderTopWidth,
        bgVisible: bStyle.backgroundColor !== 'rgba(0, 0, 0, 0)',
        noteMatchesBubble: getComputedStyle(note).color === bStyle.color,
        aiCommentUntouched: cStyle.backgroundColor === 'rgba(0, 0, 0, 0)' && cStyle.borderTopWidth === '0px',
        aiCommentJumpHidden: getComputedStyle(commentJump).display === 'none',
      });
    }
    window.__applyTheme('graphite');

    // 7. Short stream: no jump pill, synthetic tiny timestamps do not emit data-turn-time
    window.__fixture.setShort();
    await tick(100);
    const shortUsers = [...stream.querySelectorAll('.user-msg')];
    const shortState = {
      hasTop: area.classList.contains('has-scroll-top'),
      hasBottom: area.classList.contains('has-scroll-bottom'),
      jumpVisible: jump().classList.contains('visible'),
      secondDivider: shortUsers[1]?.getAttribute('data-turn-divider'),
      secondTime: shortUsers[1]?.getAttribute('data-turn-time'),
    };

    return {
      atBottomInitial,
      dividers,
      foldHeads,
      expandedFold,
      callsTrayBorder,
      interruptedStyle,
      oversizedIcons,
      changeCard,
      scrolledUpIdle,
      scrolledUpRunning,
      afterJumpGap,
      jumpHiddenAfterClick,
      followedAfterJumpGap,
      themeChecks,
      shortState,
    };
  })()`,
})

assert.deepEqual(result.atBottomInitial, {
  overflows: true,
  hasTop: true,
  hasBottom: false,
  jumpVisible: false,
  jumpHiddenAttr: 'true',
  jumpTabIndex: -1,
})
assert.equal(result.dividers[0].divider, null, '首轮用户消息不渲染回合分割线')
assert.equal(result.dividers[1].divider, 'true', '后续用户回合渲染节奏分割线')
assert.match(result.dividers[1].time || '', /^\d{2}:\d{2}$/, '真实时间戳以 HH:MM 展示在分割线中央')
assert.equal(result.foldHeads[0].tag, 'BUTTON', '已处理折叠条使用语义按钮')
assert.equal(result.foldHeads[0].expanded, 'false')
assert.equal(result.foldHeads[0].radius, '999px')
assert.match(result.foldHeads[0].meta, /1 步 · 2 次调用/)
assert.equal(result.foldHeads[0].iconCheck, true)
assert.equal(result.foldHeads[0].interruptedDot, false)
assert.equal(result.foldHeads[1].interruptedDot, true, '中断回合的已处理胶囊使用警示色状态点')
assert.equal(result.foldHeads[1].iconWarn, true)
assert.equal(result.expandedFold, 'true')
assert.equal(result.callsTrayBorder, '0px', '扁平化调用清单不再套外层边框盒')
assert.equal(result.interruptedStyle.border, '1px')
assert.notEqual(result.interruptedStyle.bg, 'rgba(0, 0, 0, 0)')
assert.deepEqual(result.oversizedIcons, [], '信息流内新增图标尺寸不得超过同排文字字号')

assert.deepEqual(result.changeCard, {
  border: '1px',
  hasIcon: true,
  dir: 'src/renderer/components/',
  fullPath: 'src/renderer/components/ErrorBoundary.tsx',
  tabIndex: 0,
  reviews: ['src/renderer/components/ErrorBoundary.tsx'],
})

assert.deepEqual(result.scrolledUpIdle, {
  hasTop: false,
  hasBottom: true,
  jumpVisible: true,
  jumpLabel: '回到底部',
  hasDot: false,
  jumpTabIndex: 0,
})
assert.equal(result.scrolledUpRunning.jumpVisible, true)
assert.equal(result.scrolledUpRunning.jumpLabel, '回到最新输出')
assert.equal(result.scrolledUpRunning.hasDot, true)
assert.ok(result.scrolledUpRunning.cursorWidth > 0 && result.scrolledUpRunning.cursorWidth <= 3, '流式光标采用纤细呼吸态样式')
assert.equal(result.scrolledUpRunning.hasStatusSpinner, true)
assert.ok(result.afterJumpGap < 4, `点击回到底部胶囊后应滚动到底部，实际剩余 ${result.afterJumpGap}px`)
assert.equal(result.jumpHiddenAfterClick, true)
assert.ok(result.followedAfterJumpGap < 4, `回到底部后新输出到达应恢复自动跟随，实际剩余 ${result.followedAfterJumpGap}px`)

assert.equal(result.themeChecks.length, 9)
assert.ok(
  result.themeChecks.every(item =>
    item.border === '1px' &&
    item.bgVisible &&
    item.noteMatchesBubble &&
    item.aiCommentUntouched &&
    item.aiCommentJumpHidden
  ),
  JSON.stringify(result.themeChecks),
)

assert.deepEqual(result.shortState, {
  hasTop: false,
  hasBottom: false,
  jumpVisible: false,
  secondDivider: 'true',
  secondTime: null,
})

console.log('event-stream-redesign-ui: jump pill, edge fades, dividers, fold pill, flat timeline, change card and 9 themes passed')
