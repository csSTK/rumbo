import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { renderInApp } from '../notifications/testSupport'
import { NotificationsCard } from './NotificationsCard'

const pushApi = vi.hoisted(() => ({
  nativePushState: vi.fn(),
  enableNativePush: vi.fn(),
  disableNativePush: vi.fn(),
}))
vi.mock('../../shared/native/pushNotifications', () => pushApi)
vi.mock('../../shared/native/platform', () => ({ isNative: () => true, nativePlatform: () => 'android' }))

const GROUPS = ['train_status', 'booking_import', 'settle_up', 'document_expiry', 'poll_closed', 'trip_invite', 'reminders']

function mockServer(native: { android: boolean; ios: boolean }) {
  const fn = vi.fn((url: string) => {
    if (url === '/api/push/public-key') return Promise.resolve(Response.json({ configured: false, public_key: null, native }))
    if (url === '/api/notifications/preferences')
      return Promise.resolve(Response.json({ items: GROUPS.map((group) => ({ group, enabled: true })) }))
    return Promise.reject(new Error(`unexpected ${url}`))
  })
  vi.stubGlobal('fetch', fn)
}

beforeEach(() => {
  pushApi.nativePushState.mockResolvedValue({ permission: 'prompt', enabled: false })
  pushApi.enableNativePush.mockResolvedValue('enabled')
  pushApi.disableNativePush.mockResolvedValue(undefined)
})
afterEach(async () => {
  await db.meta.clear()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const toggle = () => screen.findByRole('switch', { name: 'Notifications on this device' })

describe('NotificationsCard in the native app', () => {
  it('turns on through the native path and never touches the service worker', async () => {
    mockServer({ android: true, ios: false })
    renderInApp(<NotificationsCard />)
    const sw = await toggle()
    await waitFor(() => expect(sw).toBeEnabled())
    await userEvent.click(sw)
    await waitFor(() => expect(sw).toBeChecked())
    expect(pushApi.enableNativePush).toHaveBeenCalledWith('android')
  })

  it('shows the on state from the local flag and turns it off', async () => {
    pushApi.nativePushState.mockResolvedValue({ permission: 'granted', enabled: true })
    mockServer({ android: true, ios: false })
    renderInApp(<NotificationsCard />)
    const sw = await toggle()
    await waitFor(() => expect(sw).toBeChecked())
    await userEvent.click(sw)
    await waitFor(() => expect(sw).not.toBeChecked())
    expect(pushApi.disableNativePush).toHaveBeenCalledOnce()
  })

  it('shows the system-settings hint when the permission is denied, and the switch stays off', async () => {
    pushApi.nativePushState.mockResolvedValue({ permission: 'prompt', enabled: false })
    pushApi.enableNativePush.mockResolvedValue('denied')
    mockServer({ android: true, ios: false })
    renderInApp(<NotificationsCard />)
    const sw = await toggle()
    await waitFor(() => expect(sw).toBeEnabled())
    await userEvent.click(sw)
    expect(await screen.findByText(/Open your phone's system settings/)).toBeInTheDocument()
    expect(sw).not.toBeChecked()
    expect(sw).toBeDisabled()
  })

  it('shows the denied hint straight away when the OS permission is blocked', async () => {
    pushApi.nativePushState.mockResolvedValue({ permission: 'denied', enabled: false })
    mockServer({ android: true, ios: false })
    renderInApp(<NotificationsCard />)
    expect(await screen.findByText(/Open your phone's system settings/)).toBeInTheDocument()
  })

  it('says so when this server has no push credentials for the platform', async () => {
    mockServer({ android: false, ios: true })
    renderInApp(<NotificationsCard />)
    expect(await screen.findByText(/isn't set up to send push notifications to this phone/)).toBeInTheDocument()
    expect(await toggle()).toBeDisabled()
  })

  it('shows an error when turning on fails', async () => {
    pushApi.enableNativePush.mockRejectedValue(new Error('boom'))
    mockServer({ android: true, ios: false })
    renderInApp(<NotificationsCard />)
    const sw = await toggle()
    await waitFor(() => expect(sw).toBeEnabled())
    await userEvent.click(sw)
    expect(await screen.findByText('Could not turn on notifications. Try again.')).toBeInTheDocument()
  })
})
