import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ProviderSwitchConfirmation } from '../src/renderer/components/ProviderSwitchConfirmation'
import type { ProviderSwitchPreflight } from '../src/shared/providerSwitch'

const preflight: ProviderSwitchPreflight = {
  required: true,
  strategy: 'new-session-summary',
  sourceAgentId: 'mcode',
  sourceModel: 'm:provider-a:model-a:u',
  targetModel: 'm:provider-b:model-b:u',
  sourceProvider: 'provider-a',
  targetProvider: 'provider-b',
  targetContextWindow: 100000,
  handoffTokenBudget: 10000
}
let cancelled = 0, confirmed = 0
const render = (busy = false, error = ''): string => renderToStaticMarkup(createElement(ProviderSwitchConfirmation, {
  preflight, busy, error, onCancel: () => cancelled++, onConfirm: () => confirmed++
}))
const markup = render()
assert.match(markup, /切换模型并继续当前会话/)
assert.match(markup, /不同 provider 的上下文格式不同/)
assert.match(markup, /切换前会整理当前上下文/)
assert.match(markup, /当前会话不会中断/)
assert.match(markup, /仍可回到当前会话查询/)
assert.match(markup, /取消不会调用模型/)
assert.match(markup, /切换并继续/)
assert.doesNotMatch(markup, /<span>源模型<\/span>|<span>目标模型<\/span>|摘要上限|切换方式|会话状态/)
assert.equal(cancelled, 0, 'rendering alone must not cancel')
assert.equal(confirmed, 0, 'rendering alone must not execute a model call')
assert.match(render(true), /disabled=""/)
assert.match(render(true), /正在切换…/)
assert.match(render(false, '目标模型不可用'), /role="alert"[^>]*>目标模型不可用/)
console.log('provider-switch-confirmation: warning copy, 10% budget, disabled state and zero-render side effects passed')
