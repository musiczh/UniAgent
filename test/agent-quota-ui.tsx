import assert from 'node:assert/strict'
import { renderEventStream } from './regression/render-event-stream.mjs'
import { INTERNAL_DISTRIBUTION } from '../src/shared/distribution'
import { sourceDraft } from '../src/shared/modelSources'

const result = await renderEventStream([], 'idle', 'quota-fixture', {
  setup: `
    import {QuotaHoverButton} from './src/renderer/components/QuotaHoverButton';
    localStorage.removeItem('uniagent.quotaPopover.tab');
    window.quotaErrors = [];
    window.addEventListener('error', event => window.quotaErrors.push(event.message));
    const agent = (id, extra = {}) => ({
      id, name: id === 'kimi' ? 'Kimi Code' : id === 'grok' ? 'Grok' : id === 'codex' ? 'Codex' : id === 'antigravity' ? 'Antigravity' : id,
      adapter:id, bin:id, icon:id, installed:true, lifecycle:{availability:'available'}, ...extra
    });
    const agents = [agent('codex'), agent('kimi'), agent('grok'), agent('antigravity'), agent('disabled'),
      agent('uninstalled',{installed:false}), agent('unavailable',{lifecycle:{availability:'unavailable'}})];
    const enabled = ['codex','kimi','grok','antigravity','uninstalled','unavailable'];
    const quota = (usedPercent, label = '5 小时额度') => ({status:'ready',kind:'windows',capturedAt:1000,windows:[{label,usedPercent}]});
    window.quotaCalls = [];
    window.sourceCalls = [];
    window.uniagent = {
      onCodexRateLimits: () => () => {}, onClaudeRateLimits: () => () => {},
      getAgentQuota: async (id, force) => {
        window.quotaCalls.push({id,force});
        if (id === 'antigravity') {
          return {
            agentId: 'antigravity',
            status: 'ready',
            kind: 'windows',
            capturedAt: 1500,
            windows: [
              { label: 'Gemini Models · 周限额', usedPercent: 27, resetsAt: Date.now() + 7 * 86400_000 },
              { label: 'Gemini Models · 5 小时', usedPercent: 6, resetsAt: Date.now() + 4 * 3600_000 }
            ]
          };
        }
        const used = force ? {codex:22,kimi:85,grok:12} : {codex:100,kimi:30,grok:0};
        return {agentId:id,...quota(used[id])};
      },
      getCodexSources: async () => {
        window.sourceCalls.push('get');
        return {enabled:true,sources:[{id:'kimi',preset:'kimi-code',enabled:true,hasKey:true,quota:quota(90,'接入商额度')}]};
      },
      onCodexSourcesChanged: () => {window.sourceCalls.push('subscribe'); return () => {};},
      refreshCodexSourceQuotas: async () => {window.sourceCalls.push('refresh');return {enabled:true,sources:[]};}
    };
    function QuotaHarness() {
      const [enabledAgentIds,setEnabled] = React.useState(enabled);
      window.setQuotaEnabled = setEnabled;
      return React.createElement(QuotaHoverButton,{agents,enabledAgentIds});
    }
    createRoot(document.body.appendChild(document.createElement('div'))).render(React.createElement(QuotaHarness));
  `,
  inspect: `(async () => {
    const settle = () => new Promise(resolve => setTimeout(resolve,40));
    const waitFor = async predicate => {
      for (let attempt = 0; attempt < 40; attempt++) {
        if (predicate()) return;
        await settle();
      }
      throw new Error(JSON.stringify({errors:window.quotaErrors,calls:window.quotaCalls,html:document.body.innerHTML.slice(-2500)}));
    };
    const names = () => [...document.querySelectorAll('.qp-card .qp-name')].map(node => node.textContent);
    const icons = () => [...document.querySelectorAll('.qp-card .qp-ic')].map(node => ({
      hasVisual: !!node.querySelector('svg, img'),
      text: node.textContent.trim()
    }));
    const windows = () => [...document.querySelectorAll('.qp-win')].map(node => ({
      label: node.querySelector('.qp-lbl').textContent,
      remaining: node.querySelector('.qp-pct').textContent,
      aria: node.querySelector('.qp-pct').getAttribute('aria-label'),
      width: node.querySelector('.qp-bar > i').style.width,
      tone: node.classList.contains('danger') ? 'danger' : node.classList.contains('warn') ? 'warn' : 'normal'
    }));
    await waitFor(() => document.querySelector('.quota-entry'));
    document.querySelector('.quota-entry').click();
    await waitFor(() => document.querySelector('.quota-pop') && window.quotaCalls.length >= 4 && names().length >= 4 && !document.querySelector('.qp-refresh').disabled);
    const antigravityCard = [...document.querySelectorAll('.qp-card')].find(card => card.querySelector('.qp-name')?.textContent === 'Antigravity');
    const antigravityGroup = antigravityCard ? {
      groupTitles: [...antigravityCard.querySelectorAll('.qp-group')].map(el => el.textContent),
      labels: [...antigravityCard.querySelectorAll('.qp-lbl')].map(el => el.textContent),
      resetTexts: [...antigravityCard.querySelectorAll('.qp-reset')].map(el => el.textContent)
    } : null;
    const initial = {
      names: names(),
      icons: icons(),
      antigravityGroup,
      text: document.querySelector('.quota-pop').textContent,
      windows: windows(),
      calls: [...window.quotaCalls],
      sourceCalls: [...window.sourceCalls]
    };
    document.querySelector('.qp-refresh').click();
    await waitFor(() => window.quotaCalls.filter(call=>call.force).length >= 4 && windows()[0]?.remaining === '78%');
    const refresh = {calls:window.quotaCalls.filter(call=>call.force),sourceCalls:[...window.sourceCalls],windows:windows()};
    window.setQuotaEnabled(['codex','grok']); await settle();
    const disabled = names();
    return {initial,refresh,disabled};
  })()`
})

