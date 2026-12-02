import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { AgentDef, CodexRateLimits } from '@shared/types'
import type { CodexSourceBalance, CodexSourceId, CodexSourceQuota, CodexSourceQuotaWindow } from '@shared/codexSources'
import { modelSourceQuotaProvider, type ModelSourceQuota } from '@shared/modelSourceQuota'
import { MODEL_SOURCE_TEMPLATES, modelSourcePlanId, type ModelSource, type ModelSourcesSnapshot } from '@shared/modelSources'
import { accountQuota, hasQuotaData, supportsAgentQuota, type AgentQuotaSnapshot } from '@shared/agentQuota'
import { AgentIcon } from './AgentIcon'
import { ProviderIcon } from './ProviderIcon'
import { RefreshIcon, UiIcon } from './Icons'

/**
 * 侧栏底部「额度概览」速览按钮：hover/点击弹出一个固定定位的悬浮窗，
 * 分页展示当前已启用 Agent 与「模型配置」来源的实时额度与余额。
 */

const HOVER_CLOSE_GRACE_MS = 260
const TAB_STORAGE_KEY = 'uniagent.quotaPopover.tab'

type QuotaTab = 'agent' | 'sources'
type QuotaLevel = 'ok' | 'warn' | 'danger'

interface WindowGroup {
  name?: string
  items: CodexSourceQuotaWindow[]
}

function readSavedTab(): QuotaTab {
  try {
    return localStorage.getItem(TAB_STORAGE_KEY) === 'sources' ? 'sources' : 'agent'
  } catch {
    return 'agent'
  }
}

function saveTab(tab: QuotaTab): void {
  try {
    localStorage.setItem(TAB_STORAGE_KEY, tab)
  } catch {
    /* 隐私模式或无存储环境忽略持久化失败 */
  }
}

function quotaIdentity(agent: AgentDef, providerId?: string): string {
  return JSON.stringify([agent.id, agent.adapter, agent.bin, agent.adapter === 'zcode' ? providerId : undefined])
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}

function levelFor(remainPercent: number): QuotaLevel {
  if (remainPercent <= 5) return 'danger'
  if (remainPercent <= 20) return 'warn'
  return 'ok'
}

function clock(value?: number): string {
  if (!value) return ''
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(value)
}

function compactDateTime(ms: number): string {
  const date = new Date(ms)
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const min = String(date.getMinutes()).padStart(2, '0')
  return `${mm}/${dd} ${hh}:${min}`
}

function compactResetText(resetsAtMs: number, now = Date.now()): string {
  const diff = resetsAtMs - now
  if (diff <= 0) return '即将重置'
  const date = new Date(resetsAtMs)
  const today = new Date(now)
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate()
  const hh = String(date.getHours()).padStart(2, '0')
  const min = String(date.getMinutes()).padStart(2, '0')
  const abs = sameDay ? `${hh}:${min}` : compactDateTime(resetsAtMs)
  const mins = Math.round(diff / 60_000)
  if (mins < 60) return `${Math.max(1, mins)} 分钟后重置 · ${abs}`
  const hours = Math.round(mins / 60)
  if (hours < 24) return `${hours} 小时后重置 · ${abs}`
  const days = Math.round(hours / 24)
  return `${days} 天后重置 · ${abs}`
}

function compactNumber(value: number): string {
  const format = (n: number) => n.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
  if (Math.abs(value) >= 1e8) return `${format(value / 1e8)} 亿`
  if (Math.abs(value) >= 1e4) return `${format(value / 1e4)} 万`
  return format(value)
}

function moneyValue(raw: string | number, currency: string): string {
  const value = Number(raw)
  if (!Number.isFinite(value)) return `${currency} ${raw}`
  const fractionDigits = value !== 0 && Math.abs(value) < 0.01 ? 4 : 2
  try {
    return new Intl.NumberFormat('zh-CN', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: fractionDigits
    }).format(value)
  } catch {
    return `${currency} ${value.toLocaleString('zh-CN', { maximumFractionDigits: fractionDigits })}`
  }
}

function formatAmountValue(value: number, unit: string): string {
  if (unit === 'USD' || unit === 'CNY') return moneyValue(value, unit)
  return `${compactNumber(value)} ${unit}`
}

