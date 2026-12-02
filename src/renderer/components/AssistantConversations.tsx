import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { AgentDef, Session } from '@shared/types'
import type { AssistantConversationSelection } from '@shared/assistantConversation'
import { ASSISTANT_APP_TAB_LIMIT, type AssistantFeishuState } from '@shared/assistant'
import type { AssistantWeixinState } from '@shared/weixin'
import type { SessionAttentionSnapshot } from '@shared/sessionAttention'
import { sessionDisplayTitle } from '@shared/task'
import { isSessionBusy, type SessionActivityStatus } from '@shared/sessionStatus'
import { UiIcon } from './Icons'
import { StatusIndicator } from './SessionList'
import { AssistantNewConversation } from './AssistantNewConversation'
import { AssistantSessionHistory } from './AssistantSessionHistory'
import { AssistantAppDraftComposer, createAssistantAppDraft, isPristineAssistantAppDraft, type AssistantAppDraftTab } from './AssistantAppDraftComposer'
import { readBrowserValue, saveBrowserValue, scopeSessions } from '../scopeBrowser'
import './assistantConversations.css'

type Channel = 'feishu' | 'weixin' | 'app'
const channelKey = 'ua.assistantConversation.channel'
const channels = [{ id: 'feishu', label: '飞书', icon: 'feishu' }, { id: 'weixin', label: '微信', icon: 'message-square' }, { id: 'app', label: 'UniAgent App', icon: 'code' }] as const
const usable = (session: Session): boolean => !!session.config.assistantSnapshot && !session.archived && !session.readOnly && !session.teamBinding && !session.handoffId

