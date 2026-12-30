import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TILEJSON_URL, clearTileIndex, getTileDownload, readTripTiles, tileDownloadFailed } from '../map/offlineTiles'
import { isGlyphUrl } from '../map/tileConstants'
import { FakeCache } from '../../test/fakeCaches'
import { db } from '../../shared/offline/db'
import { readAttachment, TICKETS_WARN_BYTES } from '../../shared/offline/attachments'
import { LOCAL_WRITE_TIMEOUT } from '../../test/waits'
import { OfflineMapControl } from './OfflineMapControl'

// While set, unmarkTripOffline waits for this before running (to widen the ticket remove race).
let unmarkGate: Promise<void> | null = null
// While > 0, unmarkTripOffline rejects (and decrements).
let unmarkFailures = 0
let unmarkCalls = 0
// While > 0, markTripOffline rejects (and decrements).
let markFailures = 0
// While set, markTripOffline waits for this before running (to widen the make double-click race).
let markGate: Promise<void> | null = null
let markCalls = 0
vi.mock('../../shared/offline/attachments', async (importActual) => {
  const actual = await importActual<typeof import('../../shared/offline/attachments')>()
  return {
    ...actual,
    markTripOffline: async (tripId: string) => {
      markCalls += 1
      await markGate
      if (markFailures > 0) {
        markFailures -= 1
        throw new Error('storage busy')
      }
      return actual.markTripOffline(tripId)
    },
    unmarkTripOffline: async (tripId: string) => {
      unmarkCalls += 1
      await unmarkGate
      if (unmarkFailures > 0) {
        unmarkFailures -= 1
        throw new Error('storage busy')
      }
      return actual.unmarkTripOffline(tripId)
    },
  }
})

// While set, deleteTripTiles waits for this before running (to widen the remove race).
let deleteGate: Promise<void> | null = null
// While > 0, deleteTripTiles rejects (and decrements).
let deleteFailures = 0
let deleteCalls = 0
vi.mock('../map/offlineTiles', async (importActual) => {
  const actual = await importActual<typeof import('../map/offlineTiles')>()
  return {
    ...actual,
    deleteTripTiles: async (tripId: string) => {
      deleteCalls += 1
      await deleteGate
      if (deleteFailures > 0) {
        deleteFailures -= 1
        throw new Error('storage busy')
      }
      return actual.deleteTripTiles(tripId)
    },
  }
})

const TEMPLATE = 'https://tiles.example/p/{z}/{x}/{y}.pbf'
const route = { id: 'r', coordinates: [[-9.14, 38.72], [-9.0, 38.8]] as [number, number][], computed: true }
const points: [number, number][] = [[-9.14, 38.72], [-9.0, 38.8]]

let cache: FakeCache
// While set, tile responses wait for it.
let gate: Promise<void> | null = null
let releaseTiles: () => void = () => undefined

beforeEach(async () => {
  await db.clearAll()
  cache = new FakeCache()
  vi.stubGlobal('caches', { open: async () => cache })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === TILEJSON_URL) return new Response(JSON.stringify({ tiles: [TEMPLATE], maxzoom: 14 }))
      await Promise.race([
        gate,
        new Promise((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        ),
      ])
      return new Response(new Uint8Array(1024))
    }),
  )
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { estimate: async () => ({ usage: 5 * 1024 ** 2, quota: 100 * 1024 ** 2 }) },
  })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  gate = null
  deleteGate = null
  deleteFailures = 0
  deleteCalls = 0
  unmarkGate = null
  unmarkFailures = 0
  unmarkCalls = 0
  markFailures = 0
  markGate = null
  markCalls = 0
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
  await clearTileIndex()
})

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { configurable: true, value })
  act(() => window.dispatchEvent(new Event(value ? 'online' : 'offline')))
}

