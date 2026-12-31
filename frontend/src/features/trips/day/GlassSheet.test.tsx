import { createRef } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassSheet } from './GlassSheet'
import { snapHeights } from '../../../shared/ui/sheetSnap'

const heights = () => snapHeights(window.innerHeight)
const sheetHeight = () => parseFloat(screen.getByRole('region', { name: 'Test' }).style.height)

function stubReducedMotion(reduce: boolean) {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: reduce && q.includes('reduce'),
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
}

function renderSheet() {
  render(
    <GlassSheet label="Test">
      <p>content</p>
    </GlassSheet>,
  )
  return screen.getByRole('button', { name: 'Resize sheet' })
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('GlassSheet inset', () => {
  it('reports the snap height as the bottom inset and follows the snap', () => {
    stubReducedMotion(true)
    const onInset = vi.fn()
    render(
      <GlassSheet label="Test" onInsetChange={onInset}>
        <p>content</p>
      </GlassSheet>,
    )
    expect(onInset).toHaveBeenLastCalledWith({ bottom: heights().half, left: 0 })
    fireEvent.keyDown(screen.getByRole('button', { name: 'Resize sheet' }), { key: 'ArrowDown' })
    expect(onInset).toHaveBeenLastCalledWith({ bottom: heights().peek, left: 0 })
  })

  it('reports the panel width as the left inset on desktop', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('min-width'),
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 400 } as DOMRect)
    const onInset = vi.fn()
    render(
      <GlassSheet label="Test" onInsetChange={onInset}>
        <p>content</p>
      </GlassSheet>,
    )
    expect(onInset).toHaveBeenLastCalledWith({ bottom: 0, left: 400 })
  })
})

describe('GlassSheet height', () => {
  it('starts at the half snap point', () => {
    stubReducedMotion(false)
    renderSheet()
    expect(sheetHeight()).toBeCloseTo(heights().half)
  })

  it('springs to full and to peek, and stays there', () => {
    stubReducedMotion(false)
    const handle = renderSheet()
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    act(() => void vi.advanceTimersByTime(1500))
    expect(sheetHeight()).toBeCloseTo(heights().full)
    fireEvent.keyDown(handle, { key: 'ArrowDown' })
    fireEvent.keyDown(handle, { key: 'ArrowDown' })
    act(() => void vi.advanceTimersByTime(1500))
    expect(sheetHeight()).toBeCloseTo(heights().peek)
  })

  it('jumps straight to the target with reduced motion', () => {
    stubReducedMotion(true)
    const handle = renderSheet()
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    expect(sheetHeight()).toBeCloseTo(heights().full)
    fireEvent.keyDown(handle, { key: 'ArrowDown' })
    fireEvent.keyDown(handle, { key: 'ArrowDown' })
    expect(sheetHeight()).toBeCloseTo(heights().peek)
  })

  it('a new touch interrupts a running spring at its current height', () => {
    stubReducedMotion(false)
    const handle = renderSheet()
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    act(() => void vi.advanceTimersByTime(80))
    const mid = sheetHeight()
    expect(mid).toBeGreaterThan(heights().half)
    expect(mid).toBeLessThan(heights().full)
    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 300 })
    act(() => void vi.advanceTimersByTime(800))
    expect(sheetHeight()).toBeCloseTo(mid)
  })

  it('rubber-bands past full and springs back on release', () => {
    stubReducedMotion(false)
    const handle = renderSheet()
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    act(() => void vi.advanceTimersByTime(1500))
    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 300, timeStamp: 0 })
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 100, timeStamp: 500 })
    const stretched = sheetHeight()
    expect(stretched).toBeGreaterThan(heights().full)
    expect(stretched).toBeLessThan(heights().full + 200)
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 100, timeStamp: 1000 })
    act(() => void vi.advanceTimersByTime(1500))
    expect(sheetHeight()).toBeCloseTo(heights().full)
  })

  it('rubber-bands below peek', () => {
    stubReducedMotion(false)
    const handle = renderSheet()
    fireEvent.keyDown(handle, { key: 'ArrowDown' })
    fireEvent.keyDown(handle, { key: 'ArrowDown' })
    act(() => void vi.advanceTimersByTime(1500))
    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 300, timeStamp: 0 })
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 400, timeStamp: 500 })
    expect(sheetHeight()).toBeLessThan(heights().peek)
    expect(sheetHeight()).toBeGreaterThan(0)
  })
})

