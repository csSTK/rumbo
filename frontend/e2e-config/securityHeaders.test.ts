import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseAddHeaders, securityHeaders } from './securityHeaders'

describe('parseAddHeaders', () => {
  it('reads add_header lines and ignores comments and other directives', () => {
    const text = [
      '# comment add_header X-No "no" always;',
      'add_header X-One "one" always;',
      'add_header X-Two "a; b c" always;',
      'include other.conf;',
    ].join('\n')
    expect(parseAddHeaders(text)).toEqual({ 'X-One': 'one', 'X-Two': 'a; b c' })
  })
})

describe('securityHeaders', () => {
  it('reads the headers the web image sends', () => {
    const headers = securityHeaders(resolve(import.meta.dirname, '..'))
    expect(headers['X-Frame-Options']).toBe('DENY')
    expect(headers['Content-Security-Policy']).toContain("frame-ancestors 'none'")
  })
})
