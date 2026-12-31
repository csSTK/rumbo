import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const sw = vi.hoisted(() => ({
  needRefresh: false,
  setNeedRefresh: vi.fn(),
  updateServiceWorker: vi.fn(),
  registerCalls: 0,
}))

vi.mock('virtual:pwa-register/react', () => ({
  useRegisterSW: () => {
    sw.registerCalls += 1
    return {
      needRefresh: [sw.needRefresh, sw.setNeedRefresh],
      offlineReady: [false, vi.fn()],
      updateServiceWorker: sw.updateServiceWorker,
    }
  },
}))

import { UpdatePrompt } from './UpdatePrompt'

describe('UpdatePrompt', () => {
  beforeEach(() => {
    sw.needRefresh = false
    sw.setNeedRefresh.mockClear()
    sw.updateServiceWorker.mockClear()
  })

  it('renders nothing while no new version is waiting', () => {
    render(<UpdatePrompt />)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('announces a new version and reloads into it on request', async () => {
    sw.needRefresh = true
    render(<UpdatePrompt />)
    expect(screen.getByRole('status')).toHaveTextContent('A new version of Rumbo is available.')
    await userEvent.click(screen.getByRole('button', { name: 'Reload' }))
    expect(sw.updateServiceWorker).toHaveBeenCalledWith(true)
  })

  it('can be dismissed without reloading', async () => {
    sw.needRefresh = true
    render(<UpdatePrompt />)
    await userEvent.click(screen.getByRole('button', { name: 'Later' }))
    expect(sw.setNeedRefresh).toHaveBeenCalledWith(false)
    expect(sw.updateServiceWorker).not.toHaveBeenCalled()
  })
})

describe('update toast placement', () => {
  const css = readFileSync(join(process.cwd(), 'src/shared/pwa/update-prompt.css'), 'utf8')

  it('clears the tab bar at the bar clearance token only while the tab bar is mounted', () => {
    expect(css).toMatch(/html\[data-has-tab-bar\]\s+\.update-prompt\s*\{[^}]*bottom:\s*var\(--size-bar-clearance\);/)
  })

  it('uses the plain safe-area bottom where no tab bar renders (home, settings, login, desktop)', () => {
    const base = css.match(/^\.update-prompt\s*\{([^}]*)\}/m)?.[1] ?? ''
    expect(base).toMatch(/bottom:\s*max\(var\(--space-7\),\s*env\(safe-area-inset-bottom\)\);/)
    expect(base).not.toMatch(/--size-bar-clearance/)
  })
})

describe('UpdatePrompt on the native shell origin', () => {
  it('does not register a service worker inside the app shell', () => {
    const win = window as unknown as { Capacitor?: unknown }
    win.Capacitor = { isNativePlatform: () => true }
    const location = vi
      .spyOn(window, 'location', 'get')
      .mockReturnValue({ protocol: 'https:', hostname: 'localhost', port: '' } as Location)
    sw.needRefresh = true
    sw.registerCalls = 0
    try {
      render(<UpdatePrompt />)
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
      expect(sw.registerCalls).toBe(0)
    } finally {
      delete win.Capacitor
      location.mockRestore()
    }
  })
})
