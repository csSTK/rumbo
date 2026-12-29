import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { i18n } from '../../shared/i18n'
import type { TravelResult, TravelSearch } from './api'
import { TravelCards } from './TravelCards'

const place = (name: string) => ({ name, lat: 1, lon: 2 })
const search = (over: Partial<TravelSearch> = {}): TravelSearch => ({
  query: {
    kind: 'flight',
    from: place('Lisbon'),
    to: place('Porto'),
    place: null,
    depart_date: '2027-05-01',
    return_date: null,
    check_in: null,
    check_out: null,
    travellers: null,
  },
  mode: 'web',
  reason: null,
  error: null,
  results: [],
  ...over,
})
const result = (over: Partial<TravelResult> = {}): TravelResult => ({
  kind: 'flight',
  title: 'TAP TP1932 direct',
  provider: 'TAP Air Portugal',
  depart_at: '2027-05-01T09:30',
  arrive_at: '2027-05-01T10:25',
  check_in: null,
  check_out: null,
  price: 89,
  currency: 'EUR',
  price_is_estimate: true,
  url: 'https://www.flytap.com/offer/1',
  ...over,
})

async function show(searches: TravelSearch[], regionName = 'Travel options') {
  const root = createRootRoute({ component: () => <TravelCards searches={searches} /> })
  const router = createRouter({
    routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: '/settings/ai', component: () => null })]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  const view = render(<RouterProvider router={router} />)
  await screen.findByRole('region', { name: regionName })
  return view
}

const stayQuery = (name: string, checkIn: string, checkOut: string): TravelSearch['query'] => ({
  ...search().query,
  kind: 'accommodation',
  from: null,
  to: null,
  place: place(name),
  check_in: checkIn,
  check_out: checkOut,
})

