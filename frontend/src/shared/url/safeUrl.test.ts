import { describe, expect, it } from 'vitest'
import { safeUrl } from './safeUrl'

describe('safeUrl', () => {
  it('keeps an https link as its normalized href', () => {
    expect(safeUrl('https://example.com/a b')).toBe('https://example.com/a%20b')
  })

  it('keeps an http link', () => {
    expect(safeUrl('http://example.com/')).toBe('http://example.com/')
  })

  it('rejects javascript: links', () => {
    expect(safeUrl('javascript:alert(1)')).toBeNull()
  })

  it('rejects data: links', () => {
    expect(safeUrl('data:text/html;base64,PHNjcmlwdD4=')).toBeNull()
  })

  it('rejects ftp: links', () => {
    expect(safeUrl('ftp://example.com/file')).toBeNull()
  })

  it('rejects malformed input without throwing', () => {
    expect(safeUrl('not a url')).toBeNull()
    expect(safeUrl('https://')).toBeNull()
  })

  it('returns null for empty, missing or null input', () => {
    expect(safeUrl('')).toBeNull()
    expect(safeUrl(null)).toBeNull()
    expect(safeUrl(undefined)).toBeNull()
  })
})
