import { readFileSync } from 'node:fs'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_WRITE_TIMEOUT } from '../../test/waits'
// Tests with a scoped wait get a per-test budget of twice the largest wait (Vitest's default cap is 5 s), so the wait's own error surfaces.
import type { Booking } from '../../features/bookings/api'
import type { Expense } from '../../features/budget/api'
import type { Lodging, Stop } from '../../features/trips/api'
import type { WishlistItem } from '../../features/wishlist/api'
import { RumboDb, SYNC_TABLES } from './db'
import { SyncConflictWarning } from './SyncConflictWarning'
import type { SyncEngine } from './sync'
import { addSyncErrors, clearSyncErrors } from './syncState'

describe('SyncConflictWarning', () => {
  it('renders nothing without conflicts', async () => {
    const db = new RumboDb('warn-empty')
    const { container } = render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    await new Promise((r) => setTimeout(r, 30))
    expect(container).toBeEmptyDOMElement()
    await db.delete()
  })

  it('warns per row and resolves it with the chosen side', async () => {
    const db = new RumboDb('warn-rows')
    await db.outbox.put({
      key: 'trips:t1',
      table: 'trips',
      id: 't1',
      base_version: 1,
      deleted: false,
      data: { title: 'Mine' },
      rev: 1,
      conflict: { row: { id: 't1', version: 2, title: 'Theirs' } },
    })
    const engine = { resolveConflict: vi.fn().mockResolvedValue(undefined) } as unknown as SyncEngine
    render(<SyncConflictWarning db={db} engine={engine} />)
    expect(await screen.findByRole('region', { name: 'Sync problems' })).toHaveTextContent('Mine')
    expect(screen.getByRole('region', { name: 'Sync problems' })).toHaveTextContent('Theirs')
    await userEvent.click(screen.getByRole('button', { name: /^keep mine$/i }))
    expect(engine.resolveConflict).toHaveBeenCalledWith('trips:t1', 'mine')
    await userEvent.click(screen.getByRole('button', { name: /^keep theirs$/i }))
    expect(engine.resolveConflict).toHaveBeenCalledWith('trips:t1', 'theirs')
    await waitFor(() => expect(engine.resolveConflict).toHaveBeenCalledTimes(2))
    await db.delete()
  })
})

describe('SyncConflictWarning quarantine', () => {
  const quarantined = {
    key: 'stops:s1',
    table: 'stops' as const,
    id: 's1',
    base_version: 1,
    deleted: false,
    data: {},
    rev: 1,
    failures: 3,
    quarantined: true,
  }

  it('shows a quarantined entry already in Dexie, and hides it once released', async () => {
    const db = new RumboDb('warn-quarantine')
    await db.outbox.put(quarantined)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    expect(await screen.findByRole('region', { name: 'Sync problems' })).toHaveTextContent(/change \(stop\) could not be synced and is on hold/i)
    const { quarantined: _q, failures: _f, ...released } = quarantined
    await db.outbox.put(released)
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Sync problems' })).toBeNull())
    await db.delete()
  })

  it('says a held deletion was not sent because an earlier change was refused and that discarding restores it', async () => {
    const db = new RumboDb('warn-held-delete')
    await db.outbox.put({ ...quarantined, deleted: true, after: ['places:p1'] })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    expect(alert).toHaveTextContent(/wasn.t sent because an earlier change was refused/i)
    expect(alert).toHaveTextContent(/discard.*(brings|restores).*back/i)
    expect(alert).not.toHaveTextContent(/edit it again/i)
    await db.delete()
  })

  it('shows the normal text for a deletion the server itself refused, although it keeps its after list', async () => {
    const db = new RumboDb('warn-own-refusal-delete')
    await db.outbox.put({ ...quarantined, deleted: true, after: ['places:p1'], heldByRefusal: false })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    expect(alert).toHaveTextContent(/change \(stop\) could not be synced and is on hold/i)
    expect(alert).not.toHaveTextContent(/earlier change was refused/i)
    await db.delete()
  })

  it('dismiss hides it for this session', async () => {
    const db = new RumboDb('warn-quarantine-dismiss')
    await db.outbox.put(quarantined)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    await userEvent.click(await screen.findByRole('button', { name: /^dismiss$/i }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Sync problems' })).toBeNull())
    await db.delete()
  })

  it('shows the warning again when a dismissed entry is released by an edit and quarantined again', async () => {
    const db = new RumboDb('warn-quarantine-requarantine')
    await db.outbox.put(quarantined)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    await userEvent.click(await screen.findByRole('button', { name: /^dismiss$/i }))
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Sync problems' })).toBeNull())
    // An edit releases the entry (rev bumps), then the server refuses it again 3 times.
    const { quarantined: _q, failures: _f, ...released } = quarantined
    await db.outbox.put({ ...released, rev: 2 })
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Sync problems' })).toBeNull())
    await db.outbox.put({ ...quarantined, rev: 2, failures: 3, quarantined: true })
    expect(await screen.findByRole('region', { name: 'Sync problems' })).toHaveTextContent(/change \(stop\) could not be synced and is on hold/i)
    await db.delete()
  })
})

describe('SyncConflictWarning discard', () => {
  const entry = {
    key: 'stops:s1',
    table: 'stops' as const,
    id: 's1',
    base_version: 1,
    deleted: false,
    data: { name: 'x' },
    rev: 1,
    failures: 3,
    quarantined: true,
  }

  it('asks before discarding a quarantined change, and discards on confirm', async () => {
    const db = new RumboDb('warn-discard')
    await db.outbox.put(entry)
    const engine = { discardChange: vi.fn().mockResolvedValue(undefined) } as unknown as SyncEngine
    render(<SyncConflictWarning db={db} engine={engine} />)
    await userEvent.click(await screen.findByRole('button', { name: /^discard change$/i }))
    expect(engine.discardChange).not.toHaveBeenCalled()
    expect(screen.getByRole('region', { name: 'Sync problems' })).toHaveTextContent(/lose/i)
    await userEvent.click(screen.getByRole('button', { name: /^discard$/i }))
    expect(engine.discardChange).toHaveBeenCalledWith('stops:s1')
    await db.delete()
  })

  it('keeps the change when the confirmation is cancelled', async () => {
    const db = new RumboDb('warn-discard-cancel')
    await db.outbox.put(entry)
    const engine = { discardChange: vi.fn() } as unknown as SyncEngine
    render(<SyncConflictWarning db={db} engine={engine} />)
    await userEvent.click(await screen.findByRole('button', { name: /^discard change$/i }))
    expect(screen.getByRole('button', { name: /^cancel$/i })).toHaveFocus()
    await userEvent.click(screen.getByRole('button', { name: /^cancel$/i }))
    expect(engine.discardChange).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: /^discard change$/i })).toHaveFocus())
    expect(screen.getByRole('button', { name: /^discard change$/i })).toBeInTheDocument()
    await db.delete()
  })
})

describe('SyncConflictWarning readability', () => {
  const base = { base_version: 1, deleted: false, rev: 1 }

  it('names the row, labels the field and lists only differing fields', async () => {
    const db = new RumboDb('warn-readable')
    await db.days.put({ id: 'd3', version: 2, position: 2, deleted_at: null })
    await db.outbox.put({
      ...base,
      key: 'days:d3',
      table: 'days',
      id: 'd3',
      data: { position: 2, notes: 'same' },
      conflict: { row: { id: 'd3', version: 3, position: 1, notes: 'same' } },
    })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    await waitFor(() => expect(alert).toHaveTextContent('Day 3'))
    expect(alert).toHaveTextContent(/Position: yours “3”, newer “2”/)
    expect(alert).not.toHaveTextContent(/Notes/)
    expect(alert).not.toHaveTextContent(/position 2/)
    await db.delete()
  })

  it('does not list a conflict whose values are equal and takes the server version', async () => {
    const db = new RumboDb('warn-equal')
    await db.outbox.put({
      ...base,
      key: 'stops:s1',
      table: 'stops',
      id: 's1',
      data: { position: 0 },
      conflict: { row: { id: 's1', version: 3, position: 0 } },
    })
    const engine = { resolveConflict: vi.fn().mockResolvedValue(undefined) } as unknown as SyncEngine
    render(<SyncConflictWarning db={db} engine={engine} />)
    await waitFor(() => expect(engine.resolveConflict).toHaveBeenCalledWith('stops:s1', 'theirs', 1))
    expect(screen.queryByRole('region', { name: 'Sync problems' })).toBeNull()
    await db.delete()
  })

  it('stays in the layout flow so it never covers the trip header or list', async () => {
    const css = await import('node:fs').then((fs) => fs.readFileSync('src/shared/offline/sync-warning.css', 'utf8'))
    // Sticky keeps its flow space but stays pinned, so the fixed layers' --sync-warning-offset stays true after scrolling.
    expect(css).not.toMatch(/position:\s*(fixed|absolute)/)
    expect(css).toMatch(/position:\s*sticky/)
    const app = await import('node:fs').then((fs) => fs.readFileSync('src/app/App.tsx', 'utf8'))
    expect(app.indexOf('<SyncConflictWarning')).toBeLessThan(app.indexOf('<RouterProvider'))
  })
})

