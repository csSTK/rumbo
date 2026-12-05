export type Snap = 'peek' | 'half' | 'full'

export const SNAPS: Snap[] = ['peek', 'half', 'full']

/**
 * Visible sheet heights in px for a viewport of `viewport` px. `reserved` is the space the sheet must
 * leave free (trip header above, tab bar clearance below): 'full' is exactly viewport - reserved: just below the compact header and above the tab bar.
 */
export function snapHeights(viewport: number, reserved = 0): Record<Snap, number> {
  const full = Math.max(0, viewport - reserved)
  return {
    peek: Math.min(176, viewport * 0.3, full),
    half: Math.min(viewport * 0.5, full),
    full,
  }
}

/** Where a gesture released at `velocity` px/s comes to rest (Apple's deceleration projection). */
export function project(velocity: number, decelerationRate = 0.998): number {
  return ((velocity / 1000) * decelerationRate) / (1 - decelerationRate)
}

/**
 * Snap point nearest to where the flick is heading.
 * `velocity` is the rate of change of the sheet height (positive = growing).
 */
export function snapTarget(heights: Record<Snap, number>, height: number, velocity: number): Snap {
  const projected = height + project(velocity)
  return SNAPS.reduce((best, s) =>
    Math.abs(heights[s] - projected) < Math.abs(heights[best] - projected) ? s : best,
  )
}

export interface SpringOptions {
  /** Seconds to reach the target (Apple's "response"). */
  response: number
  /** 1 = no overshoot. */
  damping: number
}

/**
 * Animate a number with a spring from its current value and velocity, so a new
 * target (an interrupt) continues smoothly. Returns a cancel function.
 */
export function animateSpring(
  from: number,
  to: number,
  velocity: number,
  { response, damping }: SpringOptions,
  onUpdate: (value: number, velocity: number) => void,
  onDone: () => void,
): () => void {
  const omega = (2 * Math.PI) / response
  const k = omega * omega
  const c = 2 * damping * omega
  let x = from
  let v = velocity
  let last = performance.now()
  let frame = requestAnimationFrame(step)

  function step(now: number) {
    let remaining = Math.min((now - last) / 1000, 0.05)
    last = now
    while (remaining > 0) {
      const dt = Math.min(remaining, 1 / 240)
      v += (-k * (x - to) - c * v) * dt
      x += v * dt
      remaining -= dt
    }
    if (Math.abs(x - to) < 0.5 && Math.abs(v) < 5) {
      onUpdate(to, 0)
      onDone()
      return
    }
    onUpdate(x, v)
    frame = requestAnimationFrame(step)
  }

  return () => cancelAnimationFrame(frame)
}
