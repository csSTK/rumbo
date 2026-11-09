import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OfflineBanner } from './OfflineBanner'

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