/** Select channels around the original App session view; never render another transcript or input. */
export function AssistantConversations({ agents, sessions, activeId, replacements, unread, status = {}, pending = {}, draftTabs, appTabId, tabOrderBySessionId, onDraftTabsChange, onAppTabIdChange, onTabOrderChange, onSelect, onSessions, onCreated, onAppTabClosed, onNew, onArchive, onUnarchive, onSettings }: {
  agents: AgentDef[]; sessions: Session[]; activeId: string | null; replacements: Record<string, string>
  unread: SessionAttentionSnapshot['unreadBySession']; status?: Record<string, SessionActivityStatus>; pending?: Record<string, boolean>
  draftTabs: AssistantAppDraftTab[]; appTabId: string | null; tabOrderBySessionId: Record<string, number>
  onDraftTabsChange: Dispatch<SetStateAction<AssistantAppDraftTab[]>>
  onAppTabIdChange: Dispatch<SetStateAction<string | null>>
  onTabOrderChange(update: (current: Record<string, number>) => Record<string, number>): void
  onSelect(id: string | null): void; onSessions(sessions: Session[]): void; onCreated(session: Session): void
  onAppTabClosed?(closed: Session, replacement?: Session): void
  onNew(sessionId: string, selection?: AssistantConversationSelection): Promise<void>; onSettings(): void
  onArchive(id: string): Promise<boolean>; onUnarchive(id: string): Promise<void>
}): JSX.Element {
  const [channel, setChannel] = useState<Channel>(() => { const saved = readBrowserValue(channelKey, 'feishu'); return channels.some(c => c.id === saved) ? saved as Channel : 'feishu' })
  const [state, setState] = useState<{ ids: string[]; feishu?: AssistantFeishuState; weixin?: AssistantWeixinState }>({ ids: [] })
  const [loading, setLoading] = useState(true), [error, setError] = useState('')
  const [newPending, setNewPending] = useState(false), [newError, setNewError] = useState('')
  const [closingTabId, setClosingTabId] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)
  const [newOpen, setNewOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false), [historyId, setHistoryId] = useState<string | null>(null)
  const [historyPending, setHistoryPending] = useState<string | null>(null), [historyError, setHistoryError] = useState('')
  const newAnchor = useRef<HTMLDivElement>(null), newButton = useRef<HTMLButtonElement>(null)
  const historyAnchor = useRef<HTMLDivElement>(null), historyButton = useRef<HTMLButtonElement>(null)
  const historyRef = useRef(historyId), navigation = useRef(0), historyFlight = useRef(false)
  historyRef.current = historyId
  const live = useRef(true), channelRef = useRef(channel), newFlight = useRef(false), draftFlight = useRef(false), closeFlight = useRef(false)
  channelRef.current = channel
  const appTabIdRef = useRef(appTabId); appTabIdRef.current = appTabId
  const activeDraftIdRef = useRef<string | undefined>()
  const callbacks = useRef({ onSelect, onSessions, onCreated, onAppTabClosed }); callbacks.current = { onSelect, onSessions, onCreated, onAppTabClosed }
  useEffect(() => {
    live.current = true
    let generation = 0
    const refresh = (): void => {
      const ticket = ++generation
      void Promise.allSettled([window.uniagent.getAssistantPrivateSessions(), window.uniagent.getAssistantFeishu(), window.uniagent.getAssistantWeixin(), window.uniagent.listSessions()]).then(results => {
        if (!live.current || ticket !== generation) return
        const [ids, feishu, weixin, rows] = results
        setState(previous => ({ ids: ids.status === 'fulfilled' ? ids.value : previous.ids,
          feishu: feishu.status === 'fulfilled' ? feishu.value : previous.feishu, weixin: weixin.status === 'fulfilled' ? weixin.value : previous.weixin }))
        if (rows.status === 'fulfilled') callbacks.current.onSessions(rows.value)
        setError(results.filter((r): r is PromiseRejectedResult => r.status === 'rejected').map(r => String(r.reason)).join('；'))
        setLoading(false)
      })
    }
    const stops = [window.uniagent.onAssistantPrivateSessionsChanged(refresh), window.uniagent.onAssistantFeishuChanged(refresh), window.uniagent.onAssistantWeixinChanged(refresh), window.uniagent.onAssistantChanged(refresh)]
    refresh()
    return () => { live.current = false; generation++; stops.forEach(stop => stop()) }
  }, [retry])

  function currentId(id?: string): string | undefined {
    const seen = new Set<string>()
    while (id && replacements[id] && !seen.has(id)) { seen.add(id); id = replacements[id] }
    return id
  }
  const appTabs = useMemo(() => sessions
    .filter(s => usable(s) && s.config.assistantChannel === 'app' && !s.assistantEndReason)
    .sort((a, b) => ((tabOrderBySessionId[a.id] ?? a.createdAt) - (tabOrderBySessionId[b.id] ?? b.createdAt)) || a.id.localeCompare(b.id)), [sessions, tabOrderBySessionId])
  const orderedDrafts = useMemo(() => draftTabs.slice().sort((a, b) => (a.orderKey - b.orderKey) || a.id.localeCompare(b.id)), [draftTabs])
  const openAppIds = useMemo(() => new Set(appTabs.map(s => s.id)), [appTabs])
  const resolvedAppTabId = currentId(appTabId || undefined)
  const requestedSessionTab = appTabs.find(s => s.id === resolvedAppTabId)
  const requestedDraftTab = orderedDrafts.find(tab => tab.id === resolvedAppTabId)
  const recentSessionTab = appTabs.slice().sort((a, b) => ((b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt)) || b.id.localeCompare(a.id))[0]
  const activeDraftTab = requestedDraftTab || (!requestedSessionTab && appTabs.length === 0 ? orderedDrafts[0] : undefined)
  activeDraftIdRef.current = activeDraftTab?.id
  const activeAppTab = requestedSessionTab || (!activeDraftTab ? recentSessionTab : undefined)
  const activeTabId = activeDraftTab?.id || activeAppTab?.id
  const orderedAppTabs = [
    ...appTabs.map(session => ({ kind: 'session' as const, id: session.id, orderKey: tabOrderBySessionId[session.id] ?? session.createdAt, session })),
    ...orderedDrafts.map(draft => ({ kind: 'draft' as const, id: draft.id, orderKey: draft.orderKey, draft }))
  ].sort((a, b) => (a.orderKey - b.orderKey) || a.id.localeCompare(b.id))
  const weixinId = currentId(state.weixin?.sessionId)
  const feishuId = state.ids.map(currentId).find(id => id !== weixinId && sessions.some(s => s.id === id && usable(s) && !s.config.assistantChannel))
  const desiredId = channel === 'app' ? activeAppTab?.id : channel === 'weixin' ? weixinId : feishuId
  const selected = sessions.find(s => s.id === desiredId && usable(s))
  const historySessions = scopeSessions(sessions, { kind: 'assistant' }).filter(session => (session.config.assistantChannel || 'feishu') === channel)
    .sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt))
  const historical = historySessions.find(session => session.id === historyId)
  const displayed = historical || selected
  useEffect(() => {
    if (channel === 'app' && !loading && !error && activeTabId && appTabId !== activeTabId) onAppTabIdChange(activeTabId)
  }, [channel, activeTabId, appTabId, loading, error])
  useEffect(() => { setNewOpen(false); setNewError('') }, [channel, selected?.id, historyId, draftTabs.length, appTabs.length])
  useEffect(() => {
    if (!newOpen && !historyOpen) return
    const anchor = historyOpen ? historyAnchor : newAnchor, button = historyOpen ? historyButton : newButton
    const close = (): void => { setNewOpen(false); setHistoryOpen(false) }
    const outside = (event: PointerEvent) => { if (!anchor.current?.contains(event.target as Node)) close() }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); button.current?.focus() } }
    document.addEventListener('pointerdown', outside, true); document.addEventListener('keydown', escape, true)
    return () => { document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', escape, true) }
  }, [newOpen, historyOpen])
  const unreadChannels = new Set(scopeSessions(sessions, { kind: 'assistant' })
    .filter(session => !session.archived && session.status !== 'archived' && session.taskState?.phase !== 'archived' && unread[session.id])
    .map(session => session.config.assistantChannel || 'feishu'))
  // Do not clear a working conversation during a failed or unfinished status read.
  useEffect(() => {
    if (loading || error) return
    if (historyId && !historical) { historyRef.current = null; setHistoryId(null) }
    if (displayed?.id !== activeId) callbacks.current.onSelect(displayed?.id || null)
  }, [channel, displayed?.id, historyId, historical?.id, activeId, loading, error])

  useEffect(() => {
    if (channel !== 'app' || appTabs.length > 0 || draftTabs.length > 0 || loading || error || draftFlight.current || closeFlight.current || closingTabId) return
    draftFlight.current = true
    const next = createAssistantAppDraft(Date.now())
    onDraftTabsChange(current => current.length ? current : [...current, next])
    onAppTabIdChange(next.id)
    if (!historyRef.current) callbacks.current.onSelect(null)
    draftFlight.current = false
  }, [channel, appTabs.length, draftTabs.length, loading, error, closingTabId, retry])

  function tabActivity(session: Session): { activity: SessionActivityStatus; busy: boolean } {
    const raw = status[session.id] || session.status
    const waiting = !!pending[session.id] || raw === 'awaiting-approval'
    const busy = waiting || isSessionBusy(raw) || (!!session.recovery && session.recovery.phase !== 'stopped') ||
      !!session.pendingQueue?.some(item => item.state === 'pending')
    return { activity: waiting ? 'awaiting-approval' : busy ? 'running' : 'idle', busy }
  }
  function changeChannel(value: Channel): void {
    channelRef.current = value; setChannel(value); saveBrowserValue(channelKey, value); setNewError('')
    navigation.current++; historyRef.current = null; setHistoryId(null); setHistoryOpen(false); setHistoryError('')
    // Clear the old transcript immediately so no input can target the previous Tab.
    callbacks.current.onSelect(null)
  }
  function selectAppTab(id: string): void {
    navigation.current++; historyRef.current = null; setHistoryId(null); setHistoryOpen(false); setHistoryError(''); setNewOpen(false); setNewError('')
    onAppTabIdChange(id)
    callbacks.current.onSelect(openAppIds.has(id) ? id : null)
  }
  function selectHistory(id: string | null): void {
    if (id && channel === 'app' && openAppIds.has(id)) { selectAppTab(id); return }
    navigation.current++; historyRef.current = id; setHistoryId(id); setHistoryOpen(false)
    callbacks.current.onSelect(id || selected?.id || null)
  }
  async function changeArchive(id: string, restore: boolean): Promise<void> {
    const session = historySessions.find(row => row.id === id)
    const protectedOpen = !restore && (id === selected?.id || channel === 'app' && openAppIds.has(id))
    if (historyFlight.current || !session || protectedOpen || !restore && (isSessionBusy(session.status) || session.recovery && session.recovery.phase !== 'stopped')) return
    historyFlight.current = true; setHistoryPending(id); setHistoryError('')
    const owner = channel, generation = navigation.current
    try {
      let archived = false
      if (restore) await onUnarchive(id)
      else archived = await onArchive(id)
      if (live.current && archived && historyRef.current === id && navigation.current === generation) { historyRef.current = null; setHistoryId(null) }
    } catch (reason) { if (live.current && channelRef.current === owner) setHistoryError(String(reason)) }
    finally { historyFlight.current = false; if (live.current) setHistoryPending(null) }
  }
  function createDraftTab(): void {
    if (newFlight.current || closeFlight.current) return
    if (appTabs.length + draftTabs.length >= ASSISTANT_APP_TAB_LIMIT) {
      setNewError(`最多同时打开 ${ASSISTANT_APP_TAB_LIMIT} 个 App 对话标签，请先关闭不用的标签`)
      return
    }
    const orderKey = Math.max(Date.now(), ...orderedAppTabs.map(tab => tab.orderKey)) + 1
    const draft = createAssistantAppDraft(orderKey)
    setNewError('')
    onDraftTabsChange(current => [...current, draft])
    selectAppTab(draft.id)
  }
  async function closeAppTab(id: string): Promise<void> {
    if (closeFlight.current || newFlight.current) return
    const draft = draftTabs.find(row => row.id === id)
    if (draft) {
      if (draft.submitting) return
      const index = orderedAppTabs.findIndex(row => row.id === id)
      const adjacent = orderedAppTabs[index - 1] || orderedAppTabs[index + 1]
      if (orderedAppTabs.length === 1) {
        if (isPristineAssistantAppDraft(draft)) return
        const next = createAssistantAppDraft(draft.orderKey)
        onDraftTabsChange([next])
        selectAppTab(next.id)
        return
      }
      onDraftTabsChange(current => current.filter(row => row.id !== id))
      if (appTabId === id) {
        if (adjacent) selectAppTab(adjacent.id)
        else onAppTabIdChange(null)
      }
      return
    }
    const target = appTabs.find(row => row.id === id)
    if (!target || tabActivity(target).busy) return
    const index = orderedAppTabs.findIndex(row => row.id === id)
    const adjacent = orderedAppTabs[index - 1] || orderedAppTabs[index + 1]
    closeFlight.current = true; setClosingTabId(id); setNewError('')
    const owner = channel, generation = navigation.current
    try {
      const { closed } = await window.uniagent.closeAssistantAppTab(id, { createReplacement: false })
      if (!live.current) return
      callbacks.current.onAppTabClosed?.(closed)
      if (channelRef.current === owner && navigation.current === generation && closed.id === activeAppTab?.id) {
        const nextId = adjacent?.id || null
        onAppTabIdChange(nextId)
        if (!historyRef.current) callbacks.current.onSelect(nextId && openAppIds.has(nextId) ? nextId : null)
      }
    } catch (reason) { if (live.current && channelRef.current === owner) setNewError(String(reason)) }
    finally { closeFlight.current = false; if (live.current) setClosingTabId(null) }
  }
  async function startNew(selection?: AssistantConversationSelection): Promise<void> {
    if (channel === 'app') { createDraftTab(); return }
    if (newFlight.current || !selected) return
    newFlight.current = true; setNewPending(true); setNewError('')
    const owner = channel, generation = navigation.current
    try { await onNew(selected.id, selection); if (live.current && channelRef.current === owner && navigation.current === generation) { historyRef.current = null; setHistoryId(null); setNewOpen(false) } }
    catch (reason) { if (live.current && channelRef.current === owner) setNewError(String(reason)) }
    finally { newFlight.current = false; if (live.current) setNewPending(false) }
  }
  const unavailable = channel === 'feishu' ? !state.feishu?.configured : channel === 'weixin' ? !state.weixin?.configured : false
  const canShowConversation = !!activeId && (loading || !!error || activeId === displayed?.id)
  const currentTabAvailable = channel === 'app' ? !!activeTabId : !!selected
  const newLabel = '新对话（/new）'
  const newTooltip = newPending ? '正在新建…' : '新对话'
  const newDisabled = !selected || newPending
  function updateDraft(id: string, patch: Partial<AssistantAppDraftTab>): void {
    onDraftTabsChange(current => current.map(draft => draft.id === id ? { ...draft, ...patch } : draft))
  }
  function draftCreated(session: Session, draftId: string, orderKey: number): void {
    callbacks.current.onCreated(session)
    onTabOrderChange(current => ({ ...current, [session.id]: orderKey }))
    onDraftTabsChange(current => current.filter(row => row.id !== draftId))
    const stillViewingDraft = live.current && channelRef.current === 'app' && !historyRef.current &&
      (appTabIdRef.current === draftId || activeDraftIdRef.current === draftId)
    onAppTabIdChange(current => current === draftId ? session.id : current)
    if (stillViewingDraft) {
      callbacks.current.onSelect(session.id)
    }
  }
  return <>
    <div className="assistant-conversation-header">
      <span className="assistant-conversation-title">个人助手</span>
      <div className="task-detail-tabs" role="tablist" aria-label="个人助手渠道" onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        const index = channels.findIndex(c => c.id === channel)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? 2 : (index + (event.key === 'ArrowRight' ? 1 : 2)) % 3
        changeChannel(channels[next].id)
        event.currentTarget.querySelectorAll<HTMLButtonElement>('button')[next].focus()
      }}>{channels.map(c => <button key={c.id} id={'assistant-channel-' + c.id} type="button" role="tab" aria-selected={channel === c.id} aria-controls="assistant-conversation-content" tabIndex={channel === c.id ? 0 : -1} onClick={() => changeChannel(c.id)}><UiIcon name={c.icon} size={15}/><span>{c.label}</span>{unreadChannels.has(c.id) && <span className="si-unread" role="img" aria-label={c.label + '有未读消息'}/>}</button>)}</div>
      <div className="assistant-conversation-actions">
        <div className="assistant-new-anchor" ref={historyAnchor}>
          <button ref={historyButton} type="button" className="scope-button assistant-icon-button" aria-label="历史会话" aria-haspopup="dialog" aria-expanded={historyOpen} aria-describedby={historyOpen ? undefined : 'assistant-tip-history'} onClick={() => { setNewOpen(false); setHistoryOpen(value => !value) }}><UiIcon name="history" size={15}/></button>
          {!historyOpen && <span id="assistant-tip-history" className="assistant-action-tooltip" role="tooltip">历史会话</span>}
          {historyOpen && <AssistantSessionHistory sessions={historySessions} agents={agents} channelLabel={channels.find(item => item.id === channel)!.label} currentId={selected?.id} openIds={channel === 'app' ? openAppIds : undefined} loading={loading} error={error} pending={historyPending} operationError={historyError} onSelect={id => selectHistory(id === selected?.id ? null : id)} onArchive={id => { void changeArchive(id, false) }} onUnarchive={id => { void changeArchive(id, true) }} onRetry={() => setRetry(value => value + 1)} onClose={() => { setHistoryOpen(false); historyButton.current?.focus() }}/>}
        </div>
        {channel !== 'app' && <div className="assistant-new-anchor" ref={newAnchor}>
          <button ref={newButton} type="button" className="scope-button assistant-icon-button" aria-label={newLabel} aria-haspopup="dialog" aria-expanded={newOpen} aria-describedby={newOpen ? undefined : 'assistant-tip-new'} disabled={newDisabled} onClick={() => { setHistoryOpen(false); setNewError(''); setNewOpen(value => !value) }}>{newPending ? <span className="si-spinner" aria-hidden/> : <UiIcon name="plus" size={15}/>}</button>
          {!newOpen && <span id="assistant-tip-new" className="assistant-action-tooltip" role="tooltip">{newTooltip}</span>}
          {newOpen && selected && <AssistantNewConversation agents={agents} pending={newPending} error={newError} mode="replace" onClose={() => { setNewOpen(false); newButton.current?.focus() }} onCreate={startNew}/>}
        </div>}
        <div className="assistant-new-anchor">
          <button type="button" className="scope-button assistant-icon-button" aria-label="助手设置" aria-describedby="assistant-tip-settings" onClick={onSettings}><UiIcon name="settings" size={15}/></button>
          <span id="assistant-tip-settings" className="assistant-action-tooltip align-right" role="tooltip">助手设置</span>
        </div>
      </div>
    </div>
    {channel === 'app' && !loading && orderedAppTabs.length > 0 && (
      <div className="assistant-app-tabs" role="tablist" aria-label="UniAgent App 会话标签" onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        if ((event.target as HTMLElement).getAttribute('role') !== 'tab') return
        event.preventDefault()
        const currentIndex = Math.max(0, orderedAppTabs.findIndex(item => item.id === activeTabId))
        const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? orderedAppTabs.length - 1 : (currentIndex + (event.key === 'ArrowRight' ? 1 : orderedAppTabs.length - 1)) % orderedAppTabs.length
        const nextTab = orderedAppTabs[nextIndex]
        if (nextTab) {
          selectAppTab(nextTab.id)
          event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIndex]?.focus()
        }
      }}>
        <div className="assistant-app-tabs-scroll">
          {orderedAppTabs.map(item => {
            const tabTitle = item.kind === 'draft' ? '新对话' : sessionDisplayTitle(item.session)
            const activity = item.kind === 'session' ? tabActivity(item.session) : undefined
            const isActive = !historical && activeTabId === item.id
            const hasUnread = item.kind === 'session' && !!unread[item.id]
            const onlyPristineDraft = item.kind === 'draft' && orderedAppTabs.length === 1 && isPristineAssistantAppDraft(item.draft)
            const closeDisabled = item.kind === 'draft'
              ? item.draft.submitting || closeFlight.current || !!closingTabId || onlyPristineDraft
              : activity!.busy || closingTabId === item.id || newPending
            const closeTitle = item.kind === 'draft'
              ? item.draft.submitting ? '正在创建会话，暂不可关闭' : onlyPristineDraft ? '至少保留一个标签页' : '关闭草稿标签'
              : activity!.busy ? '运行中的对话不可关闭' : '关闭标签（移入历史会话）'
            return (
              <div key={item.id} className={'assistant-app-tab' + (isActive ? ' is-active' : '') + (item.kind === 'draft' ? ' is-draft' : '')} data-tab-session-id={item.kind === 'session' ? item.id : undefined} data-tab-draft-id={item.kind === 'draft' ? item.id : undefined}>
                <button type="button" role="tab" className="assistant-app-tab-btn" aria-selected={isActive} aria-controls="assistant-conversation-content" tabIndex={isActive ? 0 : -1} title={tabTitle} onClick={() => selectAppTab(item.id)}>
                  {item.kind === 'session' && isSessionBusy(activity!.activity) && <StatusIndicator status={activity!.activity}/>}
                  {item.kind === 'draft' && <UiIcon name="edit" size={11}/>}
                  {hasUnread && <span className="si-unread" role="img" aria-label={tabTitle + '有未读消息'}/>}
                  <span className="assistant-app-tab-title">{tabTitle}</span>
                </button>
                <button type="button" className="assistant-app-tab-close" aria-label={'关闭 ' + tabTitle} disabled={closeDisabled} title={closeTitle} onClick={() => { void closeAppTab(item.id) }}><UiIcon name="close" size={11}/></button>
              </div>
            )
          })}
        </div>
        <div className="assistant-new-anchor">
          <button type="button" className="assistant-app-tab-add" aria-label="新建标签页" aria-describedby="assistant-tip-add-tab" disabled={loading || !!error || !!closingTabId} onClick={createDraftTab}><UiIcon name="plus" size={14}/></button>
          <span id="assistant-tip-add-tab" className="assistant-action-tooltip" role="tooltip">新建标签页</span>
        </div>
      </div>
    )}
    {historical && <div className="assistant-history-reading"><span>正在查看会话 · {sessionDisplayTitle(historical)}{historical.archived && <span>（已归档，仅供查看）</span>}</span><button type="button" aria-label="返回当前对话" disabled={!currentTabAvailable} onClick={() => selectHistory(null)}>返回当前对话</button></div>}
    {(error || newError && !newOpen) && <div className="assistant-channel-error" role="alert">{newError || error}<button onClick={() => { setNewError(''); setRetry(value => value + 1) }}>重试</button></div>}
    {channel === 'app' && !historical && activeDraftTab && <AssistantAppDraftComposer key={activeDraftTab.id} agents={agents} draft={activeDraftTab} onChange={patch => updateDraft(activeDraftTab.id, patch)} onCreated={draftCreated} />}
    {!canShowConversation && !(channel === 'app' && !historical && activeDraftTab) && <div className="assistant-conversation-empty" id="assistant-conversation-content" role="tabpanel" aria-labelledby={'assistant-channel-' + channel}>
      {loading ? <p role="status">正在读取助手对话…</p> : <><UiIcon name={channel === 'feishu' ? 'feishu' : 'message-square'} size={28}/><h2>{unavailable ? `还没有绑定${channel === 'weixin' ? '微信' : '飞书'}` : channel === 'app' ? '暂时无法打开 App 助手对话' : `还没有${channel === 'weixin' ? '微信' : '飞书'}对话`}</h2><p>{unavailable ? '绑定后，在这里直接查看和继续对话。' : channel === 'app' ? '请检查个人助手的默认 Agent 和设置后重试。' : '先在对应渠道向个人助手发送消息，再回到这里继续对话。'}</p><button className="scope-button" onClick={onSettings}>{unavailable ? `去绑定${channel === 'weixin' ? '微信' : '飞书'}` : '助手设置'}</button></>}
    </div>}
  </>
}
