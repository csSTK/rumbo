import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { DocumentsPage } from './DocumentsPage'
import type { VaultDocument } from './api'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import type { ReactElement } from 'react'

function routed(page: ReactElement) {
  const root = createRootRoute()
  const documents = createRoute({ getParentRoute: () => root, path: '/documents', component: () => page })
  const settings = createRoute({ getParentRoute: () => root, path: '/settings', component: () => null })
  return createRouter({
    routeTree: root.addChildren([documents, settings]),
    history: createMemoryHistory({ initialEntries: ['/documents'] }),
  })
}

const day = 24 * 60 * 60 * 1000
const iso = (offsetDays: number) => {
  const d = new Date(Date.now() + offsetDays * day)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function doc(over: Partial<VaultDocument>): VaultDocument {
  return {
    id: 'd1',
    kind: 'passport',
    title: 'Passport Ada',
    expires_on: null,
    trip_id: null,
    content_type: 'application/pdf',
    size: 3,
    created_at: '2026-11-01T10:00:00Z',
    ...over,
  }
}

const bytes = () => new Uint8Array([1, 2, 3])

interface Stub {
  docs: VaultDocument[]
  uploadStatus?: number
}

function stubApi(state: Stub) {
  const fn = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (url === '/api/documents' && method === 'GET') return Promise.resolve(Response.json(state.docs))
    if (url === '/api/documents' && method === 'POST') {
      if (state.uploadStatus) {
        return Promise.resolve(
          Response.json({ code: 'unsupported_media_type', message: 'That file type is not supported.' }, { status: state.uploadStatus }),
        )
      }
      const form = init!.body as FormData
      const file = form.get('file') as File
      const created = doc({
        id: 'new',
        title: String(form.get('title')),
        kind: String(form.get('kind')) as VaultDocument['kind'],
        expires_on: (form.get('expires_on') as string | null) || null,
        content_type: file.type,
      })
      state.docs = [...state.docs, created]
      return Promise.resolve(Response.json(created, { status: 201 }))
    }
    const file = url.match(/^\/api\/documents\/([^/]+)\/file$/)
    if (file) return Promise.resolve(new Response(bytes(), { headers: { 'Content-Type': 'application/pdf' } }))
    const one = url.match(/^\/api\/documents\/([^/]+)$/)
    if (one && method === 'DELETE') {
      state.docs = state.docs.filter((d) => d.id !== one[1])
      return Promise.resolve(new Response(null, { status: 204 }))
    }
    return Promise.reject(new Error(`unexpected ${method} ${url}`))
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

function calls(fn: ReturnType<typeof stubApi>, method: string, matcher: RegExp | string) {
  return fn.mock.calls.filter(
    ([u, i]) => (i?.method ?? 'GET') === method && (typeof matcher === 'string' ? u === matcher : matcher.test(u)),
  )
}

function renderPage() {
  render(
    <RouterProvider router={routed(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><DocumentsPage /></QueryClientProvider>)} />
  )
}

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { value, configurable: true })
  onlineManager.setOnline(value)
}

beforeEach(async () => {
  await db.clearAll()
  setOnline(true)
  document.cookie = 'rumbo_csrf=csrf-123'
  URL.createObjectURL = vi.fn(() => 'blob:fake')
  URL.revokeObjectURL = vi.fn()
})
afterEach(() => {
  vi.unstubAllGlobals()
  setOnline(true)
  document.cookie = 'rumbo_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT'
})

