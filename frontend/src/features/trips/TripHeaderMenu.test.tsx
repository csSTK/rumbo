import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { TripHeaderMenu } from './TripHeaderMenu'
import { seedItinerary } from './testSeed'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
  useRouter: () => ({ history: { push: () => {} } }),
  useNavigate: () => () => {},
}))
const online = vi.hoisted(() => ({ value: true }))
vi.mock('../../shared/offline/useOnlineStatus', () => ({ useOnlineStatus: () => online.value }))

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-06-01', end_date: '2027-06-08', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1,
  created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', role: 'owner',
}

let fetchMock: ReturnType<typeof vi.fn>
beforeEach(() => {
  online.value = true
  fetchMock = vi.fn(async (url: string) => {
    if (url.startsWith('/api/notifications'))
      return Response.json({ items: [], unread_count: 3, has_more: false })
    if (url.includes('/share-link')) return Response.json({ active: false, include_origin: false, include_wishlist: false })
    return new Response('{}', { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => vi.unstubAllGlobals())

async function renderMenu(role: 'owner' | 'editor' | 'viewer', props: { sections?: boolean; notifications?: boolean; language?: 'en' | 'de' } = {}) {
  await seedItinerary({ ...trip, role }, role, [])
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <TripHeaderMenu tripId={TRIP_ID} selectedDayId={null} sections={props.sections} notifications={props.notifications} />
    </QueryClientProvider>,
    { language: props.language ?? 'en' },
  )
  return screen
}

describe('TripHeaderMenu', () => {
  it('opens the Share sheet for an owner and returns focus to the trigger when it closes', async () => {
    const user = userEvent.setup()
    await renderMenu('owner')
    const trigger = await screen.findByRole('button', { name: 'More' })
    await user.click(trigger)
    await user.click(screen.getByRole('menuitem', { name: 'Share' }))
    const dialog = await screen.findByRole('dialog')
    // Portaled: a header with backdrop-filter would confine the fixed backdrop to its own box.
    expect(dialog.closest('.trip-header-menu')).toBeNull()
    expect(dialog.parentElement?.parentElement).toBe(document.body)
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(trigger).toHaveFocus()
  })

  it('offers no Share to editors and viewers', async () => {
    const user = userEvent.setup()
    await renderMenu('viewer')
    await user.click(await screen.findByRole('button', { name: 'More' }))
    expect(screen.queryByRole('menuitem', { name: 'Share' })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Members' })).toBeInTheDocument()
  })

  it('keeps the offline hint on Share', async () => {
    online.value = false
    const user = userEvent.setup()
    await renderMenu('owner')
    await user.click(await screen.findByRole('button', { name: 'More' }))
    expect(screen.getByRole('menuitem', { name: 'Share' })).toBeDisabled()
    expect(screen.getByText("Sharing needs a connection.")).toBeInTheDocument()
  })

  it('opens Duplicate trip from the menu and returns focus to the trigger', async () => {
    const user = userEvent.setup()
    await renderMenu('editor')
    const trigger = await screen.findByRole('button', { name: 'More' })
    await user.click(trigger)
    await user.click(screen.getByRole('menuitem', { name: 'Duplicate trip' }))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(trigger).toHaveFocus()
  })

  it('puts Notifications first and the unread count on the trigger when asked (phone)', async () => {
    const user = userEvent.setup()
    await renderMenu('owner', { sections: true, notifications: true })
    const trigger = await screen.findByRole('button', { name: 'More, 3 unread' })
    await user.click(trigger)
    expect(screen.getAllByRole('menuitem')[0]).toHaveTextContent('Notifications')
    await user.click(screen.getByRole('menuitem', { name: /Notifications/ }))
    expect(await screen.findByRole('dialog', { name: 'Notifications' })).toBeInTheDocument()
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(trigger).toHaveFocus()
  })

  it('has no Notifications entry by default (the bell sits beside it)', async () => {
    const user = userEvent.setup()
    await renderMenu('owner')
    await user.click(await screen.findByRole('button', { name: 'More' }))
    expect(screen.queryByRole('menuitem', { name: /Notifications/ })).not.toBeInTheDocument()
  })

  it('names the unread count in German', async () => {
    await renderMenu('owner', { sections: true, notifications: true, language: 'de' })
    expect(await screen.findByRole('button', { name: 'Mehr, 3 ungelesen' })).toBeInTheDocument()
  })
})
