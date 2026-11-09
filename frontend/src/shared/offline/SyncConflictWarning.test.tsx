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
