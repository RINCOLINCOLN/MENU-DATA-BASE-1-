import { useEffect } from 'react'

/**
 * In-app confirmation dialog.
 *
 * window.confirm() is suppressed (or returns false) in an installed
 * standalone PWA on iOS/Android, so a `confirm()`-guarded handler silently
 * does nothing on a phone. This replaces it with a real, tappable dialog
 * that uses the dashboard's own design tokens.
 */
export default function ConfirmDialog({
  open,
  title = 'Are you sure?',
  message,
  confirmLabel = 'Delete',
  cancelLabel = 'Cancel',
  busy = false,
  onConfirm,
  onCancel,
}) {
  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape' && !busy) onCancel?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, busy, onCancel])

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      onClick={() => { if (!busy) onCancel?.() }}
    >
      <div
        className="bg-brand-surface rounded-2xl w-full max-w-sm p-5 shadow-2xl border border-brand-border/50 scale-in"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <div className="shrink-0 w-10 h-10 rounded-full bg-red-500/15 flex items-center justify-center text-red-400 text-lg">
            ⚠
          </div>
          <div className="min-w-0">
            <h3 className="text-base font-bold text-brand-text">{title}</h3>
            {message && <p className="text-sm text-brand-muted mt-1.5 leading-relaxed">{message}</p>}
          </div>
        </div>
        <div className="flex gap-2 mt-5">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="flex-1 btn-secondary py-3 min-h-[44px] disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className="flex-1 btn-danger py-3 min-h-[44px] disabled:opacity-60"
          >
            {busy ? 'Deleting…' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
