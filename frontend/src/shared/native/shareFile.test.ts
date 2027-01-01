import { beforeEach, describe, expect, it, vi } from 'vitest'

const shell = vi.hoisted(() => ({ shareFile: vi.fn(async (_o: { filename: string; mimeType: string; data: string }) => undefined) }))
vi.mock('./rumboShell', async () => {
  const { trapPlugin: trap } = await import('../../test/pluginTrap')
  return { rumboShell: async () => ({ shell: trap(shell) }) }
})

import { MAX_SHARE_BYTES, shareFile } from './shareFile'

beforeEach(() => shell.shareFile.mockClear())

describe('shareFile', () => {
  it('hands the name, type and base64 bytes to the shell without resolving the plugin proxy', async () => {
    await shareFile({ name: 'ticket.pdf', mimeType: 'application/pdf', blob: new Blob([new Uint8Array([1, 2, 3])]) })
    expect(shell.shareFile).toHaveBeenCalledWith({ filename: 'ticket.pdf', mimeType: 'application/pdf', data: 'AQID' })
  })

  it('falls back to the blob type and then to octet-stream', async () => {
    await shareFile({ name: 'a.gpx', mimeType: '', blob: new Blob(['x'], { type: 'application/gpx+xml' }) })
    await shareFile({ name: 'b', mimeType: '', blob: new Blob(['x']) })
    expect(shell.shareFile.mock.calls.map(([o]) => o.mimeType)).toEqual(['application/gpx+xml', 'application/octet-stream'])
  })

  it('refuses a file over the size limit before it reaches the bridge', async () => {
    const big = { size: MAX_SHARE_BYTES + 1, type: '' } as unknown as Blob
    await expect(shareFile({ name: 'big.pdf', mimeType: 'application/pdf', blob: big })).rejects.toThrow()
    expect(shell.shareFile).not.toHaveBeenCalled()
  })
})
