import './styles.css'
import './commentStyles.css'
import { applyColorTheme } from './colorTheme'
import { isPreloadReloading, recoverFromPreloadError } from './preloadRecovery'

// Lazy chunks here are covered by the same one-shot recovery as the main window;
// the failure must stay visible to Vite instead of resolving `undefined`.
window.addEventListener('vite:preloadError', (event) => {
  recoverFromPreloadError(event, import.meta.url)
})

const refreshColorTheme = () => { void window.uniagent.getDetailWindow().then(initial => applyColorTheme(initial.theme)).catch(() => {}) }
refreshColorTheme()
const stopColorTheme = window.uniagent.onUniAgentManagementChanged(resource => {
  if (resource === 'settings') refreshColorTheme()
})
window.addEventListener('pagehide', stopColorTheme, { once: true })

// Paint the existing loading UI before evaluating the conversation renderer.
requestAnimationFrame(() => {
  setTimeout(() => {
    void import('./detailChat').catch(() => {
      // A chunk failure that already triggered recovery must not abort its reload
      // by closing the window; only an unrecoverable failure closes it.
      if (!isPreloadReloading()) window.close()
    })
  }, 0)
})