function balanceSubtext(balance: CodexSourceBalance, fallback: string): string {
  const parts: string[] = []
  if (balance.toppedUp !== undefined && Number.isFinite(Number(balance.toppedUp))) {
    parts.push(`充值 ${moneyValue(balance.toppedUp, balance.currency)}`)
  }
  if (balance.granted !== undefined && Number.isFinite(Number(balance.granted))) {
    parts.push(`赠金 ${moneyValue(balance.granted, balance.currency)}`)
  }
  if (balance.creditAvailable !== undefined && Number.isFinite(Number(balance.creditAvailable)) && Number(balance.creditAvailable) > 0) {
    parts.push(`授信 ${moneyValue(balance.creditAvailable, balance.currency)}`)
  }
  if (balance.frozen !== undefined && Number.isFinite(Number(balance.frozen)) && Number(balance.frozen) > 0) {
    parts.push(`冻结 ${moneyValue(balance.frozen, balance.currency)}`)
  }
  return parts.length ? parts.join(' · ') : fallback
}

function windowRank(label: string): number {
  if (label.includes('5 小时')) return 0
  if (label.includes('小时')) return 1
  if (label.includes('周')) return 2
  if (label.includes('月')) return 3
  return 4
}

function sortWindows(windows: CodexSourceQuotaWindow[]): CodexSourceQuotaWindow[] {
  return windows
    .map((win, index) => ({ win, index }))
    .sort((a, b) => windowRank(a.win.label) - windowRank(b.win.label) || a.index - b.index)
    .map(entry => entry.win)
}

function groupWindows(windows: CodexSourceQuotaWindow[]): WindowGroup[] {
  const valid = windows.filter(win => Number.isFinite(win.usedPercent))
  const hasPrefixed = valid.some(win => win.label.includes(' · '))
  if (!hasPrefixed) return valid.length ? [{ items: sortWindows(valid) }] : []

  const groups: WindowGroup[] = []
  const byName = new Map<string, WindowGroup>()
  for (const win of valid) {
    const splitIndex = win.label.indexOf(' · ')
    if (splitIndex > 0) {
      const groupName = win.label.slice(0, splitIndex)
      const shortLabel = win.label.slice(splitIndex + 3)
      let group = byName.get(groupName)
      if (!group) {
        group = { name: groupName, items: [] }
        byName.set(groupName, group)
        groups.push(group)
      }
      group.items.push({ ...win, label: shortLabel || win.label })
    } else {
      let group = byName.get('')
      if (!group) {
        group = { items: [] }
        byName.set('', group)
        groups.push(group)
      }
      group.items.push(win)
    }
  }
  return groups.map(group => ({ ...group, items: sortWindows(group.items) }))
}

function compactWindowLabel(label: string): string {
  const trimmed = label.trim()
  if (trimmed === '5 小时限额' || trimmed === '5 小时额度' || trimmed === '5 小时') return '5 小时'
  if (trimmed === '周限额' || trimmed === '每周额度' || trimmed === '每周') return '每周'
  if (trimmed === '每月额度' || trimmed === '每月') return '每月'
  if (trimmed === '每月编程额度') return '每月编程'
  const hourMatch = /^(\d+\s*小时)(?:限额|额度)$/.exec(trimmed)
  if (hourMatch) return hourMatch[1]
  return trimmed
}

function hasSingleQuotaData(quota: ModelSourceQuota | null | undefined): boolean {
  if (!quota) return false
  if (quota.amount && (quota.amount.unlimited || quota.amount.remaining !== undefined && Number.isFinite(quota.amount.remaining))) return true
  if (quota.kind === 'credits' && quota.credits && Number.isFinite(quota.credits.remaining) && Number.isFinite(quota.credits.total)) return true
  return hasQuotaData(quota)
}

function hasModelSourceQuotaData(quota: ModelSourceQuota | null | undefined): boolean {
  if (!quota) return false
  if (quota.accounts?.length) return quota.accounts.some(account => hasSingleQuotaData(account.quota))
  return hasSingleQuotaData(quota)
}

function preferredAccountQuota(quota?: ModelSourceQuota): ModelSourceQuota | undefined {
  const accounts = quota?.accounts
  if (!accounts?.length) return quota
  const selected = accounts.find(account => account.quota.status === 'ready' && !account.quota.stale && hasSingleQuotaData(account.quota))
    ?? accounts.find(account => hasSingleQuotaData(account.quota))
    ?? accounts[0]
  return { ...selected.quota, refreshing: quota?.refreshing ?? selected.quota.refreshing }
}

function quotaTimestamp(quota: ModelSourceQuota | null | undefined): number {
  if (!quota) return 0
  if (quota.accounts?.length) {
    return Math.max(0, quota.capturedAt ?? 0, ...quota.accounts.map(account => quotaTimestamp(account.quota)))
  }
  if (quota.capturedAt) return quota.capturedAt
  if (quota.checkedAt && (hasSingleQuotaData(quota) || quota.status === 'error')) return quota.checkedAt
  return 0
}

function safeQuotaProvider(source: ModelSource) {
  try {
    return modelSourceQuotaProvider(source)
  } catch {
    return undefined
  }
}

