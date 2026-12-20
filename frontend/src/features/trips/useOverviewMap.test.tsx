import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useOverviewMap } from './useOverviewMap'

vi.mock('../wishlist/hooks', () => ({
  useWishlist: () => [
    {
      id: 'w1', trip_id: 't', place_id: 'p', note: null, category: null, added_by_user_id: null, position: 0, version: 1,
      place: { id: 'p', name: 'Pasteis de Belem', longitude: -9.2, latitude: 38.69, country_code: 'PT', timezone: null },
    },
  ],
}))
vi.mock('./hooks', () => ({
  useTrip: () => ({ data: null }),
  useDays: () => [],
  useStays: () => [],
  useLegs: () => [],
  useOriginLegs: () => [],
}))
vi.mock('./local', () => ({ readLodgings: async () => [] }))
vi.mock('../map/useTransportLines', () => ({ useTransportLines: () => [] }))
vi.mock('../../shared/offline/useLive', () => ({ useLive: () => [] }))

describe('useOverviewMap', () => {
  it('shows wishlist pins as display-only (no select handler, so they are not buttons)', () => {
    const { result } = renderHook(() => useOverviewMap('t'))
    const pin = result.current.markers.find((m) => m.id === 'wish-w1')
    expect(pin).toBeDefined()
    expect(pin?.onSelect).toBeUndefined()
  })
})
