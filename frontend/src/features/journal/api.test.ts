import { afterEach, describe, expect, it, vi } from 'vitest'
import { uploadPhoto, uploadTrack, USER_HEADER } from './api'

class FakeXhr {
  static last: FakeXhr
  headers: Record<string, string> = {}
  upload = { onprogress: null, onload: null }
  open() {}
  setRequestHeader(k: string, v: string) { this.headers[k] = v }
  send() { FakeXhr.last = this }
  abort() {}
}

afterEach(() => vi.unstubAllGlobals())

describe('upload requests', () => {
  it.each([
    ['photo', uploadPhoto],
    ['track', uploadTrack],
  ] as const)('name the user a %s was queued for', (_kind, upload) => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    void upload('t', 'd', new File(['x'], 'a'), undefined, 'u1').catch(() => undefined)
    expect(FakeXhr.last.headers[USER_HEADER]).toBe('u1')
  })

  it('send no user header without a user (older behaviour)', () => {
    vi.stubGlobal('XMLHttpRequest', FakeXhr)
    void uploadPhoto('t', 'd', new File(['x'], 'a')).catch(() => undefined)
    expect(FakeXhr.last.headers[USER_HEADER]).toBeUndefined()
  })
})