describe('GlassSheet trip header', () => {
  it('full sits just below the compact header', () => {
    stubReducedMotion(true)
    const real = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('trip-page__header') ? ({ bottom: 64 } as DOMRect) : real.call(this)
    })
    const headerRef = createRef<HTMLDivElement>()
    render(
      <div>
        <div className="trip-page__header" ref={headerRef} />
        <GlassSheet label="Test" snap="full" reservedTopRef={headerRef}>
          <p>content</p>
        </GlassSheet>
      </div>,
    )
    expect(sheetHeight()).toBeCloseTo(window.innerHeight - 64)
    expect(sheetHeight()).toBeGreaterThan(window.innerHeight * 0.8)
  })

  it('takes the reserved top from the ref it is given before the header in its page', () => {
    stubReducedMotion(true)
    const real = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('trip-page__header')) return { bottom: 64 } as DOMRect
      if (this.hasAttribute('data-top-ref')) return { bottom: 100 } as DOMRect
      return real.call(this)
    })
    const headerRef = createRef<HTMLDivElement>()
    render(
      <div>
        <div className="trip-page__header" />
        <div data-top-ref="" ref={headerRef} />
        <GlassSheet label="Test" snap="full" reservedTopRef={headerRef}>
          <p>content</p>
        </GlassSheet>
      </div>,
    )
    expect(sheetHeight()).toBeCloseTo(snapHeights(window.innerHeight, 100).full)
  })

  it('still caps full by the header in its page when no ref is given (chat and planner sheets)', () => {
    stubReducedMotion(true)
    const real = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('trip-page__header') ? ({ bottom: 64 } as DOMRect) : real.call(this)
    })
    render(
      <div>
        <div className="trip-page__header" />
        <GlassSheet label="Test" snap="full">
          <p>content</p>
        </GlassSheet>
      </div>,
    )
    expect(sheetHeight()).toBeCloseTo(window.innerHeight - 64)
  })

  it('bounds the reserved header height so peek, half and full stay distinct under a tall header', () => {
    stubReducedMotion(true)
    const real = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('trip-page__header') ? ({ bottom: window.innerHeight * 0.66 } as DOMRect) : real.call(this)
    })
    const headerRef = createRef<HTMLDivElement>()
    render(
      <div>
        <div className="trip-page__header" ref={headerRef} />
        <GlassSheet label="Test" reservedTopRef={headerRef}>
          <p>content</p>
        </GlassSheet>
      </div>,
    )
    const handle = screen.getByRole('button', { name: 'Resize sheet' })
    const half = sheetHeight()
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    const full = sheetHeight()
    expect(full).toBeGreaterThan(half + 40)
    fireEvent.keyDown(handle, { key: 'ArrowDown' })
    fireEvent.keyDown(handle, { key: 'ArrowDown' })
    expect(sheetHeight()).toBeLessThan(half)
  })

  function renderWithHeader(onInset?: (i: { bottom: number; left: number }) => void, startSnap: 'half' | 'full' = 'full') {
    const state = { bottom: 180, fire: undefined as (() => void) | undefined }
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { state.fire = cb }
      observe() {}
      disconnect() {}
    })
    const real = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('trip-page__header') ? ({ bottom: state.bottom } as DOMRect) : real.call(this)
    })
    const headerRef = createRef<HTMLDivElement>()
    render(
      <div>
        <div className="trip-page__header" ref={headerRef} />
        <GlassSheet label="Test" snap={startSnap} onInsetChange={onInset} reservedTopRef={headerRef}>
          <p>content</p>
        </GlassSheet>
      </div>,
    )
    return state
  }

  it('re-applies the snap after a running spring when the header changed meanwhile', () => {
    stubReducedMotion(false)
    const state = renderWithHeader(undefined, 'half')
    fireEvent.keyDown(screen.getByRole('button', { name: 'Resize sheet' }), { key: 'ArrowUp' })
    act(() => void vi.advanceTimersByTime(80))
    expect(sheetHeight()).toBeLessThan(snapHeights(window.innerHeight, 180).full)
    state.bottom = 100
    act(() => state.fire?.())
    act(() => void vi.advanceTimersByTime(2000))
    expect(sheetHeight()).toBeCloseTo(snapHeights(window.innerHeight, 100).full)
  })

  it('re-measures the header on release when it changed during a drag', () => {
    stubReducedMotion(false)
    const state = renderWithHeader()
    act(() => void vi.advanceTimersByTime(2000))
    const handle = screen.getByRole('button', { name: 'Resize sheet' })
    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 300, timeStamp: 0 })
    state.bottom = 100
    act(() => state.fire?.())
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 290, timeStamp: 50 })
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 290, timeStamp: 3000 })
    act(() => void vi.advanceTimersByTime(2000))
    expect(sheetHeight()).toBeCloseTo(snapHeights(window.innerHeight, 100).full)
  })

  it('reports the new map inset once after a header resize at full', () => {
    stubReducedMotion(true)
    const onInset = vi.fn()
    const state = renderWithHeader(onInset)
    expect(onInset).toHaveBeenLastCalledWith({ bottom: Math.round(snapHeights(window.innerHeight, 180).full), left: 0 })
    onInset.mockClear()
    state.bottom = 100
    act(() => state.fire?.())
    act(() => state.fire?.())
    expect(onInset).not.toHaveBeenCalled() // debounced, not per observer call
    act(() => void vi.advanceTimersByTime(300))
    expect(onInset).toHaveBeenCalledTimes(1)
    expect(onInset).toHaveBeenLastCalledWith({ bottom: Math.round(snapHeights(window.innerHeight, 100).full), left: 0 })
  })

  it('reports the inset on release after a header change during a drag with reduced motion', () => {
    stubReducedMotion(true)
    const onInset = vi.fn()
    const state = renderWithHeader(onInset)
    const handle = screen.getByRole('button', { name: 'Resize sheet' })
    fireEvent.pointerDown(handle, { pointerId: 1, clientY: 300, timeStamp: 0 })
    fireEvent.pointerMove(handle, { pointerId: 1, clientY: 290, timeStamp: 50 })
    onInset.mockClear()
    state.bottom = 100
    act(() => state.fire?.())
    act(() => void vi.advanceTimersByTime(300))
    expect(onInset).not.toHaveBeenCalled()
    fireEvent.pointerUp(handle, { pointerId: 1, clientY: 290, timeStamp: 3000 })
    expect(onInset).toHaveBeenCalledTimes(1)
    expect(onInset).toHaveBeenLastCalledWith({ bottom: Math.round(snapHeights(window.innerHeight, 100).full), left: 0 })
  })

  it('reports nothing for a header change at half', () => {
    stubReducedMotion(true)
    const onInset = vi.fn()
    const state = renderWithHeader(onInset, 'half')
    onInset.mockClear()
    state.bottom = 100
    act(() => state.fire?.())
    act(() => void vi.advanceTimersByTime(300))
    expect(onInset).not.toHaveBeenCalled()
  })

  it('applies a viewport resize after a reduced-motion snap change', () => {
    stubReducedMotion(true)
    const handle = renderSheet()
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    const old = window.innerHeight
    window.innerHeight = 500
    try {
      act(() => void window.dispatchEvent(new Event('resize')))
      expect(sheetHeight()).toBeCloseTo(snapHeights(500).full)
    } finally {
      window.innerHeight = old
    }
  })
})

