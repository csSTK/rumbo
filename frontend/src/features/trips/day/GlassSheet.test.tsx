import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GlassSheet } from './GlassSheet'
import { snapHeights } from './sheetSnap'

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
  vi.useRealTimers()
  vi.unstubAllGlobals()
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
})
