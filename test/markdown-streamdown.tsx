import assert from 'node:assert/strict'
import { renderEventStream } from './regression/render-event-stream.mjs'

const inlineCode = String.raw`$\rightarrow$ ** 「原文」 ** $PATH`
const codeSource = `val mode = "compact"\n// ${inlineCode}\nstartTask(mode)`
const markdown = [
  '# 阅读方案',
  '正文包含 **重点** 与 `inline`。',
  [
    String.raw`- 当场不说 $\rightarrow$ 事后才知道 $\to$ 后续再说。`,
    '- 走到**「状态二」**，再走到** 「状态三」 **。',
    `- 原价 $20，现价 $15，\`${inlineCode}\`。`,
    String.raw`- 保留转义 \$\rightarrow$ 和双美元符号 $$\rightarrow$$。`,
    '- 示例**「`」**`仍是代码。',
  ].join('\n'),
  '| 参数 | 值 |\n| --- | --- |\n| 样式 | compact |',
  '```kotlin\n' + codeSource + '\n```',
].join('\n\n')
const result = await renderEventStream([
  { sessionId: 'markdown-streamdown', seq: 1, ts: 1, type: 'user_message', payload: { text: markdown } },
  { sessionId: 'markdown-streamdown', seq: 2, ts: 2, type: 'agent_message', payload: { text: markdown, phase: 'final_answer' } },
], 'idle', 'markdown-streamdown', {
  setup: `
    window.__copies = [];
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => window.__copies.push(text) } });
  `,
  inspect: `(async () => {
    const replies = [...document.querySelectorAll('.user-msg .agent-md, .agent-msg .agent-md')];
    const code = replies[1].querySelector('[data-streamdown="code-block"]');
    const copy = code?.querySelector('[data-streamdown="code-block-copy-button"]');
    copy?.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    replies[1].querySelector('button[title="全屏查看"]')?.click();
    await new Promise(resolve => setTimeout(resolve, 20));
    const fullscreen=document.querySelector('[data-streamdown="table-fullscreen"]');
    const fullscreenPosition=fullscreen ? getComputedStyle(fullscreen).position : null;
    const fullscreenOwner=!!fullscreen?.closest('.agent-md');
    document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    return {
      count: replies.length,
      renderers: replies.map(root => ({
        heading: root.querySelector('[data-streamdown="heading-1"]')?.textContent,
        table: !!root.querySelector('[data-streamdown="table-wrapper"]'),
        code: !!root.querySelector('[data-streamdown="code-block"]'),
        inline: root.querySelector('[data-streamdown="inline-code"]')?.textContent,
        listItems: [...root.querySelectorAll('li')].map(item => item.textContent),
        bold: [...root.querySelectorAll('li strong')].map(item => item.textContent),
        inlineLiterals: [...root.querySelectorAll('li [data-streamdown="inline-code"]')].map(item => item.textContent),
      })),
      copies: window.__copies, fullscreenPosition, fullscreenOwner,
    };
  })()`,
})

assert.equal(result.count, 2)
assert.deepEqual(result.renderers, Array.from({ length: 2 }, () => ({
  heading: '阅读方案', table: true, code: true, inline: 'inline',
  listItems: [
    '当场不说 → 事后才知道 → 后续再说。',
    '走到「状态二」，再走到「状态三」。',
    '原价 $20，现价 $15，' + inlineCode + '。',
    String.raw`保留转义 $\rightarrow$ 和双美元符号 $$\rightarrow$$。`,
    '示例**「」**仍是代码。',
  ],
  bold: ['「状态二」', '「状态三」'],
  inlineLiterals: [inlineCode, '」**'],
})), 'user and agent Markdown share the selected Streamdown rendering')
assert.deepEqual(result.copies, [codeSource + '\n'], 'the native code toolbar copies the complete source')
assert.equal(result.fullscreenPosition, 'fixed', 'the native fullscreen table keeps its layout styles')
assert.equal(result.fullscreenOwner, true, 'overlays share the Markdown style scope')
console.log('markdown-streamdown: shared rendering and native copy passed')
