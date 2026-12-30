import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { meQuery, type CurrentUser } from '../auth/api'
import { db } from '../../shared/offline/db'
import { USER_KEY } from '../../shared/offline/userKey'
import { documentsQuery, type VaultDocument } from './api'
import { PruneDocumentCopies } from './PruneDocumentCopies'

const meta = (id: string): VaultDocument => ({
  id,
  kind: 'passport',
  title: id,
  expires_on: null,
  trip_id: null,
  content_type: 'application/pdf',
  size: 3,
  created_at: '2026-11-01T10:00:00Z',
})
const copy = (id: string) => db.document_files.put({ id, meta: meta(id), data: new ArrayBuffer(3) })
const ids = async () => (await db.document_files.toCollection().primaryKeys()).sort()
const load = () => new QueryClient().fetchQuery({ ...documentsQuery, retry: false })
const setOnline = (value: boolean) => Object.defineProperty(navigator, 'onLine', { value, configurable: true })

function stubFetch(answer: () => Response | Promise<Response>) {
  const fn = vi.fn(async () => answer())
  vi.stubGlobal('fetch', fn)
  return fn
}

beforeEach(async () => {
  await db.clearAll()
  await db.setMeta(USER_KEY, 'u1')
  setOnline(true)
})
afterEach(() => {
  vi.unstubAllGlobals()
  setOnline(true)
})

describe('offline copies after loading the document list', () => {
  it('drops the copy of a document the server no longer lists', async () => {
    await copy('a')
    await copy('b')
    const fn = stubFetch(() => Response.json([meta('a')]))
    await load()
    expect(await ids()).toEqual(['a'])
    expect(fn).toHaveBeenCalledWith('/api/documents', expect.objectContaining({ cache: 'no-store' }))
  })

  it('drops every copy when the server lists no document', async () => {
    await copy('a')
    stubFetch(() => Response.json([]))
    await load()
    expect(await ids()).toEqual([])
  })

  it.each([
    ['a network error', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 401', () => Response.json({ code: 'unauthorized', message: 'Sign in' }, { status: 401 })],
    ['a server error', () => Response.json({ code: 'x', message: 'boom' }, { status: 500 })],
    ['an HTML page', () => new Response('<html></html>')],
    ['a body that is not a list', () => Response.json({ items: [] })],
    ['entries without an id', () => Response.json([{}])],
  ])('keeps every copy on %s', async (_name, answer) => {
    await copy('a')
    await copy('b')
    stubFetch(answer)
    await load().catch(() => undefined)
    expect(await ids()).toEqual(['a', 'b'])
  })

  it('keeps a copy saved while the list was loading', async () => {
    await copy('a')
    stubFetch(async () => {
      await copy('new')
      return Response.json([])
    })
    await load()
    expect(await ids()).toEqual(['new'])
  })

  it('deletes nothing when another user signed in while the list was loading', async () => {
    await copy('a')
    stubFetch(async () => {
      await db.setMeta(USER_KEY, 'u2')
      return Response.json([])
    })
    await load()
    expect(await ids()).toEqual(['a'])
  })
})

describe('PruneDocumentCopies', () => {
  function renderApp(signedIn = true) {
    const client = new QueryClient()
    if (signedIn) client.setQueryData(meQuery.queryKey, { id: 'u1' } as CurrentUser)
    render(
      <QueryClientProvider client={client}>
        <PruneDocumentCopies />
      </QueryClientProvider>,
    )
  }
  const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)))

  it('loads the list on app start and drops deleted copies', async () => {
    await copy('a')
    await copy('b')
    stubFetch(() => Response.json([meta('a')]))
    renderApp()
    await waitFor(async () => expect(await ids()).toEqual(['a']))
  })

  it('asks the server only once it is back online', async () => {
    await copy('a')
    const fn = stubFetch(() => Response.json([]))
    setOnline(false)
    renderApp()
    await settle()
    expect(fn).not.toHaveBeenCalled()
    setOnline(true)
    act(() => void window.dispatchEvent(new Event('online')))
    await waitFor(async () => expect(await ids()).toEqual([]))
  })

  it('makes no request without stored copies', async () => {
    const fn = stubFetch(() => Response.json([]))
    renderApp()
    await settle()
    expect(fn).not.toHaveBeenCalled()
  })

  it('makes no request when nobody is signed in', async () => {
    await copy('a')
    const fn = stubFetch(() => Response.json([]))
    renderApp(false)
    await settle()
    expect(fn).not.toHaveBeenCalled()
  })

  const setVisibility = (state: 'visible' | 'hidden') => {
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true })
    act(() => void document.dispatchEvent(new Event('visibilitychange')))
  }

  it('reloads the list when the app becomes visible again, but not twice within minutes', async () => {
    await copy('a')
    await copy('b')
    const fn = stubFetch(() => Response.json([meta('a'), meta('b')]))
    renderApp()
    await waitFor(() => expect(fn).toHaveBeenCalledTimes(1))
    fn.mockImplementation(async () => Response.json([meta('a')]))
    const now = vi.spyOn(Date, 'now')
    const start = Date.now()
    now.mockReturnValue(start + 60_000)
    setVisibility('visible')
    await settle()
    expect(fn).toHaveBeenCalledTimes(1)
    now.mockReturnValue(start + 6 * 60_000)
    setVisibility('hidden')
    await settle()
    expect(fn).toHaveBeenCalledTimes(1)
    setVisibility('visible')
    await waitFor(async () => expect(await ids()).toEqual(['a']))
    expect(fn).toHaveBeenCalledTimes(2)
    setVisibility('visible')
    await settle()
    expect(fn).toHaveBeenCalledTimes(2)
    now.mockRestore()
  })

  it('makes no request on becoming visible without stored copies', async () => {
    const fn = stubFetch(() => Response.json([]))
    renderApp()
    await settle()
    setVisibility('visible')
    await settle()
    expect(fn).not.toHaveBeenCalled()
  })
})
