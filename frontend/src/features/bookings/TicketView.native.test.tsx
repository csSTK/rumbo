import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../../shared/i18n'
import { TicketView } from './TicketView'

const native = vi.hoisted(() => ({ value: true }))
const share = vi.hoisted(() => vi.fn(async () => undefined))
const readAttachment = vi.hoisted(() => vi.fn())
vi.mock('../../shared/native/platform', () => ({ isNative: () => native.value }))
vi.mock('../../shared/native/shareFile', () => ({ shareFile: share }))
vi.mock('../../shared/offline/attachments', () => ({ readAttachment }))
vi.mock('./api', () => ({ fetchAttachment: vi.fn() }))

const stored = (type: string) => ({ version: 1, blob: new Blob(['x'], { type }) })

beforeEach(() => {
  native.value = true
  share.mockClear()
  readAttachment.mockReset()
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:1', revokeObjectURL: () => undefined }))
  void i18n.changeLanguage('en')
})

describe('TicketView on the native apps', () => {
  it('opens a stored PDF ticket offline through the share bridge', async () => {
    readAttachment.mockResolvedValue(stored('application/pdf'))
    render(<TicketView tripId="t" bookingId="b" version={1} online={false} />)
    await userEvent.click(await screen.findByRole('button', { name: /Open ticket/ }))
    await waitFor(() => expect(share).toHaveBeenCalledOnce())
    expect(share).toHaveBeenCalledWith(expect.objectContaining({ name: 'ticket.pdf', mimeType: 'application/pdf', blob: expect.any(Blob) }))
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('sends a Wallet pass through the share bridge with the pkpass name', async () => {
    readAttachment.mockResolvedValue(stored('application/vnd.apple.pkpass'))
    render(<TicketView tripId="t" bookingId="b" version={1} online={false} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Download' }))
    await waitFor(() => expect(share).toHaveBeenCalledOnce())
    expect(share).toHaveBeenCalledWith(expect.objectContaining({ name: 'ticket.pkpass', mimeType: 'application/vnd.apple.pkpass' }))
  })

  it('says so when the file could not be handed over', async () => {
    readAttachment.mockResolvedValue(stored('application/pdf'))
    share.mockRejectedValueOnce(new Error('nope'))
    render(<TicketView tripId="t" bookingId="b" version={1} online={false} />)
    await userEvent.click(await screen.findByRole('button', { name: /Open ticket/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open the ticket.')
  })
})

describe('TicketView busy state', () => {
  it('disables the button while the file is handed over, so a second tap shares nothing', async () => {
    readAttachment.mockResolvedValue(stored('application/pdf'))
    let finish: () => void = () => undefined
    share.mockImplementationOnce(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined) }))
    render(<TicketView tripId="t" bookingId="b" version={1} online={false} />)
    const button = await screen.findByRole('button', { name: /Open ticket/ })
    await userEvent.click(button)
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
    await userEvent.click(button)
    expect(share).toHaveBeenCalledOnce()
    finish()
    await waitFor(() => expect(button).toBeEnabled())
  })
})

describe('TicketView in the browser', () => {
  it('keeps the new-tab link for a PDF and never uses the bridge', async () => {
    native.value = false
    readAttachment.mockResolvedValue(stored('application/pdf'))
    render(<TicketView tripId="t" bookingId="b" version={1} online={false} />)
    const link = await screen.findByRole('link', { name: /Open ticket/ })
    expect(link).toHaveAttribute('target', '_blank')
    expect(share).not.toHaveBeenCalled()
  })

  it('keeps the download link for a Wallet pass', async () => {
    native.value = false
    readAttachment.mockResolvedValue(stored('application/vnd.apple.pkpass'))
    render(<TicketView tripId="t" bookingId="b" version={1} online={false} />)
    expect(await screen.findByRole('link', { name: 'Download' })).toHaveAttribute('download', 'ticket.pkpass')
  })
})
