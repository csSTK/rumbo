import { describe, expect, it } from 'vitest'
import { skipsPreviewBuild } from './skipBuild'

describe('skipsPreviewBuild', () => {
  it('skips the build when E2E_SKIP_BUILD is 1 or true', () => {
    expect(skipsPreviewBuild({ E2E_SKIP_BUILD: '1' })).toBe(true)
    expect(skipsPreviewBuild({ E2E_SKIP_BUILD: 'true' })).toBe(true)
  })

  it('builds when E2E_SKIP_BUILD is 0', () => {
    expect(skipsPreviewBuild({ E2E_SKIP_BUILD: '0' })).toBe(false)
  })

  it('builds when E2E_SKIP_BUILD is empty or unset', () => {
    expect(skipsPreviewBuild({ E2E_SKIP_BUILD: '' })).toBe(false)
    expect(skipsPreviewBuild({})).toBe(false)
  })

  it('builds for any other value, including false', () => {
    expect(skipsPreviewBuild({ E2E_SKIP_BUILD: 'false' })).toBe(false)
    expect(skipsPreviewBuild({ E2E_SKIP_BUILD: 'no' })).toBe(false)
  })
})
