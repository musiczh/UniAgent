import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  DEFAULT_PLAN_QUOTA_CONFIG, PLAN_QUOTA_CATALOG, PLAN_QUOTA_VENDORS,
  type PlanQuotaConfig, type PlanQuotaConfigPatch, type PlanQuotaCurrency, type PlanQuotaCycle, type PlanQuotaEstimate,
  type PlanQuotaGroup, type PlanQuotaModel, type PlanQuotaResult, type PlanQuotaVendor, type PlanQuotaWindowKind
} from '@shared/planQuotaTypes'
import {
  convertPlanQuotaCurrency, planQuotaMultiples, planQuotaPrice, recomputePlanQuotaMultiples
} from '@shared/planQuotaCalibration'
import { AgentIcon } from './AgentIcon'

const CACHE_KEY = 'uniagent.planQuota.result.v1'
const CURRENCY_KEY = 'uniagent.planQuota.currency'
const CONFIG_KEY = 'uniagent.planQuota.config.v1'
const WINDOWS = [['all', '全部'], ['5h', '5h'], ['weekly', '周']] as const
type WindowSelection = 'all' | PlanQuotaWindowKind
type Money = (amount: number, from?: PlanQuotaCurrency) => string
type CurveMetric = 'amount' | 'multiple' | 'token'

function stored(key: string): string | null {
  try { return localStorage.getItem(key) } catch { return null }
}
function remember(key: string, value: string): void {
  try { localStorage.setItem(key, value) } catch { /* Storage may be disabled or full. */ }
}
function validCycle(value: unknown): value is PlanQuotaCycle {
  const cycle = value as PlanQuotaCycle | undefined
  return !!cycle && typeof cycle.cycleId === 'string' && typeof cycle.poolId === 'string' &&
    Number.isFinite(cycle.startedAt) && Number.isFinite(cycle.endedAt) && Number.isFinite(cycle.resetsAt) &&
    (cycle.status === 'active' || cycle.status === 'closed') &&
    (cycle.resetReason === 'initial' || cycle.resetReason === 'natural' || cycle.resetReason === 'official') &&
    Array.isArray(cycle.models) && cycle.models.every(model => model && typeof model.model === 'string' && !!model.apiPrice)
}
export function readCachedPlanQuota(): PlanQuotaResult | null {
  try {
    const result = JSON.parse(stored(CACHE_KEY) ?? 'null') as PlanQuotaResult | null
    if (!result || !Number.isFinite(result.calculatedAt) || !Array.isArray(result.groups) ||
        !Array.isArray(result.filteredModels) || !Array.isArray(result.missingVendors) ||
        !result.groups.every(group => group && Object.hasOwn(PLAN_QUOTA_VENDORS, group.vendor) &&
          Array.isArray(group.models) && group.models.every(model => model && typeof model.model === 'string' && model.apiPrice) &&
          Array.isArray(group.observations) &&
          (group.cycles === undefined || Array.isArray(group.cycles) && group.cycles.every(validCycle)))) return null
    return result
  } catch { return null }
}

function readCachedConfig(): PlanQuotaConfig {
  try {
    const value = JSON.parse(stored(CONFIG_KEY) ?? 'null') as PlanQuotaConfig | null
    if (value && Number.isFinite(value.usdToCnyRate) && value.usdToCnyRate > 0 && value.planOverrides) return value
  } catch { /* The store will provide the current configuration. */ }
  return DEFAULT_PLAN_QUOTA_CONFIG
}

