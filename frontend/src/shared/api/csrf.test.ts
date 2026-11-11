import { afterEach, describe, expect, it, vi } from 'vitest'
import { readCsrfToken } from './csrf'

// jsdom runs on http and drops __Host- cookies (they require Secure), so the cookie string is stubbed.
const cookieIs = (value: string) => vi.spyOn(document, 'cookie', 'get').mockReturnValue(value)
const clear = () => {
  vi.restoreAllMocks()
  document.cookie = 'rumbo_csrf=; max-age=0'
}

describe('readCsrfToken', () => {
  afterEach(clear)

  it('reads the plain cookie used in dev', () => {
    document.cookie = 'rumbo_csrf=plain%201'
    expect(readCsrfToken()).toBe('plain 1')
  })

  it('reads the __Host- prefixed cookie used with secure cookies', () => {
    cookieIs('__Host-rumbo_csrf=host-tok')
    expect(readCsrfToken()).toBe('host-tok')
  })

  it('prefers the __Host- cookie when both are present', () => {
    cookieIs('rumbo_csrf=planted; __Host-rumbo_csrf=real')
    expect(readCsrfToken()).toBe('real')
  })

  it('returns null when neither is present', () => {
    expect(readCsrfToken()).toBeNull()
  })
})