describe('SyncConflictWarning unlabelled columns', () => {
  const base = { base_version: 1, deleted: false, rev: 1 }

  it('lists a bookings conflict that differs only in an unlabelled column and keeps it unresolved', async () => {
    const db = new RumboDb('warn-unlabelled')
    await db.outbox.put({
      ...base,
      key: 'bookings:b1',
      table: 'bookings',
      id: 'b1',
      data: { legacy_ref: 'AAA' },
      conflict: { row: { id: 'b1', version: 3, legacy_ref: 'BBB' } },
    })
    const engine = { resolveConflict: vi.fn().mockResolvedValue(undefined) } as unknown as SyncEngine
    render(<SyncConflictWarning db={db} engine={engine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    expect(alert).toHaveTextContent(/Another detail: yours “AAA”, newer “BBB”/)
    await new Promise((r) => setTimeout(r, 30))
    expect(engine.resolveConflict).not.toHaveBeenCalled()
    await db.delete()
  })

  it('labels stop times by their synced columns and a packing item’s checked time', async () => {
    const db = new RumboDb('warn-stop-times')
    await db.outbox.put({
      ...base,
      key: 'stops:s1',
      table: 'stops',
      id: 's1',
      data: { planned_arrival: '17:00:00' },
      conflict: { row: { id: 's1', version: 3, planned_arrival: '18:30:00' } },
    })
    await db.outbox.put({
      ...base,
      key: 'checklist_items:c1',
      table: 'checklist_items',
      id: 'c1',
      data: { checked_at: '2026-12-21T20:27:00Z' },
      conflict: { row: { id: 'c1', version: 3, checked_at: null } },
    })
    render(<SyncConflictWarning db={db} engine={{ resolveConflict: vi.fn().mockResolvedValue(undefined) } as unknown as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    expect(alert).toHaveTextContent('Arrival: yours')
    expect(alert).toHaveTextContent('Checked: yours')
    expect(alert.textContent).not.toMatch(/Another detail/)
    await db.delete()
  })

  it('shows dates formatted, kinds labelled and apostrophes unescaped', async () => {
    const db = new RumboDb('warn-format')
    await db.places.put({ id: 'p9', version: 1, name: "Joe's Bar" })
    await db.outbox.put({
      ...base,
      key: 'stops:s9',
      table: 'stops',
      id: 's9',
      data: { place_id: 'p9', kind: 'sight', date: '2026-11-11', arrival_time: '2026-11-11T10:30:00+00:00' },
      conflict: {
        row: { id: 's9', version: 3, place_id: 'p9', kind: 'food', date: '2026-11-12', arrival_time: '2026-11-11T12:00:00+00:00' },
      },
    })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    await waitFor(() => expect(alert).toHaveTextContent("Joe's Bar"))
    expect(alert).toHaveTextContent(/Type: yours “Sight”, newer “Food”/)
    expect(alert).toHaveTextContent(/yours “11\/11\/2026”, newer “11\/12\/2026”/)
    expect(alert.textContent).not.toMatch(/\dT\d|&#39;|&quot;/)
    await db.delete()
  })

  it('keeps every fixed top control below the panel via the shared offset', () => {
    const files = [
      'src/features/auth/sign-out.css',
      'src/features/notifications/notifications.css',
      'src/features/settings/settings.css',
      'src/features/assistant/chat.css',
      'src/features/planner/planner.css',
      'src/features/trips/trip-shell.css',
      'src/features/trips/trips.css',
    ]
    for (const file of files) {
      const css = readFileSync(file, 'utf8')
      const tops = (css.match(/^\s*top:.*;/gm) ?? []).filter((x) => x.includes('--space-7'))
      expect(tops.length, file).toBeGreaterThan(0)
      for (const top of tops) expect(top, file).toContain('--sync-warning-offset')
    }
  })
})

describe('new-trip overlay', () => {
  it('keeps its map below the sync panel offset', () => {
    const css = readFileSync('src/features/trips/new-trip-sheet.css', 'utf8')
    expect(css).toMatch(/\.new-trip \.trip-map\s*\{[^}]*inset:\s*var\(--sync-warning-offset\)/)
  })
})

describe('SyncConflictWarning auto-resolve', () => {
  const base = { base_version: 1, deleted: false, rev: 1 }
  const put = (db: RumboDb, data: Record<string, unknown>, server: Record<string, unknown>, rev = 1) =>
    db.outbox.put({
      ...base,
      rev,
      key: 'bookings:b1',
      table: 'bookings',
      id: 'b1',
      data,
      conflict: { row: { id: 'b1', version: 3, ...server } },
    })
  const mockEngine = () => ({ resolveConflict: vi.fn().mockResolvedValue(undefined) })

  it.each([
    ['null, empty string and missing are equal', { notes: '', ref: null }, { ref: '' }],
    ['nested objects with reordered keys are equal', { details: { a: 1, b: { c: 2, d: null } } }, { details: { b: { d: '', c: 2 }, a: 1 } }],
    ['one instant in two notations is equal', { starts_at: '2026-05-01T10:00:00Z' }, { starts_at: '2026-05-01T10:00:00+00:00' }],
    ['a numeric string equals its number', { price: '12.50' }, { price: 12.5 }],
  ])('resolves to the server version when %s', async (_name, data, server) => {
    const db = new RumboDb(`warn-auto-${_name.length}`)
    await put(db, data, server)
    const engine = mockEngine()
    render(<SyncConflictWarning db={db} engine={engine as unknown as SyncEngine} />)
    await waitFor(() => expect(engine.resolveConflict).toHaveBeenCalledWith('bookings:b1', 'theirs', 1))
    expect(screen.queryByRole('region', { name: 'Sync problems' })).toBeNull()
    await db.delete()
  })

  it('keeps a partially equal entry listed with only the differing field, unresolved', async () => {
    const db = new RumboDb('warn-partial')
    await put(db, { notes: 'x', title: 'Mine' }, { notes: 'x', title: 'Theirs' })
    const engine = mockEngine()
    render(<SyncConflictWarning db={db} engine={engine as unknown as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    expect(alert).toHaveTextContent(/Title: yours “Mine”, newer “Theirs”/)
    expect(alert).not.toHaveTextContent(/Notes/)
    await new Promise((r) => setTimeout(r, 30))
    expect(engine.resolveConflict).not.toHaveBeenCalled()
    await db.delete()
  })

  it('shows ids and structured values as changed without raw content', async () => {
    const db = new RumboDb('warn-opaque')
    await put(db, { stay_id: '11111111-1111-4111-8111-111111111111', details: { a: 1 } }, { stay_id: null, details: { a: 2 } })
    render(<SyncConflictWarning db={db} engine={mockEngine() as unknown as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    expect(alert).toHaveTextContent('Stay: changed')
    expect(alert).toHaveTextContent('Details: changed')
    expect(alert.textContent).not.toMatch(/1111|stay_id|details|\{/)
    await db.delete()
  })

  it('resolves an unchanged conflict once even when the view is rebuilt', async () => {
    const db = new RumboDb('warn-once')
    await put(db, { price: 1 }, { price: '1' })
    const engine = mockEngine()
    const { rerender } = render(<SyncConflictWarning db={db} engine={engine as unknown as SyncEngine} />)
    await waitFor(() => expect(engine.resolveConflict).toHaveBeenCalledTimes(1))
    rerender(<SyncConflictWarning db={db} engine={engine as unknown as SyncEngine} />)
    await new Promise((r) => setTimeout(r, 50))
    expect(engine.resolveConflict).toHaveBeenCalledTimes(1)
    await db.delete()
  })

  it('logs instead of throwing when resolving fails', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const db = new RumboDb('warn-reject')
    await put(db, { price: 1 }, { price: 1 })
    const engine = { resolveConflict: vi.fn().mockRejectedValue(new Error('boom')) }
    render(<SyncConflictWarning db={db} engine={engine as unknown as SyncEngine} />)
    await waitFor(() => expect(spy).toHaveBeenCalled())
    spy.mockRestore()
    await db.delete()
  })
})

describe('engine.resolveConflict revision guard', () => {
  it('leaves an entry edited after the view was built', async () => {
    const { createSyncEngine } = await import('./sync')
    const db = new RumboDb('warn-rev-guard')
    await db.outbox.put({
      key: 'bookings:b1',
      table: 'bookings',
      id: 'b1',
      base_version: 1,
      deleted: false,
      data: { price: 2 },
      rev: 2,
      conflict: { row: { id: 'b1', version: 3, price: 1 } },
    })
    const engine = createSyncEngine(db)
    await engine.resolveConflict('bookings:b1', 'theirs', 1)
    expect(await db.outbox.get('bookings:b1')).toBeDefined()
    await engine.resolveConflict('bookings:b1', 'theirs', 2)
    expect(await db.outbox.get('bookings:b1')).toBeUndefined()
    await db.delete()
  })
})

describe('SyncConflictWarning --sync-warning-offset', () => {
  const base = { base_version: 1, deleted: false, rev: 1 }
  const offset = () => document.documentElement.style.getPropertyValue('--sync-warning-offset')
  const putConflict = (db: RumboDb) =>
    db.outbox.put({
      ...base,
      key: 'trips:t1',
      table: 'trips',
      id: 't1',
      data: { title: 'Mine' },
      conflict: { row: { id: 't1', version: 2, title: 'Theirs' } },
    })

  beforeEach(() => {
    // jsdom has no layout: give the panel a box height so the published value is observable.
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(48)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    document.documentElement.style.removeProperty('--sync-warning-offset')
  })

  it('publishes the panel height (plus margins) while conflicts show', async () => {
    const db = new RumboDb('warn-offset-set')
    await putConflict(db)
    render(<SyncConflictWarning db={db} engine={{ resolveConflict: vi.fn() } as unknown as SyncEngine} />)
    await screen.findByRole('region', { name: 'Sync problems' }, { timeout: LOCAL_WRITE_TIMEOUT })
    await waitFor(() => expect(offset()).toBe('48px'), { timeout: LOCAL_WRITE_TIMEOUT })
    await db.delete()
  }, LOCAL_WRITE_TIMEOUT * 2)

  it('removes the property once the last conflict is resolved', async () => {
    const db = new RumboDb('warn-offset-resolved')
    await putConflict(db)
    render(<SyncConflictWarning db={db} engine={{ resolveConflict: vi.fn() } as unknown as SyncEngine} />)
    await waitFor(() => expect(offset()).toBe('48px'), { timeout: LOCAL_WRITE_TIMEOUT })
    // Resolving removes the entry from the outbox; the live query then hides the panel.
    await db.outbox.delete('trips:t1')
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Sync problems' })).toBeNull(), { timeout: LOCAL_WRITE_TIMEOUT })
    expect(offset()).toBe('')
    await db.delete()
  }, LOCAL_WRITE_TIMEOUT * 2)

  it('removes the property when the warning unmounts', async () => {
    const db = new RumboDb('warn-offset-unmount')
    await putConflict(db)
    const { unmount } = render(<SyncConflictWarning db={db} engine={{ resolveConflict: vi.fn() } as unknown as SyncEngine} />)
    await waitFor(() => expect(offset()).toBe('48px'), { timeout: LOCAL_WRITE_TIMEOUT })
    unmount()
    expect(offset()).toBe('')
    await db.delete()
  }, LOCAL_WRITE_TIMEOUT * 2)
})

describe('SyncConflictWarning refused rows', () => {
  it('says a booking already has an expense instead of showing the raw code', async () => {
    addSyncErrors([{ table: 'expenses', id: 'e1', code: 'booking_expense_exists' }])
    const db = new RumboDb('warn-booking-expense')
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    expect(alert).toHaveTextContent(/booking already has an expense/i)
    expect(alert).not.toHaveTextContent('booking_expense_exists')
    clearSyncErrors()
    await db.delete()
  })

  it('shows a translated reason for known refusal codes without the raw code', async () => {
    addSyncErrors([
      { table: 'checklist_items', id: 'c1', code: 'forbidden' },
      { table: 'trips', id: 't1', code: 'not_found' },
      { table: 'trips', id: 't2', code: 'invalid' },
    ])
    const db = new RumboDb('warn-known-codes')
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    expect(alert).toHaveTextContent('A change (packing item) was not saved: you are not allowed to make this change.')
    expect(alert).toHaveTextContent('A change (trip) was not saved: it no longer exists.')
    expect(alert).toHaveTextContent('A change (trip) was not saved: the server did not accept the values.')
    for (const code of ['forbidden', 'not_found', 'invalid', 'checklist_items']) expect(alert).not.toHaveTextContent(code)
    clearSyncErrors()
    await db.delete()
  })

  it('tells a refused undo once, whatever number of changes it had', async () => {
    addSyncErrors([
      { table: 'trips', id: 't1', code: 'undo_has_content' },
      { table: 'days', id: 'd1', code: 'undo_has_content' },
    ])
    const db = new RumboDb('warn-undo-refused')
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alerts = await screen.findAllByRole('alert')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toHaveTextContent('Not undone: something such as photos or notes was added to what the undo would delete. Nothing was removed.')
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('region', { name: 'Sync problems' })).not.toBeInTheDocument()
    clearSyncErrors()
    await db.delete()
  })

  it('tells a refused split-drive undo with its own text, once', async () => {
    addSyncErrors([
      { table: 'days', id: 'n1', code: 'split_undo_has_content' },
      { table: 'days', id: 'n2', code: 'split_undo_has_content' },
    ])
    const db = new RumboDb('warn-split-refused')
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alerts = await screen.findAllByRole('alert')
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toHaveTextContent('Split not fully undone: days with photos or tracks were kept. The moved stops were already put back and the sleep stops removed.')
    clearSyncErrors()
    await db.delete()
  })

  it('says which edit was lost with a refused undo', async () => {
    addSyncErrors([{ table: 'stops', id: 's9', code: 'undo_edit_lost' }])
    const db = new RumboDb('warn-undo-lost')
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Your change (stop) could not be kept: it was made to something Undo had brought back, and the undo was refused.')
    clearSyncErrors()
    await db.delete()
  })

  it('keeps the code only as a fallback for unknown refusals and unknown tables', async () => {
    addSyncErrors([{ table: 'future_things' as never, id: 'x1', code: 'weird_code' }])
    const db = new RumboDb('warn-unknown-code')
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    expect(alert).toHaveTextContent('A change (item) was not saved: unknown reason (weird_code).')
    expect(alert).not.toHaveTextContent('future_things')
    clearSyncErrors()
    await db.delete()
  })
})

// Every code a push can reject with (backend/src/rumbo/sync and the services its handlers call), plus the
// fallback codes of the sync endpoint itself. booking_expense_exists keeps its own row text.
const PUSH_CODES = [
  'forbidden', 'not_found', 'invalid', 'conflict', 'error', 'read_only', 'id_taken', 'place_limit', 'place_quota',
  'already_absent', 'booking_no_price', 'trip_currency_locked', 'fuel_settings_not_applicable', 'fuel_price_missing',
  'UNKNOWN_CURRENCY', 'FX_RATE_UNAVAILABLE', 'restore_impossible', 'former_member_entry',
]

describe('SyncConflictWarning names the item', () => {
  const held = { key: 'stops:s1', table: 'stops' as const, id: 's1', base_version: 1, deleted: false, data: {}, rev: 1, failures: 3, quarantined: true }
  // Rows have the shape of the synced row types: stops, lodgings and wishlist items carry a place_id, never a name.
  const stop = { id: 's1', version: 1, day_id: 'd1', position: 0, place_id: 'p1', kind: 'sight' } satisfies Partial<Stop>
  const lodging = { id: 'l1', version: 1, trip_id: 't1', place_id: 'p1', booking_id: null } satisfies Partial<Lodging>
  const wish = { id: 'w1', version: 1, trip_id: 't1', place_id: 'p1', note: null } satisfies Partial<WishlistItem>
  const louvre = { id: 'p1', version: 1, name: 'Louvre' }

  it('names the stop through its place on a held row and on its discard confirm', async () => {
    const db = new RumboDb('warn-held-name')
    await db.places.put(louvre)
    await db.stops.put(stop)
    await db.outbox.put(held)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    await waitFor(() => expect(alert).toHaveTextContent('A change (stop “Louvre”) could not be synced and is on hold.'))
    await userEvent.click(screen.getByRole('button', { name: 'Discard change' }))
    expect(screen.getByRole('region', { name: 'Sync problems' })).toHaveTextContent('Discard this change (stop “Louvre”)?')
    await db.delete()
  })

  it('says on the discard confirm of a held undo entry that the whole undo and the edits made on it go', async () => {
    const db = new RumboDb('warn-held-undo')
    await db.places.put(louvre)
    await db.stops.put(stop)
    await db.outbox.put({ ...held, undo: { group: 'm1', wrote: { position: 0 }, deleted: false } })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Discard change' }))
    const text = screen.getByRole('region', { name: 'Sync problems' }).textContent ?? ''
    expect(text).toContain('The whole undo goes with it, and so does every edit you made on it.')
    expect(text).not.toContain('You lose your edit')
    await db.delete()
  })

  it('names a held lodging and a held wishlist item through their place', async () => {
    const db = new RumboDb('warn-held-lodging-wish')
    await db.places.put(louvre)
    await db.lodgings.put(lodging)
    await db.wishlist_items.put(wish)
    await db.outbox.put({ ...held, key: 'lodgings:l1', table: 'lodgings', id: 'l1' })
    await db.outbox.put({ ...held, key: 'wishlist_items:w1', table: 'wishlist_items', id: 'w1' })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    await waitFor(() => expect(alert).toHaveTextContent('A change (lodging “Louvre”)'))
    expect(alert).toHaveTextContent('A change (wishlist item “Louvre”)')
    await db.delete()
  })

  it('names the item of a held deletion from the row kept before the change', async () => {
    const db = new RumboDb('warn-held-delete-name')
    await db.places.put(louvre)
    await db.outbox.put({ ...held, deleted: true, after: ['places:p1'], before: stop })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    await waitFor(() => expect(alert).toHaveTextContent('A deletion (stop “Louvre”) wasn\'t sent'))
    await db.delete()
  })

  it('names a packing item by its title and a held booking by its title helper', async () => {
    const db = new RumboDb('warn-held-title')
    await db.checklist_items.put({ id: 'c1', version: 1, trip_id: 't1', title: 'Sunscreen' })
    await db.bookings.put({ id: 'b1', version: 1, trip_id: 't1', type: 'hotel', provider: 'Hotel Lux' } satisfies Partial<Booking>)
    await db.outbox.put({ ...held, key: 'checklist_items:c1', table: 'checklist_items', id: 'c1' })
    await db.outbox.put({ ...held, key: 'bookings:b1', table: 'bookings', id: 'b1' })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    await waitFor(() => expect(alert).toHaveTextContent('A change (packing item “Sunscreen”)'))
    expect(alert).toHaveTextContent('A change (booking “Hotel Lux”)')
    await db.delete()
  })

  it('names the place of a stop in a conflict row', async () => {
    const db = new RumboDb('warn-conflict-stop-name')
    await db.places.put(louvre)
    await db.outbox.put({ ...held, quarantined: undefined, failures: undefined, data: { kind: 'food' }, conflict: { row: { ...stop, version: 2, kind: 'sight' } } })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    await waitFor(() => expect(alert).toHaveTextContent('stop “Louvre”'))
    await db.delete()
  })

  it('names the day and the stay place like conflict rows', async () => {
    const db = new RumboDb('warn-held-day-stay')
    await db.days.put({ id: 'd1', version: 1, position: 2 })
    await db.places.put({ id: 'p1', version: 1, name: 'Lisbon' })
    await db.stays.put({ id: 'st1', version: 1, place_id: 'p1' })
    await db.outbox.put({ ...held, key: 'days:d1', table: 'days', id: 'd1' })
    await db.outbox.put({ ...held, key: 'stays:st1', table: 'stays', id: 'st1' })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    await waitFor(() => expect(alert).toHaveTextContent('A change (day “Day 3”)'))
    expect(alert).toHaveTextContent('A change (stay “Lisbon”)')
    await db.delete()
  })

  it('names the item of a refused change from the restored local row', async () => {
    addSyncErrors([{ table: 'stops', id: 's1', code: 'forbidden' }])
    const db = new RumboDb('warn-error-name')
    await db.places.put(louvre)
    await db.stops.put(stop)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    await waitFor(() => expect(alert).toHaveTextContent('A change (stop “Louvre”) was not saved: you are not allowed'))
    clearSyncErrors()
    await db.delete()
  })

  it('falls back to the label alone when the row, its place or its name is missing; expenses stay unnamed', async () => {
    addSyncErrors([{ table: 'stops', id: 'gone', code: 'forbidden' }])
    const db = new RumboDb('warn-error-noname')
    await db.stops.put({ ...stop, id: 's1' }) // its place row is missing
    await db.expenses.put({ id: 'e1', version: 1, trip_id: 't1', note: 'Dinner' } satisfies Partial<Expense>)
    await db.outbox.put(held)
    await db.outbox.put({ ...held, key: 'expenses:e1', table: 'expenses', id: 'e1' })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    expect(alert).toHaveTextContent('A change (stop) was not saved')
    await waitFor(() => expect(alert).toHaveTextContent('A change (expense) could not be synced'))
    expect(alert).toHaveTextContent('A change (stop) could not be synced')
    expect(alert).not.toHaveTextContent('“')
    clearSyncErrors()
    await db.delete()
  })

  it('never shows the content of private notes or journal entries', async () => {
    const db = new RumboDb('warn-private-name')
    await db.private_notes.put({ id: 'n1', version: 1, text: 'secret plan' })
    await db.journal_entries.put({ id: 'j1', version: 1, text: 'diary secret', title: 'diary secret' })
    await db.outbox.put({ ...held, key: 'private_notes:n1', table: 'private_notes', id: 'n1', before: { id: 'n1', version: 1, text: 'secret plan', title: 'secret plan' } })
    await db.outbox.put({ ...held, key: 'journal_entries:j1', table: 'journal_entries', id: 'j1' })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    expect(alert).toHaveTextContent('A change (private note) could not be synced')
    expect(alert).toHaveTextContent('A change (journal entry) could not be synced')
    expect(alert).not.toHaveTextContent(/secret/)
    await db.delete()
  })

  it('renders a markup-like name as plain text and lets long names wrap', async () => {
    const db = new RumboDb('warn-name-plain')
    await db.places.put({ id: 'p1', version: 1, name: '<b>Bold</b> ' + 'x'.repeat(200) })
    await db.stops.put(stop)
    await db.outbox.put(held)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    await waitFor(() => expect(alert).toHaveTextContent('<b>Bold</b>'))
    expect(alert.querySelector('b')).toBeNull()
    const css = readFileSync('src/shared/offline/sync-warning.css', 'utf8')
    expect(css).toMatch(/\.sync-warning__text\s*\{[^}]*overflow-wrap:\s*anywhere/)
    await db.delete()
  })
})

describe('SyncConflictWarning booking expense refusal', () => {
  const refused = { table: 'expenses' as const, id: 'e1', code: 'booking_expense_exists' }
  const booking = { id: 'b1', version: 1, trip_id: 't1', type: 'hotel', provider: 'Hotel Lux' } satisfies Partial<Booking>

  it('names the booking, says what to do and links to it', async () => {
    addSyncErrors([{ ...refused, bookingId: 'b1', tripId: 't1' }])
    const db = new RumboDb('warn-booking-link')
    await db.bookings.put(booking)
    const navigate = vi.fn()
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} navigate={navigate} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    await waitFor(() => expect(alert).toHaveTextContent('“Hotel Lux” already has an expense, so yours wasn\'t saved. If your amount or split differed, edit the expense that was kept.'))
    const link = screen.getByRole('link', { name: 'Open booking' })
    expect(link).toHaveAttribute('href', '/trips/t1/bookings/b1')
    await userEvent.click(link)
    expect(navigate).toHaveBeenCalledWith({ to: '/trips/$tripId/bookings/$bookingId', params: { tripId: 't1', bookingId: 'b1' } })
    expect(screen.getByRole('region', { name: 'Sync problems' })).toBeInTheDocument()
    clearSyncErrors()
    await db.delete()
  })

  it('leaves modified clicks to the browser and does not intercept without a navigate prop', async () => {
    addSyncErrors([{ ...refused, bookingId: 'b1', tripId: 't1' }])
    const db = new RumboDb('warn-booking-click')
    await db.bookings.put(booking)
    const navigate = vi.fn()
    const { unmount } = render(<SyncConflictWarning db={db} engine={{} as SyncEngine} navigate={navigate} />)
    const link = await screen.findByRole('link', { name: 'Open booking' })
    link.addEventListener('click', (e) => e.preventDefault()) // jsdom would otherwise try to navigate
    fireEvent.click(link, { ctrlKey: true })
    fireEvent.click(link, { button: 1 })
    expect(navigate).not.toHaveBeenCalled()
    unmount()
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const plain = await screen.findByRole('link', { name: 'Open booking' })
    // The document sees the event after React's root handler: read whether the panel prevented it.
    let prevented: boolean | null = null
    const seen = (e: Event) => {
      prevented = e.defaultPrevented
      e.preventDefault() // keep jsdom from trying to navigate
    }
    document.addEventListener('click', seen)
    await userEvent.click(plain)
    document.removeEventListener('click', seen)
    expect(prevented).toBe(false)
    clearSyncErrors()
    await db.delete()
  })

  it('shows the generic text without a link when the booking is gone locally or the error has no booking', async () => {
    addSyncErrors([{ ...refused, bookingId: 'gone', tripId: 't1' }, { ...refused, id: 'e2' }])
    const db = new RumboDb('warn-booking-gone')
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} navigate={vi.fn()} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    expect(alert).toHaveTextContent('This booking already has an expense, so yours wasn\'t saved. If your amount or split differed, edit the expense that was kept.')
    expect(screen.queryByRole('link')).toBeNull()
    clearSyncErrors()
    await db.delete()
  })

  it('keeps other refusals without the new fields working', async () => {
    addSyncErrors([{ table: 'trips', id: 't9', code: 'forbidden' }])
    const db = new RumboDb('warn-old-error')
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} navigate={vi.fn()} />)
    expect(await screen.findByRole('region', { name: 'Sync problems' })).toHaveTextContent('A change (trip) was not saved: you are not allowed')
    expect(screen.queryByRole('link')).toBeNull()
    clearSyncErrors()
    await db.delete()
  })
})

describe('SyncConflictWarning every push refusal code', () => {
  it('shows a reason for each code the server can send, never the raw code', async () => {
    addSyncErrors(PUSH_CODES.map((code, i) => ({ table: 'expenses', id: `e${i}`, code })))
    const db = new RumboDb('warn-all-codes')
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('region', { name: 'Sync problems' })
    expect(alert).not.toHaveTextContent('unknown reason')
    for (const code of PUSH_CODES) expect(alert).not.toHaveTextContent(code)
    expect(alert).toHaveTextContent('it clashes with the current data')
    expect(alert).toHaveTextContent('try again later')
    clearSyncErrors()
    await db.delete()
  })
})

describe('sync labels', () => {
  const locales = ['en', 'de', 'es', 'fr']
  const catalog = (l: string) =>
    JSON.parse(readFileSync(`src/locales/${l}/offline.json`, 'utf8')) as {
      tables: Record<string, string>
      refusals: Record<string, string>
      notSaved: string
    }

  it.each(locales)('labels every synced table in %s', (l) => {
    for (const table of SYNC_TABLES) expect(catalog(l).tables[table], `${l}: ${table}`).toBeTruthy()
  })

  it.each(locales)('has a fallback label and every refusal reason in %s', (l) => {
    const c = catalog(l)
    expect(c.tables.other).toBeTruthy()
    for (const k of [...PUSH_CODES, 'unknown']) expect(c.refusals[k], `${l}: ${k}`).toBeTruthy()
  })

  it('has no refusal text for a code that is not in the list above (keeps the list honest)', () => {
    expect(Object.keys(catalog('en').refusals).sort()).toEqual([...PUSH_CODES, 'unknown'].sort())
  })

  it('labels exactly the tables of the backend sync registry', () => {
    // Read from the file so a table added there fails here until the frontend and the labels follow.
    const source = readFileSync('../backend/src/rumbo/sync/tables.py', 'utf8')
    const backend = [...source.matchAll(/SyncTable\(\s*"(\w+)"/g)].map((m) => m[1]).sort()
    expect(backend.length).toBeGreaterThan(10)
    expect([...SYNC_TABLES].sort()).toEqual(backend)
  })

  it('writes the French colon before a reason with a no-break space', () => {
    expect(catalog('fr').notSaved).toContain('\u00a0: {{reason}}')
  })
})

describe('SyncConflictWarning screen reader behaviour', () => {
  const twoErrors = () =>
    addSyncErrors([
      { table: 'checklist_items', id: 'c1', code: 'forbidden' },
      { table: 'trips', id: 't1', code: 'not_found' },
    ])

  it('announces each row on its own and leaves the panel itself silent', async () => {
    twoErrors()
    const db = new RumboDb('warn-sr-rows')
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const panel = await screen.findByRole('region', { name: 'Sync problems' })
    expect(panel).not.toHaveAttribute('role', 'alert')
    expect(panel).not.toHaveAttribute('aria-live')
    const alerts = screen.getAllByRole('alert')
    expect(alerts.map((a) => a.textContent)).toEqual([
      'A change (packing item) was not saved: you are not allowed to make this change.',
      'A change (trip) was not saved: it no longer exists.',
    ])
    clearSyncErrors()
    await db.delete()
  })

  it('names the row for each Dismiss button through the row text', async () => {
    twoErrors()
    const db = new RumboDb('warn-sr-describe')
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const buttons = await screen.findAllByRole('button', { name: 'Dismiss' })
    expect(buttons).toHaveLength(2)
    expect(buttons[0]).toHaveAccessibleDescription('A change (packing item) was not saved: you are not allowed to make this change.')
    expect(buttons[1]).toHaveAccessibleDescription('A change (trip) was not saved: it no longer exists.')
    clearSyncErrors()
    await db.delete()
  })

  it('keeps the other row untouched when one is dismissed, so it is not announced again', async () => {
    twoErrors()
    const db = new RumboDb('warn-sr-stable')
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const [, second] = await screen.findAllByRole('alert')
    await userEvent.click(screen.getAllByRole('button', { name: 'Dismiss' })[0])
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(1))
    expect(screen.getByRole('alert')).toBe(second)
    clearSyncErrors()
    await db.delete()
  })

  const heldStop = { key: 'stops:s1', table: 'stops' as const, id: 's1', base_version: 1, deleted: false, data: {}, rev: 1, failures: 3, quarantined: true }

  /** Every distinct text a role=alert element ever had while it was in the document. */
  const recordAlerts = () => {
    const seen: string[] = []
    const scan = () => {
      for (const a of document.querySelectorAll('[role="alert"]')) {
        const text = a.textContent ?? ''
        if (!seen.includes(text)) seen.push(text)
      }
    }
    const observer = new MutationObserver(scan)
    observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true })
    return { seen, stop: () => (scan(), observer.disconnect()) }
  }

  it('announces a held row once, with its name, when the name lookup is slow', async () => {
    const db = new RumboDb('warn-sr-slow-name')
    await db.places.put({ id: 'p1', version: 1, name: 'Louvre' })
    await db.stops.put({ id: 's1', version: 1, day_id: 'd1', position: 0, place_id: 'p1', kind: 'sight' })
    await db.outbox.put(heldStop)
    const get = db.places.get.bind(db.places)
    vi.spyOn(db.places, 'get').mockImplementation(((id: string) => new Promise((r) => setTimeout(r, 150)).then(() => get(id))) as typeof db.places.get)
    const alerts = recordAlerts()
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    await screen.findByRole('alert')
    alerts.stop()
    expect(alerts.seen).toHaveLength(1)
    expect(alerts.seen[0]).toMatch(/^A change \(stop “Louvre”\) could not be synced and is on hold/)
    await db.delete()
  })

  it('still shows a row, by its label, when the name lookup fails', async () => {
    const db = new RumboDb('warn-sr-failed-name')
    await db.stops.put({ id: 's1', version: 1, day_id: 'd1', position: 0, place_id: 'p1', kind: 'sight' })
    await db.outbox.put(heldStop)
    vi.spyOn(db.places, 'get').mockRejectedValue(new Error('read failed'))
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('A change (stop) could not be synced and is on hold.')
    await db.delete()
  })

  it('announces a refused row once, with its booking, when the lookup is slow', async () => {
    const db = new RumboDb('warn-sr-slow-booking')
    await db.bookings.put({ id: 'b1', trip_id: 't1', version: 1, type: 'accommodation', provider: 'Pousada' } as never)
    const get = db.bookings.get.bind(db.bookings)
    vi.spyOn(db.bookings, 'get').mockImplementation(((id: string) => new Promise((r) => setTimeout(r, 150)).then(() => get(id))) as typeof db.bookings.get)
    addSyncErrors([{ table: 'expenses', id: 'e1', code: 'booking_expense_exists', bookingId: 'b1', tripId: 't1' }])
    const alerts = recordAlerts()
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    await screen.findByRole('alert')
    alerts.stop()
    expect(alerts.seen).toHaveLength(1)
    expect(alerts.seen[0]).toMatch(/Pousada/)
    clearSyncErrors()
    await db.delete()
  })

  it('announces a refusal that comes back after a dismissal once, with its booking', async () => {
    const db = new RumboDb('warn-sr-again')
    await db.bookings.put({ id: 'b1', trip_id: 't1', version: 1, type: 'accommodation', provider: 'Pousada' } as never)
    const error = { table: 'expenses' as const, id: 'e1', code: 'booking_expense_exists', bookingId: 'b1', tripId: 't1' }
    addSyncErrors([error])
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    await screen.findByRole('alert')
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/Pousada/))
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    const get = db.bookings.get.bind(db.bookings)
    vi.spyOn(db.bookings, 'get').mockImplementation(((id: string) => new Promise((r) => setTimeout(r, 150)).then(() => get(id))) as typeof db.bookings.get)
    const alerts = recordAlerts()
    addSyncErrors([{ ...error }])
    await screen.findByRole('alert')
    alerts.stop()
    expect(alerts.seen).toHaveLength(1)
    expect(alerts.seen[0]).toMatch(/Pousada/)
    clearSyncErrors()
    await db.delete()
  })

  it('shows a refusal by its label when the name lookup never finishes', async () => {
    const db = new RumboDb('warn-sr-hung')
    vi.spyOn(db.expenses, 'get').mockImplementation((() => new Promise(() => undefined)) as unknown as typeof db.expenses.get)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      addSyncErrors([{ table: 'expenses', id: 'e1', code: 'forbidden' }])
      render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
      expect(screen.queryByRole('alert')).toBeNull()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2500)
      })
      expect(screen.getByRole('alert')).toHaveTextContent('A change (expense) was not saved')
    } finally {
      vi.useRealTimers()
      clearSyncErrors()
    }
  })

  it('returns focus to the Discard change button of the row the confirm was opened on', async () => {
    const db = new RumboDb('warn-focus-two')
    await db.outbox.bulkPut([heldStop, { ...heldStop, key: 'stops:s2', id: 's2' }])
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const discards = await screen.findAllByRole('button', { name: 'Discard change' })
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Discard change' })).toHaveLength(2))
    expect(discards).toHaveLength(2)
    // Either row: the focus goes back to the button of the row that was being confirmed.
    for (const index of [1, 0]) {
      await userEvent.click(screen.getAllByRole('button', { name: 'Discard change' })[index])
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(screen.getAllByRole('button', { name: 'Discard change' })[index]).toHaveFocus()
    }
    await db.delete()
  })

  it('says that keep mine brings back a row someone else deleted, and resolves it as mine', async () => {
    const user = userEvent.setup()
    const db = new RumboDb('warn-they-deleted')
    await db.outbox.put({
      key: 'wishlist_items:w1', table: 'wishlist_items', id: 'w1', base_version: 1, deleted: false, data: { note: 'Mine' }, rev: 1,
      conflict: { row: { id: 'w1', version: 3, note: 'old', deleted_at: '2026-11-09T10:00:00Z' } },
    })
    const resolveConflict = vi.fn().mockResolvedValue(undefined)
    render(<SyncConflictWarning db={db} engine={{ resolveConflict } as unknown as SyncEngine} />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Deleted by someone else meanwhile. Keep mine brings it back for everyone.')
    await user.click(screen.getByRole('button', { name: 'Keep mine' }))
    expect(resolveConflict).toHaveBeenCalledWith('wishlist_items:w1', 'mine')
    await db.delete()
  })

  it('offers only the deletion for a deleted row of a table that cannot be restored', async () => {
    const db = new RumboDb('warn-unrestorable')
    await db.outbox.put({
      key: 'days:d1', table: 'days', id: 'd1', base_version: 1, deleted: false, data: { position: 2 }, rev: 1,
      conflict: { row: { id: 'd1', version: 3, deleted_at: '2026-11-09T10:00:00Z' } },
    })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Deleted by someone else meanwhile.')
    expect(alert).not.toHaveTextContent('brings it back')
    expect(screen.getByRole('button', { name: 'Keep theirs' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Keep mine' })).toBeNull()
    await db.delete()
  })

  it('offers no keep mine for a row the server could not restore, only the readable kept text', async () => {
    const db = new RumboDb('warn-restore-impossible')
    await db.outbox.put({
      key: 'stops:s1', table: 'stops', id: 's1', base_version: 3, deleted: false, data: { notes: 'Sunset at the pier' }, rev: 2,
      before: null, quarantined: true, heldByRefusal: false, refused: { code: 'restore_impossible' },
    })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const content = await screen.findByRole('group', { name: 'Unsaved text' })
    expect(content).toHaveTextContent('Sunset at the pier')
    expect(screen.getByRole('alert')).toHaveTextContent('someone else deleted it and it cannot be brought back')
    expect(screen.queryByRole('button', { name: 'Keep mine' })).toBeNull()
    expect(screen.getByRole('button', { name: /^copy$/i })).toBeInTheDocument()
    await db.delete()
  })

  it('describes conflict buttons with their row', async () => {
    const db = new RumboDb('warn-sr-conflict')
    await db.outbox.put({
      key: 'trips:t1', table: 'trips', id: 't1', base_version: 1, deleted: false, data: { title: 'Mine' }, rev: 1,
      conflict: { row: { id: 't1', version: 2, title: 'Theirs' } },
    })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const keepMine = await screen.findByRole('button', { name: 'Keep mine' })
    expect(keepMine).toHaveAccessibleDescription(/Title: yours “Mine”, newer “Theirs”/)
    await db.delete()
  })
})

describe('SyncConflictWarning kept (refused) creates', () => {
  const text = 'Long walk along the cliffs.\nDinner by the harbour.'
  const kept = {
    key: 'journal_entries:j1',
    table: 'journal_entries' as const,
    id: 'j1',
    base_version: null,
    deleted: false,
    data: { day_id: 'd1', text },
    rev: 1,
    before: null,
    quarantined: true,
    refused: { code: 'not_found' },
  }

  it('shows a refused journal note as not saved with its whole text, and copies it', async () => {
    const user = userEvent.setup()
    const db = new RumboDb('warn-kept-copy')
    await db.outbox.put(kept)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)

    const content = await screen.findByRole('group', { name: 'Unsaved text' })
    expect(content.textContent).toBe(text)
    expect(screen.getByRole('alert')).toHaveTextContent('A change (journal entry) was not saved: the day or item it belongs to was deleted.')
    expect(screen.getByRole('alert')).toHaveTextContent('kept on this device until you discard it')
    expect(screen.queryByText(/on hold/i)).toBeNull()

    await user.click(screen.getByRole('button', { name: /^copy$/i }))
    expect(await navigator.clipboard.readText()).toBe(text)
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Copied'))
    await db.delete()
  })

  it('says so when copying fails', async () => {
    const user = userEvent.setup()
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'))
    const db = new RumboDb('warn-kept-copy-fail')
    await db.outbox.put(kept)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)

    const button = await screen.findByRole('button', { name: /^copy$/i })
    // The region exists before there is anything to say, so the change of its text is announced.
    const status = screen.getByRole('status')
    expect(status).toBeEmptyDOMElement()
    await user.click(button)

    await waitFor(() => expect(status).toHaveTextContent('Couldn’t copy. Select the text and copy it yourself.'))
    expect(screen.getByRole('status')).toBe(status)
    await db.delete()
  })

  it('asks before discarding the kept text', async () => {
    const db = new RumboDb('warn-kept-discard')
    await db.outbox.put(kept)
    const engine = { discardChange: vi.fn().mockResolvedValue(undefined) } as unknown as SyncEngine
    render(<SyncConflictWarning db={db} engine={engine} />)

    await userEvent.click(await screen.findByRole('button', { name: /^discard$/i }))
    expect(engine.discardChange).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent('Discard this journal entry?')
    expect(screen.getByRole('group', { name: 'Unsaved text' })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^discard$/i }))

    expect(engine.discardChange).toHaveBeenCalledWith('journal_entries:j1')
    await db.delete()
  })

  it('lists what was typed into a refused expense with labels', async () => {
    const db = new RumboDb('warn-kept-expense')
    await db.outbox.put({
      ...kept,
      key: 'expenses:e1',
      table: 'expenses',
      id: 'e1',
      data: { trip_id: 't1', note: 'Ferry snacks', amount_minor: 1250, currency: 'EUR', spent_on: '2027-05-01' },
    })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)

    const content = await screen.findByRole('group', { name: 'Unsaved text' })
    expect(content).toHaveTextContent('Note: Ferry snacks')
    expect(content).toHaveTextContent('Amount: €12.50')
    expect(content).toHaveTextContent('Date: 05/01/2027')
    expect(content).not.toHaveTextContent('t1')
    await db.delete()
  })
})