function vendorTitle(vendor: PlanQuotaVendor): string {
  const { label, agent } = PLAN_QUOTA_VENDORS[vendor]
  return `${label} · ${agent}`
}
function formatTokens(value: number): string {
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`
  return Math.round(value).toLocaleString()
}
const percent = (value: number) => `${Number(value.toFixed(1))}%`
const multiple = (value: number) => `${value.toFixed(value < 1 ? 2 : 1)}×`
const usable = (value: PlanQuotaEstimate | null): value is PlanQuotaEstimate =>
  !!value && Number.isFinite(value.fullWindowCostUsd) && value.fullWindowCostUsd > 0 &&
  Number.isFinite(value.fullWindowTokens) && value.fullWindowTokens > 0
const DAY = 86400_000
function dayLabel(value: number): string {
  const date = new Date(value)
  return `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}`
}
function rangeLabel(start: number, end: number): string {
  return `${dayLabel(start)}–${dayLabel(end)}`
}
const resetLabel = (cycle: PlanQuotaCycle): string =>
  cycle.status === 'active' ? '当前' : cycle.resetReason === 'official' ? '官方重置' : '自然到期'
const resetTagClass = (cycle: PlanQuotaCycle): string =>
  cycle.status === 'active' ? 'active' : cycle.resetReason === 'official' ? 'official' : 'natural'

function repriceResult(result: PlanQuotaResult, config: PlanQuotaConfig): PlanQuotaResult {
  const next: PlanQuotaResult = {
    ...result,
    groups: result.groups.map(group => ({
      ...group,
      models: group.models.map(row => ({ ...row })),
      ...(group.cycles ? { cycles: group.cycles.map(cycle => ({ ...cycle, models: cycle.models.map(row => ({ ...row })) })) } : {})
    }))
  }
  recomputePlanQuotaMultiples(next, config)
  return next
}

function monthlyMultipleOf(estimate: PlanQuotaEstimate | null, group: PlanQuotaGroup, config: PlanQuotaConfig): number | null {
  if (!estimate) return null
  const price = planQuotaPrice(group.vendor, group.planKey, config)
  if (!price) return null
  const fee = convertPlanQuotaCurrency(price.monthlyPrice, price.currency, 'USD', config.usdToCnyRate)
  const value = fee > 0 ? estimate.fullWindowCostUsd / fee * 30 / 7 : null
  return value !== null && Number.isFinite(value) && value > 0 ? value : null
}

function cycleDelta(cycles: readonly PlanQuotaCycle[]): number | null {
  const valid = cycles.filter(cycle => usable(cycle.poolWeekly)).sort((a, b) => a.startedAt - b.startedAt)
  const latest = valid[valid.length - 1]
  if (!latest) return null
  const previous = [...valid].reverse().find(cycle => cycle.poolId === latest.poolId && cycle.cycleId !== latest.cycleId)
  if (!previous?.poolWeekly || !latest.poolWeekly) return null
  const change = (latest.poolWeekly.fullWindowCostUsd - previous.poolWeekly.fullWindowCostUsd) / previous.poolWeekly.fullWindowCostUsd * 100
  return Number.isFinite(change) && Math.abs(change) >= 0.5 ? change : null
}

function niceMax(value: number): number {
  if (!(value > 0)) return 1
  const power = 10 ** Math.floor(Math.log10(value))
  const scaled = value / power
  const step = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(candidate => scaled <= candidate) ?? 10
  return step * power
}
function compactMoney(value: number, currency: PlanQuotaCurrency, rate: number): string {
  const converted = currency === 'USD' ? value : value * rate
  const symbol = currency === 'USD' ? '$' : '¥'
  if (converted === 0) return `${symbol}0`
  if (converted >= 1e6) return `${symbol}${(converted / 1e6).toFixed(1)}M`
  if (converted >= 1e4) return `${symbol}${(converted / 1e3).toFixed(1)}k`
  if (converted >= 100) return `${symbol}${Math.round(converted)}`
  if (converted >= 10) return `${symbol}${converted.toFixed(0)}`
  return `${symbol}${converted.toFixed(1)}`
}

interface CurveRow { cycle: PlanQuotaCycle; value: number | null }
function curveRows(group: PlanQuotaGroup, view: string, metric: CurveMetric, config: PlanQuotaConfig): CurveRow[] {
  const cycles = [...(group.cycles ?? [])].sort((a, b) => a.startedAt - b.startedAt || a.poolId.localeCompare(b.poolId))
  const model = view.startsWith('model:') ? view.slice(6) : undefined
  const pool = view.startsWith('pool:') ? view.slice(5) : undefined
  return cycles.map(cycle => {
    if (model !== undefined) {
      const row = cycle.models.find(item => item.model === model)
      if (!row || !row.weekly) return { cycle, value: null }
      if (metric === 'token') return { cycle, value: row.weekly.fullWindowTokens }
      if (metric === 'multiple') return { cycle, value: monthlyMultipleOf(row.weekly, group, config) }
      return { cycle, value: row.weekly.fullWindowCostUsd }
    }
    if (pool !== undefined && cycle.poolId !== pool) return { cycle, value: null }
    const estimate = cycle.poolWeekly
    if (!estimate) return { cycle, value: null }
    if (metric === 'multiple') return { cycle, value: monthlyMultipleOf(estimate, group, config) }
    if (metric === 'amount') return { cycle, value: estimate.fullWindowCostUsd }
    return { cycle, value: null }
  })
}
function plotted(rows: readonly CurveRow[]): Array<{ cycle: PlanQuotaCycle; value: number }> {
  return rows.filter((row): row is { cycle: PlanQuotaCycle; value: number } =>
    row.value !== null && Number.isFinite(row.value) && row.value > 0)
}

export function PlanQuotaEstimationView({ embedded, tabs, result, onResult }: {
  embedded: boolean; tabs: ReactNode; result: PlanQuotaResult | null; onResult: (result: PlanQuotaResult) => void
}): JSX.Element {
  const [currency, setCurrency] = useState<PlanQuotaCurrency>(() => stored(CURRENCY_KEY) === 'CNY' ? 'CNY' : 'USD')
  const [window, setWindow] = useState<WindowSelection>('all')
  const [vendor, setVendor] = useState<PlanQuotaVendor | 'all'>('all')
  const [pricesOpen, setPricesOpen] = useState(false)
  const [config, setConfig] = useState<PlanQuotaConfig>(readCachedConfig)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const mounted = useRef(false)
  const flight = useRef(false)
  const latestResult = useRef<PlanQuotaResult | null>(result)
  const api = globalThis.window.uniagent

  function accept(next: PlanQuotaResult | null): void {
    if (!mounted.current || !next || next.calculatedAt < (latestResult.current?.calculatedAt ?? 0)) return
    latestResult.current = next
    onResult(next)
    remember(CACHE_KEY, JSON.stringify(next))
  }

  async function refresh(useDisk = false): Promise<void> {
    if (flight.current) return
    flight.current = true
    setLoading(true)
    setError('')
    try {
      if (useDisk) accept(await api.getPlanQuota().catch(() => null))
      accept(await api.refreshPlanQuota())
    } catch {
      if (mounted.current) setError('额度测算读取失败，请重试')
    } finally {
      flight.current = false
      if (mounted.current) setLoading(false)
    }
  }

  useEffect(() => {
    mounted.current = true
    void api.getAppSettings().then(value => {
      if (mounted.current) receiveConfig(value.planQuota ?? DEFAULT_PLAN_QUOTA_CONFIG)
    }).catch(() => {})
    void refresh(true)
    const unsubscribe = api.onPlanQuotaUpdated?.(next => {
      if (!mounted.current || !next) return
      accept(next)
      setError('')
    })
    return () => {
      mounted.current = false
      unsubscribe?.()
    }
  }, [])

  function receiveConfig(value: PlanQuotaConfig): void {
    setConfig(value)
    remember(CONFIG_KEY, JSON.stringify(value))
    const current = latestResult.current
    if (current) {
      accept(repriceResult(current, value))
    }
  }

  const money: Money = (amount, from = 'USD') => {
    const converted = convertPlanQuotaCurrency(amount, from, currency, config.usdToCnyRate)
    return `${currency === 'USD' ? '$' : '¥'}${converted.toLocaleString('en-US', {
      minimumFractionDigits: 2, maximumFractionDigits: converted > 0 && converted < 0.01 ? 4 : 2
    })}`
  }
  const planMoney: Money = (amount, from = 'USD') => {
    const converted = convertPlanQuotaCurrency(amount, from, currency, config.usdToCnyRate)
    const whole = Math.abs(converted - Math.round(converted)) < 0.005
    return `${currency === 'USD' ? '$' : '¥'}${converted.toLocaleString('en-US', {
      minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : (converted > 0 && converted < 0.01 ? 4 : 2)
    })}`
  }
  const groups = (result?.groups ?? []).map(group => ({ ...group,
    models: group.models.filter(row => (window !== 'weekly' && usable(row.fiveHour)) || (window !== '5h' && usable(row.weekly)))
  })).filter(group => group.models.length > 0 || (window !== '5h' && (group.cycles ?? []).some(
    cycle => cycle.status === 'active' && !cycle.poolWeekly && !cycle.models.length
  )))
  const vendors = [...new Set((result?.groups ?? []).map(group => group.vendor))]
  const visibleGroups = groups.filter(group => vendor === 'all' || group.vendor === vendor)
  const selectCurrency = (next: PlanQuotaCurrency): void => {
    setCurrency(next)
    remember(CURRENCY_KEY, next)
  }

  return <div className={embedded ? 'token-usage-panel token-embedded plan-quota-view' : 'main-panel token-usage-panel plan-quota-view'}>
    <div className="main-panel-head token-usage-head">
      <div className="token-usage-head-copy">
        <span className="main-panel-title">Token 消耗</span>
      </div>
      <div className="token-usage-actions">
        <button type="button" className="token-refresh-button token-refresh-action" aria-label="刷新套餐额度测算"
          aria-busy={loading} disabled={loading} onClick={() => void refresh()}>
          {loading && <span className="loading-spinner" aria-hidden="true" />}{loading ? '刷新中' : '刷新'}
        </button>
        <div className="token-range-picker" role="group" aria-label="显示币种">
          {(['USD', 'CNY'] as const).map(value => <button type="button" key={value} aria-pressed={currency === value}
            className={`token-range-button${currency === value ? ' active' : ''}`} onClick={() => selectCurrency(value)}>{value}</button>)}
        </div>
        <div className="token-range-picker" role="group" aria-label="额度窗口">
          {WINDOWS.map(([value, label]) => <button type="button" key={value} aria-pressed={window === value}
            className={`token-range-button${window === value ? ' active' : ''}`} onClick={() => setWindow(value)}>{label}</button>)}
        </div>
        <button type="button" className="token-refresh-button plan-quota-prices-button" aria-expanded={pricesOpen}
          aria-controls="plan-quota-price-form" title="套餐月费与汇率" onClick={() => setPricesOpen(value => !value)}>价目</button>
      </div>
    </div>
    {tabs}
    <div id="token-view-panel-quota" role="tabpanel" aria-labelledby="token-view-tab-quota" className="token-usage-body">
      {pricesOpen && <PriceForm config={config} groups={result?.groups ?? []} onSave={async patch => {
        const next = await api.setAppSettings({ planQuota: patch })
        receiveConfig(next.planQuota ?? DEFAULT_PLAN_QUOTA_CONFIG)
      }} />}
      {error && <div className="plan-quota-error" role="alert">{error}{result && '，已保留上次结果'}</div>}
      {result && <Overview groups={visibleGroups} window={window} config={config} currency={currency} />}
      {result ? <section className="token-section">
        {(vendors.length > 1 || vendor !== 'all') && <div className="plan-quota-vendors" role="group" aria-label="厂商筛选">
          {(['all', ...vendors] as const).map(value => <button type="button" key={value} aria-pressed={vendor === value}
            onClick={() => setVendor(value)}>{value === 'all' ? '全部' : value === 'google' ? 'Antigravity' : PLAN_QUOTA_VENDORS[value].label}</button>)}
        </div>}
        {visibleGroups.length > 0 ? <div className="plan-quota-stack">
          {visibleGroups.map(group => <GroupCard key={JSON.stringify([group.vendor, group.planKey, group.scope])} group={group}
            window={window} config={config} currency={currency} money={money} planMoney={planMoney} />)}
        </div> : <div className="token-state" role="status"><strong>{result.groups.length ? '当前筛选无结果' : '暂无可测算套餐'}</strong>
          <p>{result.groups.length ? '切换厂商或窗口查看' : '积累原厂用量与额度记录后将自动显示'}</p></div>}
      </section> : loading ? <div className="token-state" role="status"><span className="loading-spinner" /><strong>正在测算额度…</strong></div> : null}
      {result && <div className="token-source-note plan-quota-note">
        <details>
          <summary>
            <span className="plan-quota-note-main">仅原厂 · 离线估算</span>
            <span>过滤 {result.filteredModels.length} · 无数据 {result.missingVendors.length}</span>
          </summary>
          <ul>
            {result.filteredModels.map(row => <li key={JSON.stringify([row.agent, row.model, row.reason])}>{row.agent} · {row.model} · {row.reason}（{row.count} 次）</li>)}
            {result.missingVendors.map(row => <li key={row.vendor}>{vendorTitle(row.vendor)} · {row.reason}</li>)}
          </ul>
        </details>
      </div>}
    </div>
  </div>
}

function Overview({ groups, window, config, currency }: {
  groups: PlanQuotaGroup[]; window: WindowSelection; config: PlanQuotaConfig; currency: PlanQuotaCurrency
}): JSX.Element {
  let best: { value: number; detail: string } | undefined
  let inputs = 0
  let cached = 0
  let cycles = 0
  for (const group of groups) {
    cycles += group.cycles?.length ?? 0
    const price = planQuotaPrice(group.vendor, group.planKey, config)
    for (const model of group.models) {
      const estimate = (window === '5h' ? model.fiveHour : model.weekly ?? model.fiveHour)!
      inputs += estimate.inputTokens
      cached += estimate.cachedInputTokens
      const { monthlyMultiple } = planQuotaMultiples(model, price, config.usdToCnyRate)
      if (model.weekly?.method === 'direct' && monthlyMultiple != null && (!best || monthlyMultiple > best.value)) {
        best = { value: monthlyMultiple, detail: `${model.model} · ${compactMoney(model.weekly.fullWindowCostUsd * 30 / 7, currency, config.usdToCnyRate)}/月` }
      }
    }
  }
  const vendorCount = new Set(groups.map(group => group.vendor)).size
  return <div className="plan-quota-kpis">
    <Kpi title="已测算" value={String(groups.length)} unit="套餐" detail={cycles > 0 ? `${vendorCount} 厂商 · ${cycles} 周期` : `${vendorCount} 厂商`} />
    <Kpi title="最高月倍率" value={best ? Number(best.value.toFixed(1)).toString() : '—'} unit={best ? '×' : undefined} detail={best?.detail} green={!!best} />
    <Kpi title="缓存命中" value={inputs ? (cached / inputs * 100).toFixed(1) : '—'} unit={inputs ? '%' : undefined} />
  </div>
}
function Kpi({ title, value, unit, detail, green }: { title: string; value: string; unit?: string; detail?: string; green?: boolean }): JSX.Element {
  return <div className="token-stat-card"><span className="token-stat-label">{title}</span><strong className="token-stat-value">{value}<small>{unit}</small></strong>
    {detail && <span className={`token-stat-detail${green ? ' plan-quota-kpi-green' : ''}`}>{detail}</span>}</div>
}

function WindowCell({ estimate, money }: { estimate: PlanQuotaEstimate | null; money: Money }): JSX.Element {
  return <td><div className="plan-quota-metric-stack">{usable(estimate) ? <>
    <span className="plan-quota-metric-primary">{formatTokens(estimate.fullWindowTokens)}</span>
    <span className="plan-quota-metric-secondary">{money(estimate.fullWindowCostUsd)}</span></> : <span className="plan-quota-sub">—</span>}</div></td>
}

interface CurvePointPosition { cycle: PlanQuotaCycle; value: number; x: number; y: number }

function Curve({ group, config, currency, money, selectedCycleId, onSelect }: {
  group: PlanQuotaGroup; config: PlanQuotaConfig; currency: PlanQuotaCurrency; money: Money
  selectedCycleId: string | null; onSelect: (cycleId: string | null) => void
}): JSX.Element | null {
  const cycles = group.cycles ?? []
  const [view, setView] = useState('pool')
  const [metric, setMetric] = useState<CurveMetric>('amount')
  const [hover, setHover] = useState<string | null>(null)
  const gradientId = `planQuotaArea${useId().replace(/[^a-zA-Z0-9]/g, '')}`
  const pools = [...new Set(cycles.filter(cycle => usable(cycle.poolWeekly)).map(cycle => cycle.poolId))]
  const models = [...new Set(cycles.flatMap(cycle => cycle.models.map(row => row.model)))]
  const viewOptions = [
    ...(pools.length > 1 ? pools.map(pool => ({ value: `pool:${pool}`, label: pool })) : [{ value: 'pool', label: '全部模型' }]),
    ...models.map(model => ({ value: `model:${model}`, label: model }))
  ]
  const activeView = viewOptions.some(option => option.value === view) ? view : viewOptions[0].value
  const isModelView = activeView.startsWith('model:')
  const activeMetric: CurveMetric = !isModelView && metric === 'token' ? 'amount' : metric
  const rows = curveRows(group, activeView, activeMetric, config)
  const points = plotted(rows)
  const validCycles = cycles.filter(cycle => cycle.poolWeekly || cycle.models.length)
  if (!validCycles.length) return null
  const last = points[points.length - 1]
  const selected = selectedCycleId ? cycles.find(cycle => cycle.cycleId === selectedCycleId) : undefined
  const max = niceMax(Math.max(...points.map(point => point.value), 0))
  const xOf = (index: number): number => points.length <= 1 ? 400 : 18 + index * (764 / (points.length - 1))
  const yOf = (value: number): number => 118 - (value / max) * 108
  const positions: CurvePointPosition[] = points.map((point, index) => ({ ...point, x: xOf(index), y: yOf(point.value) }))
  const line = positions.map(point => `${point.x},${point.y}`).join(' ')
  const area = positions.length ? `M ${positions[0].x} 118 ${positions.map(point => `L ${point.x} ${point.y}`).join(' ')} L ${positions[positions.length - 1].x} 118 Z` : ''
  const tickIndices = [...new Set([0, Math.round((points.length - 1) / 4), Math.round((points.length - 1) / 2),
    Math.round((points.length - 1) * 3 / 4), points.length - 1])].filter(index => index >= 0 && index < points.length)
  const hovered = hover ? positions.find(point => point.cycle.cycleId === hover) : undefined
  const tooltipValue = (point: CurvePointPosition): string => activeMetric === 'token' ? formatTokens(point.value)
    : activeMetric === 'multiple' ? multiple(point.value) : money(point.value)
  const tooltipDetail = (point: CurvePointPosition): string => {
    const modelRow = activeView.startsWith('model:') ? point.cycle.models.find(row => row.model === activeView.slice(6)) : undefined
    if (activeMetric === 'token') return `· ${money(modelRow?.weekly?.fullWindowCostUsd ?? 0)}`
    if (activeMetric === 'multiple') {
      const cost = modelRow?.weekly?.fullWindowCostUsd ?? point.cycle.poolWeekly?.fullWindowCostUsd
      return cost !== undefined ? `· ${money(cost)}` : ''
    }
    const cycleMultiple = modelRow?.weekly ? monthlyMultipleOf(modelRow.weekly, group, config)
      : point.cycle.poolWeekly ? monthlyMultipleOf(point.cycle.poolWeekly, group, config) : null
    return cycleMultiple ? `· ${multiple(cycleMultiple)}` : ''
  }
  const axisValue = (value: number): string => activeMetric === 'token' ? formatTokens(value)
    : activeMetric === 'multiple' ? `${Number(value.toFixed(value < 1 ? 2 : 1))}×`
      : compactMoney(value, currency, config.usdToCnyRate)

  const latestCycle = cycles[cycles.length - 1]
  const accumulating = !!latestCycle && latestCycle.status === 'active' && !latestCycle.poolWeekly && latestCycle.models.length === 0
  if (accumulating && points.length < 2) return null
  if (!accumulating && validCycles.length === 1 && points.length <= 1) {
    const only = validCycles[0]
    const amount = only.poolWeekly?.fullWindowCostUsd ?? only.models[0]?.weekly?.fullWindowCostUsd
    return <div className="plan-quota-single-cycle">
      <span>1 周期（{amount ? money(amount) : '—'}）· 下次重置后显示趋势</span>
    </div>
  }
  const hasOfficial = points.some(point => point.cycle.resetReason === 'official')

  return <div className="plan-quota-curve">
    <div className="plan-quota-curve-head">
      <div className="plan-quota-curve-title-row">
        <span className="plan-quota-curve-title">周趋势</span>
        <span className="plan-quota-curve-count">{points.length} 周期</span>
        {hasOfficial && <div className="plan-quota-curve-legend" aria-label="图例">
          <span className="plan-quota-legend-item"><i className="plan-quota-lg-diamond" />官方重置</span>
        </div>}
      </div>
      <div className="plan-quota-curve-controls">
        <select className="plan-quota-curve-select" aria-label="趋势视角" value={activeView}
          onChange={event => setView(event.target.value)}>
          {viewOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
        <div className="plan-quota-curve-seg" role="group" aria-label="趋势指标">
          {(['amount', 'multiple'] as const).map(value => <button type="button" key={value} aria-pressed={activeMetric === value}
            className={activeMetric === value ? 'active' : ''} onClick={() => setMetric(value)}>{value === 'amount' ? '金额' : '倍率'}</button>)}
          {isModelView && <button type="button" aria-pressed={activeMetric === 'token'}
            className={activeMetric === 'token' ? 'active' : ''} onClick={() => setMetric('token')}>Token</button>}
        </div>
      </div>
    </div>
    {points.length >= 2 ? <div className="plan-quota-curve-plot">
      <div className="plan-quota-curve-yaxis">
        {[max, max * 2 / 3, max / 3, 0].map((value, index) => <span key={index} style={{ top: `${(yOf(value) / 124) * 100}%` }}>{axisValue(value)}</span>)}
      </div>
      <div className="plan-quota-curve-chart">
        <svg className="plan-quota-curve-svg" viewBox="0 0 800 124" preserveAspectRatio="none" role="img" aria-label={`周趋势，${points.length} 个周期`}>
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#5b9dff" stopOpacity="0.22" />
              <stop offset="100%" stopColor="#5b9dff" stopOpacity="0.01" />
            </linearGradient>
          </defs>
          {[1 / 4, 1 / 2, 3 / 4].map(fraction => <line key={fraction} x1="0" y1={118 - 108 * fraction} x2="800" y2={118 - 108 * fraction}
            className="plan-quota-curve-grid" strokeDasharray="3 3" />)}
          <line x1="0" y1="118" x2="800" y2="118" className="plan-quota-curve-baseline" />
          {area && <path d={area} fill={`url(#${gradientId})`} />}
          {line && <polyline points={line} className="plan-quota-curve-path" />}
          {positions.map((point, index) => {
            const official = point.cycle.resetReason === 'official'
            const active = point.cycle.status === 'active'
            const isSelected = selectedCycleId === point.cycle.cycleId
            const isHovered = hover === point.cycle.cycleId
            const node = official
              ? <polygon className="plan-quota-curve-dot" points={`${point.x},${point.y - 5.5} ${point.x + 5.5},${point.y} ${point.x},${point.y + 5.5} ${point.x - 5.5},${point.y}`} />
              : <circle className="plan-quota-curve-dot" cx={point.x} cy={point.y} r="4" />
            return <g key={point.cycle.cycleId} data-cycle-id={point.cycle.cycleId} role="button" tabIndex={0}
              aria-label={`${rangeLabel(point.cycle.startedAt, point.cycle.endedAt)} ${resetLabel(point.cycle)}`}
              className={`plan-quota-curve-node${official ? ' official' : ''}${active ? ' active' : ''}${isSelected ? ' selected' : ''}${isHovered ? ' hover' : ''}`}
              onClick={() => onSelect(point.cycle.cycleId)}
              onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(point.cycle.cycleId) } }}
              onMouseEnter={() => setHover(point.cycle.cycleId)} onMouseLeave={() => setHover(current => current === point.cycle.cycleId ? null : current)}>
              {isSelected && <line x1={point.x} y1={Math.max(2, point.y - 24)} x2={point.x} y2="118" className="plan-quota-curve-guide" />}
              {active && <circle cx={point.x} cy={point.y} r="8" className="plan-quota-curve-glow" />}
              {(isSelected || isHovered) && <circle cx={point.x} cy={point.y} r="7.5" className="plan-quota-curve-ring" />}
              {node}
              <circle cx={point.x} cy={point.y} r="10" fill="transparent" />
            </g>
          })}
        </svg>
        {hovered && <div className="plan-quota-curve-tip" style={{
          left: `${(hovered.x / 800) * 100}%`,
          top: `${hovered.y < 62 ? Math.min(76, hovered.y + 12) : Math.max(2, hovered.y - 58)}px`,
          transform: hovered.x / 800 > 0.7 ? 'translateX(-100%)' : hovered.x / 800 < 0.18 ? 'translateX(0)' : 'translateX(-50%)'
        }}>
          <div className="t-head"><span>{rangeLabel(hovered.cycle.startedAt, hovered.cycle.endedAt)}</span>
            <span className={`t-tag ${resetTagClass(hovered.cycle)}`}>{resetLabel(hovered.cycle)}</span></div>
          <div className="t-val">{tooltipValue(hovered)} <small>{tooltipDetail(hovered)}</small></div>
        </div>}
      </div>
      <div className="plan-quota-curve-xaxis">
        {tickIndices.map(index => {
          const point = positions[index]
          const edge = index === 0 ? ' edge-l' : index === points.length - 1 ? ' edge-r' : ''
          const activeLabel = index === points.length - 1 && point.cycle.status === 'active'
          return <span key={point.cycle.cycleId} className={`${edge}${activeLabel ? ' active-lbl' : ''}`}
            style={{ left: `${(point.x / 800) * 100}%` }}>{activeLabel ? '今' : dayLabel(point.cycle.startedAt)}</span>
        })}
      </div>
    </div> : <div className="plan-quota-curve-empty">暂无可绘制的周周期数据</div>}
    {selected && <div className="plan-quota-cycle-banner inspect">
      <span>{rangeLabel(selected.startedAt, selected.endedAt)} · {selected.resetReason === 'official' ? '官方重置' : '自然到期'} · {percent(selected.peakUsedPercent)}</span>
      <button type="button" className="plan-quota-cycle-banner-btn" onClick={() => onSelect(null)}>返回</button>
    </div>}
  </div>
}

