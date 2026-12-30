import { type ReactNode, type PointerEvent, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { rubberBand } from './rubberBand'
import { animateSpring, project } from './sheetSnap'
import { useDialogFocus } from './useDialogFocus'
import './sheet.css'

const SETTLE = { response: 0.35, damping: 1 }
/** Share of the sheet height past which a slow release still dismisses. */
const DISMISS_FRACTION = 0.3

function reducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

interface SheetProps {
  /** Accessible name of the dialog. */
  label: string
  onClose: () => void
  /** False (while a save runs): Escape, the backdrop and a swipe do nothing; a swipe springs back. Default true. */
  dismissible?: boolean
  /** Element that gets focus first; defaults to the first focusable element. */
  initialFocus?: React.RefObject<HTMLElement | null>
  children: ReactNode
}

/**
 * Modal bottom sheet: focus trap, Escape and focus restore (useDialogFocus), a backdrop that
 * closes it, and a grabber that drags the sheet down to dismiss. The drag follows the pointer
 * 1:1 downwards, rubber-bands upwards and settles with a spring (instantly under reduced motion).
 */
export function Sheet({ label, onClose, dismissible = true, initialFocus, children }: SheetProps) {
  const panel = useRef<HTMLDivElement>(null)
  const drag = useRef<{ startY: number; offset: number; velocity: number; time: number } | null>(
    null,
  )
  const cancel = useRef<(() => void) | null>(null)
  const offsetRef = useRef(0)

  // A dismiss spring still running when the sheet unmounts (Escape, backdrop) must not call onClose again.
  useEffect(() => () => cancel.current?.(), [])

  useDialogFocus(panel, { onClose: () => dismissible && onClose(), initialFocus })

  function apply(offset: number) {
    offsetRef.current = offset
    if (panel.current) panel.current.style.transform = `translateY(${offset}px)`
  }

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    cancel.current?.()
    e.currentTarget.setPointerCapture?.(e.pointerId)
    drag.current = { startY: e.clientY, offset: offsetRef.current, velocity: 0, time: e.timeStamp }
  }

  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d) return
    const next = rubberBand(d.offset + (e.clientY - d.startY), 0, Infinity, 120)
    const dt = e.timeStamp - d.time
    if (dt > 0) d.velocity = ((next - offsetRef.current) / dt) * 1000
    d.time = e.timeStamp
    apply(next)
  }

  function onPointerUp() {
    const d = drag.current
    drag.current = null
    if (!d) return
    const height = panel.current?.offsetHeight ?? 0
    const projected = offsetRef.current + project(d.velocity)
    const dismiss = dismissible && projected > height * DISMISS_FRACTION && offsetRef.current > 0
    const target = dismiss ? Math.max(height, 1) : 0
    if (reducedMotion()) {
      if (dismiss) onClose()
      else apply(0)
      return
    }
    cancel.current = animateSpring(
      offsetRef.current,
      target,
      d.velocity,
      SETTLE,
      (value) => apply(value),
      () => {
        if (dismiss) onClose()
      },
    )
  }

  // Portal to body: a fixed ancestor (the desktop trip panel) forms a stacking context that would
  // keep the backdrop below rail, map controls and toasts.
  return createPortal(
    <div className="sheet-backdrop" onClick={() => dismissible && onClose()}>
      <div
        ref={panel}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-label={label}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="sheet__grabber"
          data-testid="sheet-grabber"
          aria-hidden="true"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        />
        {children}
      </div>
    </div>,
    document.body,
  )
}
