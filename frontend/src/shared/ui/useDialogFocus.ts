import { type RefObject, useEffect, useRef } from 'react'

export const FOCUSABLE = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  'iframe',
  'audio[controls]',
  'video[controls]',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ')

/** True when the element can actually take focus: not hidden, inert or inside a disabled fieldset. */
export function isFocusable(el: HTMLElement, root: HTMLElement): boolean {
  if (el.hidden || el.closest('[inert]') || el.closest('fieldset[disabled]')) return false
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    if (style.display === 'none' || style.visibility === 'hidden') return false
    if (node === root) break
  }
  return true
}

/** Dialogs currently open, last = topmost. Only the topmost one handles keys. */
const stack: symbol[] = []

function makeGuard(): HTMLElement {
  const g = document.createElement('span')
  g.tabIndex = 0
  g.setAttribute('data-focus-guard', '')
  g.setAttribute('aria-hidden', 'true')
  g.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0;pointer-events:none'
  return g
}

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
    const id = Symbol('dialog')
    stack.push(id)
    const items = () =>
      root
        ? [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
            (el) => !el.hasAttribute('data-focus-guard') && isFocusable(el, root),
          )
        : []
    // Guards catch Tab leaving the dialog from places that never fire keydown here (an iframe).
    const startGuard = makeGuard()
    const endGuard = makeGuard()
    root?.prepend(startGuard)
    root?.append(endGuard)
    const onGuard = (to: 'first' | 'last') => () => {
      const list = items()
      if (list.length === 0) return
      list[to === 'first' ? 0 : list.length - 1].focus()
    }
    const onStart = onGuard('last')
    const onEnd = onGuard('first')
    startGuard.addEventListener('focus', onStart)
    endGuard.addEventListener('focus', onEnd)
    const first = initialRef.current?.current ?? items()[0]
    if (first) first.focus()
    else if (root) {
      root.tabIndex = -1
      root.focus()
    }

    const onKey = (e: KeyboardEvent) => {
      if (stack[stack.length - 1] !== id) return
      if (e.key === 'Escape') {
        // An inner widget (combobox, popover) marked data-dialog-escape handles Escape itself first.
        if (e.target instanceof Element && e.target.closest('[data-dialog-escape]')) return
        e.stopPropagation()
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
    // Capture phase so Escape never reaches other document listeners (chat, planner sheets).
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      const i = stack.indexOf(id)
      if (i >= 0) stack.splice(i, 1)
      startGuard.remove()
      endGuard.remove()
      if (opener?.isConnected) opener.focus()
    }
  }, [ref, active])
}
