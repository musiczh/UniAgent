const PRELOAD_RELOAD_KEY = 'ua-preload-reload'

/**
 * True between triggering an automatic recovery reload and the page unload.
 * The renderer keeps executing while the navigation is pending, so an error
 * boundary may still render and should explain that a reload is under way
 * instead of offering manual recovery.
 */
let reloading = false

export function isPreloadReloading(): boolean {
  return reloading
}

/** Test-only reset of the module-level reload flag. */
export function resetPreloadReloadStateForTests(): void {
  reloading = false
}

/**
 * Recover once per renderer build when a lazy chunk cannot be loaded.
 *
 * This must NOT call `event.preventDefault()`: Vite 5's `__vitePreload` treats
 * a prevented `vite:preloadError` as handled and resolves the failed dynamic
 * import with `undefined`, which then surfaces as an unrelated
 * `Cannot read properties of undefined` render error instead of a recoverable
 * load failure.
 *
 * Returns whether this call triggered the reload. When the same build already
 * reloaded and still fails, the automatic reload is not repeated so the renderer
 * error boundary can offer explicit recovery instead of looping.
 */
export function recoverFromPreloadError(
  event: Event,
  buildId: string,
  storage: Pick<Storage, 'getItem' | 'setItem'> = sessionStorage,
  reload: () => void = () => window.location.reload()
): boolean {
  // Kept as an explicit parameter for call sites; the failure must stay visible
  // to Vite (see above), so the event is deliberately left untouched.
  void event
  let previous: string | null = null
  try {
    previous = storage.getItem(PRELOAD_RELOAD_KEY)
  } catch {
    // Blocked storage: dedupe is impossible, so fall through to the recovery
    // path below instead of throwing out of the error handler.
  }
  if (previous === buildId) {
    reloading = false
    return false
  }
  try {
    storage.setItem(PRELOAD_RELOAD_KEY, buildId)
  } catch {
    // Without a persisted marker an automatic reload could loop forever on a
    // permanently missing chunk; leave the window to the error boundary.
    reloading = false
    return false
  }
  reloading = true
  reload()
  return true
}