describe('SyncConflictWarning kept creates: reasons, collapsing and focus', () => {
  const note = (id: string, over: Record<string, unknown> = {}) => ({
    key: `journal_entries:${id}`,
    table: 'journal_entries' as const,
    id,
    base_version: null,
    deleted: false,
    data: { day_id: 'd1', text: `Note ${id}` },
    rev: 1,
    before: null,
    quarantined: true,
    refused: { code: 'not_found' },
    ...over,
  })
  const removing = (db: RumboDb) =>
    ({ discardChange: vi.fn((key: string) => db.outbox.delete(key)) }) as unknown as SyncEngine

  it.each([
    ['en', 'the day or item it belongs to was deleted'],
    ['de', 'Der zugehörige Tag oder das zugehörige Element wurde gelöscht'],
    ['es', 'se ha eliminado el día o el elemento al que pertenece'],
    ['fr', 'le jour ou l’élément auquel elle appartient a été supprimé'],
  ])('gives a kept entry its own not-found reason in %s', (locale, reason) => {
    const catalog = JSON.parse(readFileSync(`src/locales/${locale}/offline.json`, 'utf8')) as {
      keptRefusals: { not_found: string }
    }
    expect(catalog.keptRefusals.not_found).toBe(reason)
  })

  it.each([
    ['en', 'you already have a note here from another device'],
    ['de', 'Du hast hier schon eine Notiz von einem anderen Gerät'],
    ['es', 'ya tienes una nota aquí desde otro dispositivo'],
    ['fr', 'tu as déjà une note ici depuis un autre appareil'],
  ])('gives a kept note that clashed with the own note its reason in %s', (locale, reason) => {
    const catalog = JSON.parse(readFileSync(`src/locales/${locale}/offline.json`, 'utf8')) as {
      keptRefusals: { note_exists: string }
    }
    expect(catalog.keptRefusals.note_exists).toBe(reason)
  })

  it('names the own-note clash as the reason of a kept note, with no Try again', async () => {
    const db = new RumboDb('warn-kept-note-exists')
    await db.outbox.put(note('n1', { table: 'private_notes', key: 'private_notes:n1', refused: { code: 'note_exists' } }))
    render(<SyncConflictWarning db={db} engine={removing(db)} />)
    expect(await screen.findByText(/you already have a note here from another device/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /try again/i })).toBeNull()
  })

  it('collapses a kept text into a labelled button that opens it again', async () => {
    const db = new RumboDb('warn-kept-collapse')
    await db.outbox.put(note('j1'))
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)

    await userEvent.click(await screen.findByRole('button', { name: /^hide$/i }))

    expect(screen.queryByRole('group', { name: 'Unsaved text' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^dismiss$/i })).toBeNull()
    const summary = screen.getByRole('button', { name: '1 unsaved text' })
    expect(summary).toHaveFocus()
    expect(summary).toHaveAttribute('aria-expanded', 'false')
    await userEvent.click(summary)
    expect(screen.getByRole('group', { name: 'Unsaved text' })).toHaveTextContent('Note j1')
    expect(document.activeElement).not.toBe(document.body)
    await db.delete()
  })

  it('counts every collapsed text', async () => {
    const db = new RumboDb('warn-kept-collapse-two')
    await db.outbox.bulkPut([note('j1'), note('j2')])
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^hide$/i })).toHaveLength(2))

    await userEvent.click(screen.getAllByRole('button', { name: /^hide$/i })[0])
    // the next row takes the focus
    expect(screen.getByRole('button', { name: /^hide$/i })).toHaveFocus()
    await userEvent.click(screen.getByRole('button', { name: /^hide$/i }))

    expect(screen.getByRole('button', { name: '2 unsaved texts' })).toHaveFocus()
    await db.delete()
  })

  it('moves focus to the next row after Discard, and out of the panel after the last one', async () => {
    const db = new RumboDb('warn-kept-discard-focus')
    await db.outbox.bulkPut([note('j1'), note('j2')])
    render(
      <>
        <SyncConflictWarning db={db} engine={removing(db)} />
        <main />
      </>,
    )
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^discard$/i })).toHaveLength(2))
    const discardFirst = async () => {
      await userEvent.click(screen.getAllByRole('button', { name: /^discard$/i })[0])
      await userEvent.click(screen.getByRole('button', { name: /^cancel$/i }))
      await userEvent.click(screen.getAllByRole('button', { name: /^discard$/i })[0])
      await userEvent.click(screen.getAllByRole('button', { name: /^discard$/i })[0])
    }

    await discardFirst()
    await waitFor(() => expect(screen.getAllByRole('group', { name: 'Unsaved text' })).toHaveLength(1))
    expect(document.activeElement).not.toBe(document.body)
    expect(screen.getByRole('region', { name: 'Sync problems' })).toContainElement(document.activeElement as HTMLElement)

    await discardFirst()
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Sync problems' })).toBeNull())
    expect(screen.getByRole('main')).toHaveFocus()
    await db.delete()
  })

  it('moves focus on after a held row is dismissed', async () => {
    const db = new RumboDb('warn-held-dismiss-focus')
    const held = { key: 'stops:s1', table: 'stops' as const, id: 's1', base_version: 1, deleted: false, data: {}, rev: 1, failures: 3, quarantined: true }
    await db.outbox.bulkPut([held, { ...held, key: 'stops:s2', id: 's2' }])
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^dismiss$/i })).toHaveLength(2))

    await userEvent.click(screen.getAllByRole('button', { name: /^dismiss$/i })[0])

    expect(document.activeElement).not.toBe(document.body)
    expect(screen.getByRole('region', { name: 'Sync problems' })).toContainElement(document.activeElement as HTMLElement)
    await db.delete()
  })
})

