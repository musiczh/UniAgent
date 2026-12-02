import { ARCHIVE_CANCELLED } from '../shared/worktreeArchive'

export function createArchiveCancelledError(): Error {
  return new Error(ARCHIVE_CANCELLED)
}

export function throwIfArchiveAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createArchiveCancelledError()
}

export async function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  throwIfArchiveAborted(signal)
  // Keep shared background promises (like orchestrator.getEvents) from turning into
  // unhandled rejections if an action cancels before they finish.
  void promise.catch(() => {})
  let cleanup = (): void => {}
  const aborted = new Promise<never>((_resolve, reject) => {
    const onAbort = () => reject(createArchiveCancelledError())
    signal.addEventListener('abort', onAbort, { once: true })
    cleanup = () => signal.removeEventListener('abort', onAbort)
  })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    cleanup()
  }
}

export interface TaskActionSender {
  id: number
  once?: (event: 'destroyed', listener: () => void) => unknown
  removeListener?: (event: 'destroyed', listener: () => void) => unknown
}

function validateRequestId(requestId: unknown): string {
  if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128) {
    throw new Error('invalid_task_action_request')
  }
  return requestId
}

export class TaskActionCancellationTracker {
  private active = new Map<string, AbortController>()
  private cancelledKeys = new Set<string>()
  private readonly maxCancelledKeys = 200

  begin(sender: TaskActionSender, requestId?: unknown): { signal?: AbortSignal; end: () => void } {
    if (requestId === undefined) return { signal: undefined, end: () => {} }
    const id = validateRequestId(requestId)
    const key = `${sender.id}:${id}`
    const controller = new AbortController()
    const onDestroy = () => controller.abort()
    if (this.cancelledKeys.has(key)) {
      controller.abort()
    } else {
      this.active.set(key, controller)
      sender.once?.('destroyed', onDestroy)
    }
    return {
      signal: controller.signal,
      end: () => {
        if (this.active.get(key) === controller) this.active.delete(key)
        sender.removeListener?.('destroyed', onDestroy)
      }
    }
  }

  cancel(senderId: number, requestId: unknown): void {
    const id = validateRequestId(requestId)
    const key = `${senderId}:${id}`
    this.cancelledKeys.delete(key)
    this.cancelledKeys.add(key)
    while (this.cancelledKeys.size > this.maxCancelledKeys) {
      const oldest = this.cancelledKeys.values().next().value
      if (oldest === undefined) break
      this.cancelledKeys.delete(oldest)
    }
    this.active.get(key)?.abort()
  }
}
