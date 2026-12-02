import assert from 'node:assert/strict'
import {
  isPreloadReloading,
  recoverFromPreloadError,
  resetPreloadReloadStateForTests
} from '../src/renderer/preloadRecovery'

const values = new Map<string, string>()
const storage = {
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => { values.set(key, value) },
}
let reloads = 0
const reload = (): void => { reloads++ }
const preloadError = (): Event => new Event('vite:preloadError', { cancelable: true })

// 1. First failure of a build reloads once and reports that it is reloading.
resetPreloadReloadStateForTests()
const first = preloadError()
assert.equal(recoverFromPreloadError(first, 'build-a', storage, reload), true, 'the first failure reloads')
assert.equal(first.defaultPrevented, false, 'the error must stay visible to Vite: no preventDefault')
assert.equal(reloads, 1)
assert.equal(isPreloadReloading(), true, 'the renderer is about to be replaced')
assert.equal(values.get('ua-preload-reload'), 'build-a')

// 2. The same build failing again must not reload in a loop.
const second = preloadError()
assert.equal(recoverFromPreloadError(second, 'build-a', storage, reload), false)
assert.equal(second.defaultPrevented, false)
assert.equal(reloads, 1, 'one automatic reload per build')
assert.equal(isPreloadReloading(), false, 'the error boundary takes over with manual recovery')

// 3. A later build (after an update) may recover independently.
resetPreloadReloadStateForTests()
assert.equal(recoverFromPreloadError(preloadError(), 'build-b', storage, reload), true)
assert.equal(reloads, 2, 'a new build gets its own automatic reload')
assert.equal(isPreloadReloading(), true)

// 4. Storage failures are contained and never produce an endless reload loop.
resetPreloadReloadStateForTests()
const blockedStorage = {
  getItem: (): string | null => { throw new Error('storage blocked') },
  setItem: (): void => { throw new Error('storage blocked') },
}
const beforeBlocked = reloads
assert.doesNotThrow(() => {
  assert.equal(recoverFromPreloadError(preloadError(), 'build-c', blockedStorage, reload), false)
})
assert.equal(reloads, beforeBlocked, 'without a persisted marker a reload could repeat forever')
assert.equal(isPreloadReloading(), false)

// A readable storage whose write fails must not loop a reload either.
const readOnlyStorage = {
  getItem: () => values.get('ua-preload-reload') ?? null,
  setItem: (): void => { throw new Error('quota exceeded') },
}
resetPreloadReloadStateForTests()
assert.equal(recoverFromPreloadError(preloadError(), 'build-d', readOnlyStorage, reload), false)
assert.equal(reloads, beforeBlocked)
assert.equal(isPreloadReloading(), false)

// 5. Vite 5 `__vitePreload` behaviour: the failure must stay a rejection.
// A prevented `vite:preloadError` makes Vite resolve the failed dynamic import
// with `undefined`, which is exactly what produced
// `Cannot read properties of undefined (reading 'HighlightedCodeBlockBody')`.
const vitePreload = async (target: EventTarget, load: () => Promise<unknown>): Promise<unknown> => {
  try {
    return await load()
  } catch (error) {
    const event = new Event('vite:preloadError', { cancelable: true })
    ;(event as Event & { payload?: unknown }).payload = error
    target.dispatchEvent(event)
    if (event.defaultPrevented) return undefined
    throw error
  }
}

const oldBehaviour = new EventTarget()
oldBehaviour.addEventListener('vite:preloadError', (event) => event.preventDefault())
assert.equal(
  await vitePreload(oldBehaviour, () => Promise.reject(new Error('chunk missing'))),
  undefined,
  'preventDefault is what turns a load failure into an undefined module')
const recovered = new EventTarget()
recovered.addEventListener('vite:preloadError', (event) => {
  recoverFromPreloadError(event as Event, 'build-e', storage, reload)
})
resetPreloadReloadStateForTests()
const chunkMissing = (): Promise<never> => Promise.reject(new Error('Failed to fetch dynamically imported module'))
await assert.rejects(() => vitePreload(recovered, chunkMissing), /Failed to fetch dynamically imported module/,
  'the dynamic import failure must stay rejected')
assert.equal(reloads, beforeBlocked + 1, 'the same failure also triggers the one-shot recovery reload')
assert.equal(isPreloadReloading(), true)

// After the one-shot reload already happened, the next failure stays rejected
// and the renderer error boundary offers manual recovery.
await assert.rejects(() => vitePreload(recovered, chunkMissing), /Failed to fetch dynamically imported module/)
assert.equal(reloads, beforeBlocked + 1, 'no second automatic reload')
assert.equal(isPreloadReloading(), false)

console.log('preload-recovery: ok')
