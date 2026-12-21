import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseAddHeaders, parseReferrerPolicyMap, referrerPolicyFor, securityHeaders } from './securityHeaders'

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

  it('sends the default Referrer-Policy of the nginx map', () => {
    const root = resolve(import.meta.dirname, '..')
    const headers = securityHeaders(root)
    expect(headers['Referrer-Policy']).toBe('strict-origin-when-cross-origin')
  })
})

describe('referrer policy map errors', () => {
  it('throws a clear error when the map or its default is missing', () => {
    expect(() => parseReferrerPolicyMap('server {}')).toThrow(/no `map \$request_uri \$referrer_policy` block/)
    expect(() => parseReferrerPolicyMap('map $request_uri $referrer_policy {\n ~*^/a no-referrer;\n}')).toThrow(/no default entry/)
  })
})

describe('referrer policy map', () => {
  const conf = readFileSync(resolve(import.meta.dirname, '../nginx/default.conf'), 'utf8')
  const map = parseReferrerPolicyMap(conf)

  it('gives /shared/ and /join/ no-referrer like production, case-insensitively and after extra slashes', () => {
    for (const uri of ['/shared/abc', '/Shared/abc', '//shared/abc?x=1', '/join/abc', '/JOIN/abc']) {
      expect(referrerPolicyFor(map, uri)).toBe('no-referrer')
    }
  })

  it('gives every other path the default', () => {
    for (const uri of ['/', '/trips/1', '/api/shared/abc', '/assets/shared/x.js']) {
      expect(referrerPolicyFor(map, uri)).toBe('strict-origin-when-cross-origin')
    }
  })
})
