import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'

const order = vi.hoisted(() => [] as string[])
const clearServerUrl = vi.hoisted(() => vi.fn(async () => void order.push('clear')))
const getServerUrl = vi.hoisted(() => vi.fn(async (): Promise<string | null> => 'https://rumbo.example.org'))
const wipe = vi.hoisted(() => vi.fn(async () => void order.push('wipe')))

vi.mock('../../shared/native/serverUrl', () => ({ clearServerUrl, getServerUrl }))
const dropNativePushLocal = vi.hoisted(() => vi.fn(async () => void order.push('drop')))
vi.mock('../../shared/native/pushNotifications', () => ({ dropNativePushLocal }))
vi.mock('../../shared/offline/wipe', () => ({ wipeLocalData: wipe }))
vi.mock('../../shared/offline/instance', () => ({ syncEngine: { syncNow: async () => undefined } }))

import { ServerCard } from './ServerCard'

const win = window as unknown as { Capacitor?: { isNativePlatform: () => boolean } }

function ui() {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <ServerCard />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  order.length = 0
  clearServerUrl.mockClear()
  wipe.mockClear()
  dropNativePushLocal.mockClear()
})
afterEach(() => {
  delete win.Capacitor
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ServerCard', () => {
  it('renders nothing in the web build', async () => {
    const { container } = await renderWithI18n(ui())
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByText('Server')).not.toBeInTheDocument()
  })

  it('shows the host in the native app', async () => {
    win.Capacitor = { isNativePlatform: () => true }
    await renderWithI18n(ui())
    expect(screen.getByRole('heading', { name: 'Server' })).toBeInTheDocument()
    expect(screen.getByText(`Connected to ${window.location.host}`)).toBeInTheDocument()
  })

  it('asks first, then signs out, wipes and clears the stored server', async () => {
    win.Capacitor = { isNativePlatform: () => true }
    const fetchMock = vi.fn(async (url: string) => {
      order.push(`fetch ${url}`)
      return new Response(null, { status: 204 })
    })
    vi.stubGlobal('fetch', fetchMock)
    await renderWithI18n(ui())
    await userEvent.click(screen.getByRole('button', { name: 'Change server' }))
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()
    expect(clearServerUrl).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Sign out and change' }))
    await waitFor(() => expect(clearServerUrl).toHaveBeenCalledTimes(1))
    expect(order).toEqual(['fetch /api/auth/logout', 'drop', 'wipe', 'clear'])
  })

  it('keeps the server when the user cancels', async () => {
    win.Capacitor = { isNativePlatform: () => true }
    await renderWithI18n(ui())
    await userEvent.click(screen.getByRole('button', { name: 'Change server' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(clearServerUrl).not.toHaveBeenCalled()
  })

  it('explains why the change is disabled offline and ties the hint to the button', async () => {
    win.Capacitor = { isNativePlatform: () => true }
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await renderWithI18n(ui())
    const button = screen.getByRole('button', { name: 'Change server' })
    expect(button).toBeDisabled()
    expect(screen.getByText('Connect to the internet to change the server.')).toBeInTheDocument()
    expect(button).toHaveAccessibleDescription('Connect to the internet to change the server.')
  })

  it('shows no offline hint and keeps the button enabled online', async () => {
    win.Capacitor = { isNativePlatform: () => true }
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    await renderWithI18n(ui())
    const button = screen.getByRole('button', { name: 'Change server' })
    expect(button).toBeEnabled()
    expect(screen.queryByText('Connect to the internet to change the server.')).not.toBeInTheDocument()
    expect(button).not.toHaveAccessibleDescription()
  })

  it('does not clear the server when sign-out fails', async () => {
    win.Capacitor = { isNativePlatform: () => true }
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })))
    await renderWithI18n(ui())
    await userEvent.click(screen.getByRole('button', { name: 'Change server' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out and change' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not change the server')
    expect(clearServerUrl).not.toHaveBeenCalled()
    expect(dropNativePushLocal).not.toHaveBeenCalled()
  })

  it('touches nothing on a shell that is too old to forget the server, and says to update the app', async () => {
    win.Capacitor = { isNativePlatform: () => true }
    // What @capacitor/core throws for a method the installed native plugin does not have.
    getServerUrl.mockRejectedValueOnce(
      Object.assign(new Error('"RumboShell.server()" is not implemented on android'), { code: 'UNIMPLEMENTED' }),
    )
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    await renderWithI18n(ui())
    await userEvent.click(screen.getByRole('button', { name: 'Change server' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out and change' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This app is outdated. Install the current version to change the server.',
    )
    expect(fetchMock).not.toHaveBeenCalled()
    expect(dropNativePushLocal).not.toHaveBeenCalled()
    expect(wipe).not.toHaveBeenCalled()
    expect(clearServerUrl).not.toHaveBeenCalled()
  })
})
