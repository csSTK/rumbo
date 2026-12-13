import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { meQuery, type CurrentUser } from '../../features/auth/api'
import { i18n } from '.'
import { LanguageSync } from './LanguageSync'

const user: CurrentUser = { id: 'u1', email: 'a@b.c', display_name: 'A', home_currency: 'EUR', locale: 'de', locale_auto: false, theme: 'system' }

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function mount(me: CurrentUser | undefined) {
  const client = new QueryClient()
  if (me) client.setQueryData(meQuery.queryKey, me)
  render(
    <QueryClientProvider client={client}>
      <LanguageSync />
    </QueryClientProvider>,
  )
  return client
}

function stubBrowser(languages: string[], onLine = true) {
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(languages)
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(onLine)
}

function stubPatch() {
  const fn = vi.fn((_url: string, init?: RequestInit) =>
    Promise.resolve(Response.json({ ...user, locale_auto: true, ...JSON.parse(init!.body as string) })),
  )
  vi.stubGlobal('fetch', fn)
  return fn
}

function patches(fn: ReturnType<typeof stubPatch>) {
  return fn.mock.calls.filter(([, init]) => init?.method === 'PATCH').map(([, init]) => JSON.parse(init!.body as string))
}

describe('LanguageSync', () => {
  it('applies the user locale and follows a settings change without reload', async () => {
    const client = mount(user)
    await act(async () => {})
    expect(i18n.language).toBe('de')
    expect(document.documentElement.lang).toBe('de')
    await act(async () => client.setQueryData(meQuery.queryKey, { ...user, locale: 'en' }))
    await waitFor(() => expect(i18n.language).toBe('en'))
  })

  it('only observes the cached user and never fetches /auth/me itself', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const client = mount(undefined)
    await act(async () => {})
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(client.getQueryState(meQuery.queryKey)?.fetchStatus).not.toBe('fetching')
  })

  it('applies the system language and PATCHes it once for a locale_auto user whose stored locale differs', async () => {
    stubBrowser(['fr-FR', 'en'])
    const fn = stubPatch()
    const client = mount({ ...user, locale: 'en', locale_auto: true })
    await waitFor(() => expect(i18n.language).toBe('fr'))
    expect(document.documentElement.lang).toBe('fr')
    await waitFor(() => expect(patches(fn)).toEqual([{ locale_auto: true, locale: 'fr' }]))
    await waitFor(() => expect(client.getQueryData<CurrentUser>(meQuery.queryKey)?.locale).toBe('fr'))
    await act(async () => {})
    expect(patches(fn)).toHaveLength(1)
  })

  it('does not PATCH when the stored locale already equals the system language', async () => {
    stubBrowser(['es-MX'])
    const fn = stubPatch()
    mount({ ...user, locale: 'es', locale_auto: true })
    await waitFor(() => expect(i18n.language).toBe('es'))
    await act(async () => {})
    expect(patches(fn)).toEqual([])
  })

  it('applies the system language but does not PATCH while offline', async () => {
    stubBrowser(['fr-FR'], false)
    const fn = stubPatch()
    mount({ ...user, locale: 'en', locale_auto: true })
    await waitFor(() => expect(i18n.language).toBe('fr'))
    await act(async () => {})
    expect(patches(fn)).toEqual([])
  })

  it('never PATCHes a user who picked a language', async () => {
    stubBrowser(['fr-FR'])
    const fn = stubPatch()
    mount({ ...user, locale: 'de', locale_auto: false })
    await waitFor(() => expect(i18n.language).toBe('de'))
    await act(async () => {})
    expect(patches(fn)).toEqual([])
  })
})
