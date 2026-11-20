import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from './db'
import {
  ATTACHMENT_FETCH_TIMEOUT_MS,
  attachmentBytes,
  keepTicketsFlag,
  keepTicketsOffline,
  stopKeepingTickets,
  markTripOffline,
  readAttachment,
  reconcileAttachments,
  startAttachmentSync,
  stopAttachmentSync,
  ticketsQuotaFlag,
  unmarkTripOffline,
} from './attachments'

const TRIP = 't1'
const bookingRow = (id: string, over: Record<string, unknown> = {}) => ({
  id, version: 1, deleted_at: null, trip_id: TRIP, has_attachment: true, ...over,
})

let fetched: string[]
let fail = false

beforeEach(async () => {
  await db.clearAll()
  fetched = []
  fail = false
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
  await db.trips.put({ id: TRIP, version: 1, deleted_at: null })
  await db.memberships.put({ trip_id: TRIP, role: 'owner' })
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    fetched.push(url)
    if (fail) return Response.json({ code: 'x', message: 'x' }, { status: 500 })
    return new Response(new TextEncoder().encode('ticket-bytes'), { headers: { 'Content-Type': 'image/png' } })
  }))
})
afterEach(async () => {
  await stopAttachmentSync()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('offline attachments', () => {
  it('downloads the tickets of a trip marked offline and reads them back', async () => {
    await db.bookings.bulkPut([bookingRow('b1', { version: 3 }), bookingRow('b2', { has_attachment: false }), bookingRow('b3', { deleted_at: 'x' })])
    expect(await markTripOffline(TRIP)).toEqual({ failed: 0 })
    expect(fetched).toEqual([`/api/trips/${TRIP}/bookings/b1/attachment`])
    const stored = await readAttachment('b1')
    expect(stored?.version).toBe(3)
    expect(stored?.blob.type).toBe('image/png')
    expect(stored?.blob.size).toBe('ticket-bytes'.length)
    expect(await readAttachment('b2')).toBeUndefined()
    expect(await attachmentBytes(TRIP)).toBe('ticket-bytes'.length)
  })

  it('stores nothing for trips that are not marked offline', async () => {
    await db.bookings.put(bookingRow('b1'))
    await reconcileAttachments()
    expect(fetched).toEqual([])
    expect(await readAttachment('b1')).toBeUndefined()
  })

  it('does not refetch the ticket when only the booking is edited', async () => {
    await db.bookings.put(bookingRow('b1', { attachment_version: 1 }))
    await markTripOffline(TRIP)
    expect(fetched).toHaveLength(1)
    await db.bookings.update('b1', { version: 2 })
    await reconcileAttachments()
    expect(fetched).toHaveLength(1)
    await db.bookings.update('b1', { version: 3, attachment_version: 2 })
    await reconcileAttachments()
    expect(fetched).toHaveLength(2)
    expect((await readAttachment('b1'))?.version).toBe(2)
  })

  it('refetches only when the booking version changes', async () => {
    await db.bookings.put(bookingRow('b1'))
    await markTripOffline(TRIP)
    await reconcileAttachments()
    expect(fetched).toHaveLength(1)
    await db.bookings.update('b1', { version: 2 })
    await reconcileAttachments()
    expect(fetched).toHaveLength(2)
    expect((await readAttachment('b1'))?.version).toBe(2)
  })

  it('drops the blob when the ticket is removed or the booking deleted', async () => {
    await db.bookings.bulkPut([bookingRow('b1'), bookingRow('b2')])
    await markTripOffline(TRIP)
    await db.bookings.update('b1', { version: 2, has_attachment: false })
    await db.bookings.update('b2', { version: 2, deleted_at: '2026-11-09' })
    await reconcileAttachments()
    expect(await readAttachment('b1')).toBeUndefined()
    expect(await readAttachment('b2')).toBeUndefined()
    expect(await attachmentBytes(TRIP)).toBe(0)
  })

  it('removes tickets and the mark when the trip leaves the device', async () => {
    await db.bookings.put(bookingRow('b1'))
    await markTripOffline(TRIP)
    await db.trips.delete(TRIP)
    await db.bookings.delete('b1')
    await reconcileAttachments()
    expect(await readAttachment('b1')).toBeUndefined()
    expect(await db.offline_trips.count()).toBe(0)
    expect(await db.attachment_files.count()).toBe(0)
  })

  it('removes tickets when the membership is gone', async () => {
    await db.bookings.put(bookingRow('b1'))
    await markTripOffline(TRIP)
    await db.memberships.delete(TRIP)
    await reconcileAttachments()
    expect(await readAttachment('b1')).toBeUndefined()
    expect(await db.offline_trips.count()).toBe(0)
  })

  it('unmarking a trip removes its tickets', async () => {
    await db.bookings.put(bookingRow('b1'))
    await markTripOffline(TRIP)
    await unmarkTripOffline(TRIP)
    expect(await readAttachment('b1')).toBeUndefined()
    await reconcileAttachments()
    expect(fetched).toHaveLength(1)
  })

  it('keeps the stored ticket and reports failures when the download fails', async () => {
    await db.bookings.put(bookingRow('b1'))
    await markTripOffline(TRIP)
    await db.bookings.update('b1', { version: 2 })
    fail = true
    expect(await reconcileAttachments()).toEqual({ failed: 1 })
    expect((await readAttachment('b1'))?.version).toBe(1)
  })

  it('does not fetch while offline and catches up when the connection returns', async () => {
    await db.bookings.put(bookingRow('b1'))
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
    await markTripOffline(TRIP)
    expect(fetched).toEqual([])
    startAttachmentSync()
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
    window.dispatchEvent(new Event('online'))
    await vi.waitFor(async () => expect(await readAttachment('b1')).toBeDefined())
  })

  it('refreshes on sync when a booking version changes', async () => {
    await db.bookings.put(bookingRow('b1'))
    await markTripOffline(TRIP)
    startAttachmentSync()
    await db.bookings.update('b1', { version: 2 })
    await vi.waitFor(async () => expect((await readAttachment('b1'))?.version).toBe(2))
  })

  it('writes nothing after the sync was stopped (sign-out wipe)', async () => {
    await db.bookings.put(bookingRow('b1'))
    await markTripOffline(TRIP)
    await db.bookings.update('b1', { version: 2 })
    const pending = reconcileAttachments()
    await stopAttachmentSync()
    await db.clearAll()
    await pending
    expect(await db.attachments.count()).toBe(0)
    expect(await db.attachment_files.count()).toBe(0)
  })

  it('does not retry a ticket the server no longer has until the booking version changes', async () => {
    await db.bookings.put(bookingRow('b1'))
    ;(fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (url: string) => {
      fetched.push(url)
      return Response.json({ code: 'not_found', message: 'x' }, { status: 404 })
    })
    expect(await markTripOffline(TRIP)).toEqual({ failed: 0 })
    expect(await reconcileAttachments()).toEqual({ failed: 0 })
    expect(fetched).toHaveLength(1)
    await db.bookings.update('b1', { version: 2 })
    await reconcileAttachments()
    expect(fetched).toHaveLength(2)
  })
})

describe('offline attachments failure modes', () => {
  it('records a storage-full flag for the trip when the background sync cannot store its tickets', async () => {
    await db.bookings.put(bookingRow('b1'))
    await db.offline_trips.put({ trip_id: TRIP })
    const put = vi.spyOn(db.attachment_files, 'put').mockRejectedValue(new DOMException('full', 'QuotaExceededError'))
    startAttachmentSync()
    await vi.waitFor(async () => expect(await ticketsQuotaFlag(TRIP)).toBe(true))
    put.mockRestore()
  })

  it('clears the storage-full flag once a later background sync stores the tickets', async () => {
    await db.bookings.put(bookingRow('b1'))
    await db.offline_trips.put({ trip_id: TRIP })
    const put = vi.spyOn(db.attachment_files, 'put').mockRejectedValueOnce(new DOMException('full', 'QuotaExceededError'))
    await reconcileAttachments()
    expect(await ticketsQuotaFlag(TRIP)).toBe(true)
    put.mockRestore()
    await reconcileAttachments()
    expect(await readAttachment('b1')).toBeDefined()
    expect(await ticketsQuotaFlag(TRIP)).toBe(false)
  })

  it('flags the other trips with tickets still to store when the device is full', async () => {
    const OTHER = 't2'
    await db.trips.put({ id: OTHER, version: 1, deleted_at: null })
    await db.memberships.put({ trip_id: OTHER, role: 'owner' })
    await db.bookings.bulkPut([bookingRow('b1'), bookingRow('b2', { trip_id: OTHER })])
    await db.offline_trips.bulkPut([{ trip_id: TRIP }, { trip_id: OTHER }])
    const put = vi.spyOn(db.attachment_files, 'put').mockRejectedValue(new DOMException('full', 'QuotaExceededError'))
    expect(await reconcileAttachments()).toEqual({ failed: 0, quotaExceeded: true })
    expect(await ticketsQuotaFlag(TRIP)).toBe(true)
    expect(await ticketsQuotaFlag(OTHER)).toBe(true)
    put.mockRestore()
  })

  it('does not flag a trip whose tickets are all stored', async () => {
    await db.bookings.put(bookingRow('b1'))
    await db.offline_trips.put({ trip_id: TRIP })
    expect(await reconcileAttachments()).toEqual({ failed: 0 })
    expect(await ticketsQuotaFlag(TRIP)).toBe(false)
  })

  it('unmarking a trip clears its storage-full flag', async () => {
    await db.bookings.put(bookingRow('b1'))
    await db.offline_trips.put({ trip_id: TRIP })
    const put = vi.spyOn(db.attachment_files, 'put').mockRejectedValue(new DOMException('full', 'QuotaExceededError'))
    await reconcileAttachments()
    put.mockRestore()
    await unmarkTripOffline(TRIP)
    expect(await ticketsQuotaFlag(TRIP)).toBe(false)
  })

  it('reports a full device as quotaExceeded, not as a failed download', async () => {
    await db.bookings.put(bookingRow('b1'))
    const put = vi.spyOn(db.attachment_files, 'put').mockRejectedValue(new DOMException('full', 'QuotaExceededError'))
    expect(await markTripOffline(TRIP)).toEqual({ failed: 0, quotaExceeded: true })
    expect(await readAttachment('b1')).toBeUndefined()
    put.mockRestore()
  })

  it('also recognizes the Firefox quota error name as quotaExceeded', async () => {
    await db.bookings.put(bookingRow('b1'))
    const err = Object.assign(new Error('full'), { name: 'NS_ERROR_DOM_QUOTA_REACHED' })
    const put = vi.spyOn(db.attachment_files, 'put').mockRejectedValue(err)
    expect(await markTripOffline(TRIP)).toEqual({ failed: 0, quotaExceeded: true })
    put.mockRestore()
  })

  it('counts other storage errors as failed', async () => {
    await db.bookings.put(bookingRow('b1'))
    const put = vi.spyOn(db.attachment_files, 'put').mockRejectedValue(new Error('boom'))
    expect(await markTripOffline(TRIP)).toEqual({ failed: 1 })
    put.mockRestore()
  })

  it('a stalled ticket fetch times out and no longer blocks a later reconcile', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await db.bookings.put(bookingRow('b1'))
      ;(fetch as unknown as ReturnType<typeof vi.fn>).mockImplementation(
        (_url: string, init?: RequestInit) =>
          new Promise((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
          }),
      )
      await db.offline_trips.put({ trip_id: TRIP })
      const first = reconcileAttachments()
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
      const later = unmarkTripOffline(TRIP)
      await vi.advanceTimersByTimeAsync(ATTACHMENT_FETCH_TIMEOUT_MS)
      expect(await first).toEqual({ failed: 1 })
      await later
      expect(await db.offline_trips.count()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('keep tickets offline (without the map)', () => {
  it('marks the trip, downloads its tickets and remembers the toggle', async () => {
    await db.bookings.put(bookingRow('b1'))
    expect(await keepTicketsOffline(TRIP)).toEqual({ failed: 0 })
    expect(await keepTicketsFlag(TRIP)).toBe(true)
    expect(await db.offline_trips.get(TRIP)).toBeDefined()
    expect(await readAttachment('b1')).toBeDefined()
  })

  it('turning it off deletes the tickets when no map download is active', async () => {
    await db.bookings.put(bookingRow('b1'))
    await keepTicketsOffline(TRIP)
    await stopKeepingTickets(TRIP, false)
    expect(await keepTicketsFlag(TRIP)).toBe(false)
    expect(await db.offline_trips.get(TRIP)).toBeUndefined()
    expect(await readAttachment('b1')).toBeUndefined()
  })

  it('turning it off keeps the tickets while the map download is active', async () => {
    await db.bookings.put(bookingRow('b1'))
    await keepTicketsOffline(TRIP)
    await stopKeepingTickets(TRIP, true)
    expect(await keepTicketsFlag(TRIP)).toBe(false)
    expect(await db.offline_trips.get(TRIP)).toBeDefined()
    expect(await readAttachment('b1')).toBeDefined()
  })

  it('releasing the map keeps the tickets of a trip whose toggle is on', async () => {
    await db.bookings.put(bookingRow('b1'))
    await keepTicketsOffline(TRIP)
    await unmarkTripOffline(TRIP)
    expect(await db.offline_trips.get(TRIP)).toBeDefined()
    expect(await readAttachment('b1')).toBeDefined()
  })

  it('forgets the toggle of a trip that left the device', async () => {
    await keepTicketsOffline(TRIP)
    await db.trips.delete(TRIP)
    await reconcileAttachments()
    expect(await keepTicketsFlag(TRIP)).toBe(false)
  })
})