describe('GlassSheet width changes on desktop', () => {
  let width = 400
  let resize: (() => void) | null = null
  function setup(reduce: boolean) {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('min-width') || (reduce && q.includes('reduce')),
      addEventListener: () => {},
      removeEventListener: () => {},
    }))
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { resize = cb }
      observe() {}
      disconnect() {}
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width }) as DOMRect)
    const onInset = vi.fn()
    const view = (key: boolean) => (
      <GlassSheet label="Test" onInsetChange={onInset} widthKey={key}>
        <p>content</p>
      </GlassSheet>
    )
    const { rerender } = render(view(false))
    return { onInset, change: (key: boolean) => rerender(view(key)) }
  }
  beforeEach(() => { width = 400; resize = null })

  it('reports the new width at once under reduced motion', () => {
    const { onInset, change } = setup(true)
    width = 800
    change(true)
    expect(onInset).toHaveBeenLastCalledWith({ bottom: 0, left: 800 })
  })

  it('reports the settled width once the panel stopped resizing, not for every frame', () => {
    const { onInset, change } = setup(false)
    const calls = onInset.mock.calls.length
    width = 800
    change(true)
    expect(onInset).toHaveBeenCalledTimes(calls)
    width = 600
    act(() => resize?.())
    width = 800
    act(() => { resize?.(); vi.advanceTimersByTime(500) })
    expect(onInset).toHaveBeenCalledTimes(calls + 1)
    expect(onInset).toHaveBeenLastCalledWith({ bottom: 0, left: 800 })
  })

  it('reports nothing when the width did not change (a capped panel)', () => {
    const { onInset, change } = setup(false)
    const calls = onInset.mock.calls.length
    change(true)
    act(() => { resize?.(); vi.advanceTimersByTime(500) })
    expect(onInset).toHaveBeenCalledTimes(calls)
  })
})

