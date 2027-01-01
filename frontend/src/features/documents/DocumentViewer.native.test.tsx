import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../../shared/i18n'
import { DocumentViewer } from './DocumentViewer'
import type { VaultDocument } from './api'

const native = vi.hoisted(() => ({ value: true }))
const share = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../../shared/native/platform', () => ({ isNative: () => native.value }))
vi.mock('../../shared/native/shareFile', () => ({ shareFile: share }))
vi.mock('./offline', () => ({ offlineCopy: async () => ({ data: new Uint8Array([1, 2, 3]).buffer }) }))
vi.mock('./api', () => ({ fetchDocumentFile: vi.fn() }))

const doc = (over: Partial<VaultDocument> = {}): VaultDocument => ({
  id: 'd1',
  kind: 'passport',
  title: 'Passport Ada',
  expires_on: null,
  trip_id: null,
  content_type: 'application/pdf',
  size: 3,
  created_at: '2026-11-01T10:00:00Z',
  ...over,
})

beforeEach(() => {
  native.value = true
  share.mockClear()
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:1', revokeObjectURL: () => undefined }))
  void i18n.changeLanguage('en')
})

describe('DocumentViewer on the native apps', () => {
  it('offers open or share instead of a PDF iframe and a download link', async () => {
    const { container } = render(<DocumentViewer doc={doc()} onClose={() => undefined} />)
    const button = await screen.findByRole('button', { name: 'Open or share' })
    expect(container.ownerDocument.querySelector('iframe')).toBeNull()
    expect(screen.queryByRole('link', { name: 'Download' })).not.toBeInTheDocument()
    await userEvent.click(button)
    await waitFor(() => expect(share).toHaveBeenCalledOnce())
    expect(share).toHaveBeenCalledWith(expect.objectContaining({ name: 'Passport Ada.pdf', mimeType: 'application/pdf', blob: expect.any(Blob) }))
  })

  it('still shows an image inline and shares it with its extension', async () => {
    render(<DocumentViewer doc={doc({ content_type: 'image/png', title: 'Visa' })} onClose={() => undefined} />)
    expect(await screen.findByRole('img', { name: 'Visa' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Open or share' }))
    await waitFor(() => expect(share).toHaveBeenCalledWith(expect.objectContaining({ name: 'Visa.png' })))
  })

  it('says so when the file could not be handed over', async () => {
    share.mockRejectedValueOnce(new Error('nope'))
    render(<DocumentViewer doc={doc()} onClose={() => undefined} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Open or share' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not open or share this document.')
  })
})

describe('DocumentViewer busy state', () => {
  it('disables the button while the file is handed over, so a second tap shares nothing', async () => {
    let finish: () => void = () => undefined
    share.mockImplementationOnce(() => new Promise<undefined>((resolve) => { finish = () => resolve(undefined) }))
    render(<DocumentViewer doc={doc()} onClose={() => undefined} />)
    const button = await screen.findByRole('button', { name: 'Open or share' })
    await userEvent.click(button)
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-busy', 'true')
    await userEvent.click(button)
    expect(share).toHaveBeenCalledOnce()
    finish()
    await waitFor(() => expect(button).toBeEnabled())
  })
})

describe('DocumentViewer in the browser', () => {
  it('keeps the PDF iframe and the download link', async () => {
    native.value = false
    render(<DocumentViewer doc={doc()} onClose={() => undefined} />)
    expect(await screen.findByRole('link', { name: 'Download' })).toHaveAttribute('download', 'Passport Ada.pdf')
    expect(document.querySelector('iframe')).not.toBeNull()
    expect(share).not.toHaveBeenCalled()
  })
})
