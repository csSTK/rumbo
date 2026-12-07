import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { OfflineBanner } from './OfflineBanner'
import { syncEngine } from './instance'
import { setSyncBlocked } from './syncState'

function setOnline(value: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(value)
  act(() => {
    window.dispatchEvent(new Event(value ? 'online' : 'offline'))
  })
}

afterEach(() => vi.restoreAllMocks())

describe('OfflineBanner', () => {
  it('keeps an empty live region while online', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    render(<OfflineBanner />)
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('says changes stay on the device while offline and goes away when back online', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    render(<OfflineBanner />)
    setOnline(false)
    expect(screen.getByRole('status')).toHaveTextContent(/offline/i)
    expect(screen.getByRole('status')).toHaveTextContent(/saved on this device/i)
    setOnline(true)
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })
})

describe('OfflineBanner sync blocked', () => {
  afterEach(() => setSyncBlocked(false))

  it('shows a retry button when sync is blocked and retries on click', async () => {
    const syncNow = vi.spyOn(syncEngine, 'syncNow').mockResolvedValue('ok')
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    render(<OfflineBanner />)
    expect(screen.queryByRole('button', { name: /^try again$/i })).toBeNull()
    act(() => setSyncBlocked(true))
    expect(screen.getByRole('status')).toHaveTextContent(/sync/i)
    await userEvent.click(screen.getByRole('button', { name: /^try again$/i }))
    expect(syncNow).toHaveBeenCalled()
  })
})
