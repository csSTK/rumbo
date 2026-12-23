import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { renderInApp } from '../notifications/testSupport'
import { NotificationsCard } from './NotificationsCard'

const KEY = 'AQIDBA' // base64url of bytes 1,2,3,4

interface Env {
  permission?: NotificationPermission
  requested?: NotificationPermission
  existing?: boolean
  serverKnows?: boolean | 'error'
  config?: { configured: boolean; public_key: string | null }
  subscribePost?: Response
  prefs?: Record<string, boolean>
  prefsPut?: (body: { items: { group: string; enabled: boolean }[] }) => Response | Promise<Response>
}

const GROUPS = ['train_status', 'booking_import', 'settle_up', 'document_expiry', 'poll_closed', 'trip_invite', 'reminders']

function setup(env: Env = {}) {
  const subJson = { endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } }
  const subscription = { endpoint: subJson.endpoint, toJSON: () => subJson, unsubscribe: vi.fn(() => Promise.resolve(true)) }
  const pushManager = {
    getSubscription: vi.fn(() => Promise.resolve(env.existing ? subscription : null)),
    subscribe: vi.fn((_options: unknown) => Promise.resolve(subscription)),
  }
  const requestPermission = vi.fn(() => Promise.resolve(env.requested ?? 'granted'))
  vi.stubGlobal('PushManager', function PushManager() {})
  vi.stubGlobal('Notification', { permission: env.permission ?? 'default', requestPermission })
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { ready: Promise.resolve({ pushManager }) },
  })
  const fn = vi.fn((url: string, init?: RequestInit) => {
    if (url === '/api/push/public-key')
      return Promise.resolve(Response.json(env.config ?? { configured: true, public_key: KEY }))
    if (url === '/api/push/subscriptions/check') {
      if (env.serverKnows === 'error') return Promise.resolve(new Response(null, { status: 500 }))
      return Promise.resolve(Response.json({ subscribed: env.serverKnows ?? true }))
    }
    if (url === '/api/push/subscriptions' && init?.method === 'POST')
      return Promise.resolve(env.subscribePost ?? Response.json({ id: 's1' }, { status: 201 }))
    if (url === '/api/push/subscriptions' && init?.method === 'DELETE')
      return Promise.resolve(new Response(null, { status: 204 }))
    if (url === '/api/notifications/preferences' && !init?.method)
      return Promise.resolve(
        Response.json({ items: GROUPS.map((group) => ({ group, enabled: env.prefs?.[group] ?? true })) }),
      )
    if (url === '/api/notifications/preferences' && init?.method === 'PUT') {
      const body = JSON.parse(init.body as string) as { items: { group: string; enabled: boolean }[] }
      if (env.prefsPut) return Promise.resolve(env.prefsPut(body))
      return Promise.resolve(
        Response.json({
          items: GROUPS.map((group) => ({
            group,
            enabled: body.items.find((i) => i.group === group)?.enabled ?? env.prefs?.[group] ?? true,
          })),
        }),
      )
    }
    return Promise.reject(new Error(`unexpected ${url}`))
  })
  vi.stubGlobal('fetch', fn)
  return { subscription, pushManager, requestPermission, fn }
}

afterEach(async () => {
  await db.meta.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, 'serviceWorker')
})

