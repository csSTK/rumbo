import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { renderWithI18n } from '../../../test/renderWithI18n'
import type { Day, PlaceBrief, Trip } from '../api'
import { SunLine } from './SunLine'

const tromso: PlaceBrief = { id: 'p', name: 'Tromso', latitude: 69.65, longitude: 18.96, country_code: 'NO', timezone: 'Europe/Oslo' }
const day = { position: 0, stay_id: null, stops: [] } as unknown as Pick<Day, 'position' | 'stay_id' | 'stops'>
const trip = (start: string | null) => ({ start_date: start, destination: tromso }) as Pick<Trip, 'start_date' | 'destination'>

describe('SunLine', () => {
  it('shows the polar night note in German', async () => {
    await renderWithI18n(<SunLine trip={trip('2027-12-21')} day={day} stays={[]} />, { language: 'de' })
    expect(screen.getByText('Die Sonne geht nicht auf')).toBeInTheDocument()
  })

  it('shows the polar day note in German', async () => {
    await renderWithI18n(<SunLine trip={trip('2027-06-21')} day={day} stays={[]} />, { language: 'de' })
    expect(screen.getByText('Die Sonne geht nicht unter')).toBeInTheDocument()
  })

  it('renders nothing without a start date', () => {
    const { container } = render(<SunLine trip={trip(null)} day={day} stays={[]} />)
    expect(container).toBeEmptyDOMElement()
  })
})
