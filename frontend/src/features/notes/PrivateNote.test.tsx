import 'fake-indexeddb/auto'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { LOCAL_WRITE_TIMEOUT } from '../../test/waits'
import { renderWithI18n } from '../../test/renderWithI18n'
import type { NoteTarget } from './local'
import { NOTE_AUTOSAVE_MS, PrivateNote } from './PrivateNote'

const TRIP = 't1'

beforeEach(async () => {
  await db.clearAll()
})
afterEach(cleanup)

const targets: [string, NoteTarget, Record<string, unknown>][] = [
  ['trip', { kind: 'trip' }, { trip_id: TRIP, text: 'Hello' }],
  ['day', { kind: 'day', id: 'd1' }, { trip_id: TRIP, day_id: 'd1', text: 'Hello' }],
  ['stop', { kind: 'stop', id: 's1' }, { trip_id: TRIP, stop_id: 's1', text: 'Hello' }],
]

describe('PrivateNote', () => {
  it('says that only you can see it', async () => {
    render(<PrivateNote tripId={TRIP} target={{ kind: 'trip' }} />)
    expect(await screen.findByText('Only you can see this')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'My private note' })).toBeInTheDocument()
  })

  it.each(targets)('adds a note on the %s through the outbox, offline too', async (_name, target, data) => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
    render(<PrivateNote tripId={TRIP} target={target} />)
    await userEvent.type(await screen.findByRole('textbox', { name: 'My private note' }), 'Hello')
    await userEvent.tab()
    await waitFor(async () => expect((await db.outbox.toArray()).map((e) => e.data)).toEqual([data]))
    expect(await screen.findByText('Saved on this device')).toBeInTheDocument()
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
  })

  it('keeps the typed text, shows an error and retries on the next change when the store rejects the write', async () => {
    render(<PrivateNote tripId={TRIP} target={{ kind: 'trip' }} />)
    const box = await screen.findByRole('textbox', { name: 'My private note' })
    const failing = vi.spyOn(db.outbox, 'get').mockRejectedValue(new DOMException('full', 'QuotaExceededError'))
    await userEvent.type(box, 'Surprise')
    await userEvent.tab()
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save on this device')
    expect(box).toHaveValue('Surprise')
    failing.mockRestore()
    await userEvent.type(box, '!')
    await userEvent.tab()
    await waitFor(async () => expect((await db.private_notes.toArray()).map((n) => n.text)).toEqual(['Surprise!']), { timeout: LOCAL_WRITE_TIMEOUT })
  })

  it('autosaves after a pause without losing focus', async () => {
    render(<PrivateNote tripId={TRIP} target={{ kind: 'day', id: 'd1' }} />)
    await userEvent.type(await screen.findByRole('textbox', { name: 'My private note' }), 'Slow typing')
    await waitFor(async () => expect((await db.private_notes.toArray()).map((n) => n.text)).toEqual(['Slow typing']), { timeout: 3000 })
  })

  // Regression guard, red shown by mutation of PrivateNote.tsx (the unmount cleanup flush).
  it('saves a pending edit when unmounted before the autosave pause ends', async () => {
    // Stretch the debounce so it can never fire during the test: only the unmount flush can write.
    // No wall-clock window is needed to tell the two apart.
    const realSetTimeout = globalThis.setTimeout
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) =>
      realSetTimeout(fn, ms === NOTE_AUTOSAVE_MS ? 600_000 : ms, ...args)) as typeof setTimeout)
    try {
      const view = render(<PrivateNote tripId={TRIP} target={{ kind: 'stop', id: 's1' }} />)
      await userEvent.type(await screen.findByRole('textbox', { name: 'My private note' }), 'Last words')
      view.unmount()
      await waitFor(
        async () => expect((await db.outbox.toArray()).map((e) => e.data)).toEqual([{ trip_id: TRIP, stop_id: 's1', text: 'Last words' }]),
        { timeout: LOCAL_WRITE_TIMEOUT },
      )
    } finally {
      spy.mockRestore()
    }
  }, LOCAL_WRITE_TIMEOUT * 2)

  it('shows the stored note and edits it in place', async () => {
    await db.private_notes.put({ id: 'n1', version: 1, deleted_at: null, trip_id: TRIP, day_id: 'd1', stop_id: null, text: 'Stored' })
    render(<PrivateNote tripId={TRIP} target={{ kind: 'day', id: 'd1' }} />)
    const box = await screen.findByRole('textbox', { name: 'My private note' })
    await waitFor(() => expect(box).toHaveValue('Stored'))
    await userEvent.type(box, '!')
    await userEvent.tab()
    await waitFor(async () => expect((await db.private_notes.get('n1'))?.text).toBe('Stored!'))
    expect(await db.private_notes.count()).toBe(1)
  })

  it('clears the note by deleting it', async () => {
    await db.private_notes.put({ id: 'n1', version: 1, deleted_at: null, trip_id: TRIP, day_id: null, stop_id: null, text: 'Stored' })
    render(<PrivateNote tripId={TRIP} target={{ kind: 'trip' }} />)
    const box = await screen.findByRole('textbox', { name: 'My private note' })
    await waitFor(() => expect(box).toHaveValue('Stored'))
    await userEvent.clear(box)
    await userEvent.tab()
    await waitFor(async () => expect((await db.outbox.get('private_notes:n1'))?.deleted).toBe(true))
  })

  it('uses the German catalog', async () => {
    await renderWithI18n(<PrivateNote tripId={TRIP} target={{ kind: 'trip' }} />, { language: 'de' })
    expect(await screen.findByText('Nur du siehst das')).toBeInTheDocument()
  })
})
