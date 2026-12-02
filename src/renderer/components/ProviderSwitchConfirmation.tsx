import { useEffect, useRef } from 'react'
import type { ProviderSwitchPreflight } from '@shared/providerSwitch'

export function ProviderSwitchConfirmation({ preflight, busy, error, onCancel, onConfirm }: {
  preflight: ProviderSwitchPreflight
  busy: boolean
  error: string
  onCancel: () => void
  onConfirm: () => void
}): JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialogRef.current?.showModal() }, [])
  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay history-confirm-overlay"
      aria-labelledby="provider-switch-title"
      aria-describedby="provider-switch-warning"
      onCancel={event => { event.preventDefault(); if (!busy) onCancel() }}
      onClick={event => { if (event.target === event.currentTarget && !busy) onCancel() }}
    >
      <div className="loading-modal history-confirm-modal">
        <div className="loading-modal-title" id="provider-switch-title">切换模型并继续当前会话</div>
        <div className="loading-modal-note">不同 provider 的上下文格式不同，需要先整理当前会话，再交给目标模型继续。</div>
        <div className="fork-compact-notice" id="provider-switch-warning" aria-live="polite">
          <strong>切换前会整理当前上下文，可能需要一点时间。</strong>
          <p>当前会话不会中断，后续回复由目标模型继续；需要更早的原始材料时，仍可回到当前会话查询。</p>
        </div>
        <div className="loading-modal-note">取消不会调用模型，也不会更改当前模型。</div>
        {error && <p className="loading-modal-note" role="alert">{error}</p>}
        <div className="rewind-actions">
          <button className="loading-modal-cancel" autoFocus disabled={busy} onClick={onCancel}>取消</button>
          <button className="fork-btn fork-btn-primary" disabled={busy} onClick={onConfirm}>{busy ? '正在切换…' : '切换并继续'}</button>
        </div>
      </div>
    </dialog>
  )
}