function resolvePlanChip(source: ModelSource, quota?: ModelSourceQuota): string | undefined {
  let raw = quota?.planType?.trim()
  if (!raw && source.preset === 'custom') {
    if (source.quotaQuery?.template === 'new-api') raw = 'New API'
    else if (source.quotaQuery?.template === 'sub2api') raw = 'Sub2API'
  }
  if (!raw) {
    const planId = modelSourcePlanId(source)
    const template = MODEL_SOURCE_TEMPLATES.find(item => item.id === source.preset)
    const label = template?.plans.find(item => item.id === planId)?.label
    if (label && label !== '自定义') raw = label
  }
  if (!raw) return undefined
  if (source.name.toLowerCase().includes(raw.toLowerCase())) return undefined
  return raw
}

function ModelSourceIcon({ source, size = 14 }: { source: ModelSource; size?: number }): JSX.Element {
  if (['deepseek', 'glm', 'mimo', 'kimi', 'ark-coding-plan'].includes(source.preset)) {
    return <ProviderIcon id={source.preset as CodexSourceId | 'ark-coding-plan'} size={size} />
  }
  if (source.preset === 'custom') {
    const detected = safeQuotaProvider(source)?.preset ?? source.quotaQuery?.template
    if (detected === 'minimax' || detected === 'minimax-cn') return <AgentIcon agentId="mcode" size={size} />
    if (detected === 'deepseek') return <ProviderIcon id="deepseek" size={size} />
    if (detected === 'glm') return <ProviderIcon id="glm" size={size} />
    if (detected === 'mimo' || detected === 'mimo-token-plan') return <ProviderIcon id="mimo" size={size} />
    if (detected === 'kimi-code' || detected === 'kimi-api' || detected === 'kimi-code-global') return <ProviderIcon id="kimi" size={size} />
    if (detected === 'ark-coding-plan' || detected === 'ark-agent-plan') return <ProviderIcon id="ark-coding-plan" size={size} />
  }
  return <UiIcon name="plug" size={size} />
}

function WindowRows({ windows, roundUp = false }: { windows: CodexSourceQuotaWindow[]; roundUp?: boolean }): JSX.Element {
  const groups = groupWindows(windows)
  return (
    <>
      {groups.map((group, groupIndex) => (
        <div className="qp-win-group" key={group.name ?? `group-${groupIndex}`}>
          {group.name && <div className="qp-group">{group.name}</div>}
          {group.items.map((win) => {
            const usedPercent = clampPercent(win.usedPercent)
            const remainPercent = clampPercent(100 - usedPercent)
            const displayPercent = roundUp ? Math.ceil(remainPercent) : Math.round(remainPercent)
            const level = levelFor(remainPercent)
            const cls = level === 'ok' ? '' : ` ${level}`
            return (
              <div className={`qp-win${cls}`} key={`${group.name ?? ''}-${win.label}`}>
                <div className="qp-row-main">
                  <span className="qp-lbl" title={win.label}>{compactWindowLabel(win.label)}</span>
                  <span className="qp-bar"><i style={{ width: `${remainPercent}%` }} /></span>
                  <span className="qp-pct" title={`剩余 ${displayPercent}%`} aria-label={`剩余 ${displayPercent}%`}>{displayPercent}%</span>
                </div>
                {win.resetsAt ? <div className="qp-reset">{compactResetText(win.resetsAt)}</div> : null}
              </div>
            )
          })}
        </div>
      ))}
    </>
  )
}

function headerSummaryValue(quota: ModelSourceQuota | null | undefined): { text: string; title?: string } | null {
  if (!quota || quota.accounts?.length) return null
  if (quota.amount) {
    if (quota.amount.unlimited) return { text: '不限额' }
    if (quota.amount.remaining !== undefined && Number.isFinite(quota.amount.remaining)) {
      return { text: formatAmountValue(quota.amount.remaining, quota.amount.unit) }
    }
  }
  if (quota.kind === 'credits' && quota.credits) {
    const { remaining, total, unit } = quota.credits
    return {
      text: `${compactNumber(remaining)} ${unit}`,
      title: `剩余 ${remaining.toLocaleString('zh-CN')} / ${total.toLocaleString('zh-CN')} ${unit}`
    }
  }
  if (quota.kind === 'balance' && quota.balances?.length === 1) {
    return { text: moneyValue(quota.balances[0].total, quota.balances[0].currency) }
  }
  return null
}

