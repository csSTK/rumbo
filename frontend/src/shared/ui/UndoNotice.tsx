import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useDesktopLayout } from '../styles/layout'
import './undoNotice.css'

/** How long the notice waits for a tap on Undo before it goes away. */
export const UNDO_NOTICE_MS = 10_000

interface Props {
  /** What was removed, e.g. 'Removed Tent'. */
  message: string
  onUndo: () => void
  /** Called when the time is up (the removal stays) or after Undo. */
  onDismiss: () => void
  durationMs?: number
}

/**
 * A floating status notice with an Undo button for removals that happen on one tap. The owner keeps
 * the removed data and renders this next to the list, so it survives the row going away.
 */
export function UndoNotice({ message, onUndo, onDismiss, durationMs = UNDO_NOTICE_MS }: Props) {
  const { t } = useTranslation('ui')
  const desktop = useDesktopLayout()
  const dismiss = useRef(onDismiss)
  dismiss.current = onDismiss

  useEffect(() => {
    const timer = window.setTimeout(() => dismiss.current(), durationMs)
    return () => window.clearTimeout(timer)
  }, [durationMs, message])

  // In the body: a sheet with a blur or transform would turn `position: fixed` into a position inside itself.
  return createPortal(
    <div className="undo-notice" role="status" data-layout={desktop ? 'desktop' : 'phone'}>
      <p className="undo-notice__text">{message}</p>
      <button type="button" className="undo-notice__button" onClick={onUndo}>
        {t('undo')}
      </button>
    </div>,
    document.body,
  )
}