assert.deepEqual(result.initial.names, ['Codex', 'Kimi Code', 'Grok', 'Antigravity'], 'only enabled and available Agents appear')
assert.deepEqual(result.initial.calls.map((call: { id: string }) => call.id), ['codex', 'kimi', 'grok', 'antigravity'])
assert.equal(result.initial.icons.every((ic: { hasVisual: boolean; text: string }) => ic.hasVisual && ic.text === ''), true, 'every Agent card renders an AgentIcon without letter fallback')
assert.deepEqual(result.initial.antigravityGroup?.groupTitles, ['Gemini Models'], 'Antigravity windows with shared prefix group cleanly')
assert.deepEqual(result.initial.antigravityGroup?.labels, ['5 小时', '每周'], '5 小时 window sorts before 周限额')
assert.equal(result.initial.antigravityGroup?.resetTexts.every((t: string) => /后重置/.test(t)), true)
assert.deepEqual(result.initial.windows, [
  { label:'5 小时', remaining:'0%', aria:'剩余 0%', width:'0%', tone:'danger' },
  { label:'5 小时', remaining:'70%', aria:'剩余 70%', width:'70%', tone:'normal' },
  { label:'5 小时', remaining:'100%', aria:'剩余 100%', width:'100%', tone:'normal' },
  { label:'5 小时', remaining:'94%', aria:'剩余 94%', width:'94%', tone:'normal' },
  { label:'每周', remaining:'73%', aria:'剩余 73%', width:'73%', tone:'normal' }
], 'bars show remaining allowance, including empty and full accounts')
assert.doesNotMatch(result.initial.text, /接入商/)
assert.deepEqual(result.initial.sourceCalls, [], 'the popover must not query or subscribe to legacy Codex source quotas')
assert.deepEqual(result.refresh.calls.map((call: { id: string }) => call.id), ['codex', 'kimi', 'grok', 'antigravity'])
assert.deepEqual(result.refresh.sourceCalls, [], 'refresh only queries Agent accounts')
assert.deepEqual(result.refresh.windows.slice(0, 3), [
  { label:'5 小时', remaining:'78%', aria:'剩余 78%', width:'78%', tone:'normal' },
  { label:'5 小时', remaining:'15%', aria:'剩余 15%', width:'15%', tone:'warn' },
  { label:'5 小时', remaining:'88%', aria:'剩余 88%', width:'88%', tone:'normal' }
], 'refresh updates bar widths to remaining allowance and preserves low-quota warnings')
assert.deepEqual(result.disabled, ['Codex', 'Grok'], 'disabling an Agent removes its cached card')

