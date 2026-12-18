import { afterEach, describe, expect, it } from 'vitest'
import { forgetShownCode, readShownCode, rememberShownCode } from './confirmToken'

afterEach(() => window.history.replaceState(null, '', '/'))

describe('forgetShownCode', () => {
  it('removes only the shown code and keeps other history state and the URL', () => {
    window.history.replaceState({ __TSR_index: 2, key: 'k' }, '', '/login/confirm')
    rememberShownCode({ code: '123456', device_hint: null, requested_at: '2026-12-06T10:00:00Z' })
    expect(readShownCode()?.code).toBe('123456')
    forgetShownCode()
    expect(readShownCode()).toBeNull()
    expect(window.history.state).toEqual({ __TSR_index: 2, key: 'k' })
    expect(window.location.pathname).toBe('/login/confirm')
  })

  it('does nothing when no code is stored', () => {
    forgetShownCode()
    expect(window.history.state).toBeNull()
  })
})