describe('TravelCards', () => {
  beforeEach(() => i18n.changeLanguage('en'))

  it('shows a visible heading with place and dates for every search', async () => {
    const places = ['Faro', 'Lagos', 'Tavira', 'Porto', 'Braga']
    await show(places.map((n, i) => search({ mode: 'links', query: stayQuery(n, `2027-05-0${i + 1}`, `2027-05-0${i + 2}`) })))
    expect(screen.getByText('Faro · May 1 – May 2, 2027')).toBeInTheDocument()
    expect(screen.getByText('Braga · May 5 – May 6, 2027')).toBeInTheDocument()
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(5)
    expect(screen.getByRole('group', { name: 'Search on… Faro' })).toBeInTheDocument()
  })

  it('heads a transport search with route and date', async () => {
    await show([search({ mode: 'links' })])
    expect(screen.getByText('Lisbon → Porto · May 1, 2027')).toBeInTheDocument()
  })

  it('heads a search without dates by its place alone', async () => {
    await show([search({ mode: 'links', query: { ...search().query, depart_date: null } })])
    expect(screen.getByText('Lisbon → Porto')).toBeInTheDocument()
  })

  it('shows the limit text once for several limited searches and keeps their headings and chips', async () => {
    const limited = (n: string) => search({ mode: 'web', error: 'search_limit', query: stayQuery(n, '2027-05-01', '2027-05-02') })
    await show([search({ results: [result()] }), limited('Faro'), limited('Lagos'), limited('Tavira'), search({ mode: 'links' })])
    expect(screen.getAllByText(/most travel searches for one message/)).toHaveLength(1)
    expect(screen.getByText('Faro · May 1 – May 2, 2027')).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Search on… Tavira' })).toBeInTheDocument()
    const limit = screen.getByText(/most travel searches for one message/)
    const footer = screen.getByText(/import the confirmation in Bookings/)
    expect(limit.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('rounds the price and names the basis', async () => {
    await show([
      search({
        results: [
          result({ title: 'A', price: 514.76, currency: 'USD', price_basis: 'total' }),
          result({ title: 'B', price: 120.4, currency: 'EUR', price_basis: 'per_night' }),
          result({ title: 'C', price: 60, currency: 'EUR', price_basis: 'per_person' }),
        ],
      }),
    ])
    expect(screen.getByText('approx. $515 total')).toBeInTheDocument()
    expect(screen.getByText('approx. €120 per night')).toBeInTheDocument()
    expect(screen.getByText('approx. €60 per person')).toBeInTheDocument()
  })

  it('shows the German basis labels', async () => {
    await i18n.changeLanguage('de')
    await show(
      [search({ results: [result({ price: 120.4, price_basis: 'per_night' }), result({ title: 'T', price: 514.76, price_basis: 'total' })] })],
      'Reiseoptionen',
    )
    expect(screen.getByText(/ca\.\s120\s€\spro Nacht/)).toBeInTheDocument()
    expect(screen.getByText(/ca\.\s515\s€\sgesamt/)).toBeInTheDocument()
  })

  it('shows the note as secondary text', async () => {
    await show([search({ results: [result({ note: 'Free cancellation' })] })])
    expect(screen.getByText('Free cancellation')).toBeInTheDocument()
  })

  it('renders an old result without price_basis and note', async () => {
    await show([search({ results: [result()] })])
    expect(screen.getByText('approx. €89')).toBeInTheDocument()
  })

  it('hides the domain when it repeats the provider and shows it otherwise', async () => {
    await show([
      search({
        results: [
          result({ title: 'Same', provider: 'Trip.com', url: 'https://uk.trip.com/h/1' }),
          result({ title: 'Other', provider: 'Booking.com', url: 'https://agoda.com/h/2' }),
        ],
      }),
    ])
    expect(screen.queryByText('uk.trip.com')).toBeNull()
    expect(screen.getByText('agoda.com')).toBeInTheDocument()
  })

  it.each([
    ['a look-alike subdomain', 'https://booking.secure-pay.example/h', 'booking.secure-pay.example'],
    ['user info before the real host', 'https://booking.com@evil.example/h', 'evil.example'],
    ['user info on a known host', 'https://someone@www.booking.com/h', 'booking.com'],
    ['a port', 'https://www.booking.com:8443/h', 'booking.com:8443'],
    ['a trailing dot', 'https://booking.com./h', 'booking.com.'],
    ['a punycode look-alike', 'https://b\u043e\u043eking.com/h', 'xn--bking-jyea.com'],
  ])('shows the domain for %s', async (_case, url, shown) => {
    await show([search({ results: [result({ provider: 'Booking.com', url })] })])
    expect(screen.getByText(shown)).toBeInTheDocument()
  })

  it('shows a long hostile host name whole and lets it wrap', async () => {
    const host = `booking.com.${'a'.repeat(63)}.${'b'.repeat(63)}.secure-pay.example`
    await show([search({ results: [result({ provider: 'Booking.com', url: `https://${host}/h` })] })])
    // travel__note wraps anywhere, so the end of the name is never cut off or pushed out of the card.
    expect(screen.getByText(host)).toHaveClass('travel__note')
  })

  it('renders a result with kind, title, times, estimated price, site and domain', async () => {
    await show([search({ results: [result()] })])
    const card = screen.getByRole('listitem')
    expect(within(card).getByText('Flight')).toBeInTheDocument()
    expect(within(card).getByText('TAP TP1932 direct')).toBeInTheDocument()
    expect(within(card).getByText(/May 1, 2027/)).toBeInTheDocument()
    expect(within(card).getByText(/9:30/)).toBeInTheDocument()
    expect(within(card).getByText('approx. €89')).toBeInTheDocument()
    expect(within(card).getByText('TAP Air Portugal')).toBeInTheDocument()
    expect(within(card).getByText('flytap.com')).toBeInTheDocument()
  })

  it('opens an https result in a new tab without opener', async () => {
    await show([search({ results: [result()] })])
    const link = screen.getByRole('link', { name: /TAP TP1932 direct/ })
    expect(link).toHaveAttribute('href', 'https://www.flytap.com/offer/1')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('renders no link for a non-https url but still shows the card as text', async () => {
    await show([search({ results: [result({ url: 'javascript:alert(1)' }), result({ title: 'Plain', url: 'http://x.test/a' })] })])
    expect(screen.queryByRole('link', { name: /TAP TP1932/ })).toBeNull()
    expect(screen.queryByRole('link', { name: /Plain/ })).toBeNull()
    expect(screen.getByText('TAP TP1932 direct')).toBeInTheDocument()
    expect(screen.queryByText('x.test')).toBeNull()
  })

  it('shows markup in titles as plain text', async () => {
    await show([search({ results: [result({ title: '<img src=x onerror=alert(1)>' })] })])
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeInTheDocument()
    expect(document.querySelector('img')).toBeNull()
  })

  it('shows the prefilled search links below the cards', async () => {
    await show([search({ results: [result()] })])
    const links = screen.getByRole('group', { name: 'Search on… Lisbon → Porto' })
    const link = within(links).getByRole('link', { name: /^Google Flights/ })
    expect(link.getAttribute('href')).toContain('https://www.google.com/travel/flights')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    const card = screen.getByRole('listitem')
    expect(card.compareDocumentPosition(links) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps price, date and provider in the link name and announces the new tab', async () => {
    await show([search({ results: [result()] })])
    const card = screen.getByRole('link', { name: /TAP TP1932 direct/ })
    expect(card).toHaveAccessibleName(/approx\. €89(?!\.)TAP Air Portugal.*\(opens in a new tab\)/)
    expect(screen.getByRole('link', { name: /^Google Flights/ })).toHaveAccessibleName('Google Flights (opens in a new tab)')
  })

  it('labels each search group with its route or place', async () => {
    const stay = search({ query: { ...search().query, kind: 'accommodation', from: null, to: null, place: place('Faro') } })
    await show([search({ mode: 'links' }), stay])
    expect(screen.getByRole('group', { name: 'Search on… Lisbon → Porto' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Search on… Faro' })).toBeInTheDocument()
  })

  it('links the parsed url, not the raw string', async () => {
    await show([search({ results: [result({ url: 'https://EXAMPLE.com/a b' })] })])
    expect(screen.getByRole('link', { name: /TAP TP1932/ })).toHaveAttribute('href', 'https://example.com/a%20b')
  })

  it('builds links from places without coordinates', async () => {
    const q = search().query
    await show([
      search({
        mode: 'links',
        query: { ...q, kind: 'train', from: { name: 'Lisbon', lat: null, lon: null }, to: { name: 'Porto', lat: null, lon: null } },
      }),
    ])
    const maps = screen.getByRole('link', { name: /^Google Maps/ }).getAttribute('href')!
    expect(maps).toContain('origin=Lisbon')
    expect(maps).not.toContain('null')
  })

  it('shows stay dates for accommodation', async () => {
    await show([
      search({
        query: { ...search().query, kind: 'accommodation', from: null, to: null, place: place('Porto'), check_in: '2027-05-01', check_out: '2027-05-04' },
        results: [result({ kind: 'accommodation', title: 'Hotel Aliados', depart_at: null, arrive_at: null, check_in: '2027-05-01', check_out: '2027-05-04' })],
      }),
    ])
    expect(screen.getByText('Stay')).toBeInTheDocument()
    expect(screen.getByText('May 1, 2027 to May 4, 2027')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /^Booking\.com/ })).toBeInTheDocument()
  })

  it('in links mode shows no result cards, only the links', async () => {
    await show([search({ mode: 'links' })])
    expect(screen.queryByRole('listitem')).toBeNull()
    expect(screen.getByRole('link', { name: /^Google Flights/ })).toBeInTheDocument()
  })

  it('says when the named site could not be filtered', async () => {
    await show([search({ site: 'trip.com', site_filter_applied: false })])
    expect(screen.getByText('Could not limit the search to trip.com. Only results from that site are shown, so there may be few or none.')).toBeInTheDocument()
  })

  it('shows no site hint when the search failed', async () => {
    await show([search({ mode: 'links', error: 'search_failed', site: 'trip.com', site_filter_applied: null })])
    expect(screen.queryByText(/Could not limit/)).toBeNull()
  })

  it('shows no site hint on a failed search stored with site_filter_applied false', async () => {
    await show([search({ mode: 'links', error: 'search_failed', site: 'trip.com', site_filter_applied: false })])
    expect(screen.queryByText(/Could not limit/)).toBeNull()
  })

  it('shows no site hint when the filter applied or the result predates the field', async () => {
    await show([search({ site: 'trip.com', site_filter_applied: true }), search({ site_filter_applied: null }), search()])
    expect(screen.queryByText(/Could not limit/)).toBeNull()
  })

  it('explains a disabled web search with a link to the AI settings', async () => {
    await show([search({ mode: 'links', reason: 'disabled' })])
    expect(screen.getByText(/Web search is off/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open AI settings' })).toHaveAttribute('href', '/settings/ai')
  })

  it('explains an unsupported provider with a link to the AI settings', async () => {
    await show([search({ mode: 'links', reason: 'unsupported' })])
    expect(screen.getByText(/has no web search/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open AI settings' })).toHaveAttribute('href', '/settings/ai')
  })

  it.each([
    ['search_failed', /did not work this time/],
    ['search_limit', /most travel searches for one message/],
  ] as const)('says %s in friendly words and keeps the links', async (error, text) => {
    await show([search({ mode: 'web', error })])
    expect(screen.getByText(text)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /^Google Flights/ })).toBeInTheDocument()
  })

  it('words the limit hint without a direction', async () => {
    await show([search({ mode: 'web', error: 'search_limit' })])
    expect(screen.getByText(/Use the search links for the other places/)).toBeInTheDocument()
    expect(screen.queryByText(/below/)).toBeNull()
  })

  it('points to the Bookings import after booking', async () => {
    await show([search({ results: [result()] })])
    expect(
      screen.getByText(
        'After you book, import the confirmation in Bookings, or tell the assistant which one you booked so it can propose it for your plan.',
      ),
    ).toBeInTheDocument()
  })

  it('offers no add, book or lodging control', async () => {
    await show([search({ results: [result()] })])
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('renders German texts and number formats', async () => {
    await i18n.changeLanguage('de')
    await show([search({ results: [result()] })], 'Reiseoptionen')
    expect(screen.getByText('Flug')).toBeInTheDocument()
    expect(screen.getByText(/ca\.\s89\s€/)).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Suchen auf … Lisbon → Porto' })).toBeInTheDocument()
  })
})