const realtime = await renderEventStream([], 'idle', 'quota-realtime-fixture', {
  setup: `
    import {QuotaHoverButton} from './src/renderer/components/QuotaHoverButton';
    localStorage.removeItem('uniagent.quotaPopover.tab');
    const agent = (id, adapter = id) => ({
      id, name: id === 'kimi' ? 'Kimi Code' : id === 'grok' ? 'Grok' : id === 'codex' ? 'Codex' : id,
      adapter, bin: id, icon: id, installed: true, lifecycle: { availability: 'available' }
    });
    const agents = [agent('codex'), agent('kimi'), agent('grok'), agent('nika')];
    const enabled = ['codex', 'kimi', 'grok', 'nika'];
    const quota = (usedPercent, capturedAt = 1000) => ({ status: 'ready', kind: 'windows', capturedAt, windows: [{ label: '5 小时限额', usedPercent }] });
    let pushQuotaChange = null;
    let resolveSlowKimi = null;
    window.quotaGets = [];
    window.uniagent = {
      onCodexRateLimits: () => () => {},
      onClaudeRateLimits: () => () => {},
      getCachedAgentQuotas: async () => [
        { agentId: 'codex', ...quota(80, 1000) },
        { agentId: 'kimi', ...quota(40, 1000) }
      ],
      onAgentQuotaChanged: (cb) => { pushQuotaChange = cb; return () => {}; },
      getAgentQuota: (id, force) => {
        window.quotaGets.push({ id, force });
        if (id === 'kimi') return new Promise(resolve => { resolveSlowKimi = resolve; });
        if (id === 'grok') return Promise.resolve({ agentId: 'grok', ...quota(10, 1100) });
        return Promise.resolve({ agentId: id, ...quota(80, 1100) });
      }
    };
    window.pushQuotaChange = (update) => pushQuotaChange?.(update);
    window.resolveSlowKimi = (usedPercent, capturedAt) => resolveSlowKimi?.({ agentId: 'kimi', ...quota(usedPercent, capturedAt) });
    createRoot(document.body.appendChild(document.createElement('div'))).render(React.createElement(QuotaHoverButton, { agents, enabledAgentIds: enabled }));
  `,
  inspect: `(async () => {
    const settle = () => new Promise(resolve => setTimeout(resolve, 35));
    const waitFor = async predicate => {
      for (let attempt = 0; attempt < 40; attempt++) {
        if (predicate()) return;
        await settle();
      }
      throw new Error('timeout: ' + document.body.innerHTML.slice(-2000));
    };
    const cards = () => [...document.querySelectorAll('.qp-card')].map(node => ({
      name: node.querySelector('.qp-name').textContent,
      remaining: node.querySelector('.qp-pct')?.textContent
    }));
    await waitFor(() => document.querySelector('.quota-entry'));
    await settle();
    // Open while slow kimi getAgentQuota is still pending: cached Codex & Kimi appear immediately.
    document.querySelector('.quota-entry').click();
    await waitFor(() => document.querySelector('.quota-pop') && cards().length >= 2);
    const instantOpen = cards();
    await waitFor(() => cards().some(item => item.name === 'Grok'));
    // Close mid-flight while kimi query is still unresolved, then resolve kimi and reopen.
    document.querySelector('.quota-entry').click();
    await waitFor(() => !document.querySelector('.quota-pop'));
    window.resolveSlowKimi(55, 2000);
    await settle();
    document.querySelector('.quota-entry').click();
    await waitFor(() => document.querySelector('.quota-pop'));
    const afterCloseInFlight = cards();
    // Receive real-time push for non-Codex/Claude agent and removal push (quota: null).
    window.pushQuotaChange({ agentId: 'kimi', quota: { agentId: 'kimi', status: 'ready', kind: 'windows', capturedAt: 3000, windows: [{ label: '5 小时限额', usedPercent: 72 }] } });
    window.pushQuotaChange({ agentId: 'grok', quota: null });
    await settle();
    const afterPush = cards();
    return { instantOpen, afterCloseInFlight, afterPush, quotaGets: window.quotaGets };
  })()`
})

