import type { ReactNode } from 'react'
import { UiIcon } from './Icons'
import './assistant.css'
export function AssistantPicker({ enabled, available, disabled, visible = true, extraOptions, onChange, children }: { enabled: boolean; available: boolean; disabled?: boolean; visible?: boolean; extraOptions?: ReactNode; onChange(enabled: boolean): void; children: ReactNode }): JSX.Element {
  if (!visible) return <>{children}</>
  return <>
    <button type="button" role="option" aria-selected={enabled} className={'sb-menu-item sb-sub-opt ' + (enabled ? 'is-sel' : '')} disabled={disabled || !available} title={available ? undefined : '请先在设置中启用个人助手'} onClick={() => onChange(true)}>
      <span className="sb-sub-radio" aria-hidden /><span className="sb-entry-body"><span className="sb-agent-name"><UiIcon name="identity" size={14} /><span className="sb-agent-name-label">个人助手</span></span></span><UiIcon name="check" size={13} className="sb-sub-check" />
    </button>{extraOptions}<div className="sb-menu-sep" />{children}
  </>
}
