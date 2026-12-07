import { screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { useOnlineStatus } from '../offline/useOnlineStatus'
import { OfflineBanner } from '../offline/OfflineBanner'

vi.mock('../offline/useOnlineStatus', () => ({ useOnlineStatus: vi.fn(() => false) }))

describe('OfflineBanner (de)', () => {
  it('shows the German offline text', async () => {
    vi.mocked(useOnlineStatus).mockReturnValue(false)
    await renderWithI18n(<OfflineBanner />, { language: 'de' })
    expect(screen.getByText(/Du bist offline/)).toBeInTheDocument()
  })
})
