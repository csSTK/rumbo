import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { readFileSync } from 'node:fs'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../../../shared/i18n'
import { db } from '../../../shared/offline/db'
import type { Draft } from './api'
import { buildImportModel } from './journey'
import { LegRow, useLegs } from './LegRow'

function draft(over: Partial<Draft> = {}): Draft {
  return {
    index: 0, type: 'flight', provider: 'Turkish Airlines', confirmation_code: 'T7QK2M',
    starts_at: '2027-04-02T20:55:00Z', ends_at: '2027-04-03T05:55:00Z', // 23:55 Istanbul, 13:55 (+1) Beijing
    start_location: 'Istanbul', end_location: 'Beijing', start_place_id: 'p-ist', end_place_id: 'p-pek',
    start_place: { id: 'p-ist', name: 'Istanbul', timezone: 'Europe/Istanbul' },
    end_place: { id: 'p-pek', name: 'Beijing', timezone: 'Asia/Shanghai' },
    price_minor: 118460, currency: 'EUR', details: { flight_number: 'TK 88', gate: 'B3' }, trip_id: null, notes: [],
    confirmed_booking_id: null, dismissed: false, ...over,
  }
}

const validated = vi.fn()

function Harness({ drafts, disabled, selected = true }: { drafts: Draft[]; disabled?: boolean; selected?: boolean }) {
  const legs = useLegs(drafts, { tripId: '' })
  const [ticked, setTicked] = useState(() => new Set(selected ? drafts.map((d) => d.index) : []))
  const model = buildImportModel(legs.drafts)
  return (
    <>
      <ul>
        {drafts.map((d) => (
          <LegRow
            key={d.index}
            leg={legs.leg(d.index)}
            selected={ticked.has(d.index)}
            disabled={disabled}
            onSelectedChange={(on) => setTicked((s) => new Set(on ? [...s, d.index] : [...s].filter((i) => i !== d.index)))}
          />
        ))}
      </ul>
      <p data-testid="model">{model.tickets[0]?.journeys[0]?.durationMinutes}</p>
      <button type="button" onClick={() => validated(legs.validate(drafts.map((d) => d.index)))}>validate</button>
    </>
  )
}

function show(drafts: Draft[] = [draft()], props: { disabled?: boolean; selected?: boolean } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <Harness drafts={drafts} {...props} />
    </QueryClientProvider>,
  )
  return userEvent.setup()
}

const edit = (n = 'TK 88') => screen.getByRole('button', { name: `Edit ${n}` })
const payload = () => validated.mock.lastCall![0][0]

afterEach(async () => {
  validated.mockReset()
  vi.restoreAllMocks()
  await db.clearAll()
})

describe('LegRow summary', () => {
  it('shows times, places, number and duration without input fields', () => {
    show()
    const row = screen.getByRole('listitem')
    expect(row).toHaveTextContent('11:55 PM')
    expect(row).toHaveTextContent('01:55 PM')
    expect(row).toHaveTextContent('+1')
    expect(row).toHaveTextContent('Istanbul')
    expect(row).toHaveTextContent('Beijing')
    expect(row).toHaveTextContent('TK 88 · 9 h')
    expect(within(row).getByRole('checkbox', { name: 'Add TK 88, Istanbul to Beijing' })).toBeChecked()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByLabelText(/^Departs/)).toBeNull()
    expect(edit()).toHaveAttribute('aria-expanded', 'false')
  })

  it('opens only the leg whose Edit was pressed', async () => {
    const user = show([draft(), draft({ index: 1, details: { flight_number: 'TK 89' } })])
    await user.click(edit())
    expect(screen.getByRole('button', { name: 'Close TK 88' })).toHaveAttribute('aria-expanded', 'true')
    expect(edit('TK 89')).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getAllByLabelText(/^Departs/)).toHaveLength(1)
  })

  it('keeps edits over Done and reopening, in the summary, the model and the payload', async () => {
    const user = show()
    await user.click(edit())
    const number = screen.getByLabelText('Flight number')
    await user.clear(number)
    await user.type(number, 'TK 90')
    await user.type(screen.getByLabelText('Seat'), '14C')
    const departs = screen.getByLabelText(/^Departs/)
    await user.clear(departs)
    await user.type(departs, '2027-04-02T22:55')
    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.queryByLabelText(/^Departs/)).toBeNull()
    const row = screen.getByRole('listitem')
    expect(row).toHaveTextContent('10:55 PM')
    expect(row).toHaveTextContent('TK 90 · 10 h')
    expect(screen.getByTestId('model')).toHaveTextContent('600')
    await user.click(edit('TK 90'))
    expect(screen.getByLabelText('Seat')).toHaveValue('14C')
    await user.click(screen.getByRole('button', { name: 'validate' }))
    expect(payload()).toMatchObject({
      starts_at: '2027-04-02T19:55:00.000Z', details: { flight_number: 'TK 90', seat: '14C', gate: 'B3' },
      start_place_id: 'p-ist', end_place_id: 'p-pek',
    })
  })

  it('moves focus to the Edit button when Done closes the leg', async () => {
    const user = show()
    await user.click(edit())
    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(edit()).toHaveFocus()
  })

  it('shows the other detail fields only behind the more button', async () => {
    const user = show()
    await user.click(edit())
    expect(screen.queryByLabelText('Gate')).toBeNull()
    const more = screen.getByRole('button', { name: 'More details' })
    expect(more).toHaveAttribute('aria-expanded', 'false')
    await user.click(more)
    expect(screen.getByLabelText('Gate')).toHaveValue('B3')
    expect(screen.getByLabelText('Terminal')).toBeInTheDocument()
  })
})

