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
    expect(takeReturnTo()).toEqual({ path, search: {} })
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

  it('keeps allowlisted search params of a trip link', () => {
    rememberReturnTo('/trips/abc', { overview: true, view: 'map' })
    expect(takeReturnTo()).toEqual({ path: '/trips/abc', search: { overview: 'true', view: 'map' } })
  })

  it('drops unknown or invalid search params and params on other routes', () => {
    rememberReturnTo('/trips/abc', { overview: 'yes', view: 'evil', next: 'https://evil.com', x: '1' })
    expect(takeReturnTo()).toEqual({ path: '/trips/abc', search: {} })
    rememberReturnTo('/settings/ai', { overview: true })
    expect(takeReturnTo()).toEqual({ path: '/settings/ai', search: {} })
  })

  it('re-validates the stored search on the way out', () => {
    localStorage.setItem(
      'rumbo.returnTo',
      JSON.stringify({ path: '/trips/abc', search: { overview: 'true', next: '//evil.com' }, at: Date.now() }),
    )
    expect(takeReturnTo()).toEqual({ path: '/trips/abc', search: { overview: 'true' } })
  })

  it('never lets a search value or path turn into a redirect target', () => {
    rememberReturnTo('//evil.com', { overview: true })
    expect(takeReturnTo()).toBeNull()
    rememberReturnTo('/trips/abc', { view: '//evil.com' })
    expect(takeReturnTo()).toEqual({ path: '/trips/abc', search: {} })
  })
})

describe('returnTo join links', () => {
  it('accepts /join/<token> once', () => {
    rememberReturnTo('/join/abc_DEF-1')
    expect(takeReturnTo()).toEqual({ path: '/join/abc_DEF-1', search: {} })
    expect(takeReturnTo()).toBeNull()
  })

  it.each(['/join/../x', '//host', '/join/abc?x=1', '/join/abc/../../evil'])('rejects %s', (path) => {
    expect(isSafeReturnPath(path)).toBe(false)
    rememberReturnTo(path)
    expect(takeReturnTo()).toBeNull()
  })
})
