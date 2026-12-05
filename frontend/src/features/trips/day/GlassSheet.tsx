import { useTranslation } from 'react-i18next'
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useDesktopLayout } from '../../../shared/styles/layout'
import { rubberBand } from './rubberBand'
import { animateSpring, SNAPS, type Snap, snapHeights, snapTarget } from './sheetSnap'
import './sheet.css'

/** Largest share of the viewport 'full' keeps free for the trip header. */
const MAX_HEADER_RESERVE = 0.25

const SHEET_SPRING = { response: 0.3, damping: 0.8 }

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
}) {
  const { t } = useTranslation('day')
  const desktop = useDesktopLayout()
  const sheet = useRef<HTMLElement>(null)
  const [snap, setSnap] = useState<Snap>(requestedSnap ?? 'half')
  const height = useRef(snapHeights(window.innerHeight).half)
  const velocity = useRef(0)
  const cancel = useRef<(() => void) | null>(null)
  const drag = useRef<{ startY: number; startHeight: number; samples: [number, number][] } | null>(null)

  // Full leaves the trip header and the tab bar clearance free (measured, so short phones work).
  const heights = useCallback(() => {
    const el = sheet.current
    if (!el || desktop) return snapHeights(window.innerHeight)
    const rect = el.getBoundingClientRect()
    const clearance = aboveBar && rect.height > 0 ? Math.max(0, window.innerHeight - rect.bottom) : 0
    const header = el.parentElement?.querySelector('.trip-page__header')?.getBoundingClientRect().bottom ?? 0
    // A sheet already at full height still reports its own bottom; the offset is stable (fixed bottom).
    // The reserve is bounded: a tall header (wrapped links, offline controls) must not collapse
    // peek, half and full into one height; 'full' may then overlap the lower part of the header.
    const reserved = Math.min(Math.max(0, header), window.innerHeight * MAX_HEADER_RESERVE)
    return snapHeights(window.innerHeight, reserved + clearance)
  }, [desktop, aboveBar])

  const apply = useCallback((h: number) => {
    height.current = h
    if (sheet.current) sheet.current.style.height = `${h}px`
  }, [])

  const goTo = useCallback(
    (target: Snap, initialVelocity = 0) => {
      cancel.current?.()
      setSnap(target)
      const to = heights()[target]
      if (reducedMotion()) {
        apply(to)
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
    return () => cancel.current?.()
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

  // The trip header can change height (phone collapse toggle, padding transition): re-apply the
  // current snap so 'full' keeps clearing it, unless an animation or drag is running.
  useEffect(() => {
    const header = sheet.current?.parentElement?.querySelector('.trip-page__header')
    if (desktop || !header || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (cancel.current || drag.current) return
      apply(heights()[snapRef.current])
    })
    observer.observe(header)
    return () => observer.disconnect()
  }, [apply, desktop, heights])

  // Report the resting snap height (not the animated one), so the map refits once per snap.
  const reportInset = useRef(onInsetChange)
  reportInset.current = onInsetChange
  useLayoutEffect(() => {
    if (desktop) {
      reportInset.current?.({ bottom: 0, left: Math.round(sheet.current?.getBoundingClientRect().width ?? 0) })
    } else {
      // The sheet may sit above the tab bar: the map is covered by its height plus that clearance.
      const clearance = aboveBar && sheet.current ? Math.max(0, window.innerHeight - sheet.current.getBoundingClientRect().bottom) : 0
      reportInset.current?.({ bottom: Math.round(heights()[snap] + clearance), left: 0 })
    }
  }, [desktop, snap, aboveBar, heights])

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
      goTo(SNAPS[(SNAPS.indexOf(snap) + 1) % SNAPS.length])
      return
    }
    const first = d.samples[0]
    const last = d.samples[d.samples.length - 1]
    const dt = (last[0] - first[0]) / 1000
    const v = dt > 0 ? (first[1] - last[1]) / dt : 0 // upward finger = growing height
    goTo(snapTarget(heights(), height.current, v), v)
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    const i = SNAPS.indexOf(snap)
    if (e.key === 'ArrowUp' && i < SNAPS.length - 1) goTo(SNAPS[i + 1])
    else if (e.key === 'ArrowDown' && i > 0) goTo(SNAPS[i - 1])
    else return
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
            if (e.detail === 0) goTo(SNAPS[(SNAPS.indexOf(snap) + 1) % SNAPS.length])
          }}
        >
          <span className="glass-sheet__grip" />
        </button>
      )}
      <div className="glass-sheet__body" data-scroll={!desktop && snap === 'peek' ? 'off' : 'on'}>
        {children}
      </div>
    </section>
  )
}