describe('OfflineMapControl', () => {
  it('shows the estimate, downloads with progress, then shows the stored size', async () => {
    const user = userEvent.setup()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    expect(await screen.findByText(/tiles/i)).toBeInTheDocument()
    const button = screen.getByRole('button', { name: 'Make available offline' })
    expect(button).toBeEnabled()
    await user.click(button)
    expect(await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    expect(screen.getByText(/^\d+(\.\d)? (KB|MB)$/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove offline map' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Make available offline' })).not.toBeInTheDocument()
  })

  it('shows progress while downloading', async () => {
    gate = new Promise<void>((r) => (releaseTiles = r))
    const user = userEvent.setup()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    const bar = await screen.findByRole('progressbar', { name: /Downloading/ }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(bar).toHaveAttribute('max')
    await act(async () => releaseTiles())
    expect(await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
  })

  it('removes the downloaded tiles', async () => {
    const user = userEvent.setup()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await user.click(await screen.findByRole('button', { name: 'Remove offline map' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    expect(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    await waitFor(() => expect(cache.store.size).toBe(0))
  })

  it('disables the download offline and says why', async () => {
    setOnline(false)
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    expect(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeDisabled()
    expect(screen.getByText(/Connect to the internet/)).toBeInTheDocument()
    setOnline(true)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Make available offline' })).toBeEnabled())
  })

  it('explains a corridor that is too large and offers no download', async () => {
    const huge = { id: 'h', coordinates: [[-9, 37], [24, 60]] as [number, number][], computed: false }
    render(<OfflineMapControl ready tripId="t1" routes={[huge]} points={[]} />)
    expect(await screen.findByText(/too large/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Make available offline' })).toBeDisabled()
  })

  it('offers nothing to download for a trip without places', async () => {
    render(<OfflineMapControl ready tripId="t1" routes={[]} points={[]} />)
    expect(await screen.findByText(/Add a stop/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Make available offline' })).toBeDisabled()
  })

  it('shows the device storage', async () => {
    const user = userEvent.setup()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT }) // let the download finish before the test ends
    expect(await screen.findByText(/Device storage/)).toHaveTextContent(/5\.0 MB.*100 MB/)
  })

  it('offers to resume after a failed download', async () => {
    let n = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === TILEJSON_URL) return new Response(JSON.stringify({ tiles: [TEMPLATE] }))
        return !isGlyphUrl(String(input)) && ++n === 10 ? new Response('x', { status: 500 }) : new Response(new Uint8Array(10))
      }),
    )
    const user = userEvent.setup()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    expect(await screen.findByRole('alert', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent(/failed/i)
    // The stored progress arrives through a live query, a moment after the alert.
    expect(await screen.findByRole('button', { name: 'Resume download' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeEnabled()
  })

  it('cancels a running download and keeps the progress for resuming', async () => {
    gate = new Promise<void>((r) => (releaseTiles = r))
    const user = userEvent.setup()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await user.click(await screen.findByRole('button', { name: 'Cancel' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    expect(await screen.findByRole('button', { name: 'Resume download' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeEnabled()
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument()
    releaseTiles()
  })

  it('resumes and completes after a cancel', async () => {
    gate = new Promise<void>((r) => (releaseTiles = r))
    const user = userEvent.setup()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await user.click(await screen.findByRole('button', { name: 'Cancel' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByRole('button', { name: 'Resume download' }, { timeout: LOCAL_WRITE_TIMEOUT })
    releaseTiles()
    await user.click(screen.getByRole('button', { name: 'Resume download' }))
    expect(await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
  })

  it('keeps downloading when the control unmounts, and a remounted control shows the progress', async () => {
    gate = new Promise<void>((r) => (releaseTiles = r))
    const user = userEvent.setup()
    const first = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByRole('progressbar', { name: /Downloading/ }, { timeout: LOCAL_WRITE_TIMEOUT })
    first.unmount()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    expect(await screen.findByRole('progressbar', { name: /Downloading/ }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
    await act(async () => releaseTiles())
    expect(await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    expect((await readTripTiles('t1'))?.complete).toBe(true)
  })

  it('finishes the record when the control unmounts and nothing is mounted again', async () => {
    gate = new Promise<void>((r) => (releaseTiles = r))
    const user = userEvent.setup()
    const view = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByRole('progressbar', { name: /Downloading/ }, { timeout: LOCAL_WRITE_TIMEOUT })
    view.unmount()
    releaseTiles()
    await waitFor(async () => expect((await readTripTiles('t1'))?.complete).toBe(true), { timeout: LOCAL_WRITE_TIMEOUT })
    expect(getTileDownload('t1')).toBeUndefined()
  })

  it('cancels a download that a remounted control shows', async () => {
    gate = new Promise<void>((r) => (releaseTiles = r))
    const user = userEvent.setup()
    const first = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByRole('progressbar', { name: /Downloading/ }, { timeout: LOCAL_WRITE_TIMEOUT })
    first.unmount()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Cancel' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    expect(await screen.findByRole('button', { name: 'Resume download' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeEnabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    releaseTiles()
  })

  it('shows a failure that happened after the control unmounted on the next visit', async () => {
    let n = 0
    gate = new Promise<void>((r) => (releaseTiles = r))
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === TILEJSON_URL) return new Response(JSON.stringify({ tiles: [TEMPLATE] }))
        await gate
        return !isGlyphUrl(String(input)) && ++n === 3 ? new Response('x', { status: 500 }) : new Response(new Uint8Array(10))
      }),
    )
    const user = userEvent.setup()
    const first = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByRole('progressbar', { name: /Downloading/ }, { timeout: LOCAL_WRITE_TIMEOUT })
    first.unmount()
    releaseTiles()
    await waitFor(() => expect(tileDownloadFailed('t1')).toBe(true), { timeout: LOCAL_WRITE_TIMEOUT })
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    expect(await screen.findByRole('alert', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent(/failed/i)
    expect(await screen.findByRole('button', { name: 'Resume download' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeEnabled()
  })

  it('shows a failure that happens while a remounted control watches the download', async () => {
    let n = 0
    gate = new Promise<void>((r) => (releaseTiles = r))
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === TILEJSON_URL) return new Response(JSON.stringify({ tiles: [TEMPLATE] }))
        await gate
        return !isGlyphUrl(String(input)) && ++n === 3 ? new Response('x', { status: 500 }) : new Response(new Uint8Array(10))
      }),
    )
    const user = userEvent.setup()
    const first = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByRole('progressbar', { name: /Downloading/ }, { timeout: LOCAL_WRITE_TIMEOUT })
    first.unmount()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await screen.findByRole('progressbar', { name: /Downloading/ }, { timeout: LOCAL_WRITE_TIMEOUT })
    await act(async () => releaseTiles())
    expect(await screen.findByRole('alert', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent(/failed/i)
  })

  it('announces completion politely', async () => {
    const user = userEvent.setup()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    const status = await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(status).toHaveAttribute('aria-live', 'polite')
  })

  describe('booking tickets', () => {
    const seedTicket = async () => {
      await db.trips.put({ id: 't1', version: 1, deleted_at: null })
      await db.memberships.put({ trip_id: 't1', role: 'owner' })
      await db.bookings.put({ id: 'b1', version: 1, deleted_at: null, trip_id: 't1', has_attachment: true })
    }

    it('downloads the tickets with the map and counts them in the stored size', async () => {
      await seedTicket()
      const user = userEvent.setup()
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      expect(await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
      expect(await readAttachment('b1')).toBeDefined()
      expect(await screen.findByText(/1 ticket/)).toBeInTheDocument()
      expect(await db.offline_trips.get('t1')).toBeDefined()
    })

    it('removes the tickets with the offline map', async () => {
      await seedTicket()
      const user = userEvent.setup()
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      await user.click(await screen.findByRole('button', { name: 'Remove offline map' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      await waitFor(async () => expect(await readAttachment('b1')).toBeUndefined())
      expect(await db.offline_trips.count()).toBe(0)
      await waitFor(() => expect(screen.queryByText(/1 ticket/)).not.toBeInTheDocument())
    })

    it('shows a removing state while the removal runs and runs it once', async () => {
      const user = userEvent.setup()
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      const removeButton = await screen.findByRole('button', { name: 'Remove offline map' }, { timeout: LOCAL_WRITE_TIMEOUT })
      let release: () => void = () => undefined
      deleteGate = new Promise<void>((r) => (release = r))
      await user.click(removeButton)
      expect(await screen.findByText('Removing…')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Make available offline' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Remov|Resume/ })).not.toBeInTheDocument()
      release()
      expect(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeEnabled()
      expect(screen.queryByText('Removing…')).not.toBeInTheDocument()
      expect(deleteCalls).toBe(1)
    })

    it('shows an error with retry when removing fails, and a retry ends in the not-downloaded state', async () => {
      await seedTicket()
      const user = userEvent.setup()
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      await screen.findByText(/1 ticket/, {}, { timeout: LOCAL_WRITE_TIMEOUT })
      deleteFailures = 1
      await user.click(await screen.findByRole('button', { name: 'Remove offline map' }))
      expect(await screen.findByRole('alert', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent(/could not be removed/i)
      expect(screen.queryByText('Removing…')).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Try again' }))
      expect(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeEnabled()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(await db.offline_trips.count()).toBe(0)
      expect(await readAttachment('b1')).toBeUndefined()
    })

    it('does not re-mark a trip while its tiles are still being removed', async () => {
      await seedTicket()
      const user = userEvent.setup()
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      await screen.findByText(/1 ticket/, {}, { timeout: LOCAL_WRITE_TIMEOUT })
      // Tile deletion is slow; the trip must not be re-marked (tickets re-downloaded) meanwhile.
      let release: () => void = () => undefined
      deleteGate = new Promise<void>((r) => (release = r))
      await user.click(screen.getByRole('button', { name: 'Remove offline map' }))
      await new Promise((r) => setTimeout(r, 300))
      release()
      await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT })
      await new Promise((r) => setTimeout(r, 300))
      expect(await db.offline_trips.count()).toBe(0)
      expect(await readAttachment('b1')).toBeUndefined()
    })

    it('still stores the tickets when the tile download fails', async () => {
      await seedTicket()
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input)
          if (url === TILEJSON_URL) return new Response(JSON.stringify({ tiles: [TEMPLATE] }))
          if (url.endsWith('/attachment')) return new Response(new Uint8Array(5), { headers: { 'Content-Type': 'image/png' } })
          return new Response('x', { status: 500 })
        }),
      )
      const user = userEvent.setup()
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      expect(await screen.findByRole('alert', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent(/failed/i)
      await waitFor(async () => expect(await readAttachment('b1')).toBeDefined())
      expect(await db.offline_trips.get('t1')).toBeDefined()
    })

    it('makes tickets available without Cache Storage', async () => {
      await seedTicket()
      vi.stubGlobal('caches', undefined)
      const user = userEvent.setup()
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await user.click(await screen.findByRole('button', { name: 'Make tickets available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      expect(await screen.findByText(/1 ticket/, {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
      expect(await readAttachment('b1')).toBeDefined()
      await user.click(screen.getByRole('button', { name: 'Remove offline tickets' }))
      await waitFor(async () => expect(await readAttachment('b1')).toBeUndefined())
    })

    it('shows a removing state while the tickets are removed without Cache Storage and runs it once', async () => {
      await seedTicket()
      vi.stubGlobal('caches', undefined)
      const user = userEvent.setup()
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await user.click(await screen.findByRole('button', { name: 'Make tickets available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      await screen.findByText(/1 ticket/, {}, { timeout: LOCAL_WRITE_TIMEOUT })
      let release: () => void = () => undefined
      unmarkGate = new Promise<void>((r) => (release = r))
      await user.click(screen.getByRole('button', { name: 'Remove offline tickets' }))
      expect(await screen.findByText('Removing…')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Remove offline tickets' })).not.toBeInTheDocument()
      expect(screen.queryByText(/1 ticket/)).not.toBeInTheDocument()
      release()
      expect(await screen.findByRole('button', { name: 'Make tickets available offline' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeEnabled()
      expect(screen.queryByText('Removing…')).not.toBeInTheDocument()
      expect(unmarkCalls).toBe(1)
      expect(await readAttachment('b1')).toBeUndefined()
    })

    it('shows an error with retry when removing the tickets fails without Cache Storage, and a retry removes them', async () => {
      await seedTicket()
      vi.stubGlobal('caches', undefined)
      const user = userEvent.setup()
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await user.click(await screen.findByRole('button', { name: 'Make tickets available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      await screen.findByText(/1 ticket/, {}, { timeout: LOCAL_WRITE_TIMEOUT })
      unmarkFailures = 1
      await user.click(screen.getByRole('button', { name: 'Remove offline tickets' }))
      expect(await screen.findByRole('alert', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent(/could not be removed/i)
      expect(screen.queryByText('Removing…')).not.toBeInTheDocument()
      expect(await readAttachment('b1')).toBeDefined()
      await user.click(screen.getByRole('button', { name: 'Try again' }))
      expect(await screen.findByRole('button', { name: 'Make tickets available offline' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeEnabled()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(await readAttachment('b1')).toBeUndefined()
    })

    it('runs the tickets make once when it is clicked twice without Cache Storage', async () => {
      await seedTicket()
      vi.stubGlobal('caches', undefined)
      const user = userEvent.setup()
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      let release: () => void = () => undefined
      markGate = new Promise<void>((r) => (release = r))
      const make = await screen.findByRole('button', { name: 'Make tickets available offline' }, { timeout: LOCAL_WRITE_TIMEOUT })
      await user.click(make)
      await user.click(make)
      release()
      expect(await screen.findByText(/1 ticket/, {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
      expect(markCalls).toBe(1)
      expect(await readAttachment('b1')).toBeDefined()
    })

    it('keeps the page working and retries the tickets when the mount re-mark fails', async () => {
      await seedTicket()
      const user = userEvent.setup()
      // Download once so the trip is complete, then drop its mark so the mount effect re-marks it.
      const { unmount } = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })
      unmount()
      await db.offline_trips.clear()
      await db.attachments.clear()
      await db.attachment_files.clear()
      markFailures = 1
      const second = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      expect(await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(await db.offline_trips.get('t1')).toBeUndefined()
      second.unmount()
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      // The mark is written before the ticket download, so wait for both together.
      await waitFor(async () => {
        expect(await db.offline_trips.get('t1')).toBeDefined()
        expect(await readAttachment('b1')).toBeDefined()
      }, { timeout: LOCAL_WRITE_TIMEOUT })
    })

    it('shows an error with retry when making the tickets available fails without Cache Storage, and a retry stores them', async () => {
      await seedTicket()
      vi.stubGlobal('caches', undefined)
      const user = userEvent.setup()
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      markFailures = 1
      await user.click(await screen.findByRole('button', { name: 'Make tickets available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      expect(await screen.findByRole('alert', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent(/could not be made available offline/i)
      expect(await db.offline_trips.count()).toBe(0)
      await user.click(screen.getByRole('button', { name: 'Try again' }))
      expect(await screen.findByText(/1 ticket/, {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(await readAttachment('b1')).toBeDefined()
    })

    it('shows a distinct storage-full message when the device has no room for tickets', async () => {
      await seedTicket()
      vi.stubGlobal('caches', undefined)
      const put = vi.spyOn(db.attachment_files, 'put').mockRejectedValue(new DOMException('full', 'QuotaExceededError'))
      const user = userEvent.setup()
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await user.click(await screen.findByRole('button', { name: 'Make tickets available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      const alert = await screen.findByRole('alert', {}, { timeout: LOCAL_WRITE_TIMEOUT })
      expect(alert).toHaveTextContent(/not enough storage space/i)
      expect(alert).not.toHaveTextContent(/back online/i)
      put.mockRestore()
    })

    it('shows the storage-full message when a background sync could not store the tickets', async () => {
      await seedTicket()
      await db.offline_trips.put({ trip_id: 't1' })
      await db.setMeta('ticketsQuota:t1', true)
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      const alert = await screen.findByRole('alert', {}, { timeout: LOCAL_WRITE_TIMEOUT })
      expect(alert).toHaveTextContent(/not enough storage space/i)
    })

    it('shows the storage-full message without Cache Storage when a background sync could not store the tickets', async () => {
      await seedTicket()
      vi.stubGlobal('caches', undefined)
      await db.offline_trips.put({ trip_id: 't1' })
      await db.setMeta('ticketsQuota:t1', true)
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      const alert = await screen.findByRole('alert', {}, { timeout: LOCAL_WRITE_TIMEOUT })
      expect(alert).toHaveTextContent(/not enough storage space/i)
    })

    it('warns when the stored tickets are above the size limit', async () => {
      await seedTicket()
      vi.stubGlobal('caches', undefined)
      await db.offline_trips.put({ trip_id: 't1' })
      await db.attachments.put({ booking_id: 'b1', trip_id: 't1', version: 1, type: 'image/png', size: TICKETS_WARN_BYTES + 1 })
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      expect(await screen.findByText(/The offline tickets of this trip take up/, {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    })

    it('does not warn about the size of tickets of another trip', async () => {
      await seedTicket()
      vi.stubGlobal('caches', undefined)
      await db.offline_trips.put({ trip_id: 't1' })
      await db.attachments.put({ booking_id: 'b2', trip_id: 't2', version: 1, type: 'image/png', size: TICKETS_WARN_BYTES + 1 })
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      expect(await screen.findByRole('button', { name: 'Remove offline tickets' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
      expect(screen.queryByText(/of this trip take up/)).not.toBeInTheDocument()
    })

    it('marks a trip whose map was downloaded earlier', async () => {
      await seedTicket()
      const user = userEvent.setup()
      const { unmount } = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })
      unmount()
      await db.offline_trips.clear()
      await db.attachments.clear()
      await db.attachment_files.clear()
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await waitFor(async () => expect(await readAttachment('b1')).toBeDefined(), { timeout: LOCAL_WRITE_TIMEOUT })
      expect(await db.offline_trips.get('t1')).toBeDefined()
    })
  })

  it('keeps a map downloaded before label glyphs usable and says to download again for place names', async () => {
    const user = userEvent.setup()
    const first = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })
    first.unmount()
    const info = (await readTripTiles('t1'))!
    const { default: Dexie } = await import('dexie')
    const raw = new Dexie('rumbo-tile-index')
    raw.version(1).stores({ trips: 'tripId' })
    await raw.table('trips').put({
      ...info,
      urls: info.urls.filter((u) => !isGlyphUrl(u)),
      sizes: Object.fromEntries(Object.entries(info.sizes).filter(([u]) => !isGlyphUrl(u))),
    })
    raw.close()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    expect(await screen.findByText('Download again to show place names offline.', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    expect(screen.getByText(/Available offline/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Resume download' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Update offline map' }))
    await waitFor(
      () => expect(screen.queryByText('Download again to show place names offline.')).not.toBeInTheDocument(),
      { timeout: LOCAL_WRITE_TIMEOUT },
    )
  })

  it('shows no outdated hint while the trip is unchanged', async () => {
    const user = userEvent.setup()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(screen.queryByText(/outdated/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Update offline map' })).not.toBeInTheDocument()
  })

  describe('tile template change', () => {
    const NEW = 'https://tiles.example/v2/{z}/{x}/{y}.pbf'
    function useTemplate(template: string) {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          if (String(input) === TILEJSON_URL) return new Response(JSON.stringify({ tiles: [template], maxzoom: 14 }))
          await gate
          return new Response(new Uint8Array(1024))
        }),
      )
    }

    it('shows the outdated text and Update, not Resume, for a complete map after the template changed', async () => {
      const user = userEvent.setup()
      const first = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })
      first.unmount()
      useTemplate(NEW)
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      expect(await screen.findByText(/Offline map outdated/i, {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Resume download' })).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Update offline map' }))
      expect(await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
      expect(screen.queryByText(/outdated/i)).not.toBeInTheDocument()
    })

    it('keeps Resume download for an interrupted download, even when the template also changed', async () => {
      gate = new Promise<void>((r) => (releaseTiles = r))
      const user = userEvent.setup()
      const first = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      await user.click(await screen.findByRole('button', { name: 'Cancel' }, { timeout: LOCAL_WRITE_TIMEOUT }))
      await screen.findByRole('button', { name: 'Resume download' }, { timeout: LOCAL_WRITE_TIMEOUT })
      first.unmount()
      useTemplate(NEW)
      render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
      expect(await screen.findByRole('button', { name: 'Resume download' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeEnabled()
      await new Promise((r) => setTimeout(r, 50))
      expect(screen.queryByText(/outdated/i)).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Update offline map' })).not.toBeInTheDocument()
      releaseTiles()
    })
  })

  it('shows an outdated hint and an Update button after stops change, and updating clears it', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })
    const moved: [number, number][] = [...points, [2.35, 48.85]]
    rerender(<OfflineMapControl ready tripId="t1" routes={[route]} points={moved} />)
    expect(await screen.findByText(/Offline map outdated/i)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Update offline map' }))
    await waitFor(() => expect(screen.queryByText(/outdated/i)).not.toBeInTheDocument(), { timeout: LOCAL_WRITE_TIMEOUT })
    expect(await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Update offline map' })).not.toBeInTheDocument()
  })

  it('shows the outdated hint after a route changes', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })
    const longer = { ...route, coordinates: [...route.coordinates, [-8.0, 39.5]] as [number, number][] }
    rerender(<OfflineMapControl ready tripId="t1" routes={[longer]} points={points} />)
    expect(await screen.findByText(/Offline map outdated/i)).toBeInTheDocument()
  })

  it('disables Update offline', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })
    setOnline(false)
    rerender(<OfflineMapControl ready tripId="t1" routes={[route]} points={[...points, [2.35, 48.85]]} />)
    expect(await screen.findByRole('button', { name: 'Update offline map' })).toBeDisabled()
  })

  it('shows no hint while inputs are not ready, and none once the full inputs match the download', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByText(/Available offline/, {}, { timeout: LOCAL_WRITE_TIMEOUT })
    rerender(<OfflineMapControl ready={false} tripId="t1" routes={[]} points={points} />)
    expect(screen.queryByText(/outdated/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Update offline map' })).not.toBeInTheDocument()
    rerender(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    expect(screen.queryByText(/outdated/i)).not.toBeInTheDocument()
  })

  it('offers no download while the inputs are not ready', async () => {
    render(<OfflineMapControl tripId="t1" routes={[route]} points={points} />)
    expect(await screen.findByRole('button', { name: 'Make available offline' })).toBeDisabled()
  })
})

describe('OfflineMapControl keep tickets toggle', () => {
  const booking = { id: 'b1', version: 1, deleted_at: null, trip_id: 't1', has_attachment: true }
  const ticketFetch = () =>
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/attachment')) return new Response(new Uint8Array(8), { headers: { 'Content-Type': 'image/png' } })
      if (String(input) === TILEJSON_URL) return new Response(JSON.stringify({ tiles: [TEMPLATE], maxzoom: 14 }))
      return new Response(new Uint8Array(1024))
    })

  beforeEach(async () => {
    await db.trips.put({ id: 't1', version: 1, deleted_at: null })
    await db.memberships.put({ trip_id: 't1', role: 'viewer' })
    await db.bookings.put(booking)
  })

  it('keeps the tickets without downloading map tiles, also for viewers', async () => {
    const fetchMock = ticketFetch()
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    const toggle = await screen.findByRole('switch', { name: 'Keep tickets offline' })
    expect(toggle).not.toBeChecked()
    await user.click(toggle)
    await waitFor(async () => expect(await readAttachment('b1')).toBeDefined(), { timeout: LOCAL_WRITE_TIMEOUT })
    expect(toggle).toBeChecked()
    expect(fetchMock.mock.calls.every(([u]) => String(u).endsWith('/attachment'))).toBe(true)
    expect(await db.offline_trips.get('t1')).toBeDefined()
  })

  it('removes the tickets when switched off and no map is downloaded', async () => {
    vi.stubGlobal('fetch', ticketFetch())
    const user = userEvent.setup()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    const toggle = await screen.findByRole('switch', { name: 'Keep tickets offline' })
    await user.click(toggle)
    // The toggle shows "on" as soon as the trip is marked, but the component ignores clicks until the
    // ticket download of that first switch-on has finished, so wait for the stored ticket before switching off.
    await waitFor(() => expect(toggle).toBeChecked(), { timeout: LOCAL_WRITE_TIMEOUT })
    await waitFor(async () => expect(await readAttachment('b1')).toBeDefined(), { timeout: LOCAL_WRITE_TIMEOUT })
    await user.click(toggle)
    await waitFor(async () => expect(await readAttachment('b1')).toBeUndefined(), { timeout: LOCAL_WRITE_TIMEOUT })
    await waitFor(() => expect(toggle).not.toBeChecked(), { timeout: LOCAL_WRITE_TIMEOUT })
  })

  it('locks the switch as busy during the first ticket download and allows switching off afterwards', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((r) => {
      release = r
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith('/attachment')) {
          await gate
          return new Response(new Uint8Array(8), { headers: { 'Content-Type': 'image/png' } })
        }
        return new Response(new Uint8Array(1024))
      }),
    )
    const user = userEvent.setup()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    const toggle = await screen.findByRole('switch', { name: 'Keep tickets offline' })
    await user.click(toggle)
    await waitFor(() => expect(toggle).toBeDisabled(), { timeout: LOCAL_WRITE_TIMEOUT })
    expect(toggle).toHaveAttribute('aria-busy', 'true')
    release()
    await waitFor(async () => expect(await readAttachment('b1')).toBeDefined(), { timeout: LOCAL_WRITE_TIMEOUT })
    await waitFor(() => expect(toggle).toBeEnabled(), { timeout: LOCAL_WRITE_TIMEOUT })
    expect(toggle).not.toHaveAttribute('aria-busy', 'true')
    await user.click(toggle)
    await waitFor(async () => expect(await readAttachment('b1')).toBeUndefined(), { timeout: LOCAL_WRITE_TIMEOUT })
    await waitFor(() => expect(toggle).not.toBeChecked(), { timeout: LOCAL_WRITE_TIMEOUT })
  })

  it('shows the toggle on and locked while the map keeps the tickets', async () => {
    vi.stubGlobal('fetch', ticketFetch())
    const user = userEvent.setup()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByRole('button', { name: 'Remove offline map' }, { timeout: LOCAL_WRITE_TIMEOUT })
    const toggle = screen.getByRole('switch', { name: 'Keep tickets offline' })
    expect(toggle).toBeChecked()
    expect(toggle).toBeDisabled()
  })

  it('keeps the tickets when only the map is removed after the toggle was on', async () => {
    vi.stubGlobal('fetch', ticketFetch())
    const user = userEvent.setup()
    render(<OfflineMapControl ready tripId="t1" routes={[route]} points={points} />)
    await user.click(await screen.findByRole('switch', { name: 'Keep tickets offline' }))
    await waitFor(async () => expect(await readAttachment('b1')).toBeDefined(), { timeout: LOCAL_WRITE_TIMEOUT })
    await user.click(await screen.findByRole('button', { name: 'Make available offline' }))
    await user.click(await screen.findByRole('button', { name: 'Remove offline map' }, { timeout: LOCAL_WRITE_TIMEOUT }))
    await screen.findByRole('button', { name: 'Make available offline' }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(await readAttachment('b1')).toBeDefined()
    expect(screen.getByRole('switch', { name: 'Keep tickets offline' })).toBeChecked()
  })
})