describe('LegRow payload and validation', () => {
  it('returns the untouched leg without a price, which the ticket adds', async () => {
    const user = show()
    await user.click(screen.getByRole('button', { name: 'validate' }))
    expect(payload()).toEqual({
      type: 'flight', stop_id: null, provider: 'Turkish Airlines', confirmation_code: 'T7QK2M',
      starts_at: '2027-04-02T20:55:00.000Z', ends_at: '2027-04-03T05:55:00.000Z', price_minor: null, currency: null,
      details: { flight_number: 'TK 88', gate: 'B3' }, timezone: 'Europe/Istanbul', start_place_id: 'p-ist', end_place_id: 'p-pek',
    })
  })

  it('keeps, shows and edits a per-leg price when the legs have different prices', async () => {
    const user = show([draft({ price_minor: 4000 }), draft({ index: 1, price_minor: 6000, details: { flight_number: 'TK 89' } })])
    expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('€40.00')
    await user.click(edit())
    const price = screen.getByLabelText('Price')
    await user.clear(price)
    await user.type(price, '45')
    await user.click(screen.getByRole('button', { name: 'validate' }))
    expect(validated.mock.lastCall![0].map((p: { price_minor: number }) => p.price_minor)).toEqual([4500, 6000])
  })

  it('opens a closed leg with the error when the flight number is missing', async () => {
    const user = show([draft({ details: {} })])
    expect(screen.queryByRole('alert')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'validate' }))
    expect(validated).toHaveBeenLastCalledWith(null)
    expect(screen.getByRole('alert')).toHaveTextContent('Flight number is required.')
    expect(screen.getByLabelText('Flight number')).toBeInTheDocument()
  })

  it('stays open with the error when Done finds an arrival before the departure', async () => {
    const user = show()
    await user.click(edit())
    const arrives = screen.getByLabelText(/^Arrives/)
    await user.clear(arrives)
    await user.type(arrives, '2027-04-02T10:00')
    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(screen.getByRole('alert')).toHaveTextContent('The end must not be before the start.')
    expect(screen.getByRole('button', { name: 'Done' })).toHaveFocus()
    expect(screen.getByLabelText(/^Arrives/)).toBeInTheDocument()
  })

  it.each([
    ['train', 'Train number', 'train_number'],
    ['bus', 'Line', 'line'],
    ['ferry', 'Route number', 'route_number'],
  ])('edits the number of a %s leg', async (type, label, key) => {
    const user = show([draft({ type, details: { [key]: 'X 1' } })])
    expect(screen.getByRole('listitem')).toHaveTextContent('X 1 · 9 h')
    await user.click(edit('X 1'))
    await user.type(screen.getByLabelText(label), '2')
    await user.click(screen.getByRole('button', { name: 'validate' }))
    expect(payload().details).toEqual({ [key]: 'X 12' })
    expect(payload().type).toBe(type)
    expect(screen.queryByLabelText('Seat') === null).toBe(type === 'ferry')
  })
})

describe('LegRow states', () => {
  it('shows note codes and notes as warnings while collapsed', () => {
    show([draft({ note_codes: [{ code: 'time_assumed_utc', params: { field: 'ends_at' } }], notes: ['Bring passport'] })])
    expect(screen.getByText('The end time had no time zone. It is shown as stated in the booking: check the place or time zone.')).toBeInTheDocument()
    expect(screen.getByText('Bring passport')).toBeInTheDocument()
    expect(edit()).toHaveAttribute('aria-expanded', 'false')
  })

  it('marks an unticked leg by text and by style without fading it', async () => {
    const user = show()
    const row = screen.getByRole('listitem')
    expect(row).not.toHaveTextContent('not selected')
    await user.click(within(row).getByRole('checkbox'))
    expect(row).toHaveTextContent('not selected')
    expect(row).toHaveAttribute('data-selected', 'false')
    const css = readFileSync('src/features/bookings/import/import.css', 'utf8')
    const rule = css.match(/\.legrow\[data-selected='false'\][^{]*\{([^}]*)\}/)?.[1] ?? ''
    expect(rule).toContain('var(--color-ink-muted)')
    expect(css).not.toMatch(/\[data-selected='false'\][^{]*\{[^}]*opacity/)
  })

  it('disables the checkbox, Edit and the open fields while adding', () => {
    show([draft()], { disabled: true })
    expect(screen.getByRole('checkbox')).toBeDisabled()
    expect(edit()).toBeDisabled()
  })

  it('translates the row', async () => {
    await i18n.changeLanguage('de')
    show([draft()], { selected: false })
    expect(screen.getByRole('button', { name: 'TK 88 bearbeiten' })).toBeInTheDocument()
    expect(screen.getByRole('listitem')).toHaveTextContent('nicht ausgewählt')
  })
})
