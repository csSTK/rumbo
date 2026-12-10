import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { applyTheme } from '../settings/theme'
import { confirmLink, meQuery, submitCode } from './api'

let client: QueryClient

beforeEach(() => {
  client = new QueryClient()
})

afterEach(() => {
  client.clear()
  vi.unstubAllGlobals()
  document.documentElement.removeAttribute('data-theme')
  localStorage.clear()
})

function stubMe(body: Record<string, unknown>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })),
  )
}

function stubUnauthorized() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ code: 'unauthorized', message: 'Sign in' }), { status: 401, headers: { 'content-type': 'application/json' } })),
  )
}

async function loadMe(staleTime = 60_000) {
  return client.fetchQuery({ ...meQuery, staleTime })
}

describe('meQuery', () => {
  it('applies the server theme when the session resolves', async () => {
    stubMe({ id: 'u1', email: 'a@b.c', display_name: null, home_currency: 'EUR', locale: 'en', theme: 'dark' })
    const user = (await loadMe()) as { theme: string }
    expect(user.theme).toBe('dark')
    expect(document.documentElement.dataset.theme).toBe('dark')
  })

  it('leaves the theme alone when the server sends none', async () => {
    stubMe({ id: 'u1', email: 'a@b.c', display_name: null })
    await loadMe()
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false)
  })

  it('does not revert a theme the user picked when the session refetches stale data', async () => {
    const me = { id: 'u1', email: 'a@b.c', display_name: null }
    stubMe({ ...me, theme: 'dark' })
    await loadMe(0)
    applyTheme('light')
    stubMe({ ...me, theme: 'dark' })
    await loadMe(0)
    expect(document.documentElement.dataset.theme).toBe('light')
  })

  it('applies the theme of the user who signs in after an expired session', async () => {
    stubMe({ id: 'u1', email: 'a@b.c', display_name: null, theme: 'dark' })
    await loadMe(0)
    expect(document.documentElement.dataset.theme).toBe('dark')

    // The session expires: the refetch fails with 401 while the cache still holds u1.
    stubUnauthorized()
    await expect(loadMe(0)).rejects.toMatchObject({ status: 401 })

    stubMe({ id: 'u2', email: 'c@d.e', display_name: null, theme: 'light' })
    const user = (await loadMe(0)) as { id: string }
    expect(user.id).toBe('u2')
    expect(document.documentElement.dataset.theme).toBe('light')
  })
})

describe('meQuery theme on a user switch without a saved theme', () => {
  it('resets to the system theme when a different user without a saved theme signs in', async () => {
    stubMe({ id: 'u1', email: 'a@b.c', display_name: null, theme: 'dark' })
    await loadMe(0)
    expect(document.documentElement.dataset.theme).toBe('dark')

    stubMe({ id: 'u2', email: 'c@d.e', display_name: null })
    await loadMe(0)
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false)
    expect(localStorage.getItem('rumbo.theme')).toBe('system')
  })

  it('resets to the system theme when a user without a saved theme signs in after an expired session', async () => {
    stubMe({ id: 'u1', email: 'a@b.c', display_name: null, theme: 'dark' })
    await loadMe(0)
    expect(document.documentElement.dataset.theme).toBe('dark')

    stubUnauthorized()
    await expect(loadMe(0)).rejects.toMatchObject({ status: 401 })

    stubMe({ id: 'u2', email: 'c@d.e', display_name: null })
    await loadMe(0)
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false)
  })

  it('keeps the device theme on the first load when the user has no saved theme', async () => {
    applyTheme('light')
    stubMe({ id: 'u1', email: 'a@b.c', display_name: null })
    await loadMe(0)
    expect(document.documentElement.dataset.theme).toBe('light')
  })
})

describe('confirmLink', () => {
  it('POSTs the token as JSON to /auth/verify', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    await confirmLink('tok-1')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/auth/verify')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({ token: 'tok-1' })
  })

  it('sends force and returns the code answer', async () => {
    const answer = { status: 'code', code: '123456', device_hint: null, requested_at: '2026-12-06T10:00:00Z' }
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(answer), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    expect(await confirmLink('tok-1', true)).toEqual(answer)
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({ token: 'tok-1', force: true })
  })

  it('submitCode POSTs the code to /auth/code', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    await submitCode('123456')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/auth/code')
    expect(JSON.parse(init.body as string)).toEqual({ code: '123456' })
  })
})
