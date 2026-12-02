import { type MutableRefObject } from 'react'
import { ModelSourceSettings, type ModelSourceOpenTarget } from './ModelSourceSettings'

export function CodexModelSettings({ onModelsChanged, navigationGuard, initialTarget, hideTitle }: {
  onModelsChanged: () => Promise<void>
  navigationGuard: MutableRefObject<(() => boolean) | null>
  initialTarget?: ModelSourceOpenTarget
  hideTitle?: boolean
}): JSX.Element {
  return <ModelSourceSettings onModelsChanged={onModelsChanged} navigationGuard={navigationGuard} initialTarget={initialTarget} hideTitle={hideTitle} />
}
