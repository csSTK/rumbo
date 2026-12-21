import { render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Trip } from '../trips/api'
import { HomePage } from './HomePage'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

afterEach(() => vi.unstubAllGlobals())

function trip(id: string, title: string, start: string, end: string): Trip {
  return {
    id,
    title,
    start_date: start,
    end_date: end,
    travel_style: 'road_trip',
    vehicle_profile: null,
    max_drive_minutes_per_day: null,
    ev_range_km: null,
    daily_budget_minor: null,
    daily_budget_currency: null,
    cover_image_url: null,
    version: 1,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    role: 'owner',
  } as unknown as Trip
}

const trips = [
  trip('a', 'Next trip', '2027-05-01', '2027-05-08'),
  trip('b', 'Later trip', '2027-09-01', '2027-09-08'),
  trip('c', 'Old trip', '2025-05-01', '2025-05-08'),
]

function desktop(matches: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches, media: query, addEventListener() {}, removeEventListener() {} }))
}

/** Interactive elements in DOM (= tab) order, as visible labels. */
function tabOrder(): string[] {
  return Array.from(document.querySelectorAll<HTMLElement>('a[href], button'))
    .filter((el) => !el.closest('[hidden]'))
    .map((el) => el.textContent?.replace(/\d+$/, '').trim() ?? '')
}

describe('HomePage tab order', () => {
  it('on phones reaches Plan a new trip after Next up, Later and the Past toggle', () => {
    desktop(false)
    render(<HomePage trips={trips} displayName={null} onPlanTrip={() => {}} today="2027-01-01" />)
    const order = tabOrder()
    const plan = order.indexOf('Plan a new trip')
    expect(plan).toBeGreaterThan(order.findIndex((l) => l.includes('Later trip')))
    expect(plan).toBeGreaterThan(order.indexOf('Past trips'))
    expect(plan).toBeGreaterThan(order.findIndex((l) => l.includes('Next trip')))
    expect(order.filter((l) => l === 'Plan a new trip')).toHaveLength(1)
  })

  it('on desktop keeps the button in the headline column before the cards', () => {
    desktop(true)
    render(<HomePage trips={trips} displayName={null} onPlanTrip={() => {}} today="2027-01-01" />)
    const order = tabOrder()
    expect(order.indexOf('Plan a new trip')).toBeLessThan(order.findIndex((l) => l.includes('Next trip')))
    expect(order.filter((l) => l === 'Plan a new trip')).toHaveLength(1)
  })

  it('uses no positive tabindex', () => {
    desktop(false)
    const { container } = render(<HomePage trips={trips} displayName={null} onPlanTrip={() => {}} today="2027-01-01" />)
    expect(container.querySelector('[tabindex]:not([tabindex="0"]):not([tabindex^="-"])')).toBeNull()
  })
})
