import { RouterProvider, createMemoryHistory } from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from './router'
import { LAZY_CHUNK_TIMEOUT } from '../test/waits'

// The factories run when the route's lazy import first loads the module: they record the head then.
const { seen, metaNow } = vi.hoisted(() => ({
  seen: { shared: undefined as string | null | undefined, join: undefined as string | null | undefined },
  metaNow: () => document.head.querySelector('meta[name="referrer"]')?.getAttribute('content') ?? null,
}))

vi.mock('../features/sharing/SharedTripPage', () => {
  seen.shared = metaNow()
  return { SharedTripPage: () => <p>shared page</p> }
})
vi.mock('../features/sharing/JoinPage', () => {
  seen.join = metaNow()
  return { JoinPage: () => <p>join page</p> }
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.head.querySelectorAll('meta[name="referrer"]').forEach((m) => m.remove())
})

async function startAt(path: string) {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(Response.json({ error: 'x' }, { status: 401 }))))
  const client = new QueryClient()
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [path] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  await act(async () => {
    await router.load()
  })
  return router
}

describe('no-referrer on public token routes', () => {
  it('is set before the shared route loads its lazy page, and removed when leaving', async () => {
    const router = await startAt('/login')
    expect(seen.shared).toBeUndefined()
    await act(async () => {
      await router.navigate({ to: '/shared/$token', params: { token: 'tok' } })
    })
    expect(await screen.findByText('shared page', {}, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(seen.shared).toBe('no-referrer')
    await act(async () => {
      await router.navigate({ to: '/login' })
    })
    expect(metaNow()).toBeNull()
  })

  it('is set before the join route loads its lazy page', async () => {
    const router = await startAt('/login')
    expect(seen.join).toBeUndefined()
    await act(async () => {
      await router.navigate({ to: '/join/$token', params: { token: 'tok' } })
    })
    expect(await screen.findByText('join page', {}, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(seen.join).toBe('no-referrer')
  })

  it('stays set across shared -> shared and shared -> join navigations', async () => {
    const router = await startAt('/shared/a')
    expect(await screen.findByText('shared page', {}, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(metaNow()).toBe('no-referrer')
    await act(async () => {
      await router.navigate({ to: '/shared/$token', params: { token: 'b' } })
    })
    expect(metaNow()).toBe('no-referrer')
    await act(async () => {
      await router.navigate({ to: '/join/$token', params: { token: 'b' } })
    })
    expect(await screen.findByText('join page', {}, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(metaNow()).toBe('no-referrer')
    await act(async () => {
      await router.navigate({ to: '/login' })
    })
    expect(metaNow()).toBeNull()
  })
})
