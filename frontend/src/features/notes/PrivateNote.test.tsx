import 'fake-indexeddb/auto'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { db } from '../../shared/offline/db'
import { renderWithI18n } from '../../test/renderWithI18n'
import type { NoteTarget } from './local'
import { PrivateNote } from './PrivateNote'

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

  it('autosaves after a pause without losing focus', async () => {
    render(<PrivateNote tripId={TRIP} target={{ kind: 'day', id: 'd1' }} />)
    await userEvent.type(await screen.findByRole('textbox', { name: 'My private note' }), 'Slow typing')
    await waitFor(async () => expect((await db.private_notes.toArray()).map((n) => n.text)).toEqual(['Slow typing']), { timeout: 3000 })
  })

  // Regression guard, red shown by mutation of PrivateNote.tsx (the unmount cleanup flush).
  it('saves a pending edit when unmounted before the autosave pause ends', async () => {
    const view = render(<PrivateNote tripId={TRIP} target={{ kind: 'stop', id: 's1' }} />)
    await userEvent.type(await screen.findByRole('textbox', { name: 'My private note' }), 'Last words')
    view.unmount()
    // Must land well inside the autosave pause (NOTE_AUTOSAVE_MS = 500): without the flush the
    // debounced save only runs after the pause, so a 300 ms window tells the two apart.
    await waitFor(
      async () => expect((await db.outbox.toArray()).map((e) => e.data)).toEqual([{ trip_id: TRIP, stop_id: 's1', text: 'Last words' }]),
      { timeout: 300 },
    )
  })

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