assert.deepEqual(realtime.instantOpen.slice(0, 2), [
  { name: 'Codex', remaining: '20%' },
  { name: 'Kimi Code', remaining: '60%' }
], 'cached quotas appear immediately upon opening before async queries settle')
assert.equal(realtime.quotaGets.some((call: { id: string }) => call.id === 'nika'), false, 'non-quota adapters are never queried')
assert.deepEqual(realtime.afterCloseInFlight, [
  { name: 'Codex', remaining: '20%' },
  { name: 'Kimi Code', remaining: '45%' },
  { name: 'Grok', remaining: '90%' }
], 'closing the popover mid-flight preserves resolved query updates')
assert.deepEqual(realtime.afterPush, [
  { name: 'Codex', remaining: '20%' },
  { name: 'Kimi Code', remaining: '28%' }
], 'onAgentQuotaChanged updates non-Codex/Claude quotas and removes null entries')

const modelSourcesTab = await renderEventStream([], 'idle', 'quota-model-sources-fixture', {
  setup: `
    import {QuotaHoverButton} from './src/renderer/components/QuotaHoverButton';
    import {INTERNAL_DISTRIBUTION} from './src/shared/distribution';
    import {sourceDraft} from './src/shared/modelSources';
    localStorage.removeItem('uniagent.quotaPopover.tab');
    const makeSource = (preset, id, extra = {}) => ({ ...sourceDraft(preset), id, revision: 1, hasCredential: true, ...extra });
    const agents = [
      { id: 'antigravity', name: 'Antigravity', adapter: 'antigravity', bin: 'antigravity', icon: 'antigravity', installed: true, lifecycle: { availability: 'available' } },
      { id: 'codex', name: 'Codex', adapter: 'codex', bin: 'codex', icon: 'codex', installed: true, lifecycle: { availability: 'available' } },
      { id: 'kimi', name: 'Kimi Code', adapter: 'kimi', bin: 'kimi', icon: 'kimi', installed: true, lifecycle: { availability: 'available' } },
      { id: 'qoder', name: 'Qoder CN', adapter: 'qoder', bin: 'qoder', icon: 'qoder', installed: true, lifecycle: { availability: 'available' } }
    ];
    let snapshot = {
      revision: 'rev-1',
      sources: [
        makeSource('glm', 'glm-1', { name: 'GLM Coding Plan' }),
        makeSource('deepseek', 'ds-1', { name: 'DeepSeek' }),
        { ...sourceDraft('mimo', 'token-plan'), id: 'mimo-1', name: '小米 MiMo', revision: 1, hasCredential: true },
        makeSource('custom', 'newapi-1', {
          name: '公司中转站',
          quotaQuery: { template: 'new-api', userId: '42', unit: 'USD', quotaPerUnit: 500000 },
          endpoints: [{ id: 'openai-chat', protocol: 'openai-chat', baseUrl: 'https://relay.example.com/v1', auth: 'bearer' }]
        }),
        makeSource('custom', 'sub2-1', {
          name: '无限中转',
          quotaQuery: { template: 'sub2api' },
          endpoints: [{ id: 'openai-chat', protocol: 'openai-chat', baseUrl: 'https://sub2.example.com/v1', auth: 'bearer' }]
        }),
        makeSource('custom', 'multi-1', {
          name: '双凭据通道',
          quotaQuery: { template: 'sub2api' },
          endpoints: [{ id: 'ep1', protocol: 'openai-chat', baseUrl: 'https://multi.example.com/v1', auth: 'bearer' }]
        }),
        makeSource('ark-coding-plan', 'ark-1', { name: '火山方舟 Coding Plan' }),
        makeSource('custom', 'err-1', {
          name: '硅基流动',
          endpoints: [{ id: 'openai-chat', protocol: 'openai-chat', baseUrl: 'https://api.siliconflow.cn/v1', auth: 'bearer' }]
        }),
        makeSource('custom', 'console-1', {
          name: '仅控制台通道',
          consoleUrl: 'https://console.example.com/quota',
          quotaQuery: { template: 'console' },
          endpoints: [{ id: 'openai-chat', protocol: 'openai-chat', baseUrl: 'https://console-only.example.com/v1', auth: 'bearer' }]
        }),
        ...(INTERNAL_DISTRIBUTION ? [makeSource('trae', 'trae-1', { name: 'Trae 企业模型' })] : []),
        makeSource('deepseek', 'ds-disabled', { name: '停用 DeepSeek', enabled: false })
      ],
      bindings: [],
      statuses: [],
      gateway: 'running',
      quotas: {
        'glm-1': {
          status: 'error',
          kind: 'windows',
          stale: true,
          planType: 'GLM Coding Pro',
          capturedAt: 1700000000000,
          checkedAt: 1700000060000,
          windows: [
            { label: '5 小时额度', usedPercent: 12, resetsAt: Date.now() + 3600_000 },
            { label: '每周额度', usedPercent: 97, resetsAt: Date.now() + 2 * 86400_000 }
          ]
        },
        'ds-1': {
          status: 'error',
          checkedAt: 1700000060000,
          accounts: [
            { id: 'a1', label: '凭据 1 · Anthropic', endpointIds: ['anthropic-messages'], quota: { status: 'error', checkedAt: 1700000060000, message: '查询失败' } },
            { id: 'a2', label: '凭据 2 · OpenAI Chat', endpointIds: ['openai-chat'], quota: { status: 'ready', kind: 'balance', capturedAt: 1700000060000, balances: [{ currency: 'CNY', total: '98.65', toppedUp: '98.65', granted: '0.00' }] } }
          ]
        },
        'mimo-1': {
          status: 'ready',
          kind: 'credits',
          capturedAt: 1700000060000,
          credits: { remaining: 30, total: 100, unit: '积分', resetsAt: Date.now() + 5 * 86400_000 }
        },
        'newapi-1': {
          status: 'ready',
          capturedAt: 1700000060000,
          amount: { remaining: 40, used: 10, total: 50, unit: 'USD' }
        },
        'sub2-1': {
          status: 'ready',
          capturedAt: 1700000060000,
          amount: { unlimited: true, unit: 'USD' }
        },
        'multi-1': {
          status: 'ready',
          capturedAt: 1700000060000,
          accounts: [
            { id: 'c1', label: '凭据 1 · OpenAI Chat', endpointIds: ['ep1'], quota: { status: 'ready', amount: { remaining: 12, total: 20, unit: 'USD' } } },
            { id: 'c2', label: '凭据 2 · Responses', endpointIds: ['ep2'], quota: { status: 'error', message: '查询失败' } }
          ]
        },
        'ark-1': {
          status: 'unsupported',
          needsCredentials: true,
          checkedAt: 1700000060000,
          message: '需要火山引擎 AK / SK'
        },
        'err-1': {
          status: 'error',
          checkedAt: 1700000060000,
          message: '密钥无额度查询权限'
        },
        'console-1': {
          status: 'unsupported',
          checkedAt: 1700000060000,
          message: '请在对应控制台查看额度'
        }
      }
    };
    let onChanged = null;
    window.agentCalls = [];
    window.modelSourceGetCount = 0;
    window.modelRefreshCalls = [];
    window.openedUrls = [];
    window.navigatedTargets = [];
    window.uniagent = {
      onCodexRateLimits: () => () => {},
      onClaudeRateLimits: () => () => {},
      getAgentQuota: async (id, force) => {
        window.agentCalls.push({ id, force });
        if (id === 'antigravity') {
          return {
            agentId: id, status: 'ready', kind: 'windows', capturedAt: 1000,
            windows: [
              { label: 'Gemini Models · 5 小时', usedPercent: 10, resetsAt: Date.now() + 3600_000 },
              { label: 'Gemini Models · 周限额', usedPercent: 20, resetsAt: Date.now() + 7 * 86400_000 },
              { label: 'Claude · 5 小时', usedPercent: 15, resetsAt: Date.now() + 3600_000 },
              { label: 'Claude · 周限额', usedPercent: 25, resetsAt: Date.now() + 7 * 86400_000 }
            ]
          };
        }
        return {
          agentId: id, status: 'ready', kind: 'windows', capturedAt: 1000,
          windows: [
            { label: '5 小时限额', usedPercent: 85, resetsAt: Date.now() + 3600_000 },
            { label: '周限额', usedPercent: 40, resetsAt: Date.now() + 3 * 86400_000 }
          ]
        };
      },
      getModelSources: async () => {
        window.modelSourceGetCount++;
        return window.snapshot;
      },
      onModelSourcesChanged: (cb) => { onChanged = cb; return () => {}; },
      refreshModelSourceQuotas: async (sourceId, force) => {
        window.modelRefreshCalls.push({ sourceId, force });
        return window.snapshot;
      },
      openExternal: async (url) => { window.openedUrls.push(url); }
    };
    window.snapshot = snapshot;
    window.pushSnapshot = (next) => { window.snapshot = next; onChanged?.(next); };
    function Harness() {
      return React.createElement(QuotaHoverButton, {
        agents,
        enabledAgentIds: ['antigravity', 'codex', 'kimi', 'qoder'],
        onOpenModelSources: (target) => { window.navigatedTargets.push(target ?? null); }
      });
    }
    const mount = document.body.appendChild(document.createElement('div'));
    mount.style.cssText = 'position:fixed;bottom:16px;left:16px;';
    window.mountRoot = createRoot(mount);
    window.mountRoot.render(React.createElement(Harness));
    window.Harness = Harness;
  `,
  inspect: `(async () => {
    const settle = () => new Promise(resolve => setTimeout(resolve, 40));
    const waitFor = async predicate => {
      for (let attempt = 0; attempt < 40; attempt++) {
        if (predicate()) return;
        await settle();
      }
      throw new Error('timeout: ' + document.body.innerHTML.slice(-2500));
    };
    await waitFor(() => document.querySelector('.quota-entry'));
    await settle();
    const callsBeforeOpen = window.modelSourceGetCount;

    document.querySelector('.quota-entry').click();
    await waitFor(() => document.querySelector('.quota-pop') && document.querySelectorAll('.qp-tab').length === 2 && document.querySelectorAll('.qp-card').length === 4);
    await settle();

    const tabsBeforeSwitch = [...document.querySelectorAll('.qp-tab')].map(el => ({
      text: el.textContent,
      selected: el.getAttribute('aria-selected'),
      countNodes: el.querySelectorAll('.qp-tab-count').length,
      dotNodes: el.querySelectorAll('.qp-dot').length
    }));
    const agentRect = document.querySelector('.quota-pop').getBoundingClientRect();

    document.querySelectorAll('.qp-tab')[1].click();
    await waitFor(() => document.querySelectorAll('.qp-card').length === 6 && window.modelRefreshCalls.length >= 1);
    await settle();
    const sourcesRect = document.querySelector('.quota-pop').getBoundingClientRect();

    const savedTabAfterSwitch = localStorage.getItem('uniagent.quotaPopover.tab');
    const agentCallsBeforeRefresh = window.agentCalls.length;
    document.querySelector('.qp-refresh').click();
    await waitFor(() => window.modelRefreshCalls.some(c => c.force === true && c.sourceId === undefined));
    await settle();
    const agentCallsAfterRefresh = window.agentCalls.length;

    const cards = [...document.querySelectorAll('.qp-card')].map(card => ({
      name: card.querySelector('.qp-name')?.textContent,
      chip: card.querySelector('.qp-chip')?.textContent || null,
      badge: card.querySelector('.qp-badge')?.textContent || null,
      amt: card.querySelector('.qp-amt')?.textContent || null,
      hasIcon: !!card.querySelector('.qp-ic svg, .qp-ic img'),
      groups: [...card.querySelectorAll('.qp-group')].map(el => el.textContent),
      text: card.textContent
    }));
    const hiddenArtifactsCount = document.querySelectorAll('.qp-err, .qp-err-inline, .qp-li, .qp-sec').length;

    // Click 管理模型配置 (closes popover)
    document.querySelector('.qp-more').click();
    await waitFor(() => !document.querySelector('.quota-pop'));

    // Reopen and verify tab persistence remembered 'sources'
    document.querySelector('.quota-entry').click();
    await waitFor(() => document.querySelector('.quota-pop') && document.querySelectorAll('.qp-tab')[1].getAttribute('aria-selected') === 'true');
    const persistedOnReopen = document.querySelectorAll('.qp-tab')[1].getAttribute('aria-selected');

    // Switch to Agent (tall), then push a 1-card sources snapshot & switch back: height must stay locked
    document.querySelectorAll('.qp-tab')[0].click();
    await waitFor(() => document.querySelectorAll('.qp-card').length === 4);
    await settle();
    const tallAgentHeight = document.querySelector('.quota-pop').getBoundingClientRect().height;
    const fullSnapshot = window.snapshot;
    const onlyDeepSeek = { ...fullSnapshot, sources: fullSnapshot.sources.filter(s => s.id === 'ds-1') };
    window.pushSnapshot(onlyDeepSeek);
    document.querySelectorAll('.qp-tab')[1].click();
    await waitFor(() => document.querySelectorAll('.qp-card').length === 1);
    await settle();
    const lockedAfterShrinkHeight = document.querySelector('.quota-pop').getBoundingClientRect().height;

    // Close and reopen with the single-card snapshot: locked height resets so it fits compactly
    document.querySelector('.quota-entry').click();
    await waitFor(() => !document.querySelector('.quota-pop'));
    document.querySelector('.quota-entry').click();
    await waitFor(() => document.querySelector('.quota-pop') && document.querySelectorAll('.qp-card').length === 1);
    await settle();
    const reopenedSingleCardHeight = document.querySelector('.quota-pop').getBoundingClientRect().height;

    // Push snapshot where enabled sources exist, but none have quota data -> hidden with empty hint
    window.pushSnapshot({
      ...fullSnapshot,
      sources: fullSnapshot.sources.filter(s => s.id === 'ark-1' || s.id === 'err-1')
    });
    await waitFor(() => document.querySelector('.qp-empty-btn'));
    const unavailableEmptyText = document.querySelector('.qp-empty').textContent;

    // Push live empty snapshot via onModelSourcesChanged
    window.pushSnapshot({ revision: 'rev-2', sources: [], bindings: [], statuses: [], gateway: 'stopped', quotas: {} });
    await waitFor(() => document.querySelector('.qp-empty')?.textContent.includes('暂无已启用的模型配置'));
    const emptyText = document.querySelector('.qp-empty').textContent;
    document.querySelector('.qp-empty-btn').click();
    await waitFor(() => !document.querySelector('.quota-pop'));
    localStorage.removeItem('uniagent.quotaPopover.tab');

    return {
      callsBeforeOpen,
      tabsBeforeSwitch,
      agentRect: { height: agentRect.height, top: agentRect.top },
      sourcesRect: { height: sourcesRect.height, top: sourcesRect.top },
      tallAgentHeight,
      lockedAfterShrinkHeight,
      reopenedSingleCardHeight,
      savedTabAfterSwitch,
      agentCallsBeforeRefresh,
      agentCallsAfterRefresh,
      modelRefreshCalls: window.modelRefreshCalls,
      cards,
      hiddenArtifactsCount,
      navigatedTargets: window.navigatedTargets,
      persistedOnReopen,
      unavailableEmptyText,
      emptyText
    };
  })()`
})

