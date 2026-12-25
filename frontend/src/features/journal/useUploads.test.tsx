import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { photosKey, UploadError } from './api'
import { resetUploadStore } from './uploadStore'
import { useUploads } from './useUploads'

const api = vi.hoisted(() => ({ uploadPhoto: vi.fn(), uploadTrack: vi.fn() }))
vi.mock('./api', async (orig) => ({ ...(await orig<typeof import('./api')>()), ...api }))

const file = new File(['x'], 'a.jpg', { type: 'image/jpeg' })

function setup() {
  const client = new QueryClient()
  const spy = vi.spyOn(client, 'invalidateQueries')
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  return { client, spy, wrapper }
}

describe('useUploads retry', () => {
  it('offers retry for a network error but not for a refused file, and names the file', async () => {
    api.uploadPhoto.mockRejectedValueOnce(new UploadError(0)).mockRejectedValueOnce(new UploadError(415))
    const { wrapper } = setup()
    const view = renderHook(() => useUploads('t1', 'd1'), { wrapper })
    act(() => view.result.current.addPhotos([file, new File(['x'], 'b.txt')]))
    await waitFor(() => expect(view.result.current.items.every((i) => i.error)).toBe(true))
    const [net, refused] = view.result.current.items
    expect(net.error).toContain('a.jpg')
    expect(net.canRetry).toBe(true)
    expect(refused.canRetry).toBe(false)
  })
})

describe('useUploads store', () => {
  beforeEach(() => {
    resetUploadStore()
    vi.clearAllMocks()
  })

  it('shows a running upload again after the hook remounts', async () => {
    let finish!: () => void
    api.uploadPhoto.mockImplementation((_t, _d, _f, onProgress) => {
      onProgress(0.4)
      return new Promise<void>((r) => (finish = r))
    })
    const { wrapper } = setup()
    const first = renderHook(() => useUploads('t1', 'd1'), { wrapper })
    act(() => first.result.current.addPhotos([file]))
    await waitFor(() => expect(first.result.current.items[0]?.progress).toBe(0.4))
    first.unmount()
    const second = renderHook(() => useUploads('t1', 'd1'), { wrapper })
    expect(second.result.current.items).toHaveLength(1)
    expect(second.result.current.items[0]?.progress).toBe(0.4)
    const other = renderHook(() => useUploads('t1', 'd2'), { wrapper })
    expect(other.result.current.items).toHaveLength(0)
    await act(async () => finish())
  })

  it('keeps a failed upload with its error across remounts', async () => {
    api.uploadPhoto.mockRejectedValue(new UploadError(415))
    const { wrapper } = setup()
    const first = renderHook(() => useUploads('t1', 'd1'), { wrapper })
    act(() => first.result.current.addPhotos([file]))
    await waitFor(() => expect(first.result.current.items[0]?.error).not.toBeNull())
    first.unmount()
    const second = renderHook(() => useUploads('t1', 'd1'), { wrapper })
    expect(second.result.current.items[0]?.error).toBeTruthy()
    act(() => second.result.current.dismiss(second.result.current.items[0]!.key))
    expect(second.result.current.items).toHaveLength(0)
  })

  it('explains a full storage quota instead of a size problem', async () => {
    api.uploadPhoto.mockRejectedValue(new UploadError(413, null, 'storage_quota_exceeded'))
    const { wrapper } = setup()
    const view = renderHook(() => useUploads('t1', 'd1'), { wrapper })
    act(() => view.result.current.addPhotos([file]))
    await waitFor(() => expect(view.result.current.items[0]?.error).toMatch(/storage is full/i))
  })

  it('still reports a plain 413 as too large', async () => {
    api.uploadPhoto.mockRejectedValue(new UploadError(413))
    const { wrapper } = setup()
    const view = renderHook(() => useUploads('t1', 'd1'), { wrapper })
    act(() => view.result.current.addPhotos([file]))
    await waitFor(() => expect(view.result.current.items[0]?.error).toMatch(/too large/i))
  })

  it('invalidates the photos query on completion even when unmounted', async () => {
    let finish!: () => void
    api.uploadPhoto.mockImplementation(() => new Promise<void>((r) => (finish = r)))
    const { spy, wrapper } = setup()
    const view = renderHook(() => useUploads('t1', 'd1'), { wrapper })
    act(() => view.result.current.addPhotos([file]))
    await waitFor(() => expect(api.uploadPhoto).toHaveBeenCalled())
    view.unmount()
    await act(async () => finish())
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: photosKey('t1', 'd1') }))
    const again = renderHook(() => useUploads('t1', 'd1'), { wrapper })
    expect(again.result.current.items).toHaveLength(0)
  })
})
