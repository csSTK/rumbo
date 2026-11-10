import { type RefObject, useEffect, useRef } from 'react'

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

interface Options {
  /** Called on Escape. May change every render; the latest one is used. */
  onClose: () => void
  /** Element that gets focus first; defaults to the first focusable element in the dialog. */
  initialFocus?: RefObject<HTMLElement | null>
  /** For dialogs that stay mounted while closed. Default true. */
  active?: boolean
}

/**
 * Focus handling for a modal dialog: initial focus, Tab/Shift+Tab trap, Escape closes, and focus
 * returns to the element that opened it. Put `ref` on the dialog element.
 */
export function useDialogFocus(ref: RefObject<HTMLElement | null>, options: Options) {
  const { active = true } = options
  const onCloseRef = useRef(options.onClose)
  onCloseRef.current = options.onClose
  const initialRef = useRef(options.initialFocus)
  initialRef.current = options.initialFocus

  useEffect(() => {
    if (!active) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const root = ref.current
    const items = () =>
      root ? [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => !el.hidden) : []
    const first = initialRef.current?.current ?? items()[0]
    if (first) first.focus()
    else if (root) {
      root.tabIndex = -1
      root.focus()
    }

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseRef.current()
        return
      }
      if (e.key !== 'Tab' || !root) return
      const list = items()
      if (list.length === 0) {
        e.preventDefault()
        return
      }
      const firstEl = list[0]
      const lastEl = list[list.length - 1]
      const current = document.activeElement
      if (!root.contains(current)) {
        e.preventDefault()
        ;(e.shiftKey ? lastEl : firstEl).focus()
      } else if (e.shiftKey && current === firstEl) {
        e.preventDefault()
        lastEl.focus()
      } else if (!e.shiftKey && current === lastEl) {
        e.preventDefault()
        firstEl.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (opener?.isConnected) opener.focus()
    }
  }, [ref, active])
}