function QuotaBody({
  quota,
  roundUp = false,
  balanceFallback
}: {
  quota: ModelSourceQuota
  roundUp?: boolean
  balanceFallback: string
}): JSX.Element | null {
  if (quota.accounts?.length) {
    const validAccounts = quota.accounts.filter(account => hasSingleQuotaData(account.quota))
    return (
      <>
        {validAccounts.map(account => (
          <div className="qp-account" key={account.id}>
            <div className="qp-group">{account.label}</div>
            {account.quota.kind === 'balance' && account.quota.balances?.length === 1 && (
              <div className="qp-bal-row">
                <span className="qp-bal-sub">{balanceSubtext(account.quota.balances[0], balanceFallback)}</span>
                <span className="qp-amt qp-amt-inline">{moneyValue(account.quota.balances[0].total, account.quota.balances[0].currency)}</span>
              </div>
            )}
            {account.quota.kind === 'credits' && account.quota.credits && (
              <div className="qp-bal-row">
                <span className="qp-bal-sub">共 {compactNumber(account.quota.credits.total)} {account.quota.credits.unit}</span>
                <span className="qp-amt qp-amt-inline">{compactNumber(account.quota.credits.remaining)} {account.quota.credits.unit}</span>
              </div>
            )}
            {account.quota.amount && (
              <div className="qp-bal-row">
                <span className="qp-bal-sub">{account.quota.amount.unlimited ? '无额度上限' : account.quota.amount.total ? `共 ${formatAmountValue(account.quota.amount.total, account.quota.amount.unit)}` : '可用额度'}</span>
                <span className="qp-amt qp-amt-inline">{account.quota.amount.unlimited ? '不限额' : account.quota.amount.remaining !== undefined ? formatAmountValue(account.quota.amount.remaining, account.quota.amount.unit) : ''}</span>
              </div>
            )}
            {account.quota.kind === 'windows' && account.quota.windows?.length ? (
              <WindowRows windows={account.quota.windows} roundUp={roundUp} />
            ) : null}
          </div>
        ))}
      </>
    )
  }

  if (quota.amount) {
    const amount = quota.amount
    if (amount.unlimited) return <div className="qp-sub">无额度上限</div>
    if (amount.remaining !== undefined) {
      if (amount.total !== undefined && amount.total > 0) {
        const remainPercent = clampPercent(amount.remaining / amount.total * 100)
        const level = levelFor(remainPercent)
        const cls = level === 'ok' ? '' : ` ${level}`
        const leftMeta = [
          amount.used !== undefined ? `已用 ${formatAmountValue(amount.used, amount.unit)}` : '',
          `共 ${formatAmountValue(amount.total, amount.unit)}`
        ].filter(Boolean).join(' / ')
        return (
          <div className={`qp-full${cls}`}>
            <div className="qp-bar"><i style={{ width: `${remainPercent}%` }} /></div>
            <div className="qp-meta-row">
              <span>{leftMeta}</span>
              <span className="qp-meta-pct">剩余 {Math.round(remainPercent)}%</span>
            </div>
          </div>
        )
      }
      return <div className="qp-sub">{amount.used !== undefined ? `已用 ${formatAmountValue(amount.used, amount.unit)}` : '可用额度'}</div>
    }
  }

  if (quota.kind === 'credits' && quota.credits) {
    const { remaining, total, unit, resetsAt } = quota.credits
    const remainPercent = total > 0 ? clampPercent(remaining / total * 100) : 0
    const level = levelFor(remainPercent)
    const cls = level === 'ok' ? '' : ` ${level}`
    const leftMeta = [
      `共 ${compactNumber(total)} ${unit}`,
      resetsAt ? `${compactDateTime(resetsAt)} 到期` : ''
    ].filter(Boolean).join(' · ')
    return (
      <div className={`qp-full${cls}`}>
        <div className="qp-bar"><i style={{ width: `${remainPercent}%` }} /></div>
        <div className="qp-meta-row">
          <span>{leftMeta}</span>
          <span className="qp-meta-pct">剩余 {Math.round(remainPercent)}%</span>
        </div>
      </div>
    )
  }

  if (quota.kind === 'balance' && quota.balances?.length) {
    if (quota.balances.length === 1) {
      return <div className="qp-sub">{balanceSubtext(quota.balances[0], balanceFallback)}</div>
    }
    return (
      <div className="qp-bal-list">
        {quota.balances.map(balance => (
          <div className="qp-bal-row" key={balance.currency}>
            <span className="qp-bal-sub">{balance.currency} · {balanceSubtext(balance, balanceFallback)}</span>
            <span className="qp-amt qp-amt-inline">{moneyValue(balance.total, balance.currency)}</span>
          </div>
        ))}
      </div>
    )
  }

  if (quota.kind === 'windows' && quota.windows?.length) {
    return <WindowRows windows={quota.windows} roundUp={roundUp} />
  }

  return null
}

