import { beforeEach, describe, expect, it, vi } from 'vitest'

const importCommit = vi.hoisted(() => vi.fn())
const syncNow = vi.hoisted(() => vi.fn())
vi.mock('./api', async (importOriginal) => ({ ...(await importOriginal<typeof import('./api')>()), importCommit }))
vi.mock('../../shared/offline/instance', () => ({ syncEngine: { syncNow } }))

import { commitImport } from './hooks'

beforeEach(() => {
  importCommit.mockReset()
  syncNow.mockReset()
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