function GroupCard({ group, window, config, currency, money, planMoney }: {
  group: PlanQuotaGroup; window: WindowSelection; config: PlanQuotaConfig; currency: PlanQuotaCurrency; money: Money; planMoney: Money
}): JSX.Element {
  const { vendor, planKey } = group
  const now = Date.now()
  const price = planQuotaPrice(vendor, planKey, config)
  const override = config.planOverrides[vendor + ':' + planKey]
  const title = vendor === 'google'
    ? PLAN_QUOTA_CATALOG.google[planKey]?.tier ?? (planKey === 'unknown' ? '套餐待识别' : planKey === 'free' ? 'Google AI Free' : planKey)
    : price?.tier || (planKey === 'unknown' ? '订阅套餐' : planKey)
  const cycles = group.cycles ?? []
  const latestCycle = cycles[cycles.length - 1]
  const [selectedCycleId, setSelectedCycleId] = useState<string | null>(null)
  const selectedCycle = selectedCycleId ? cycles.find(cycle => cycle.cycleId === selectedCycleId) : undefined
  useEffect(() => {
    if (selectedCycleId && !cycles.some(cycle => cycle.cycleId === selectedCycleId)) setSelectedCycleId(null)
  }, [group, selectedCycleId])
  const active = group.observations.filter(point => point.resetsAt > now)
  const weeklyUsed = active.filter(point => point.kind === 'weekly').sort((a, b) => b.capturedAt - a.capturedAt)[0]?.usedPercent
  const fiveHourUsed = active.filter(point => point.kind === '5h').sort((a, b) => b.capturedAt - a.capturedAt)[0]?.usedPercent
  const delta = cycleDelta(cycles)
  const warmup = !!latestCycle && latestCycle.status === 'active' && !latestCycle.poolWeekly && latestCycle.models.length === 0 &&
    selectedCycleId === null
  const sourceRows = selectedCycle?.models ?? group.models
  const rows = sourceRows.filter(row => (window !== 'weekly' && usable(row.fiveHour)) || (window !== '5h' && usable(row.weekly)))
  const pools = [...new Set(rows.map(row => row.poolId))]
  const columns = 1 + (window !== 'weekly' ? 1 : 0) + (window !== '5h' ? 1 : 0) + 3
  return <article className="plan-quota-card">
    <header className="plan-quota-card-head">
      <div className="plan-quota-card-title">
        <span className="plan-quota-avatar" data-vendor={vendor}><AgentIcon agentId={PLAN_QUOTA_VENDORS[vendor].agentId} size={15} /></span>
        <strong className="plan-quota-vendor">{vendorTitle(vendor)}</strong>
        <span className="plan-quota-chip">{title}</span>
        {price && <span className={`plan-quota-chip plan-quota-price${override ? ' manual' : ''}`}
          title={override ? '手动配置月费' : undefined}>
          {planMoney(price.monthlyPrice, price.currency)}/月
        </span>}
      </div>
      {(delta !== null || weeklyUsed !== undefined || fiveHourUsed !== undefined) && <div className="plan-quota-card-meta">
        {delta !== null && <span className={`plan-quota-delta ${delta < 0 ? 'down' : 'up'}`} title="较上一有效周期">
          {delta < 0 ? '▼' : '▲'} {Math.abs(delta).toFixed(1)}%
        </span>}
        {(weeklyUsed !== undefined || fiveHourUsed !== undefined) && <span className="plan-quota-used">
          {weeklyUsed !== undefined ? <>周 <strong>{percent(weeklyUsed)}</strong></> : null}
          {weeklyUsed !== undefined && fiveHourUsed !== undefined ? ' · ' : null}
          {fiveHourUsed !== undefined ? <>5h <strong>{percent(fiveHourUsed)}</strong></> : null}
        </span>}
      </div>}
    </header>
    {cycles.length > 0 && <Curve group={group} config={config} currency={currency} money={money}
      selectedCycleId={selectedCycleId} onSelect={setSelectedCycleId} />}
    {warmup && latestCycle && <div className="plan-quota-cycle-banner warmup">
      <span>新周期累积中{group.models.some(row => row.fromPreviousCycle) ? ' · 暂显示上周期' : ''}</span>
    </div>}
    {selectedCycle && <div className="plan-quota-table-scroll">
      <table className="plan-quota-table">
        <thead><TableHead window={window} /></thead>
        <tbody>
          {rows.length ? pools.map(pool => <CycleRows key={pool} rows={rows.filter(row => row.poolId === pool)} pool={pool}
            group={group} window={window} config={config} money={money} columns={columns} showPool={vendor === 'google' && pools.length > 0} />)
            : <tr><td colSpan={columns} className="plan-quota-cycle-empty">该周期暂无测算</td></tr>}
        </tbody>
      </table>
    </div>}
    {!selectedCycle && <div className="plan-quota-table-scroll">
      <table className="plan-quota-table">
        <thead><TableHead window={window} /></thead>
        {rows.length ? pools.map(pool => <tbody key={pool}>
          {vendor === 'google' && <tr className="plan-quota-pool"><th scope="rowgroup" colSpan={columns}>{pool}</th></tr>}
          {rows.filter(row => row.poolId === pool).map(row =>
            <ModelRow key={row.model} row={row} window={window} config={config} group={group} money={money} />)}
        </tbody>) : <tbody><tr><td colSpan={columns} className="plan-quota-cycle-empty">本周期累积中</td></tr></tbody>}
      </table>
    </div>}
  </article>
}
function TableHead({ window }: { window: WindowSelection }): JSX.Element {
  return <tr><th scope="col">模型</th>{window !== 'weekly' && <th scope="col">5h 满额</th>}
    {window !== '5h' && <th scope="col">周满额</th>}
    <th scope="col" title="输入 / 缓存 / 输出（每百万 Token）">API 价</th><th scope="col">月倍率</th><th scope="col">缓存</th></tr>
}
function CycleRows({ rows, pool, group, window, config, money, columns, showPool }: {
  rows: PlanQuotaModel[]; pool: string; group: PlanQuotaGroup; window: WindowSelection; config: PlanQuotaConfig; money: Money
  columns: number; showPool: boolean
}): JSX.Element {
  return <>
    {showPool && <tr className="plan-quota-pool"><th scope="rowgroup" colSpan={columns}>{pool}</th></tr>}
    {rows.map(row => <ModelRow key={row.model} row={row} window={window} config={config} group={group} money={money} />)}
  </>
}
function ModelRow({ row, window, config, group, money }: {
  row: PlanQuotaModel; window: WindowSelection; config: PlanQuotaConfig; group: PlanQuotaGroup; money: Money
}): JSX.Element {
  const chosen = (window === '5h' ? row.fiveHour : window === 'weekly' ? row.weekly : row.weekly ?? row.fiveHour)!
  const methods = [...new Set([window !== 'weekly' && row.fiveHour?.method, window !== '5h' && row.weekly?.method].filter(Boolean))]
  const isPool = methods.includes('pool')
  const { monthlyMultiple, weeklyMultiple, fiveHourMultiple } = planQuotaMultiples(row, planQuotaPrice(group.vendor, group.planKey, config), config.usdToCnyRate)
  const value = monthlyMultiple ?? fiveHourMultiple
  const previous = row.fromPreviousCycle
  const modelTip = [
    isPool ? '按池测算' : '实测',
    previous
      ? (row.sourceCycleStartedAt !== undefined && row.sourceCycleEndedAt !== undefined
          ? `上周期 ${rangeLabel(row.sourceCycleStartedAt, row.sourceCycleEndedAt)}` : '上周期')
      : `Δ${percent(chosen.deltaPercent)}`
  ].join(' · ')
  return <tr className="plan-quota-model">
    <th scope="row">
      <div className="plan-quota-model-cell" title={modelTip}>
        <div className="plan-quota-model-name"><span>{row.model}</span>
          {isPool && <span className="plan-quota-method pool">按池</span>}
          {previous && <span className="plan-quota-method previous">上周期</span>}</div>
      </div>
    </th>
    {window !== 'weekly' && <WindowCell estimate={row.fiveHour} money={money} />}
    {window !== '5h' && <WindowCell estimate={row.weekly} money={money} />}
    <td><div className="plan-quota-api">
      <span>{[row.apiPrice.input, row.apiPrice.cachedInput, row.apiPrice.output].map(amount => amount === null ? '—' : money(amount)).join(' / ')}</span>
      <span className="plan-quota-sub">均价 {money(chosen.averagePriceUsd)}/M</span>
    </div></td>
    <td><div className="plan-quota-mult">
      {value === null ? <span className="plan-quota-sub">—</span> : <>
        <span className={`plan-quota-multiple${monthlyMultiple === null ? ' single' : ''}`}>{multiple(value)}</span>
        <span className="plan-quota-sub" title={weeklyMultiple === null ? '仅 5h 满额 / 月费' : undefined}>
          {weeklyMultiple !== null ? `周 ${multiple(weeklyMultiple)}` : '5h'}
        </span>
      </>}
    </div></td>
    <td>{chosen.cacheHitRate === null ? <span className="plan-quota-sub">—</span> : <div className="plan-quota-hit">
      <strong>{percent(chosen.cacheHitRate * 100)}</strong>
      <progress className="plan-quota-progress" aria-label={`${row.model} 缓存命中率`} max={1} value={chosen.cacheHitRate} />
    </div>}</td>
  </tr>
}