describe('GlassSheet in a page made shorter by the sync panel', () => {
  // A 667 px phone: tab bar clearance 88, a header 74 px below the top of its page. `top` is the panel above the page.
  const VIEWPORT = 667
  const CLEARANCE = 88
  const HEADER = 74

  function renderInPage(top: number, onInset?: (i: { bottom: number; left: number }) => void) {
    vi.stubGlobal('innerHeight', VIEWPORT)
    const state = { top, fire: () => {}, observed: [] as Element[] }
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { state.fire = cb }
      observe(el: Element) { state.observed.push(el) }
      disconnect() {}
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('trip-page')) return { top: state.top } as DOMRect
      if (this.classList.contains('trip-page__header')) return { bottom: state.top + HEADER } as DOMRect
      return { bottom: VIEWPORT - CLEARANCE, height: 200 } as DOMRect
    })
    const headerRef = createRef<HTMLDivElement>()
    render(
      <div className="trip-page">
        <div className="trip-page__header" ref={headerRef} />
        <GlassSheet label="Test" aboveBar onInsetChange={onInset} reservedTopRef={headerRef}>
          <p>content</p>
        </GlassSheet>
      </div>,
    )
    const handle = screen.getByRole('button', { name: 'Resize sheet' })
    const sheet = screen.getByRole('region', { name: 'Test' })
    const tap = () => {
      fireEvent.pointerDown(handle, { pointerId: 1, clientY: 300 })
      fireEvent.pointerUp(handle, { pointerId: 1, clientY: 300 })
    }
    const key = (k: string) => fireEvent.keyDown(handle, { key: k })
    return { state, handle, sheet, tap, key }
  }
  const roomBelow = (top: number) => VIEWPORT - top - HEADER - CLEARANCE

  it('keeps every detent as before without a panel', () => {
    stubReducedMotion(true)
    const { key } = renderInPage(0)
    expect(sheetHeight()).toBe(VIEWPORT * 0.5)
    key('ArrowUp')
    expect(sheetHeight()).toBe(roomBelow(0))
  })

  it('limits half and full to the room below the header, and the map inset with them', () => {
    stubReducedMotion(true)
    const onInset = vi.fn()
    const { key } = renderInPage(206, onInset)
    expect(sheetHeight()).toBe(roomBelow(206))
    expect(onInset).toHaveBeenLastCalledWith({ bottom: roomBelow(206) + CLEARANCE, left: 0 })
    key('ArrowDown')
    expect(sheetHeight()).toBe(176)
  })

  it('follows the page when the panel opens and goes away, without a window resize', () => {
    stubReducedMotion(true)
    const onInset = vi.fn()
    const { state, key } = renderInPage(0, onInset)
    key('ArrowUp')
    expect(state.observed).toContain(document.querySelector('.trip-page'))
    state.top = 206
    act(() => state.fire())
    expect(sheetHeight()).toBe(roomBelow(206))
    act(() => void vi.advanceTimersByTime(500))
    expect(onInset).toHaveBeenLastCalledWith({ bottom: roomBelow(206) + CLEARANCE, left: 0 })
    state.top = 0
    act(() => state.fire())
    expect(sheetHeight()).toBe(roomBelow(0))
  })

  it('skips a detent as tall as the next one when cycling and stepping', () => {
    stubReducedMotion(true)
    // half and full are both the room left (299): one detent.
    const { sheet, tap, key } = renderInPage(206)
    expect(sheet).toHaveAttribute('data-snap', 'half')
    tap()
    expect(sheet).toHaveAttribute('data-snap', 'peek')
    tap()
    expect(sheet).toHaveAttribute('data-snap', 'full')
    expect(sheetHeight()).toBe(roomBelow(206))
    key('ArrowDown')
    expect(sheet).toHaveAttribute('data-snap', 'peek')
    key('ArrowUp')
    expect(sheet).toHaveAttribute('data-snap', 'full')
  })

  it('never shrinks below its handle', () => {
    stubReducedMotion(true)
    renderInPage(600)
    expect(sheetHeight()).toBe(44)
  })
})
