import { afterEach, describe, expect, it } from 'vitest'
import { isSafeReturnPath, rememberReturnTo, takeReturnTo } from './returnTo'

afterEach(() => localStorage.clear())

describe('returnTo open-redirect protection', () => {
  it.each([
    '//evil.com',
    'https://evil.com',
    'http://evil.com/trips/a',
    '/\\evil.com',
    '\\\\evil.com',
    'javascript:alert(1)',
    '/trips/../../evil',
    '/trips/a?next=https://evil.com',
    '/trips/a#x',
    '/login',
    'trips/a',
    '',
    '/trips/a\n//evil.com',
  ])('rejects %j', (path) => {
    expect(isSafeReturnPath(path)).toBe(false)
    rememberReturnTo(path)
    expect(takeReturnTo()).toBeNull()
  })

  it.each(['/trips/abc', '/trips/abc/members', '/settings/ai', '/shared/abc_DEF-1'])('accepts %s once', (path) => {
    rememberReturnTo(path)
    expect(takeReturnTo()).toBe(path)
    expect(takeReturnTo()).toBeNull()
  })

  it('ignores a tampered stored value', () => {
    for (const path of ['//evil.com', 'https://evil.com', '/\\evil.com', 'javascript:1']) {
      localStorage.setItem('rumbo.returnTo', JSON.stringify({ path, at: Date.now() }))
      expect(takeReturnTo()).toBeNull()
    }
    localStorage.setItem('rumbo.returnTo', '//evil.com')
    expect(takeReturnTo()).toBeNull()
  })

  it('drops an expired entry', () => {
    localStorage.setItem('rumbo.returnTo', JSON.stringify({ path: '/trips/a', at: Date.now() - 31 * 60 * 1000 }))
    expect(takeReturnTo()).toBeNull()
  })
})