assert.equal(modelSourcesTab.callsBeforeOpen, 0, 'model sources must not be queried on mount before opening popover')
assert.deepEqual(modelSourcesTab.tabsBeforeSwitch, [
  { text: 'Agent', selected: 'true', countNodes: 0, dotNodes: 0 },
  { text: '模型配置', selected: 'false', countNodes: 0, dotNodes: 0 }
], 'tabs render clean labels without count badges or dots')
assert.equal(modelSourcesTab.sourcesRect.height >= modelSourcesTab.agentRect.height, true, 'switching tabs never shrinks popover height')
assert.equal(modelSourcesTab.sourcesRect.top <= modelSourcesTab.agentRect.top, true, 'switching tabs never drops popover upper edge')
assert.equal(modelSourcesTab.lockedAfterShrinkHeight >= modelSourcesTab.tallAgentHeight, true, 'popover keeps locked height even when new tab has fewer cards')
assert.equal(modelSourcesTab.reopenedSingleCardHeight < modelSourcesTab.tallAgentHeight, true, 'closing and reopening resets locked height to fit current content')
assert.equal(modelSourcesTab.savedTabAfterSwitch, 'sources')
assert.equal(modelSourcesTab.agentCallsAfterRefresh, modelSourcesTab.agentCallsBeforeRefresh, 'refreshing 模型配置 tab does not query Agents')
assert.equal(modelSourcesTab.modelRefreshCalls.some((c: { sourceId?: string; force: boolean }) => c.sourceId === undefined && c.force === false), true)
assert.equal(modelSourcesTab.modelRefreshCalls.some((c: { sourceId?: string; force: boolean }) => c.sourceId === undefined && c.force === true), true)

