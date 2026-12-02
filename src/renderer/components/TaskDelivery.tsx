import { useCallback, useEffect, useRef, useState } from 'react'
import type { Session } from '@shared/types'
import type { TaskDecisionDisposition, TaskLifecycleSnapshot } from '@shared/taskLifecycle'
import { isArchiveCancelled } from '@shared/worktreeArchive'

function normalizeLifecycleError(reason: unknown): string {
  const message = String(reason)
  return message.includes('team_still_running') ? 'agent团队仍在执行或有待处理事项，请先处理后归档' : message
}

export function useTaskLifecycle(session: Session, active: boolean, revision?: unknown) {
  const [snapshot, setSnapshot] = useState<TaskLifecycleSnapshot | null>(null)
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [retry, setRetry] = useState(0)
  const [pending, setPending] = useState(false)
  const action = useRef<{ fingerprint: string; id: string }>()
  useEffect(() => { setSnapshot(null); setError(''); setLoadError(''); action.current = undefined }, [session.id])
  const refresh = useCallback(() => setRetry(value => value + 1), [])
  useEffect(() => {
    if (!active || session.config.assistantSnapshot) return
    let live = true
    void window.uniagent.getTaskState(session.id).then(value => { if (live) { setSnapshot(value?.record ? value : null); setLoadError('') } }, reason => { if (live) setLoadError(String(reason)) })
    return () => { live = false }
  }, [session.id, active, session.taskState?.version, session.status, session.archived, revision, retry])
  async function archive(archived = true): Promise<void> {
    if (pending) return
    setPending(true); setError('')
    try {
      if (archived) await window.uniagent.archiveSession(session.id)
      else await window.uniagent.unarchiveSession(session.id)
    } catch (reason) { if (!isArchiveCancelled(reason)) setError(normalizeLifecycleError(reason)) }
    finally { setPending(false); refresh() }
  }
  async function decide(disposition: TaskDecisionDisposition): Promise<void> {
    if (!snapshot || pending) return
    const input = { expectedVersion: snapshot.record.version, inputRevision: snapshot.inputRevision, turnRevision: snapshot.turnRevision, disposition }
    const fingerprint = JSON.stringify(input)
    if (action.current?.fingerprint !== fingerprint) action.current = { fingerprint, id: crypto.randomUUID() }
    setPending(true); setError('')
    try {
      const value = await window.uniagent.decideTask(session.id, { ...input, actionId: action.current.id })
      setSnapshot(value)
      if (value.record.phase !== (disposition === 'archive' ? 'archived' : disposition)) throw new Error('原操作已处理，任务已继续推进，请核对最新状态')
    }
    catch (reason) { if (!isArchiveCancelled(reason)) setError(normalizeLifecycleError(reason)); throw reason }
    finally { setPending(false); refresh() }
  }
  return { snapshot, error: error || loadError, pending, refresh, archive, decide }
}
