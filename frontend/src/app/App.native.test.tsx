import { render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('./router', () => ({ router: { navigate: vi.fn() } }))
vi.mock('@tanstack/react-router', () => ({ RouterProvider: () => <p>router</p> }))
vi.mock('../features/native/ServerSetupPage', () => ({ ServerSetupPage: () => <p>server setup</p> }))
vi.mock('../shared/offline/OfflineBanner', () => ({ OfflineBanner: () => null }))
vi.mock('../shared/pwa/UpdatePrompt', () => ({ UpdatePrompt: () => null }))
vi.mock('../shared/offline/SyncConflictWarning', () => ({ SyncConflictWarning: () => null }))
vi.mock('../shared/offline/SyncRunner', () => ({ SyncRunner: () => null }))
vi.mock('../shared/i18n/LanguageSync', () => ({ LanguageSync: () => null }))
vi.mock('./sessionExpiry', () => ({ installSessionExpiry: () => () => undefined }))

import { App } from './App'

const win = window as unknown as { Capacitor?: { isNativePlatform: () => boolean } }
afterEach(() => {
  delete win.Capacitor
  vi.restoreAllMocks()
})

describe('App', () => {
  it('never shows the server screen in the web build', () => {
    render(<App />)
    expect(screen.getByText('router')).toBeInTheDocument()
    expect(screen.queryByText('server setup')).not.toBeInTheDocument()
  })

  it('shows only the server screen on the bundled origin of the native app', () => {
    win.Capacitor = { isNativePlatform: () => true }
    vi.spyOn(window, 'location', 'get').mockReturnValue({ protocol: 'https:', hostname: 'localhost', port: '' } as Location)
    render(<App />)
    expect(screen.getByText('server setup')).toBeInTheDocument()
    expect(screen.queryByText('router')).not.toBeInTheDocument()
  })
})
