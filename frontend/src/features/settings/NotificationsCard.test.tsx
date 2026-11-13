import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../notifications/testSupport'
import { NotificationsCard } from './NotificationsCard'

const KEY = 'AQIDBA' // base64url of bytes 1,2,3,4

interface Env {
  permission?: NotificationPermission
  requested?: NotificationPermission
  existing?: boolean
  config?: { configured: boolean; public_key: string | null }
  subscribePost?: Response
}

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
    if (url === '/api/push/subscriptions' && init?.method === 'POST')
      return Promise.resolve(env.subscribePost ?? Response.json({ id: 's1' }, { status: 201 }))
    if (url === '/api/push/subscriptions' && init?.method === 'DELETE')
      return Promise.resolve(new Response(null, { status: 204 }))
    return Promise.reject(new Error(`unexpected ${url}`))
  })
  vi.stubGlobal('fetch', fn)
  return { subscription, pushManager, requestPermission, fn }
}

afterEach(() => {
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
})
