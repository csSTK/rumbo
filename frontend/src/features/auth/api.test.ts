import { afterEach, describe, expect, it, vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { applyTheme } from '../settings/theme'
import { meQuery } from './api'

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

const client = new QueryClient()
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
})
