import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const shell = vi.hoisted(() => ({ info: { unreachable: false, host: null as string | null } as Record<string, unknown> }))

vi.mock('./router', () => ({ router: { navigate: vi.fn() } }))
vi.mock('@tanstack/react-router', () => ({ RouterProvider: () => <p>router</p> }))
vi.mock('../features/native/ServerSetupPage', () => ({ ServerSetupPage: () => <p>server setup</p> }))
vi.mock('../features/native/ServerUnreachablePage', () => ({
  ServerUnreachablePage: ({ host }: { host: string | null }) => <p>unreachable {host}</p>,
}))
vi.mock('../shared/native/shellInfo', () => ({ getShellInfo: async () => shell.info }))
vi.mock('../shared/offline/OfflineBanner', () => ({ OfflineBanner: () => null }))
vi.mock('../shared/pwa/UpdatePrompt', () => ({ UpdatePrompt: () => null }))
vi.mock('../shared/offline/SyncConflictWarning', () => ({ SyncConflictWarning: () => null }))
vi.mock('../shared/offline/SyncRunner', () => ({ SyncRunner: () => null }))
vi.mock('../shared/i18n/LanguageSync', () => ({ LanguageSync: () => null }))
vi.mock('./sessionExpiry', () => ({ installSessionExpiry: () => () => undefined }))

import { App } from './App'

const win = window as unknown as { Capacitor?: { isNativePlatform: () => boolean } }
function onShellOrigin() {
  win.Capacitor = { isNativePlatform: () => true }
  vi.spyOn(window, 'location', 'get').mockReturnValue({ protocol: 'https:', hostname: 'localhost', port: '' } as Location)
}
afterEach(() => {
  delete win.Capacitor
  shell.info = { unreachable: false, host: null }
  vi.restoreAllMocks()
})

describe('App', () => {
  it('never shows the server or unreachable screen in the web build', () => {
    shell.info = { unreachable: true, host: 'rumbo.example.org' }
    render(<App />)
    expect(screen.getByText('router')).toBeInTheDocument()
    expect(screen.queryByText('server setup')).not.toBeInTheDocument()
    expect(screen.queryByText(/unreachable/)).not.toBeInTheDocument()
  })

  it('shows only the server screen on the bundled origin of the native app', async () => {
    onShellOrigin()
    render(<App />)
    expect(await screen.findByText('server setup')).toBeInTheDocument()
    expect(screen.queryByText('router')).not.toBeInTheDocument()
    expect(screen.queryByText(/unreachable/)).not.toBeInTheDocument()
  })

  it('shows the unreachable screen with the stored host when the shell fell back', async () => {
    onShellOrigin()
    shell.info = { unreachable: true, host: 'rumbo.example.org' }
    render(<App />)
    expect(await screen.findByText('unreachable rumbo.example.org')).toBeInTheDocument()
    expect(screen.queryByText('server setup')).not.toBeInTheDocument()
  })

  it('shows the first-run screen when the unreachable field is missing', async () => {
    onShellOrigin()
    shell.info = {}
    render(<App />)
    expect(await screen.findByText('server setup')).toBeInTheDocument()
  })
})