const cardByName = (name: string) => modelSourcesTab.cards.find((c: { name: string }) => c.name === name)
assert.equal(modelSourcesTab.cards.length, 6, 'only enabled sources with available quota data are shown')
assert.equal(modelSourcesTab.hiddenArtifactsCount, 0, 'no error, credentials, or unsupported lists appear')
if (INTERNAL_DISTRIBUTION) {
  assert.equal(cardByName('Trae 企业模型'), undefined)
} else {
  assert.throws(() => sourceDraft('trae'), /数据源预设不可用/)
}
assert.equal(cardByName('停用 DeepSeek'), undefined)
assert.equal(cardByName('火山方舟 Coding Plan'), undefined)
assert.equal(cardByName('硅基流动'), undefined)
assert.equal(cardByName('仅控制台通道'), undefined)
assert.equal(modelSourcesTab.cards.every((c: { hasIcon: boolean }) => c.hasIcon), true, 'all model source cards render real icons')
assert.equal(cardByName('GLM Coding Plan').badge, '上次结果')
assert.match(cardByName('GLM Coding Plan').text, /5 小时.*88%.*每周.*3%/)
assert.equal(cardByName('DeepSeek').amt, '¥98.65', 'DeepSeek multi-account deduplicates to preferred account')
assert.match(cardByName('DeepSeek').text, /充值 ¥98\.65 · 赠金 ¥0\.00/)
assert.doesNotMatch(cardByName('DeepSeek').text, /凭据 1|查询失败/)
assert.equal(cardByName('小米 MiMo').amt, '30 积分')
assert.match(cardByName('小米 MiMo').text, /共 100 积分.*剩余 30%/)
assert.equal(cardByName('公司中转站').chip, 'New API')
assert.equal(cardByName('公司中转站').amt, 'US$40.00')
assert.match(cardByName('公司中转站').text, /已用 US\$10\.00 \/ 共 US\$50\.00.*剩余 80%/)
assert.equal(cardByName('无限中转').amt, '不限额')
assert.deepEqual(cardByName('双凭据通道').groups, ['凭据 1 · OpenAI Chat'], 'failed credential row inside multi-account card is hidden')
assert.equal(modelSourcesTab.persistedOnReopen, 'true')
assert.match(modelSourcesTab.unavailableEmptyText, /暂无可展示的额度/)
assert.match(modelSourcesTab.emptyText, /暂无已启用的模型配置/)
assert.deepEqual(modelSourcesTab.navigatedTargets, [null, null])

console.log('agent-quota-ui: Agent & 模型配置 tabs, locked height, hidden unavailable sources, icons & live updates passed')
