import assert from 'node:assert/strict'
import DOMPurify from 'dompurify'
import React, { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { EventStream } from '../src/renderer/components/EventStream.tsx'
import type { UAEvent } from '../src/shared/types.ts'

// DOMPurify 依赖浏览器 DOM；SSR 下直透（同 test/process-step-title-collapse.tsx）。
Object.assign(DOMPurify, {
  sanitize: (html: string) => html,
  addHook: () => {},
  removeHook: () => {},
})

;(globalThis as any).window = { getSelection: () => ({ isCollapsed: true }) }

// 真实会话里第三方模型会在含工具调用的中间消息中把旁白重复一遍，并把本步骤的
// reasoning 折进正文；工作步骤标题应只保留一次旁白，reasoning 交给「思考」卡片。
// 普通旁白（包括以 reasoning 文本结尾、缩进代码块）必须保持原样。
// harness 同 test/process-step-title-collapse.tsx（SSR 下保留 EventStream/
// ProcessStepRow 的 useState 槽位）。

const narration = '让我直接按需求「agent team优化」查会话。'
const reasoning = 'Not found. 先按需求查会话，再确认会话标题的生成方式。'

function renderStream(events: UAEvent[], sessionId: string): string {
  const states = new Map<string, any[]>()
  const dispatcher = (React as any).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher
  const wrap = (node: React.ReactNode, path = 'root'): React.ReactNode => {
    if (Array.isArray(node)) return node.map((child, i) => wrap(child, `${path}/${i}`))
    if (!React.isValidElement<any>(node)) return node
    const Original: any = node.type
    const props = { ...node.props, children: wrap(node.props.children, `${path}/children`) }
    if (typeof Original !== 'function') return React.cloneElement(node, props)
    const Component = (): React.ReactNode => {
      const previous = dispatcher.current
      const slots = states.get(path) || []
      states.set(path, slots)
      let index = 0
      if (['EventStream', 'ProcessStepRow'].includes(Original.name)) dispatcher.current = {
        ...previous,
        useState(initial: any) {
          const slot = index++
          if (!(slot in slots)) slots[slot] = typeof initial === 'function' ? initial() : initial
          return [slots[slot], (next: any) => { slots[slot] = typeof next === 'function' ? next(slots[slot]) : next }]
        },
      }
      let tree: React.ReactNode
      try { tree = Original(props) } finally { dispatcher.current = previous }
      return wrap(tree, `${path}/output`)
    }
    return React.createElement(Component, { key: node.key })
  }
  return renderToStaticMarkup(wrap(createElement(EventStream, {
    sessionId, status: 'running', events,
  })) as React.ReactElement)
}

function stepHeadHtml(html: string, label = ''): string {
  const start = html.indexOf('process-step-head')
  assert.ok(start >= 0, `${label}必须渲染工作步骤`)
  const end = html.indexOf('process-step-meta', start)
  assert.ok(end > start, `${label}步骤标题必须带 meta`)
  return html.slice(start, end)
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

function message(text: string, state: UAEvent['state'], id = 'narr-1'): UAEvent {
  return { sessionId: 'unused', seq: 1, ts: 1_001, type: 'agent_message', state, payload: { id, text } }
}

function command(sessionId: string, seq = 3): UAEvent {
  return { sessionId, seq, ts: 1_003, type: 'command_exec', state: 'running', payload: { id: `cmd-${seq}`, command: 'ls', output: '' } }
}

function reasoningEvent(sessionId: string, text: string, seq = 2): UAEvent {
  return { sessionId, seq, ts: 1_002, type: 'reasoning', state: 'success', payload: { id: `reason-${seq}`, text } }
}

// 1) 模型把旁白重复两遍并把 reasoning 折进正文：标题只保留一次旁白，
//    reasoning 不出现在标题里，但仍由「思考」卡片呈现。
{
  const sessionId = 'step-dedup-folded-reasoning'
  const events: UAEvent[] = [
    { sessionId, seq: 0, ts: 1_000, type: 'user_message', payload: { text: '排查重复展示' } },
    message(`${narration}\n\n${narration}\n\n${reasoning}\n\n${reasoning}`, 'running'),
    reasoningEvent(sessionId, reasoning),
    command(sessionId),
  ]
  const html = renderStream(events, sessionId)
  const title = stepHeadHtml(html, 'case1: ')
  assert.match(title, /process-step-markdown/, '旁白标题展开为 Markdown')
  assert.equal(count(title, narration), 1, '步骤标题只保留一次旁白')
  assert.equal(count(title, reasoning), 0, '折进正文的 reasoning 不再出现在标题里')
  assert.equal(count(html, reasoning), 2, 'reasoning 只在「思考」卡片的提示与预览中各出现一次')
  assert.match(html, /class="card reasoning/, 'reasoning 仍由思考卡片呈现')
  assert.match(html, /class="process-step active open"/, '活动步骤保持展开')
}

// 2) 正常的多段旁白不得被改写。
{
  const sessionId = 'step-dedup-normal-narration'
  const events: UAEvent[] = [
    { sessionId, seq: 0, ts: 2_000, type: 'user_message', payload: { text: '正常旁白' } },
    message('第一段旁白。\n\n第二段旁白。', 'success'),
    command(sessionId),
  ]
  const title = stepHeadHtml(renderStream(events, sessionId), 'case2: ')
  assert.match(title, /process-step-markdown/, '正常旁白标题展开为 Markdown')
  assert.match(title, /第一段旁白。/, '正常旁白首段保留')
  assert.match(title, /第二段旁白。/, '正常旁白后续段落保留')
}

// 3) 流式早期 reasoning 事件尚未到达：先去掉重复旁白；事件到达后 reasoning
//    从标题移入思考卡片。
{
  const sessionId = 'step-dedup-streaming'
  const early: UAEvent[] = [
    { sessionId, seq: 0, ts: 3_000, type: 'user_message', payload: { text: '流式重复' } },
    message(`${narration}\n\n${narration}\n\n${reasoning.slice(0, 12)}`, 'running'),
    command(sessionId),
  ]
  const earlyTitle = stepHeadHtml(renderStream(early, sessionId), 'case3-early: ')
  assert.equal(count(earlyTitle, narration), 1, '流式阶段同样只保留一次旁白')

  const settled = [...early, reasoningEvent(sessionId, reasoning)]
  const settledHtml = renderStream(settled, sessionId)
  const settledTitle = stepHeadHtml(settledHtml, 'case3-settled: ')
  assert.equal(count(settledTitle, narration), 1, 'reasoning 到达后旁白仍只保留一次')
  assert.equal(count(settledTitle, reasoning), 0, 'reasoning 到达后从标题移入思考卡片')
  assert.match(settledHtml, /class="card reasoning/, 'reasoning 由思考卡片呈现')
}

// 4) 正常旁白恰好以 reasoning 文本结尾：不得被当成折进正文的 reasoning 截断。
{
  const sessionId = 'step-dedup-suffix-narration'
  const shortReasoning = 'Not found.'
  const events: UAEvent[] = [
    { sessionId, seq: 0, ts: 4_000, type: 'user_message', payload: { text: '后缀旁白' } },
    message(`先确认返回值是否为 ${shortReasoning}`, 'success'),
    reasoningEvent(sessionId, shortReasoning),
    command(sessionId),
  ]
  const title = stepHeadHtml(renderStream(events, sessionId), 'case4: ')
  assert.match(title, /先确认返回值是否为 Not found\./, '正常旁白不得被 reasoning 后缀截断')
}

// 5) 正常 Markdown 缩进代码块：保留原始缩进，仍渲染为代码块。
{
  const sessionId = 'step-dedup-indented-code'
  const code = '    pnpm run test\n    pnpm run build'
  const events: UAEvent[] = [
    { sessionId, seq: 0, ts: 5_000, type: 'user_message', payload: { text: '代码块旁白' } },
    message(`${code}\n\n接着检查输出。`, 'success'),
    command(sessionId),
  ]
  const title = stepHeadHtml(renderStream(events, sessionId), 'case5: ')
  assert.match(title, /data-streamdown="code-block"/, '缩进代码块仍渲染为代码块')
  assert.match(title, /pnpm run test/, '代码块内容保留')
  assert.match(title, /pnpm run build/, '代码块后续行保留')
  assert.match(title, /接着检查输出。/, '代码块后的正文保留')
}

// 6) CRLF 空行分隔的重复旁白同样收敛为一次。
{
  const sessionId = 'step-dedup-crlf'
  const events: UAEvent[] = [
    { sessionId, seq: 0, ts: 6_000, type: 'user_message', payload: { text: 'CRLF 重复' } },
    message(`${narration}\r\n\r\n${narration}\r\n\r\n${reasoning}`, 'success'),
    reasoningEvent(sessionId, reasoning),
    command(sessionId),
  ]
  const title = stepHeadHtml(renderStream(events, sessionId), 'case6: ')
  assert.equal(count(title, narration), 1, 'CRLF 重复旁白也只保留一次')
  assert.equal(count(title, reasoning), 0, 'CRLF 正文里的 reasoning 也从标题移除')
}

console.log('process step title dedup: ok')
