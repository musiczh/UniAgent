import { Component, type ErrorInfo, type ReactNode } from 'react'
import { isPreloadReloading } from '../preloadRecovery'

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

/**
 * Report a render failure through the existing diagnostic channel. Diagnostics
 * are best-effort: neither a missing preload API nor a rejected report may
 * break the fallback UI that is about to be shown.
 */
function reportRenderError(code: string, error: unknown, componentStack?: string | null): void {
  if (typeof window === 'undefined') return
  const report = window.uniagent?.reportDiagnostic
  if (typeof report !== 'function') return
  const failure = toError(error)
  const stack = [failure.stack, componentStack || ''].filter(Boolean).join('\n')
  try {
    void report.call(window.uniagent, {
      source: 'renderer',
      code,
      message: failure.message || '界面渲染异常',
      stack: stack || undefined
    }).catch(() => {})
  } catch {
    // Never let reporting mask the original failure.
  }
}

function reloadRenderer(): void {
  if (typeof window !== 'undefined') window.location.reload()
}

/**
 * The boot overlay lives outside `#root` and outlives an unmounted React tree,
 * so a render failure before startup finishes would leave it covering the
 * recovery UI. Hide it inline (works even if `startup.ts` never ran) and tell
 * the startup module to release its animation and overlay state.
 */
function dismissStartupLayer(): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return
  const startup = document.getElementById('ua-startup')
  if (startup) {
    startup.hidden = true
    startup.setAttribute('aria-busy', 'false')
    startup.setAttribute('aria-modal', 'false')
  }
  try {
    window.dispatchEvent(new Event('uniagent-dismiss-startup'))
  } catch {
    // The startup module also releases itself on pagehide.
  }
}

function restoreStartupLayer(): void {
  if (typeof window === 'undefined') return
  try {
    window.dispatchEvent(new Event('uniagent-restore-startup'))
  } catch {
    // Best-effort hand-back before remounting the application tree.
  }
}

export interface AppErrorBoundaryProps {
  children?: ReactNode
  onError?: (error: Error) => void
  /** Overrides the default `window.location.reload()` (used by tests). */
  onReload?: () => void
  /** Explicit override for the live preload recovery state (used by tests). */
  isReloading?: boolean
}

interface AppErrorBoundaryState {
  error: Error | null
}

/**
 * Root-level safety net. Without it a render-time exception (for example a
 * stale lazy chunk throwing `Cannot read properties of undefined`) makes React
 * unmount the whole tree and leaves the window as an empty dark rectangle.
 */
export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  state: AppErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): AppErrorBoundaryState {
    return { error: toError(error) }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    dismissStartupLayer()
    reportRenderError('render_error', error, info.componentStack)
    this.props.onError?.(toError(error))
  }

  private retry = (): void => {
    restoreStartupLayer()
    this.setState({ error: null })
  }

  private reload = (): void => {
    ;(this.props.onReload || reloadRenderer)()
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    const reloading = this.props.isReloading ?? isPreloadReloading()
    return (
      <div className="app-error-boundary" role="alert">
        <div className="app-error-boundary-card">
          <div className="app-error-boundary-title">
            {reloading ? '界面资源已更新，正在重新加载…' : '界面渲染出现异常'}
          </div>
          <p className="app-error-boundary-text">
            {reloading ? '正在加载最新的界面资源，请稍候。' : '当前界面遇到未预期的问题，重新加载通常可以恢复。'}
          </p>
          {!reloading && !!error.message && <pre className="app-error-boundary-detail">{error.message}</pre>}
          <div className="app-error-boundary-actions">
            {reloading
              ? <button type="button" className="app-error-boundary-primary" onClick={this.reload}>立即重新加载</button>
              : <>
                <button type="button" className="app-error-boundary-primary" onClick={this.reload}>重新加载界面</button>
                <button type="button" className="app-error-boundary-secondary" onClick={this.retry}>尝试恢复当前视图</button>
              </>}
          </div>
        </div>
      </div>
    )
  }
}

export interface MarkdownErrorBoundaryProps {
  children?: ReactNode
  /**
   * The rendered markdown source. A change means new content is available, so a
   * previous failure is cleared and rendering is attempted again.
   */
  resetKey?: unknown
  /** Raw markdown shown as plain text when rendering fails. */
  fallbackText: string
  onError?: (error: Error) => void
  /** Overrides the default `window.location.reload()` (used by tests). */
  onReload?: () => void
  /** Explicit override for the live preload recovery state (used by tests). */
  isReloading?: boolean
}

interface MarkdownErrorBoundaryState {
  error: Error | null
}

/**
 * Message-scoped safety net around Streamdown. A failing code block or diagram
 * degrades to readable plain text while the rest of the conversation and window
 * keep working.
 */
export class MarkdownErrorBoundary extends Component<MarkdownErrorBoundaryProps, MarkdownErrorBoundaryState> {
  state: MarkdownErrorBoundaryState = { error: null }
  private lastReported = ''

  static getDerivedStateFromError(error: unknown): MarkdownErrorBoundaryState {
    return { error: toError(error) }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    const failure = toError(error)
    // Streaming retries the same failing render repeatedly; report once per
    // distinct failure instead of flooding the diagnostic log.
    const signature = `${failure.message}\n${(failure.stack || '').split('\n')[1] || ''}`
    if (signature !== this.lastReported) {
      this.lastReported = signature
      reportRenderError('markdown_render_error', failure, info.componentStack)
      this.props.onError?.(failure)
    }
  }

  componentDidUpdate(previous: MarkdownErrorBoundaryProps): void {
    if (this.state.error && previous.resetKey !== this.props.resetKey) this.setState({ error: null })
  }

  private retry = (): void => {
    this.setState({ error: null })
  }

  private reload = (): void => {
    ;(this.props.onReload || reloadRenderer)()
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    const reloading = this.props.isReloading ?? isPreloadReloading()
    return (
      <div className="md-render-fallback" role="alert">
        <div className="md-render-fallback-note">
          <span className="md-render-fallback-label">
            {reloading ? '界面资源已更新，正在重新加载…' : '内容渲染异常，已切换为纯文本显示'}
          </span>
          {reloading
            ? <button type="button" className="md-render-fallback-button" onClick={this.reload}>立即重新加载</button>
            : <>
              <button type="button" className="md-render-fallback-button" onClick={this.retry}>重试</button>
              <button type="button" className="md-render-fallback-button" onClick={this.reload}>重新加载</button>
            </>}
        </div>
        <pre className="md-render-fallback-body">{this.props.fallbackText}</pre>
      </div>
    )
  }
}
