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
