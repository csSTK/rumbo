import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { RumboDb } from './db'
import { SyncConflictWarning } from './SyncConflictWarning'
import type { SyncEngine } from './sync'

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
    await userEvent.click(screen.getByRole('button', { name: /keep mine/i }))
    expect(engine.resolveConflict).toHaveBeenCalledWith('trips:t1', 'mine')
    await userEvent.click(screen.getByRole('button', { name: /keep theirs/i }))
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

  it('dismiss hides it for this session', async () => {
    const db = new RumboDb('warn-quarantine-dismiss')
    await db.outbox.put(quarantined)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    await userEvent.click(await screen.findByRole('button', { name: /dismiss/i }))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    await db.delete()
  })

  it('shows the warning again when a dismissed entry is released by an edit and quarantined again', async () => {
    const db = new RumboDb('warn-quarantine-requarantine')
    await db.outbox.put(quarantined)
    render(<SyncConflictWarning db={db} engine={{} as SyncEngine} />)
    await userEvent.click(await screen.findByRole('button', { name: /dismiss/i }))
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
    await userEvent.click(await screen.findByRole('button', { name: /discard change/i }))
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
    await userEvent.click(await screen.findByRole('button', { name: /discard change/i }))
    expect(screen.getByRole('button', { name: /cancel/i })).toHaveFocus()
    await userEvent.click(screen.getByRole('button', { name: /cancel/i }))
    expect(engine.discardChange).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByRole('button', { name: /discard change/i })).toHaveFocus())
    expect(screen.getByRole('button', { name: /discard change/i })).toBeInTheDocument()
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
    expect(css).not.toMatch(/position:\s*(fixed|absolute|sticky)/)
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

  it('keeps a header-like control clickable next to the panel', async () => {
    const db = new RumboDb('warn-header')
    await db.outbox.put({
      ...base,
      key: 'trips:t1',
      table: 'trips',
      id: 't1',
      data: { title: 'Mine' },
      conflict: { row: { id: 't1', version: 2, title: 'Theirs' } },
    })
    const onClick = vi.fn()
    render(
      <>
        <SyncConflictWarning db={db} engine={{} as SyncEngine} />
        <header>
          <button type="button" onClick={onClick}>
            Back
          </button>
        </header>
      </>,
    )
    await screen.findByRole('alert')
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(onClick).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: 'Back' })).toBeVisible()
    await db.delete()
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