describe('SyncConflictWarning kept text in full', () => {
  const text = `First line.\n${'More.\n'.repeat(40)}The end.`
  const kept = {
    key: 'journal_entries:j1',
    table: 'journal_entries' as const,
    id: 'j1',
    base_version: null,
    deleted: false,
    data: { day_id: 'd1', text },
    rev: 1,
    before: null,
    quarantined: true,
    refused: { code: 'not_found' },
  }
  const open = async (name: string) => {
    const user = userEvent.setup()
    const db = new RumboDb(name)
    await db.outbox.put(kept)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const trigger = await screen.findByRole('button', { name: /^show all$/i })
    await user.click(trigger)
    return { user, db, trigger, dialog: screen.getByRole('dialog', { name: 'Unsaved text' }) }
  }

  it('shows the whole text with Copy in a dialog; Escape closes it and focus returns', async () => {
    const { user, db, trigger, dialog } = await open('warn-full-escape')
    expect(screen.getByRole('region', { name: 'Sync problems' })).not.toContainElement(dialog)
    expect(dialog).toHaveTextContent('The end.')
    await user.click(within(dialog).getByRole('button', { name: /^copy$/i }))
    expect(await navigator.clipboard.readText()).toBe(text)
    await waitFor(() => expect(within(dialog).getByRole('status')).toHaveTextContent('Copied'))

    await user.keyboard('{Escape}')

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(trigger).toHaveFocus()
    await db.delete()
  })

  it('focuses the title and puts Close and Copy before the text, so a long text opens at its top', async () => {
    const { db, dialog } = await open('warn-full-focus')
    expect(within(dialog).getByRole('heading', { name: 'Unsaved text' })).toHaveFocus()
    const body = within(dialog).getByTestId('kept-full-text')
    for (const name of [/^close$/i, /^copy$/i]) {
      const button = within(dialog).getByRole('button', { name })
      expect(button.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
    await db.delete()
  })

  it('closes on the browser back button', async () => {
    const { db, trigger } = await open('warn-full-back')

    act(() => window.history.back())

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(trigger).toHaveFocus()
    await db.delete()
  })

  it('leaves no history entry behind when closed with its button', async () => {
    const back = vi.spyOn(window.history, 'back')
    const { user, db, dialog } = await open('warn-full-close')
    expect((window.history.state as { rumboKeptText?: boolean }).rumboKeptText).toBe(true)

    await user.click(within(dialog).getByRole('button', { name: /^close$/i }))

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(back).toHaveBeenCalledTimes(1)
    back.mockRestore()
    await db.delete()
  })

  it('steps over its own dead history entry after a reload, so one back leaves the page', async () => {
    window.history.replaceState(null, '')
    window.history.pushState({ rumboKeptText: true }, '')
    const db = new RumboDb('warn-full-dead')
    await db.outbox.put(kept)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    await screen.findByRole('button', { name: /^show all$/i })
    await waitFor(() => expect(window.history.state).toBeNull())
    expect(screen.queryByRole('dialog')).toBeNull()
    await db.delete()
  })
})

describe('SyncConflictWarning kept refused edits', () => {
  const edit = {
    key: 'stops:s1',
    table: 'stops' as const,
    id: 's1',
    base_version: 3,
    deleted: false,
    data: { notes: 'Ask for Ana at the desk' },
    rev: 1,
    before: null,
    quarantined: true,
  }

  it('shows the typed text of a refused edit with Copy and Discard', async () => {
    const db = new RumboDb('warn-kept-edit')
    await db.outbox.put({ ...edit, refused: { code: 'forbidden' } })
    const engine = { discardChange: vi.fn().mockResolvedValue(undefined) } as unknown as SyncEngine
    render(<SyncConflictWarning db={db} engine={engine} />)

    expect(await screen.findByRole('group', { name: 'Unsaved text' })).toHaveTextContent('Ask for Ana at the desk')
    expect(screen.getByRole('button', { name: /^copy$/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^try again$/i })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /^discard$/i }))
    await userEvent.click(screen.getAllByRole('button', { name: /^discard$/i }).at(-1)!)
    expect(engine.discardChange).toHaveBeenCalledWith('stops:s1')
    await db.delete()
  })

  it('offers Try again for a temporary refusal, and not for a permanent one', async () => {
    const db = new RumboDb('warn-kept-retry')
    await db.outbox.put({ ...edit, refused: { code: 'FX_RATE_UNAVAILABLE' } })
    const engine = { retryChange: vi.fn().mockResolvedValue(undefined) } as unknown as SyncEngine
    render(<SyncConflictWarning db={db} engine={engine} />)

    await userEvent.click(await screen.findByRole('button', { name: /^try again$/i }))

    expect(engine.retryChange).toHaveBeenCalledWith('stops:s1')
    await db.delete()
  })
})

