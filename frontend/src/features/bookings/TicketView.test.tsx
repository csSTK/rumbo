import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import { i18n } from '../../shared/i18n'
import { TicketView } from './TicketView'

const fetchAttachment = vi.hoisted(() => vi.fn())
vi.mock('./api', () => ({ fetchAttachment }))
vi.mock('../../shared/offline/attachments', () => ({ readAttachment: () => Promise.resolve(undefined) }))

describe('TicketView load errors', () => {
  beforeEach(() => {
    fetchAttachment.mockReset()
    void i18n.changeLanguage('en')
  })

  it('shows the ticket-specific text when the error body was not JSON', async () => {
    fetchAttachment.mockRejectedValue(new ApiError(500, { code: 'unknown_error', message: 'Request failed' }))
    render(<TicketView tripId="t" bookingId="b" version={1} online />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the ticket.')
  })

  it('shows the code text for a server error with a code', async () => {
    fetchAttachment.mockRejectedValue(new ApiError(404, { code: 'not_found', message: 'No attachment' }))
    render(<TicketView tripId="t" bookingId="b" version={1} online />)
    expect(await screen.findByRole('alert')).toHaveTextContent('No attachment')
  })
})
