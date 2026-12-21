import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const importCommit = vi.hoisted(() => vi.fn())
const syncNow = vi.hoisted(() => vi.fn())
vi.mock('./api', async (importOriginal) => ({ ...(await importOriginal<typeof import('./api')>()), importCommit }))
vi.mock('../../shared/offline/instance', () => ({ syncEngine: { syncNow } }))

import { commitImport } from './hooks'

beforeEach(() => {
  importCommit.mockReset()
  syncNow.mockReset()
})

describe('commitImport slow notice', () => {
  afterEach(() => vi.useRealTimers())

  it('calls onSlow when the commit has no answer in time, then still resolves with the late answer', async () => {
    vi.useFakeTimers()
    let answer: (v: unknown) => void = () => undefined
    importCommit.mockReturnValue(new Promise((r) => { answer = r }))
    syncNow.mockResolvedValue('ok')
    const onSlow = vi.fn()
    const done = commitImport('t1', [{ place_id: 'p1' }], { slowMs: 1000, onSlow })
    await vi.advanceTimersByTimeAsync(999)
    expect(onSlow).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2)
    expect(onSlow).toHaveBeenCalledTimes(1)
    answer([{ id: 'w1' }])
    expect(await done).toEqual([{ id: 'w1' }])
  })

  it('does not count a slow pull after the commit as slow', async () => {
    vi.useFakeTimers()
    importCommit.mockResolvedValue([{ id: 'w1' }])
    syncNow.mockReturnValue(new Promise(() => undefined))
    const onSlow = vi.fn()
    const done = commitImport('t1', [{ place_id: 'p1' }], { slowMs: 1000, onSlow })
    await vi.advanceTimersByTimeAsync(5000)
    expect(onSlow).not.toHaveBeenCalled()
    // A pull that never answers does not hold the saved import back for ever.
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await done).toEqual([{ id: 'w1' }])
  })
})

describe('commitImport', () => {
  it('pulls after a successful commit so the new items show locally', async () => {
    importCommit.mockResolvedValue([{ id: 'w1' }])
    syncNow.mockResolvedValue('ok')
    expect(await commitImport('t1', [{ place_id: 'p1' }])).toEqual([{ id: 'w1' }])
    expect(importCommit).toHaveBeenCalledWith('t1', [{ place_id: 'p1' }])
    expect(syncNow).toHaveBeenCalledTimes(1)
  })

  it('does not sync when the commit fails', async () => {
    importCommit.mockImplementation(() => Promise.reject(new Error('quota')))
    await expect(commitImport('t1', [{ place_id: 'p1' }])).rejects.toThrow('quota')
    expect(syncNow).not.toHaveBeenCalled()
  })

  it('still resolves when the pull fails (the items are saved on the server)', async () => {
    importCommit.mockResolvedValue([])
    syncNow.mockImplementation(() => Promise.reject(new Error('offline')))
    await expect(commitImport('t1', [{ place_id: 'p1' }])).resolves.toEqual([])
  })
})