describe('NotificationsCard', () => {
  it('explains when push is unsupported and offers no switch', async () => {
    renderInApp(<NotificationsCard />)
    expect(await screen.findByText(/aren't supported on this device/)).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Notifications on this device' })).toBeDisabled()
  })

  it('on iOS outside the home-screen app, hints to add Rumbo to the home screen', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)')
    renderInApp(<NotificationsCard />)
    expect(await screen.findByText(/Add Rumbo to your Home Screen/)).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Notifications on this device' })).toBeDisabled()
  })

  it('explains when push is not set up on the server and disables the switch', async () => {
    setup({ config: { configured: false, public_key: null } })
    renderInApp(<NotificationsCard />)
    expect(await screen.findByText(/Push isn't set up on this server/)).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Notifications on this device' })).toBeDisabled()
  })

  it('explains how to re-enable when the permission was denied', async () => {
    setup({ permission: 'denied' })
    renderInApp(<NotificationsCard />)
    expect(await screen.findByText(/blocked in your browser settings/)).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Notifications on this device' })).toBeDisabled()
  })

  it('asks for permission only on tap, then subscribes and registers the device', async () => {
    const { requestPermission, pushManager, fn } = setup()
    renderInApp(<NotificationsCard />)
    const toggle = await screen.findByRole('switch', { name: 'Notifications on this device' })
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).not.toBeChecked()
    expect(requestPermission).not.toHaveBeenCalled()
    await userEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(requestPermission).toHaveBeenCalledTimes(1)
    const options = pushManager.subscribe.mock.calls[0][0] as { userVisibleOnly: boolean; applicationServerKey: Uint8Array }
    expect(options.userVisibleOnly).toBe(true)
    expect(Array.from(options.applicationServerKey)).toEqual([1, 2, 3, 4])
    const post = fn.mock.calls.find(([url, init]) => url === '/api/push/subscriptions' && init?.method === 'POST')
    expect(JSON.parse(post![1]!.body as string)).toEqual({
      endpoint: 'https://push.example/abc',
      keys: { p256dh: 'p', auth: 'a' },
    })
  })

  it('shows off and drops the browser subscription when the server no longer knows it (signed in again)', async () => {
    const { subscription, fn } = setup({ permission: 'granted', existing: true, serverKnows: false })
    renderInApp(<NotificationsCard />)
    const toggle = await screen.findByRole('switch', { name: 'Notifications on this device' })
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(toggle).not.toBeChecked()
    expect(subscription.unsubscribe).toHaveBeenCalled()
    const check = fn.mock.calls.find(([url]) => url === '/api/push/subscriptions/check')
    expect(JSON.parse(check![1]!.body as string)).toEqual({ endpoint: 'https://push.example/abc' })
    // never re-subscribes on its own
    expect(fn.mock.calls.some(([url, init]) => url === '/api/push/subscriptions' && init?.method === 'POST')).toBe(false)
    // says only that it is off on this device, tied to the switch, nothing about who was signed in
    const hint = screen.getByText('Notifications on this device end when you sign out or your sign-in expires. Turn the switch on to get them again.')
    expect(toggle).toHaveAccessibleDescription(hint.textContent!)
  })

  it('removes the ended-subscription hint once the switch is turned on', async () => {
    setup({ permission: 'granted', existing: true, serverKnows: false })
    renderInApp(<NotificationsCard />)
    const toggle = await screen.findByRole('switch', { name: 'Notifications on this device' })
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(screen.getByText(/Notifications on this device end when you sign out/)).toBeInTheDocument()
    await userEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    expect(screen.queryByText(/Notifications on this device end when you sign out/)).not.toBeInTheDocument()
  })

  it('shows no ended-subscription hint for a browser that never had a subscription', async () => {
    setup({ permission: 'default', existing: false })
    renderInApp(<NotificationsCard />)
    const toggle = await screen.findByRole('switch', { name: 'Notifications on this device' })
    await waitFor(() => expect(toggle).toBeEnabled())
    expect(screen.queryByText(/Notifications on this device end when you sign out/)).not.toBeInTheDocument()
  })

  it('keeps showing on from the browser when the server cannot be asked', async () => {
    const { subscription } = setup({ permission: 'granted', existing: true, serverKnows: 'error' })
    renderInApp(<NotificationsCard />)
    const toggle = await screen.findByRole('switch', { name: 'Notifications on this device' })
    await waitFor(() => expect(toggle).toBeChecked())
    expect(subscription.unsubscribe).not.toHaveBeenCalled()
  })

  it('stays off and explains when the permission prompt is denied', async () => {
    const { pushManager } = setup({ requested: 'denied' })
    renderInApp(<NotificationsCard />)
    const toggle = await screen.findByRole('switch', { name: 'Notifications on this device' })
    await waitFor(() => expect(toggle).toBeEnabled())
    await userEvent.click(toggle)
    expect(await screen.findByText(/blocked in your browser settings/)).toBeInTheDocument()
    expect(pushManager.subscribe).not.toHaveBeenCalled()
    expect(toggle).not.toBeChecked()
  })

  it('shows on from the device subscription and turning it off unsubscribes and deletes it', async () => {
    const { subscription, fn } = setup({ permission: 'granted', existing: true })
    renderInApp(<NotificationsCard />)
    const toggle = await screen.findByRole('switch', { name: 'Notifications on this device' })
    await waitFor(() => expect(toggle).toBeChecked())
    await userEvent.click(toggle)
    await waitFor(() => expect(toggle).not.toBeChecked())
    expect(subscription.unsubscribe).toHaveBeenCalled()
    const del = fn.mock.calls.find(([url, init]) => url === '/api/push/subscriptions' && init?.method === 'DELETE')
    expect(JSON.parse(del![1]!.body as string)).toEqual({ endpoint: 'https://push.example/abc' })
  })

  it('rolls back and shows an error when the server rejects the subscription', async () => {
    const { subscription } = setup({
      subscribePost: Response.json({ code: 'push_not_configured', message: 'x' }, { status: 503 }),
    })
    renderInApp(<NotificationsCard />)
    const toggle = await screen.findByRole('switch', { name: 'Notifications on this device' })
    await waitFor(() => expect(toggle).toBeEnabled())
    await userEvent.click(toggle)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not turn on notifications.')
    expect(subscription.unsubscribe).toHaveBeenCalled()
    expect(toggle).not.toBeChecked()
  })

  describe('per-kind switches', () => {
    it('loads the switches from the server with their descriptions', async () => {
      setup({ prefs: { settle_up: false } })
      renderInApp(<NotificationsCard />)
      expect(await screen.findByRole('switch', { name: /Train status/ })).toBeChecked()
      expect(screen.getAllByRole('switch', { name: /^(?!Notifications on)/ })).toHaveLength(7)
      expect(screen.getByRole('switch', { name: /^Reminders/ })).toBeChecked()
      expect(screen.getByText('Check-in, time to leave and check-out on your trip days.')).toBeInTheDocument()
      expect(screen.getByRole('switch', { name: /Settle up/ })).not.toBeChecked()
      expect(screen.getByText('Reminders about open balances in your trips.')).toBeInTheDocument()
      expect(
        screen.getByText('Someone invites you to a trip or joins yours through an invite link.'),
      ).toBeInTheDocument()
    })

    it('saves a changed group with PUT and keeps it switched off', async () => {
      const { fn } = setup()
      renderInApp(<NotificationsCard />)
      const sw = await screen.findByRole('switch', { name: /Polls/ })
      await userEvent.click(sw)
      await waitFor(() => expect(sw).not.toBeChecked())
      const put = fn.mock.calls.find(([url, init]) => url === '/api/notifications/preferences' && init?.method === 'PUT')
      expect(JSON.parse(put![1]!.body as string)).toEqual({ items: [{ group: 'poll_closed', enabled: false }] })
    })

    it('reverts the switch and shows an error when saving fails', async () => {
      // Hold the failing answer until the switch is seen off, so the revert is proven rather than assumed.
      let failPut: ((res: Response) => void) | undefined
      setup({
        prefsPut: () =>
          new Promise<Response>((resolve) => {
            failPut = resolve
          }),
      })
      renderInApp(<NotificationsCard />)
      const sw = await screen.findByRole('switch', { name: /Settle up/ })
      expect(sw).toBeChecked()
      await userEvent.click(sw)
      await waitFor(() => expect(sw).not.toBeChecked())
      await waitFor(() => expect(failPut).toBeDefined())
      failPut!(Response.json({ code: 'rate_limited', message: 'x' }, { status: 500 }))
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not save that change. It was reverted.')
      await waitFor(() => expect(sw).toBeChecked())
    })

    it('shows the server value after two quick failing toggles of one group', async () => {
      setup({
        prefsPut: () =>
          new Promise<Response>((resolve) =>
            setTimeout(() => resolve(Response.json({ code: 'rate_limited', message: 'x' }, { status: 500 })), 30),
          ),
      })
      renderInApp(<NotificationsCard />)
      const sw = await screen.findByRole('switch', { name: /Settle up/ })
      expect(sw).toBeChecked()
      await userEvent.click(sw)
      await userEvent.click(sw)
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not save that change.')
      await waitFor(() => expect(sw).toBeChecked())
      await new Promise((r) => setTimeout(r, 100))
      expect(sw).toBeChecked()
    })

    it('disables the switches with a hint while offline', async () => {
      setup()
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      renderInApp(<NotificationsCard />)
      expect(await screen.findByText(/Changing these needs a connection/)).toBeInTheDocument()
      expect(await screen.findByRole('switch', { name: /Train status/ })).toBeDisabled()
      for (const sw of screen.getAllByRole('switch', { name: /^(?!Notifications on)/ })) expect(sw).toBeDisabled()
    })

    it('shows only the offline hint, no load error, when offline with nothing cached', async () => {
      const { fn } = setup()
      fn.mockImplementation((url: string) =>
        url === '/api/notifications/preferences' ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(Response.json({ configured: true, public_key: KEY })),
      )
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      renderInApp(<NotificationsCard />)
      expect(await screen.findByText(/Changing these needs a connection/)).toBeInTheDocument()
      await waitFor(() => expect(fn.mock.calls.some(([u]) => u === '/api/notifications/preferences')).toBe(true))
      await new Promise((r) => setTimeout(r, 50))
      expect(screen.queryByText(/Could not load your notification choices/)).not.toBeInTheDocument()
      expect(screen.queryByText('Loading…')).not.toBeInTheDocument()
    })

    it('shows the last known choices disabled when offline', async () => {
      await db.setMeta('push-preferences', { items: GROUPS.map((group) => ({ group, enabled: group !== 'settle_up' })) })
      const { fn } = setup()
      fn.mockImplementation((url: string) =>
        url === '/api/notifications/preferences' ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(Response.json({ configured: true, public_key: KEY })),
      )
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      renderInApp(<NotificationsCard />)
      const sw = await screen.findByRole('switch', { name: /Settle up/ })
      expect(sw).toBeDisabled()
      expect(sw).not.toBeChecked()
      expect(screen.queryByText(/Could not load your notification choices/)).not.toBeInTheDocument()
    })

    it('still shows the load error when online and the server fails', async () => {
      const { fn } = setup()
      fn.mockImplementation((url: string) =>
        url === '/api/notifications/preferences'
          ? Promise.resolve(Response.json({ code: 'x', message: 'x' }, { status: 500 }))
          : Promise.resolve(Response.json({ configured: true, public_key: KEY })),
      )
      renderInApp(<NotificationsCard />)
      expect(await screen.findByText(/Could not load your notification choices/)).toBeInTheDocument()
    })

    it('shows a saved choice offline after a fresh load', async () => {
      const { fn } = setup()
      const first = renderInApp(<NotificationsCard />)
      await userEvent.click(await screen.findByRole('switch', { name: /Settle up/ }))
      await waitFor(() => expect(screen.getByRole('switch', { name: /Settle up/ })).not.toBeChecked())
      await waitFor(() => expect(fn.mock.calls.some(([u, i]) => u === '/api/notifications/preferences' && i?.method === 'PUT')).toBe(true))
      await new Promise((r) => setTimeout(r, 20))
      first.unmount()
      fn.mockImplementation((url: string, init?: RequestInit) =>
        url === '/api/notifications/preferences' && !init?.method
          ? Promise.reject(new TypeError('Failed to fetch'))
          : Promise.resolve(Response.json({ configured: true, public_key: KEY })),
      )
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      renderInApp(<NotificationsCard />)
      const sw = await screen.findByRole('switch', { name: /Settle up/ })
      expect(sw).toBeDisabled()
      expect(sw).not.toBeChecked()
    })

    it('turns the Reminders group off with PUT and keeps it off', async () => {
      const { fn } = setup()
      renderInApp(<NotificationsCard />)
      const sw = await screen.findByRole('switch', { name: /^Reminders/ })
      await userEvent.click(sw)
      await waitFor(() => expect(sw).not.toBeChecked())
      const put = fn.mock.calls.find(([url, init]) => url === '/api/notifications/preferences' && init?.method === 'PUT')
      expect(JSON.parse(put![1]!.body as string)).toEqual({ items: [{ group: 'reminders', enabled: false }] })
    })

    it('shows the German Reminders switch and description', async () => {
      setup()
      renderInApp(<NotificationsCard />, { language: 'de' })
      expect(await screen.findByRole('switch', { name: /^Erinnerungen/ })).toBeChecked()
      expect(screen.getByText('Check-in, Abfahrt und Check-out an deinen Reisetagen.')).toBeInTheDocument()
    })

    it('shows the switches in German', async () => {
      setup()
      renderInApp(<NotificationsCard />, { language: 'de' })
      expect(await screen.findByRole('switch', { name: /Zugstatus/ })).toBeChecked()
      expect(screen.getByText('Erinnerungen an offene Salden in deinen Reisen.')).toBeInTheDocument()
      expect(
        screen.getByText('Jemand lädt dich zu einer Reise ein oder tritt deiner Reise über einen Einladungslink bei.'),
      ).toBeInTheDocument()
    })
  })
})
