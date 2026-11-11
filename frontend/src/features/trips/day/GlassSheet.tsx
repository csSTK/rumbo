import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useDesktopLayout } from '../../../shared/styles/layout'
import { rubberBand } from './rubberBand'
import { animateSpring, SNAPS, type Snap, snapHeights, snapTarget } from './sheetSnap'
import './sheet.css'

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
}: {
  label: string
  children: ReactNode
  /** How much of the map the sheet covers: bottom px on phones (the snap height), left px in the desktop panel. */
  onInsetChange?: (inset: { bottom: number; left: number }) => void
}) {
  const desktop = useDesktopLayout()
  const sheet = useRef<HTMLElement>(null)
  const [snap, setSnap] = useState<Snap>('half')
  const height = useRef(snapHeights(window.innerHeight).half)
  const velocity = useRef(0)
  const cancel = useRef<(() => void) | null>(null)
  const drag = useRef<{ startY: number; startHeight: number; samples: [number, number][] } | null>(null)

  const apply = useCallback((h: number) => {
    height.current = h
    if (sheet.current) sheet.current.style.height = `${h}px`
  }, [])

  const goTo = useCallback(
    (target: Snap, initialVelocity = 0) => {
      cancel.current?.()
      setSnap(target)
      const to = snapHeights(window.innerHeight)[target]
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
    [apply],
  )

  const snapRef = useRef(snap)
  snapRef.current = snap

  // Initial height before first paint; unmount cancels a running spring.
  // In the desktop side panel the sheet fills the panel: no inline height, no snap points.
  useLayoutEffect(() => {
    if (desktop) {
      if (sheet.current) sheet.current.style.height = ''
    } else {
      apply(snapHeights(window.innerHeight)[snapRef.current])
    }
    return () => cancel.current?.()
  }, [apply, desktop])

  // Keep the current snap height on viewport changes, unless an animation or drag is running.
  useEffect(() => {
    const onResize = () => {
      if (desktop || cancel.current || drag.current) return
      apply(snapHeights(window.innerHeight)[snapRef.current])
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [apply, desktop])

  // Report the resting snap height (not the animated one), so the map refits once per snap.
  const reportInset = useRef(onInsetChange)
  reportInset.current = onInsetChange
  useLayoutEffect(() => {
    if (desktop) {
      reportInset.current?.({ bottom: 0, left: Math.round(sheet.current?.getBoundingClientRect().width ?? 0) })
    } else {
      reportInset.current?.({ bottom: Math.round(snapHeights(window.innerHeight)[snap]), left: 0 })
    }
  }, [desktop, snap])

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
    const { peek, full } = snapHeights(window.innerHeight)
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
    goTo(snapTarget(snapHeights(window.innerHeight), height.current, v), v)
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
    >
      {!desktop && (
        <button
          type="button"
          className="glass-sheet__handle"
          aria-label="Resize sheet"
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