interface PriceDraft { choice: string; amount: string; currency: PlanQuotaCurrency }
function PriceForm({ config, groups, onSave }: {
  config: PlanQuotaConfig; groups: PlanQuotaGroup[]; onSave: (patch: PlanQuotaConfigPatch) => Promise<void>
}): JSX.Element {
  const [rate, setRate] = useState(String(config.usdToCnyRate))
  const [draft, setDraft] = useState<Record<string, PriceDraft>>({})
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => setRate(String(config.usdToCnyRate)), [config.usdToCnyRate])
  // Keep the uncategorized Google row only while the plan is still unknown; once a
  // real tier is identified the catalog/override rows are enough.
  const googleUnknown = groups.some(group => group.vendor === 'google' && group.planKey === 'unknown') ||
    !groups.some(group => group.vendor === 'google')
  const options = new Map<string, { vendor: PlanQuotaVendor; planKey: string }>([
    ...(googleUnknown ? [['google:unknown', { vendor: 'google' as const, planKey: 'unknown' }] as const] : []),
    ['moonshot:unknown', { vendor: 'moonshot', planKey: 'unknown' }],
    ...groups.map(({ vendor, planKey }) => [vendor + ':' + planKey, { vendor, planKey }] as const)
  ])
  function change(key: string, value: PriceDraft): void {
    setDraft(previous => ({ ...previous, [key]: value }))
    setMessage('')
  }
  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setSaving(true)
    setMessage('')
    setFailed(false)
    try {
      const planOverrides = Object.fromEntries(Object.entries(draft).map(([key, row]) => {
        const vendor = options.get(key)!.vendor
        const tier = PLAN_QUOTA_CATALOG[vendor][row.choice]?.tier ?? (row.choice === 'custom' ? '自定义月费' : undefined)
        return [key, row.choice === 'auto' ? null : { monthlyPrice: Number(row.amount), currency: row.currency, tier }]
      }))
      await onSave({ usdToCnyRate: Number(rate), ...(Object.keys(planOverrides).length ? { planOverrides } : {}) })
      setDraft({})
      setMessage('已保存')
    } catch {
      setFailed(true)
      setMessage('保存失败，请检查输入')
    } finally { setSaving(false) }
  }
  return <form id="plan-quota-price-form" className="plan-quota-price-form" onSubmit={event => void save(event)}>
    <div className="plan-quota-form-head"><strong>套餐价目</strong><span>可按账单覆盖</span></div>
    <div className="plan-quota-config-row"><label htmlFor="plan-quota-rate">汇率</label><span>1 USD =</span>
      <input id="plan-quota-rate" type="number" required min="0.01" max="1000" step="any" value={rate} onChange={event => setRate(event.target.value)} />
      <span>CNY</span></div>
    {[...options].map(([key, { vendor, planKey }]) => {
      const catalog = PLAN_QUOTA_CATALOG[vendor]
      const automatic = catalog[planKey]
      const existing = config.planOverrides[key]
      const choice = existing ? Object.keys(catalog).find(tier => catalog[tier].tier === existing.tier) ?? 'custom' : 'auto'
      const row = draft[key] ?? { choice, amount: String((existing ?? automatic)?.monthlyPrice ?? ''), currency: (existing ?? automatic)?.currency ?? 'USD' }
      const label = `${vendorTitle(vendor)}${automatic?.tier ? ' · ' + automatic.tier : ''}`
      return <div key={key} className="plan-quota-config-row">
        <label htmlFor={`plan-quota-tier-${key}`}>{label}</label>
        <select id={`plan-quota-tier-${key}`} value={row.choice} onChange={event => {
          const choice = event.target.value
          const value = choice === 'auto' ? automatic : catalog[choice]
          change(key, { choice, amount: value ? String(value.monthlyPrice) : '', currency: value?.currency ?? row.currency })
        }}>
          <option value="auto">{automatic ? '参考价' : '未设置'}</option>
          {Object.entries(catalog).map(([tier, value]) => <option key={tier} value={tier}>{value.tier}</option>)}
          <option value="custom">自定义</option>
        </select>
        <input aria-label={`${label}月费`} type="number" min="0.01" max="1000000" step="any" required={row.choice !== 'auto'}
          disabled={row.choice === 'auto'} value={row.amount} onChange={event => change(key, { ...row, amount: event.target.value })} />
        <select aria-label={`${label}月费币种`} disabled={row.choice === 'auto'} value={row.currency}
          onChange={event => change(key, { ...row, currency: event.target.value as PlanQuotaCurrency })}><option>USD</option><option>CNY</option></select>
      </div>
    })}
    <div className="plan-quota-form-foot"><span role={failed ? 'alert' : 'status'}>{message}</span>
      <button type="submit" disabled={saving}>{saving ? '保存中' : '保存'}</button></div>
  </form>
}
