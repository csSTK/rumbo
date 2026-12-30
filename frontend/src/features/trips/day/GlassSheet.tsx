import { useTranslation } from 'react-i18next'
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useDesktopLayout } from '../../../shared/styles/layout'
import { rubberBand } from './rubberBand'
import { animateSpring, detents, type Snap, snapHeights, snapTarget, stepSnap } from './sheetSnap'
import './sheet.css'

/** Largest share of the viewport 'full' keeps free for the trip header. */
const MAX_HEADER_RESERVE = 0.25

/** Quiet time after the last panel resize before the map inset is reported again (the panel width transition is --duration-base). */
const WIDTH_SETTLE_MS = 120

/** The drag handle (--size-touch): the sheet never gets shorter. */
const HANDLE_HEIGHT = 44

const SHEET_SPRING = { response: 0.3, damping: 0.8 }

/** Wait this long after the last header size change before re-reporting the map inset. */
const INSET_DEBOUNCE_MS = 150

function reducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

/**
 * Glass sheet over the map with a drag handle and peek / half / full snap points.
 * The height follows the pointer 1:1 while dragging; on release a spring continues
 * at the finger's velocity toward the snap point the flick is heading for.
 * Any new touch interrupts a running animation from its current height.
 */
export function GlassSheet({
  label,
  children,
  onInsetChange,
  snap: requestedSnap,
  onSnapChange,
  aboveBar = false,
  widthKey,
}: {
  label: string
  children: ReactNode
  /** Snap point the parent asks for (the tab bar's Plan / Map); the user can still drag elsewhere. */
  snap?: Snap
  /** Called whenever the resting snap point changes (drag, handle, or a requested snap). */
  onSnapChange?: (snap: Snap) => void
  /** Phone tab bar is shown: the sheet floats above it instead of sitting on the screen edge. */
  aboveBar?: boolean
  /** How much of the map the sheet covers: bottom px on phones (the snap height), left px in the desktop panel. */
  onInsetChange?: (inset: { bottom: number; left: number }) => void
  /** Desktop: changes when the panel is resized (expand toggle); the inset is reported again once the width settled. */
  widthKey?: unknown
}) {
  const { t } = useTranslation('day')
  const desktop = useDesktopLayout()
  const sheet = useRef<HTMLElement>(null)
  const [snap, setSnap] = useState<Snap>(requestedSnap ?? 'half')
  const height = useRef(snapHeights(window.innerHeight).half)
  const velocity = useRef(0)
  const cancel = useRef<(() => void) | null>(null)
  const drag = useRef<{ startY: number; startHeight: number; samples: [number, number][] } | null>(null)

  // Full leaves the trip header and the tab bar clearance free (measured, so short phones work). The page holding
  // the sheet starts below the sync panel, so its top is not room for the sheet either.
  const heights = useCallback(() => {
    const el = sheet.current
    if (!el || desktop) return snapHeights(window.innerHeight)
    const rect = el.getBoundingClientRect()
    const clearance = aboveBar && rect.height > 0 ? Math.max(0, window.innerHeight - rect.bottom) : 0
    const page = el.parentElement
    const top = Math.max(0, page?.getBoundingClientRect().top ?? 0)
    const header = page?.querySelector('.trip-page__header')?.getBoundingClientRect().bottom ?? 0
    // A sheet already at full height still reports its own bottom; the offset is stable (fixed bottom).
    // The header's reserve is bounded so a tall header (desktop-style wrapping) cannot collapse peek, half
    // and full into one height; the phone header is a compact fixed-height bar, so 'full' sits just below it.
    const headerReserve = Math.min(Math.max(0, header - top), window.innerHeight * MAX_HEADER_RESERVE)
    const fit = (reserve: number) => snapHeights(window.innerHeight, Math.min(top + reserve + clearance, window.innerHeight - HANDLE_HEIGHT))
    const heights = fit(headerReserve)
    // A short page (the sync panel above it) leaves no detent above half, so the sheet rests right under the header and floating buttons marked data-sheet-clear (stacked at the page top) would sit
    // under the sheet then. Only in that case the sheet's top bound goes down to the buttons' bottom edge.
    if (heights.full - heights.half > 1) return heights
    const buttons = [...(page?.querySelectorAll('[data-sheet-clear]') ?? [])].map((b) => b.getBoundingClientRect().bottom)
    return fit(Math.max(headerReserve, Math.max(0, ...buttons) - top))
  }, [desktop, aboveBar])

  const apply = useCallback((h: number) => {
    height.current = h
    if (sheet.current) sheet.current.style.height = `${h}px`
  }, [])

  const settled = useRef<(() => void) | null>(null)

  const goTo = useCallback(
    (target: Snap, initialVelocity = 0) => {
      cancel.current?.()
      cancel.current = null
      setSnap(target)
      const to = heights()[target]
      if (reducedMotion()) {
        apply(to)
        settled.current?.()
        return
      }
      cancel.current = animateSpring(
        height.current,
        to,
        initialVelocity,
        SHEET_SPRING,
        (value, v) => {
          apply(value)
          velocity.current = v
        },
        () => {
          cancel.current = null
          settled.current?.()
        },
      )
    },
    [apply, heights],
  )

  const snapRef = useRef(snap)
  snapRef.current = snap

  // Initial height before first paint; unmount cancels a running spring.
  // In the desktop side panel the sheet fills the panel: no inline height, no snap points.
  useLayoutEffect(() => {
    if (desktop) {
      if (sheet.current) sheet.current.style.height = ''
    } else {
      apply(heights()[snapRef.current])
    }
    return () => {
      cancel.current?.()
      cancel.current = null
    }
  }, [apply, desktop, heights])

  // A new requested snap point (tab bar) moves the sheet there, unless it is already there.
  useEffect(() => {
    if (requestedSnap && requestedSnap !== snapRef.current) goTo(requestedSnap)
  }, [requestedSnap, goTo])

  const reportSnap = useRef(onSnapChange)
  reportSnap.current = onSnapChange
  useEffect(() => reportSnap.current?.(snap), [snap])

  // Keep the current snap height on viewport changes, unless an animation or drag is running.
  useEffect(() => {
    const onResize = () => {
      if (desktop || cancel.current || drag.current) return
      apply(heights()[snapRef.current])
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [apply, desktop, heights])

  // Report the resting snap height (not the animated one), so the map refits once per snap.
  const reportInset = useRef(onInsetChange)
  reportInset.current = onInsetChange
  const lastInset = useRef<string>('')
  const reportedWidth = useRef(0)
  const report = useCallback(
    (onlyIfChanged = false) => {
      const el = sheet.current
      if (desktop) reportedWidth.current = Math.round(el?.getBoundingClientRect().width ?? 0)
      const inset = desktop
        ? { bottom: 0, left: reportedWidth.current }
        : {
            // The sheet may sit above the tab bar: the map is covered by its height plus that clearance.
            bottom: Math.round(
              heights()[snapRef.current] +
                (aboveBar && el ? Math.max(0, window.innerHeight - el.getBoundingClientRect().bottom) : 0),
            ),
            left: 0,
          }
      const key = `${inset.bottom}/${inset.left}`
      if (onlyIfChanged && key === lastInset.current) return
      lastInset.current = key
      reportInset.current?.(inset)
    },
    [desktop, aboveBar, heights],
  )
  // A spring that ends after a header change reports the inset then (see goTo).
  settled.current = () => report(true)

  // The trip header can change height (padding transition), and so can the page (the sync panel above it opens,
  // collapses or goes away, without a window resize): re-apply the current snap. A running spring is retargeted from its current
  // height and velocity (interruptible); a drag re-measures on release (goTo). The map inset is
  // re-reported once the header settles (debounced), only when it changed.
  useEffect(() => {
    const page = sheet.current?.parentElement
    if (desktop || !page || typeof ResizeObserver === 'undefined') return
    const header = page.querySelector('.trip-page__header')
    let timer: ReturnType<typeof setTimeout> | undefined
    const remeasure = () => {
      if (drag.current) return
      if (cancel.current) goTo(snapRef.current, velocity.current)
      else apply(heights()[snapRef.current])
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (!drag.current && !cancel.current) report(true)
      }, INSET_DEBOUNCE_MS)
    }
    const observer = new ResizeObserver(remeasure)
    observer.observe(page)
    if (header) observer.observe(header)
    // Floating buttons that come and go (their data loads later, a chat or import hides one) change the room the sheet leaves.
    const children = typeof MutationObserver === 'undefined' ? null : new MutationObserver(remeasure)
    children?.observe(page, { childList: true })
    return () => {
      clearTimeout(timer)
      observer.disconnect()
      children?.disconnect()
    }
  }, [apply, desktop, heights, goTo, report, aboveBar])

  useLayoutEffect(() => {
    report()
  }, [snap, report])

  // The desktop panel animates its width: report the inset once the new width settled (at once without motion).
  // A ResizeObserver covers every case (a capped width that does not change fires nothing, so nothing is reported).
  useEffect(() => {
    const panel = sheet.current?.parentElement
    if (!desktop || widthKey === undefined || !panel) return
    const measure = () => {
      const width = Math.round(sheet.current?.getBoundingClientRect().width ?? 0)
      if (width === reportedWidth.current) return
      reportedWidth.current = width
      reportInset.current?.({ bottom: 0, left: width })
    }
    if (reducedMotion()) {
      measure()
      return
    }
    if (typeof ResizeObserver === 'undefined') {
      measure()
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new ResizeObserver(() => {
      clearTimeout(timer)
      timer = setTimeout(measure, WIDTH_SETTLE_MS)
    })
    observer.observe(panel)
    return () => {
      clearTimeout(timer)
      observer.disconnect()
    }
  }, [desktop, widthKey])

  /** A tap on the handle goes to the next taller detent, from the tallest back to the smallest. */
  const cycle = () => {
    const h = heights()
    goTo(stepSnap(h, snap, 1) ?? detents(h)[0])
  }

  function onPointerDown(e: React.PointerEvent<HTMLButtonElement>) {
    cancel.current?.() // grab the sheet mid-flight; continue from where it is
    cancel.current = null
    e.currentTarget.setPointerCapture?.(e.pointerId)
    drag.current = { startY: e.clientY, startHeight: height.current, samples: [[e.timeStamp, e.clientY]] }
  }

  function onPointerMove(e: React.PointerEvent<HTMLButtonElement>) {
    const d = drag.current
    if (!d) return
    d.samples = [...d.samples.slice(-4), [e.timeStamp, e.clientY] as [number, number]]
    const { peek, full } = heights()
    // past peek / full the sheet resists (rubber band); release springs it back
    apply(rubberBand(d.startHeight + (d.startY - e.clientY), peek, full, window.innerHeight * 0.3))
  }

  function onPointerUp(e: React.PointerEvent<HTMLButtonElement>) {
    const d = drag.current
    drag.current = null
    if (!d) return
    const moved = Math.abs(e.clientY - d.startY)
    if (moved < 4) {
      // a tap on the handle cycles to the next snap point
      cycle()
      return
    }
    const first = d.samples[0]
    const last = d.samples[d.samples.length - 1]
    const dt = (last[0] - first[0]) / 1000
    const v = dt > 0 ? (first[1] - last[1]) / dt : 0 // upward finger = growing height
    goTo(snapTarget(heights(), height.current, v), v)
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    const next = stepSnap(heights(), snap, e.key === 'ArrowUp' ? 1 : -1)
    if (!next) return
    goTo(next)
    e.preventDefault()
  }

  return (
    <section
      ref={sheet}
      className="glass-sheet"
      aria-label={label}
      data-snap={desktop ? 'full' : snap}
      data-layout={desktop ? 'desktop' : 'phone'}
      data-bar={!desktop && aboveBar ? 'true' : undefined}
    >
      {!desktop && (
        <button
          type="button"
          className="glass-sheet__handle"
          aria-label={t('sheet.resize')}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => {
            drag.current = null
            goTo(snap)
          }}
          onKeyDown={onKeyDown}
          // taps are handled on pointerup; keyboard Enter/Space still cycles
          onClick={(e) => {
            if (e.detail === 0) cycle()
          }}
        >
          <span className="glass-sheet__grip" />
        </button>
      )}
      <div className="glass-sheet__body" data-scroll-root data-scroll={!desktop && snap === 'peek' ? 'off' : 'on'}>
        {children}
      </div>
    </section>
  )
}
