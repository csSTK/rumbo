import { RouterProvider, createMemoryHistory } from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from './router'
import { LAZY_CHUNK_TIMEOUT } from '../test/waits'

// Own file: the lazy page modules load once per file, so the second token route's loader runs here.
const { seen, metaNow } = vi.hoisted(() => ({
  seen: { shared: undefined as string | null | undefined, join: undefined as string | null | undefined },
  metaNow: () => document.head.querySelector('meta[name="referrer"]')?.getAttribute('content') ?? null,
}))

vi.mock('../features/sharing/SharedTripPage', () => {
  seen.shared = metaNow()
  return { SharedTripPage: ({ token }: { token: string }) => <p>shared page {token}</p> }
})
vi.mock('../features/sharing/JoinPage', () => {
  seen.join = metaNow()
  return { JoinPage: ({ token }: { token: string }) => <p>join page {token}</p> }
})

afterEach(() => {
  vi.unstubAllGlobals()
  document.head.querySelectorAll('meta[name="referrer"]').forEach((m) => m.remove())
})

/** Counts every removal of a referrer meta element from the head. */
function watchRemovals() {
  let removed = 0
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      r.removedNodes.forEach((n) => {
        if (n instanceof HTMLMetaElement && n.name === 'referrer') removed++
      })
    }
  })
  observer.observe(document.head, { childList: true })
  return {
    count: () => {
      removed += observer.takeRecords().filter((r) => [...r.removedNodes].some((n) => n instanceof HTMLMetaElement)).length
      return removed
    },
    stop: () => observer.disconnect(),
  }
}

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

describe('no-referrer between token routes', () => {
  it('never drops the meta going /shared/a -> /shared/b -> /join/b (also while the join loader runs), case-insensitively', async () => {
    const router = await startAt('/Shared/a')
    expect(await screen.findByText('shared page a', {}, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(seen.shared).toBe('no-referrer')
    const removals = watchRemovals()
    expect(seen.join).toBeUndefined()
    await act(async () => {
      await router.navigate({ to: '/shared/$token', params: { token: 'b' } })
    })
    expect(metaNow()).toBe('no-referrer')
    await act(async () => {
      router.history.push('/JOIN/b')
    })
    expect(await screen.findByText('join page b', {}, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(seen.join).toBe('no-referrer')
    expect(removals.count()).toBe(0)
    await act(async () => {
      await router.navigate({ to: '/login' })
    })
    expect(metaNow()).toBeNull()
    removals.stop()
  })
})