describe('DocumentsPage', () => {
  it('puts a back link to settings before the page heading', async () => {
    stubApi({ docs: [] })
    renderPage()
    const heading = await screen.findByRole('heading', { level: 1, name: 'Documents' })
    const links = screen.getAllByRole('link')
    expect(links[0]).toHaveAccessibleName('Back')
    expect(links[0]).toHaveAttribute('href', '/settings')
    expect(links[0].compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('lists documents grouped by kind with expiry badges', async () => {
    stubApi({
      docs: [
        doc({ id: 'a', title: 'Passport Ada', kind: 'passport', expires_on: iso(-3) }),
        doc({ id: 'b', title: 'Visa Japan', kind: 'visa', expires_on: iso(10) }),
        doc({ id: 'c', title: 'Travel cover', kind: 'insurance', expires_on: iso(400) }),
        doc({ id: 'd', title: 'Misc note', kind: 'other', expires_on: null }),
      ],
    })
    renderPage()
    const passports = await screen.findByRole('group', { name: 'Passports' })
    expect(within(passports).getByText('Passport Ada')).toBeInTheDocument()
    expect(within(passports).getByText('Expired')).toBeInTheDocument()
    const visas = screen.getByRole('group', { name: 'Visas' })
    expect(within(visas).getByText(/Expires in 10 days/)).toBeInTheDocument()
    const insurance = screen.getByRole('group', { name: 'Insurance' })
    expect(within(insurance).getByText(/^Expires /)).toBeInTheDocument()
    expect(within(screen.getByRole('group', { name: 'Other' })).queryByText(/Expire/)).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: 'ID cards' })).not.toBeInTheDocument()
  })

  it('uploads a document as multipart with the CSRF header and lists it', async () => {
    const fn = stubApi({ docs: [] })
    renderPage()
    await screen.findByText(/no documents yet/i)
    await userEvent.click(screen.getByRole('button', { name: 'Add document' }))
    const dialog = screen.getByRole('dialog', { name: 'Add document' })
    const file = new File(['%PDF'], 'passport.pdf', { type: 'application/pdf' })
    await userEvent.upload(within(dialog).getByLabelText('File'), file)
    await userEvent.clear(within(dialog).getByLabelText('Title')) // pre-filled from the file name
    await userEvent.type(within(dialog).getByLabelText('Title'), 'Passport Ada')
    await userEvent.selectOptions(within(dialog).getByLabelText('Type'), 'passport')
    await userEvent.type(within(dialog).getByLabelText('Expires on'), '2030-05-01')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Upload' }))

    expect(await screen.findByText('Passport Ada')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    const [[, init]] = calls(fn, 'POST', '/api/documents')
    expect(init!.body).toBeInstanceOf(FormData)
    const form = init!.body as FormData
    expect(form.get('title')).toBe('Passport Ada')
    expect(form.get('kind')).toBe('passport')
    expect(form.get('expires_on')).toBe('2030-05-01')
    expect((form.get('file') as File).name).toBe('passport.pdf')
    const headers = new Headers(init!.headers)
    expect(headers.get('X-CSRF-Token')).toBe('csrf-123')
    expect(headers.has('Content-Type')).toBe(false)
  })

  it('shows the server message when the upload is refused', async () => {
    stubApi({ docs: [], uploadStatus: 415 })
    renderPage()
    await screen.findByText(/no documents yet/i)
    await userEvent.click(screen.getByRole('button', { name: 'Add document' }))
    const dialog = screen.getByRole('dialog', { name: 'Add document' })
    await userEvent.upload(within(dialog).getByLabelText('File'), new File(['x'], 'a.pdf', { type: 'application/pdf' }))
    await userEvent.type(within(dialog).getByLabelText('Title'), 'Thing')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Upload' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('That file type is not supported.')
  })

  it('deletes a document after confirming, and drops its offline copy', async () => {
    const fn = stubApi({ docs: [doc({ id: 'a', title: 'Passport Ada' })] })
    renderPage()
    const row = (await screen.findByText('Passport Ada')).closest('li')!
    await userEvent.click(within(row).getByRole('checkbox', { name: /available offline/i }))
    await waitFor(async () => expect(await db.document_files.count()).toBe(1))
    await userEvent.click(within(row).getByRole('button', { name: 'Delete' }))
    expect(calls(fn, 'DELETE', /./)).toHaveLength(0)
    await userEvent.click(within(row).getByRole('button', { name: 'Confirm delete' }))
    await waitFor(() => expect(screen.queryByText('Passport Ada')).not.toBeInTheDocument())
    expect(calls(fn, 'DELETE', '/api/documents/a')).toHaveLength(1)
    expect(await db.document_files.count()).toBe(0)
  })

  it('stores the file in Dexie when "Available offline" is switched on, and removes it when off', async () => {
    const fn = stubApi({ docs: [doc({ id: 'a' })] })
    renderPage()
    const toggle = await screen.findByRole('checkbox', { name: /available offline/i })
    await userEvent.click(toggle)
    await waitFor(() => expect(toggle).toBeChecked())
    const stored = await db.document_files.get('a')
    expect(stored?.meta.title).toBe('Passport Ada')
    expect(new Uint8Array(stored!.data)).toEqual(bytes())
    expect(calls(fn, 'GET', '/api/documents/a/file')).toHaveLength(1)
    await userEvent.click(toggle)
    await waitFor(async () => expect(await db.document_files.count()).toBe(0))
  })

  it('opens an offline copy from Dexie without touching the network', async () => {
    const meta = doc({ id: 'a', content_type: 'application/pdf' })
    await db.document_files.put({ id: 'a', meta, data: bytes().buffer })
    setOnline(false)
    const fn = stubApi({ docs: [] })
    renderPage()
    const row = (await screen.findByText('Passport Ada')).closest('li')!
    await userEvent.click(within(row).getByRole('button', { name: 'Open' }))
    const viewer = screen.getByRole('dialog', { name: 'Passport Ada' })
    expect(await within(viewer).findByTitle('Passport Ada')).toHaveAttribute('src', 'blob:fake')
    expect(fn).not.toHaveBeenCalled()
  })

  it('shows an image inline and offers a download for HEIC', async () => {
    stubApi({
      docs: [
        doc({ id: 'p', title: 'Photo', content_type: 'image/png' }),
        doc({ id: 'h', title: 'Scan', kind: 'visa', content_type: 'image/heic' }),
      ],
    })
    renderPage()
    const photo = (await screen.findByText('Photo')).closest('li')!
    await userEvent.click(within(photo).getByRole('button', { name: 'Open' }))
    expect(await screen.findByRole('img', { name: 'Photo' })).toHaveAttribute('src', 'blob:fake')
    await userEvent.click(screen.getByRole('button', { name: 'Close' }))

    const scan = screen.getByText('Scan').closest('li')!
    await userEvent.click(within(scan).getByRole('button', { name: 'Open' }))
    const viewer = screen.getByRole('dialog', { name: 'Scan' })
    expect(within(viewer).queryByRole('img')).not.toBeInTheDocument()
    expect(await within(viewer).findByRole('link', { name: 'Download' })).toHaveAttribute('download')
  })

  it('drops the offline copy of a document that was deleted on another device', async () => {
    for (const id of ['a', 'b']) await db.document_files.put({ id, meta: doc({ id, title: id }), data: bytes().buffer })
    stubApi({ docs: [doc({ id: 'a', title: 'a' })] })
    renderPage()
    await waitFor(async () => expect(await db.document_files.toCollection().primaryKeys()).toEqual(['a']))
    expect(screen.queryByText('b')).not.toBeInTheDocument()
  })

  it('shows an error when the list cannot be loaded', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ code: 'x', message: 'boom' }, { status: 500 }))))
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not load/i)
  })
})
