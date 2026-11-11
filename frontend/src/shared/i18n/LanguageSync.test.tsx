import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { meQuery, type CurrentUser } from '../../features/auth/api'
import { i18n } from '.'
import { LanguageSync } from './LanguageSync'

const user: CurrentUser = { id: 'u1', email: 'a@b.c', display_name: 'A', home_currency: 'EUR', locale: 'de', theme: 'system' }

describe('LanguageSync', () => {
  it('applies the user locale and follows a settings change without reload', async () => {
    const client = new QueryClient()
    client.setQueryData(meQuery.queryKey, user)
    render(
      <QueryClientProvider client={client}>
        <LanguageSync />
      </QueryClientProvider>,
    )
    await act(async () => {})
    expect(i18n.language).toBe('de')
    expect(document.documentElement.lang).toBe('de')
    await act(async () => client.setQueryData(meQuery.queryKey, { ...user, locale: 'en' }))
    await waitFor(() => expect(i18n.language).toBe('en'))
  })

  it('only observes the cached user and never fetches /auth/me itself', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const client = new QueryClient()
    render(
      <QueryClientProvider client={client}>
        <LanguageSync />
      </QueryClientProvider>,
    )
    await act(async () => {})
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(client.getQueryState(meQuery.queryKey)?.fetchStatus).not.toBe('fetching')
    fetchSpy.mockRestore()
  })
})