function StaleBadge({ capturedAt }: { capturedAt?: number }): JSX.Element {
  return (
    <span
      className="qp-badge"
      title={capturedAt ? `本次刷新失败，暂展示 ${clock(capturedAt)} 获取的结果` : '本次刷新失败，暂展示上次结果'}
    >
      上次结果
    </span>
  )
}

export function QuotaHoverButton({
  agents,
  enabledAgentIds,
  zcodeProviderId,
  onOpenModelSources
}: {
  agents: AgentDef[]
  enabledAgentIds: string[]
  zcodeProviderId?: string
  onOpenModelSources?: (target?: { sourceId: string; openQuotaQuery?: boolean }) => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<QuotaTab>(readSavedTab)
  const [quotas, setQuotas] = useState<Record<string, { identity: string; quota: AgentQuotaSnapshot | null }>>({})
  const [scanning, setScanning] = useState(false)
  const [modelSnapshot, setModelSnapshot] = useState<ModelSourcesSnapshot | null>(null)
  const [sourcesLoading, setSourcesLoading] = useState(false)
  const [sourcesRefreshing, setSourcesRefreshing] = useState(false)
  const [lockedHeight, setLockedHeight] = useState<number | null>(null)

  const scanVersion = useRef(0)
  const modelSnapshotVersion = useRef(0)
  const sourcesRefreshVersion = useRef(0)
  const mountedRef = useRef(true)
  const availableAgents = useMemo(
    () => agents.filter(agent => agent.installed !== false && agent.lifecycle?.availability === 'available' && enabledAgentIds.includes(agent.id) && supportsAgentQuota(agent.adapter)),
    [agents, enabledAgentIds]
  )
  const agentKey = JSON.stringify(availableAgents.map(agent => quotaIdentity(agent, zcodeProviderId)))
  const availableAgentsRef = useRef(availableAgents)
  availableAgentsRef.current = availableAgents
  const agentKeyRef = useRef(agentKey)
  agentKeyRef.current = agentKey
  const zcodeProviderIdRef = useRef(zcodeProviderId)
  zcodeProviderIdRef.current = zcodeProviderId
  const quotasRef = useRef(quotas)
  quotasRef.current = quotas

  const [popPos, setPopPos] = useState<{ left: number; bottom: number } | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const popRef = useRef<HTMLDivElement>(null)
  const hoverCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pointerInside = useRef(false)
  const openedByHover = useRef(false)
  const pinned = useRef(false)
  const popoverId = useId()

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    let cancelled = false
    void window.uniagent.getCachedAgentQuotas?.(zcodeProviderId).then((snapshots) => {
      if (cancelled || !mountedRef.current || !Array.isArray(snapshots)) return
      for (const snapshot of snapshots) {
        const agent = availableAgentsRef.current.find(item => item.id === snapshot.agentId)
        if (agent) storeQuota(agent, snapshot)
      }
    }).catch(() => {})
    return () => { cancelled = true }
  }, [agentKey])

  useEffect(() => {
    const remember = (adapter: AgentDef['adapter'], limits: CodexRateLimits): void => {
      const quota = accountQuota(limits)
      if (!quota) return
      for (const agent of availableAgentsRef.current.filter(agent => agent.adapter === adapter)) {
        storeQuota(agent, { ...quota, agentId: agent.id })
      }
    }
    const offCodex = window.uniagent.onCodexRateLimits(limits => remember('codex', limits))
    const offClaude = window.uniagent.onClaudeRateLimits(limits => remember('claude', limits))
    const offQuota = window.uniagent.onAgentQuotaChanged?.((update) => {
      const agent = availableAgentsRef.current.find(item => item.id === update.agentId)
      if (!agent) return
      if (agent.adapter === 'zcode') {
        const activeProvider = zcodeProviderIdRef.current
        const currentProvider = quotasRef.current[agent.id]?.quota?.providerId
        if (activeProvider !== undefined) {
          if (update.providerId !== activeProvider) return
        } else if (update.providerId !== undefined && currentProvider !== undefined && update.providerId !== currentProvider) {
          return
        }
      }
      storeQuota(agent, update.quota)
    })
    return () => { offCodex(); offClaude(); offQuota?.() }
  }, [agentKey])

  useEffect(() => {
    const offSources = window.uniagent.onModelSourcesChanged?.((snapshot) => {
      if (!mountedRef.current || !snapshot) return
      modelSnapshotVersion.current++
      setModelSnapshot(snapshot)
    })
    return () => { offSources?.() }
  }, [])

  useEffect(() => {
    if (!open) return
    void scanQuotas(false)
    if (window.uniagent.getModelSources) {
      const baseVersion = modelSnapshotVersion.current
      if (!modelSnapshot) setSourcesLoading(true)
      void window.uniagent.getModelSources().then((snapshot) => {
        if (!mountedRef.current || !snapshot) return
        if (modelSnapshotVersion.current === baseVersion) setModelSnapshot(snapshot)
      }).catch(() => {}).finally(() => {
        if (mountedRef.current) setSourcesLoading(false)
      })
    }
  }, [open, agentKey])

  useEffect(() => {
    if (open && tab === 'sources') void refreshModelSources(false)
  }, [open, tab])

  // 悬浮窗高度仅在同一轮打开期间单调保持最大值，避免切页内容变少时弹窗上沿回缩导致鼠标落出浮窗外。
  useEffect(() => {
    if (!open) {
      setLockedHeight(null)
      return
    }
    const node = popRef.current
    if (!node) return
    const lock = (height: number): void => {
      const next = Math.ceil(height)
      if (next > 0) setLockedHeight(prev => Math.max(prev ?? 0, next))
    }
    lock(node.getBoundingClientRect().height)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      lock(node.getBoundingClientRect().height)
    })
    observer.observe(node)
    return () => { observer.disconnect() }
  }, [open, Boolean(popPos)])

  // 悬浮窗用 fixed 定位以越过 .sidebar 的 overflow:hidden；打开时按按钮位置锚定，
  // 窗口尺寸变化时重算，避免侧栏拖宽后悬浮窗漂移。
  useEffect(() => {
    if (!open) return
    const measure = (): void => {
      const btn = btnRef.current
      if (!btn) return
      const rect = btn.getBoundingClientRect()
      const footer = btn.closest('.sidebar-footer')
      const left = footer ? footer.getBoundingClientRect().left + 12 : Math.max(8, rect.left - 268)
      setPopPos({ left, bottom: window.innerHeight - rect.top + 8 })
    }
    measure()
    window.addEventListener('resize', measure)
    const closeFromOutside = (event: PointerEvent): void => {
      const target = event.target as Node
      if (btnRef.current?.contains(target)) return
      if (document.getElementById(popoverId)?.contains(target)) return
      closePopover()
    }
    const closeFromEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closePopover()
    }
    document.addEventListener('pointerdown', closeFromOutside, true)
    document.addEventListener('keydown', closeFromEscape, true)
    return () => {
      window.removeEventListener('resize', measure)
      document.removeEventListener('pointerdown', closeFromOutside, true)
      document.removeEventListener('keydown', closeFromEscape, true)
    }
  }, [open, popoverId])

  useEffect(() => () => {
    if (hoverCloseTimer.current != null) clearTimeout(hoverCloseTimer.current)
  }, [])

  function cancelHoverClose(): void {
    if (hoverCloseTimer.current == null) return
    clearTimeout(hoverCloseTimer.current)
    hoverCloseTimer.current = null
  }

  function openFromPointer(): void {
    pointerInside.current = true
    cancelHoverClose()
    setOpen((current) => {
      if (!current) openedByHover.current = true
      return true
    })
  }

  function scheduleHoverClose(): void {
    pointerInside.current = false
    cancelHoverClose()
    hoverCloseTimer.current = setTimeout(() => {
      hoverCloseTimer.current = null
      if (pinned.current || pointerInside.current) return
      if (btnRef.current?.matches(':hover')) return
      openedByHover.current = false
      setOpen(false)
    }, HOVER_CLOSE_GRACE_MS)
  }

  function closePopover(): void {
    cancelHoverClose()
    pinned.current = false
    openedByHover.current = false
    setOpen(false)
  }

  function handleClick(): void {
    cancelHoverClose()
    setOpen((current) => {
      // 与 ContextMeter 一致：hover 已展开时的首次点击视为「固定」，再次点击关闭。
      if (current && openedByHover.current) {
        pinned.current = true
        openedByHover.current = false
        return true
      }
      pinned.current = !current
      openedByHover.current = false
      return !current
    })
  }

  function selectTab(next: QuotaTab): void {
    const currentHeight = Math.ceil(popRef.current?.getBoundingClientRect().height ?? 0)
    if (currentHeight > 0) setLockedHeight(prev => Math.max(prev ?? 0, currentHeight))
    setTab(next)
    saveTab(next)
  }

  function storeQuota(agent: AgentDef, quota: AgentQuotaSnapshot | null): void {
    const identity = quotaIdentity(agent, zcodeProviderIdRef.current)
    setQuotas(current => {
      const previous = current[agent.id]
      if (quota && previous?.identity === identity && (previous.quota?.capturedAt ?? 0) > (quota.capturedAt ?? 0)) {
        return quota.stale ? { ...current, [agent.id]: { identity, quota: { ...previous.quota!, stale: true } } } : current
      }
      const next = { ...current, [agent.id]: { identity, quota } }
      quotasRef.current = next
      return next
    })
  }

  async function scanQuotas(force = false): Promise<void> {
    const version = ++scanVersion.current
    const targetKey = agentKeyRef.current
    const targets = availableAgentsRef.current
    const providerId = zcodeProviderIdRef.current
    setScanning(true)
    try {
      await Promise.allSettled(targets.map(async agent => {
        const identity = quotaIdentity(agent, providerId)
        try {
          const quota = await window.uniagent.getAgentQuota(agent.id, force, agent.adapter === 'zcode' ? providerId : undefined)
          if (!mountedRef.current || agentKeyRef.current !== targetKey) return
          storeQuota(agent, quota)
        } catch {
          if (!mountedRef.current || agentKeyRef.current !== targetKey) return
          setQuotas(current => {
            const previous = current[agent.id]
            return previous?.identity === identity && previous.quota
              ? { ...current, [agent.id]: { identity, quota: { ...previous.quota, stale: true } } } : current
          })
        }
      }))
    } finally {
      if (mountedRef.current && version === scanVersion.current) setScanning(false)
    }
  }

  async function refreshModelSources(force = false): Promise<void> {
    const refresh = window.uniagent.refreshModelSourceQuotas
    if (!refresh) return
    const version = ++sourcesRefreshVersion.current
    setSourcesRefreshing(true)
    try {
      const snapshot = await refresh(undefined, force)
      if (!mountedRef.current || !snapshot) return
      modelSnapshotVersion.current++
      setModelSnapshot(snapshot)
    } catch {
      /* 保留当前快照 */
    } finally {
      if (mountedRef.current && version === sourcesRefreshVersion.current) setSourcesRefreshing(false)
    }
  }

  const shownQuotas = availableAgents.flatMap(agent => {
    const entry = quotas[agent.id]
    return entry?.identity === quotaIdentity(agent, zcodeProviderId) && hasQuotaData(entry.quota) ? [{ agent, quota: entry.quota! }] : []
  })
  const agentLatestAt = Math.max(0, ...shownQuotas.map(({ quota }) => quota.capturedAt ?? 0))

  const enabledSources = useMemo(
    () => (modelSnapshot?.sources ?? []).filter(source => source.enabled && source.preset !== 'trae'),
    [modelSnapshot]
  )
  const shownSources = enabledSources.flatMap(source => {
    const rawQuota = modelSnapshot?.quotas?.[source.id]
    const effective = source.preset === 'deepseek' ? preferredAccountQuota(rawQuota) : rawQuota
    return hasModelSourceQuotaData(effective) ? [{ source, quota: effective! }] : []
  })
  const sourcesLatestAt = Math.max(0, ...shownSources.map(({ quota }) => quotaTimestamp(quota)))

  const activeRefreshing = tab === 'agent' ? scanning : sourcesRefreshing
  const activeLatestAt = tab === 'agent' ? agentLatestAt : sourcesLatestAt
  const canRefreshActive = tab === 'agent' ? availableAgents.length > 0 : enabledSources.length > 0
  const refreshTitle = tab === 'agent'
    ? '刷新 Agent 额度（随对话自动更新，空闲时复用缓存）'
    : '刷新模型配置额度（空闲时复用缓存）'

  const openSettings = (target?: { sourceId: string; openQuotaQuery?: boolean }): void => {
    if (!onOpenModelSources) return
    closePopover()
    onOpenModelSources(target)
  }

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`quota-entry${open ? ' open' : ''}`}
        title="额度概览"
        aria-label="查看 Agent 与模型配置额度"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        onPointerEnter={openFromPointer}
        onPointerLeave={scheduleHoverClose}
        onClick={handleClick}
      >
        <UiIcon name="gauge" size={16} />
      </button>
      {open && popPos && createPortal(
        <div
          ref={popRef}
          id={popoverId}
          className="quota-pop"
          role="dialog"
          aria-label="额度概览"
          style={{ left: popPos.left, bottom: popPos.bottom, minHeight: lockedHeight ?? undefined }}
          onPointerEnter={() => { pointerInside.current = true; cancelHoverClose() }}
          onPointerLeave={scheduleHoverClose}
        >
          <div className="qp-hd">
            <div className="qp-hd-row">
              <span className="qp-hd-title">额度概览</span>
              {(activeRefreshing || activeLatestAt > 0) && (
                <span className="qp-hd-time">{activeRefreshing ? '刷新中…' : `${clock(activeLatestAt)} 更新`}</span>
              )}
              <button
                type="button"
                className="qp-refresh qp-ibtn"
                title={refreshTitle}
                aria-label="刷新当前分页额度"
                disabled={activeRefreshing || !canRefreshActive}
                onClick={() => void (tab === 'agent' ? scanQuotas(true) : refreshModelSources(true))}
              >
                <RefreshIcon size={13} className={activeRefreshing ? 'is-spinning' : undefined} />
              </button>
            </div>
            <div className="qp-tabs" role="tablist" aria-label="额度分类">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'agent'}
                className={`qp-tab${tab === 'agent' ? ' active' : ''}`}
                onClick={() => selectTab('agent')}
              >
                <span>Agent</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'sources'}
                className={`qp-tab${tab === 'sources' ? ' active' : ''}`}
                onClick={() => selectTab('sources')}
              >
                <span>模型配置</span>
              </button>
            </div>
          </div>

          <div className="qp-body" role="tabpanel" aria-label={tab === 'agent' ? 'Agent 额度' : '模型配置额度'}>
            {tab === 'agent' ? (
              shownQuotas.length > 0 ? (
                shownQuotas.map(({ agent, quota }) => {
                  const headerAmount = headerSummaryValue(quota)
                  const isStale = Boolean(quota.stale || quota.status === 'error')
                  return (
                    <div className="qp-card" key={agent.id}>
                      <div className="qp-card-hd">
                        <span className="qp-ic"><AgentIcon agentId={agent.id} adapter={agent.adapter} size={14} /></span>
                        <span className="qp-name">{agent.name}</span>
                        {quota.planType && <span className="qp-chip" title={quota.planType}>{quota.planType}</span>}
                        {isStale && <StaleBadge capturedAt={quota.capturedAt} />}
                        {headerAmount && <span className="qp-amt" title={headerAmount.title}>{headerAmount.text}</span>}
                      </div>
                      <QuotaBody quota={quota} roundUp={agent.adapter === 'grok'} balanceFallback="可用余额 · 含充值与赠金" />
                    </div>
                  )
                })
              ) : (
                <div className="qp-empty">
                  <div className="qp-empty-title">{scanning ? '正在查询 Agent 额度…' : '暂无可用额度'}</div>
                  {!scanning && (
                    <div className="qp-empty-desc">已启用的 Agent 暂未返回额度，开始对话或点击右上角刷新试试</div>
                  )}
                </div>
              )
            ) : shownSources.length > 0 ? (
              <>
                {shownSources.map(({ source, quota }) => {
                  const planChip = resolvePlanChip(source, quota)
                  const headerAmount = headerSummaryValue(quota)
                  const isStale = Boolean(quota.stale || (quota.status === 'error' && !quota.accounts?.length) || quota.accounts?.some(acc => acc.quota.stale))
                  return (
                    <div className="qp-card" key={source.id}>
                      <div className="qp-card-hd">
                        <span className="qp-ic"><ModelSourceIcon source={source} size={14} /></span>
                        <span className="qp-name">{source.name}</span>
                        {planChip && <span className="qp-chip" title={planChip}>{planChip}</span>}
                        {isStale && <StaleBadge capturedAt={quotaTimestamp(quota) || undefined} />}
                        {headerAmount && <span className="qp-amt" title={headerAmount.title}>{headerAmount.text}</span>}
                      </div>
                      <QuotaBody quota={quota} balanceFallback="可用余额" />
                    </div>
                  )
                })}
                {onOpenModelSources && (
                  <div className="qp-more-row">
                    <button type="button" className="qp-more" onClick={() => openSettings()}>
                      管理模型配置 <UiIcon name="chevron-right" size={11} />
                    </button>
                  </div>
                )}
              </>
            ) : !modelSnapshot && sourcesLoading || sourcesRefreshing ? (
              <div className="qp-empty">
                <div className="qp-empty-title">{!modelSnapshot && sourcesLoading ? '正在读取模型配置…' : '正在查询模型配置额度…'}</div>
              </div>
            ) : enabledSources.length === 0 ? (
              <div className="qp-empty">
                <div className="qp-empty-title">暂无已启用的模型配置</div>
                <div className="qp-empty-desc">添加 DeepSeek、GLM、Kimi 等模型来源后，可在此集中查看额度</div>
                {onOpenModelSources && (
                  <button type="button" className="qp-empty-btn" onClick={() => openSettings()}>
                    前往模型配置 <UiIcon name="chevron-right" size={11} />
                  </button>
                )}
              </div>
            ) : (
              <div className="qp-empty">
                <div className="qp-empty-title">暂无可展示的额度</div>
                <div className="qp-empty-desc">当前已启用的模型配置暂未返回额度数据，可前往模型配置检查</div>
                {onOpenModelSources && (
                  <button type="button" className="qp-empty-btn" onClick={() => openSettings()}>
                    前往模型配置 <UiIcon name="chevron-right" size={11} />
                  </button>
                )}
              </div>
            )}
          </div>
        </div>,
        document.body
      )}
    </>
  )
}
