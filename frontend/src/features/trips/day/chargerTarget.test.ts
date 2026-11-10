import { describe, expect, it } from 'vitest'
import { chargerTarget } from './chargerTarget'

describe('chargerTarget', () => {
  it('puts a same-day charger right after the leg start', () => {
    expect(chargerTarget({ day_id: 'd1' }, { day_id: 'd1', position: 2 })).toEqual({ dayId: 'd1', position: 3 })
  })

  it('puts a cross-day charger first on the warning day', () => {
    expect(chargerTarget({ day_id: 'd2' }, { day_id: 'd1', position: 2 })).toEqual({ dayId: 'd2', position: 0 })
  })

  it('falls back to after the from-stop when the issue has no day', () => {
    expect(chargerTarget({ day_id: null }, { day_id: 'd1', position: 0 })).toEqual({ dayId: 'd1', position: 1 })
  })
})
