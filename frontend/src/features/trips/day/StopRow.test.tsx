import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Stop } from '../api'
import { renderWithI18n } from '../../../test/renderWithI18n'
import { etaLabel, StopRow } from './StopRow'

const stop = {
  id: 's1',
  kind: 'attraction',
  place: { name: 'Camping Alfa' },
  planned_arrival: null,
  duration_minutes: null,
} as unknown as Stop

function setup(index: number, count = 3) {
  const onMove = vi.fn()
  const onAnnounce = vi.fn()
  render(
    <ul>
      <StopRow
        stop={stop}
        index={index}
        count={count}
        overnight={false}
        canEdit
        onMove={onMove}
        onRemove={vi.fn()}
        onOpen={vi.fn()}
        rows={{ current: [] }}
        onAnnounce={onAnnounce}
      />
    </ul>,
  )
  return { onMove, onAnnounce }
}

describe('StopRow keyboard reorder', () => {
  it('moves down and announces the new position', async () => {
    const { onMove, onAnnounce } = setup(0)
    screen.getByRole('button', { name: 'Reorder Camping Alfa' }).focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(onMove).toHaveBeenCalledWith(1)
    expect(onAnnounce).toHaveBeenCalledWith('Moved Camping Alfa to position 2 of 3')
  })

  it('does not announce when already at the top', async () => {
    const { onMove, onAnnounce } = setup(0)
    screen.getByRole('button', { name: 'Reorder Camping Alfa' }).focus()
    await userEvent.keyboard('{ArrowUp}')
    expect(onMove).not.toHaveBeenCalled()
    expect(onAnnounce).not.toHaveBeenCalled()
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function setupList() {
  const onMove = vi.fn()
  const onAnnounce = vi.fn()
  const rows = { current: [] as HTMLElement[] }
  const view = render(
    <ul>
      {[0, 1, 2].map((i) => (
        <StopRow
          key={i}
          stop={{ ...stop, id: `s${i}`, place: { name: `Stop ${i}` } } as unknown as Stop}
          index={i}
          count={3}
          overnight={false}
          canEdit
          onMove={i === 0 ? onMove : vi.fn()}
          onRemove={vi.fn()}
          onOpen={vi.fn()}
          rows={rows}
          onAnnounce={onAnnounce}
        />
      ))}
    </ul>,
  )
  // 50px rows with a 10px gap: centres 25, 85, 145
  rows.current.forEach((el, i) => {
    el.getBoundingClientRect = () =>
      ({ top: i * 60, height: 50, bottom: i * 60 + 50 }) as DOMRect
  })
  const grip = screen.getByRole('button', { name: 'Reorder Stop 0' })
  return { onMove, onAnnounce, grip, rows, view }
}

// jsdom has no PointerEvent, so clientY would be dropped
class TestPointerEvent extends MouseEvent {
  pointerId: number
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerId = init.pointerId ?? 0
  }
}

function stubMotion(reduced: boolean) {
  vi.stubGlobal('PointerEvent', TestPointerEvent)
  vi.stubGlobal('matchMedia', () => ({ matches: reduced }))
}

describe('StopRow pointer reorder', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
  afterEach(() => vi.useRealTimers())

  it('drops on the slot under the dragged row and announces it', () => {
    stubMotion(false)
    const { onMove, onAnnounce, grip } = setupList()
    fireEvent.pointerDown(grip, { clientY: 25, pointerId: 1 })
    fireEvent.pointerMove(grip, { clientY: 95, pointerId: 1 })
    fireEvent.pointerUp(grip, { clientY: 95, pointerId: 1 })
    expect(onMove).toHaveBeenCalledWith(1)
    expect(onAnnounce).toHaveBeenCalledWith('Moved Stop 0 to position 2 of 3')
  })

  it('settles with a spring normally', () => {
    stubMotion(false)
    const { grip, rows } = setupList()
    fireEvent.pointerDown(grip, { clientY: 25, pointerId: 1 })
    fireEvent.pointerMove(grip, { clientY: 95, pointerId: 1 })
    fireEvent.pointerUp(grip, { clientY: 95, pointerId: 1 })
    // The drop lands once the reordered list renders (here: the timeout, nothing re-renders).
    act(() => vi.advanceTimersByTime(1100))
    expect(rows.current[0]).toHaveAttribute('data-settling')
  })

  it('snaps without a spring under reduced motion', () => {
    stubMotion(true)
    const raf = vi.spyOn(window, 'requestAnimationFrame')
    const { grip, rows } = setupList()
    fireEvent.pointerDown(grip, { clientY: 25, pointerId: 1 })
    fireEvent.pointerMove(grip, { clientY: 95, pointerId: 1 })
    raf.mockClear()
    fireEvent.pointerUp(grip, { clientY: 95, pointerId: 1 })
    act(() => vi.advanceTimersByTime(1100))
    expect(rows.current[0]).not.toHaveAttribute('data-settling')
    expect(rows.current[0].style.transform).toBe('')
    expect(raf).not.toHaveBeenCalled()
  })

  it('cancels the auto-scroll frame when unmounted mid-drag', () => {
    stubMotion(false)
    const cancel = vi.spyOn(window, 'cancelAnimationFrame')
    const { grip, view } = setupList()
    fireEvent.pointerDown(grip, { clientY: 25, pointerId: 1 })
    fireEvent.pointerMove(grip, { clientY: 95, pointerId: 1 })
    cancel.mockClear()
    view.unmount()
    expect(cancel).toHaveBeenCalled()
  })
})

describe('StopRow drop with a deferred reorder', () => {
  function list(order: number[], onMove: (to: number) => void, rows: { current: HTMLElement[] }) {
    return (
      <ul>
        {order.map((id, i) => (
          <StopRow
            key={id}
            stop={{ ...stop, id: `s${id}`, place: { name: `Stop ${id}` } } as unknown as Stop}
            index={i}
            count={3}
            overnight={false}
            canEdit
            onMove={id === 0 ? onMove : vi.fn()}
            onRemove={vi.fn()}
            onOpen={vi.fn()}
            rows={rows}
            onAnnounce={vi.fn()}
          />
        ))}
      </ul>
    )
  }

  function drag(rows: { current: HTMLElement[] }) {
    rows.current.forEach((el, i) => {
      el.getBoundingClientRect = () => ({ top: i * 60, height: 50, bottom: i * 60 + 50 }) as DOMRect
    })
    const grip = screen.getByRole('button', { name: 'Reorder Stop 0' })
    fireEvent.pointerDown(grip, { clientY: 25, pointerId: 1 })
    fireEvent.pointerMove(grip, { clientY: 95, pointerId: 1 })
    expect(rows.current[1].style.transform).toBe('translateY(-50px)')
    fireEvent.pointerUp(grip, { clientY: 95, pointerId: 1 })
  }

  it('keeps the displaced rows in place until the new order renders', () => {
    stubMotion(true)
    const rows = { current: [] as HTMLElement[] }
    const onMove = vi.fn()
    const view = render(list([0, 1, 2], onMove, rows))
    const second = rows.current[1]
    drag(rows)
    expect(onMove).toHaveBeenCalledWith(1)
    // The reorder is still pending: nothing jumps back.
    expect(second.style.transform).toBe('translateY(-50px)')
    expect(second).toHaveAttribute('data-displacing')
    view.rerender(list([1, 0, 2], onMove, rows))
    expect(second.style.transform).toBe('')
    expect(second).not.toHaveAttribute('data-displacing')
  })

  it('finishes a pending drop when the next drag starts', () => {
    vi.useFakeTimers()
    try {
      stubMotion(false)
      const rows = { current: [] as HTMLElement[] }
      render(list([0, 1, 2], vi.fn(), rows))
      drag(rows)
      const second = rows.current[1]
      // The reorder has not rendered yet; grab the same grip again.
      const grip = screen.getByRole('button', { name: 'Reorder Stop 0' })
      fireEvent.pointerDown(grip, { clientY: 25, pointerId: 1 })
      expect(second.style.transform).toBe('')
      fireEvent.pointerMove(grip, { clientY: 35, pointerId: 1 })
      expect(rows.current[0].style.transform).toBe('translateY(10px)')
      vi.advanceTimersByTime(1100)
      expect(rows.current[0].style.transform).toBe('translateY(10px)')
      expect(rows.current[0]).not.toHaveAttribute('data-settling')
    } finally {
      vi.useRealTimers()
    }
  })

  it('lands anyway when the reorder never arrives', () => {
    vi.useFakeTimers()
    try {
      stubMotion(true)
      const rows = { current: [] as HTMLElement[] }
      render(list([0, 1, 2], vi.fn(), rows))
      drag(rows)
      expect(rows.current[1].style.transform).toBe('translateY(-50px)')
      vi.advanceTimersByTime(1100)
      expect(rows.current[1].style.transform).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('etaLabel next day', () => {
  const base = {
    stop_id: 's', arrival: '23:30:00', departure: '00:30:00', arrival_fixed: false, departure_fixed: false,
    duration_minutes: 60, duration_is_default: true, unknown: false, next_day: true,
  }
  it('marks only the time that is on the next day', async () => {
    await renderWithI18n(<span />)
    expect(etaLabel(base)).toBe('Arrives ~23:30 · Leaves ~00:30 (next day)')
  })
  it('marks both when both are past midnight', async () => {
    await renderWithI18n(<span />)
    expect(etaLabel({ ...base, arrival: '00:30:00', departure: '01:30:00' })).toBe(
      'Arrives ~00:30 (next day) · Leaves ~01:30 (next day)',
    )
  })
})
