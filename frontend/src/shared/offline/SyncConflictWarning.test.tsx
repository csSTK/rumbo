import { readFileSync } from 'node:fs'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_WRITE_TIMEOUT } from '../../test/waits'
// Tests with a scoped wait get a per-test budget of twice the largest wait (Vitest's default cap is 5 s), so the wait's own error surfaces.
import { RumboDb } from './db'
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
    expect(await screen.findByRole('alert')).toHaveTextContent('Mine')
    expect(screen.getByRole('alert')).toHaveTextContent('Theirs')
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
    data: { name: 'x' },
    rev: 1,
    failures: 3,
    quarantined: true,
  }

  it('shows a quarantined entry already in Dexie, and hides it once released', async () => {
    const db = new RumboDb('warn-quarantine')
    await db.outbox.put(quarantined)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    expect(await screen.findByRole('alert')).toHaveTextContent(/stop change could not be synced and is on hold/i)
    const { quarantined: _q, failures: _f, ...released } = quarantined
    await db.outbox.put(released)
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    await db.delete()
  })

  it('says a held deletion was not sent because an earlier change was refused and that discarding restores it', async () => {
    const db = new RumboDb('warn-held-delete')
    await db.outbox.put({ ...quarantined, deleted: true, after: ['places:p1'] })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/wasn.t sent because an earlier change was refused/i)
    expect(alert).toHaveTextContent(/discard.*(brings|restores).*back/i)
    expect(alert).not.toHaveTextContent(/edit it again/i)
    await db.delete()
  })

  it('shows the normal text for a deletion the server itself refused, although it keeps its after list', async () => {
    const db = new RumboDb('warn-own-refusal-delete')
    await db.outbox.put({ ...quarantined, deleted: true, after: ['places:p1'], heldByRefusal: false })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/stop change could not be synced and is on hold/i)
    expect(alert).not.toHaveTextContent(/earlier change was refused/i)
    await db.delete()
  })

  it('dismiss hides it for this session', async () => {
    const db = new RumboDb('warn-quarantine-dismiss')
    await db.outbox.put(quarantined)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    await userEvent.click(await screen.findByRole('button', { name: /^dismiss$/i }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    await db.delete()
  })

  it('shows the warning again when a dismissed entry is released by an edit and quarantined again', async () => {
    const db = new RumboDb('warn-quarantine-requarantine')
    await db.outbox.put(quarantined)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    await userEvent.click(await screen.findByRole('button', { name: /^dismiss$/i }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    // An edit releases the entry (rev bumps), then the server refuses it again 3 times.
    const { quarantined: _q, failures: _f, ...released } = quarantined
    await db.outbox.put({ ...released, rev: 2 })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    await db.outbox.put({ ...quarantined, rev: 2, failures: 3, quarantined: true })
    expect(await screen.findByRole('alert')).toHaveTextContent(/stop change could not be synced and is on hold/i)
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
    expect(screen.getByRole('alert')).toHaveTextContent(/lose/i)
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
    const alert = await screen.findByRole('alert')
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
    expect(screen.queryByRole('alert')).toBeNull()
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
      data: { confirmation_code: 'AAA' },
      conflict: { row: { id: 'b1', version: 3, confirmation_code: 'BBB' } },
    })
    const engine = { resolveConflict: vi.fn().mockResolvedValue(undefined) } as unknown as SyncEngine
    render(<SyncConflictWarning db={db} engine={engine} />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Another detail: yours “AAA”, newer “BBB”/)
    await new Promise((r) => setTimeout(r, 30))
    expect(engine.resolveConflict).not.toHaveBeenCalled()
    await db.delete()
  })

  it('shows dates formatted, kinds labelled and apostrophes unescaped', async () => {
    const db = new RumboDb('warn-format')
    await db.outbox.put({
      ...base,
      key: 'stops:s9',
      table: 'stops',
      id: 's9',
      data: { name: "Joe's Bar", kind: 'sight', date: '2026-11-11', arrival_time: '2026-11-11T10:30:00+00:00' },
      conflict: {
        row: { id: 's9', version: 3, name: "Joe's Bar", kind: 'food', date: '2026-11-12', arrival_time: '2026-11-11T12:00:00+00:00' },
      },
    })
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    const alert = await screen.findByRole('alert')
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
    expect(screen.queryByRole('alert')).toBeNull()
    await db.delete()
  })

  it('keeps a partially equal entry listed with only the differing field, unresolved', async () => {
    const db = new RumboDb('warn-partial')
    await put(db, { notes: 'x', title: 'Mine' }, { notes: 'x', title: 'Theirs' })
    const engine = mockEngine()
    render(<SyncConflictWarning db={db} engine={engine as unknown as SyncEngine} />)
    const alert = await screen.findByRole('alert')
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
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Another detail: changed')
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
    await screen.findByRole('alert', {}, { timeout: LOCAL_WRITE_TIMEOUT })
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
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull(), { timeout: LOCAL_WRITE_TIMEOUT })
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
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/booking already has an expense/i)
    expect(alert).not.toHaveTextContent('booking_expense_exists')
    clearSyncErrors()
    await db.delete()
  })

  it('keeps the generic text with the code for other refusals', async () => {
    addSyncErrors([{ table: 'trips', id: 't1', code: 'forbidden' }])
    const db = new RumboDb('warn-generic-code')
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('A trip change was not saved (forbidden).')
    clearSyncErrors()
    await db.delete()
  })
})