describe('SyncConflictWarning Try again feedback', () => {
  const entry = {
    key: 'expenses:e1',
    table: 'expenses' as const,
    id: 'e1',
    base_version: null,
    deleted: false,
    data: { note: 'Ferry snacks', amount_minor: 500, currency: 'EUR' },
    rev: 1,
    before: null,
    quarantined: true,
    refused: { code: 'FX_RATE_UNAVAILABLE' },
  }

  it('disables the button while sending, ignores a second tap and says when it is refused again', async () => {
    const db = new RumboDb('warn-retry-busy')
    await db.outbox.put(entry)
    let finish: () => void = () => undefined
    const retryChange = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))
    render(<SyncConflictWarning db={db} engine={{ retryChange } as unknown as SyncEngine} />)

    const button = await screen.findByRole('button', { name: /^try again$/i })
    await userEvent.click(button)
    await waitFor(() => expect(button).toBeDisabled())
    expect(button).toHaveAttribute('aria-busy', 'true')
    await userEvent.click(button)
    expect(retryChange).toHaveBeenCalledTimes(1)

    finish() // the row is still refused in the outbox
    await waitFor(() => expect(button).toBeEnabled())
    expect(await screen.findByText('Still not possible, try again later.')).toBeInTheDocument()
    await waitFor(() => expect(button).toHaveFocus())
    await db.delete()
  })

  it.each([
    ['succeeded', true, 'Copied'],
    ['failed', false, 'Couldn’t copy. Select the text and copy it yourself.'],
  ])('says that Copy %s after a refused Try again', async (_name, ok, message) => {
    const user = userEvent.setup()
    if (!ok) vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'))
    const db = new RumboDb(`warn-retry-then-copy-${String(ok)}`)
    await db.outbox.put(entry)
    render(<SyncConflictWarning db={db} engine={{ retryChange: vi.fn(async () => undefined) } as unknown as SyncEngine} />)

    await user.click(await screen.findByRole('button', { name: /^try again$/i }))
    await screen.findByText('Still not possible, try again later.')
    await user.click(screen.getByRole('button', { name: /^copy$/i }))

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(message))
    await db.delete()
  })
})

describe('SyncConflictWarning Try again focus', () => {
  it('does not pull focus back when the user focused another control while the retry ran', async () => {
    const db = new RumboDb('warn-retry-focus-moved')
    await db.outbox.put({
      key: 'expenses:e1', table: 'expenses' as const, id: 'e1', base_version: null, deleted: false,
      data: { note: 'Ferry snacks', amount_minor: 500, currency: 'EUR' }, rev: 1, before: null,
      quarantined: true, refused: { code: 'FX_RATE_UNAVAILABLE' },
    })
    let finish: () => void = () => undefined
    const retryChange = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)))
    render(
      <>
        <button type="button">Elsewhere</button>
        <SyncConflictWarning db={db} engine={{ retryChange } as unknown as SyncEngine} />
      </>,
    )
    const button = await screen.findByRole('button', { name: /^try again$/i })
    await userEvent.click(button)
    await waitFor(() => expect(button).toBeDisabled())
    const elsewhere = screen.getByRole('button', { name: 'Elsewhere' })
    elsewhere.focus()

    finish()
    await waitFor(() => expect(button).toBeEnabled())
    await new Promise((r) => setTimeout(r, 50))
    expect(elsewhere).toHaveFocus()
    await db.delete()
  })
})
