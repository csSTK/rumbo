import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useOverviewMap } from './useOverviewMap'

vi.mock('../wishlist/hooks', () => ({ useWishlist: () => [] }))
vi.mock('./hooks', () => ({
  useTrip: () => ({ data: null }),
  useDays: () => [],
  useStays: () => [{ id: 'A', nights: 2, place: { name: 'Lisbon', longitude: -9.1, latitude: 38.7 }, days: [] }],
  useLegs: () => [],
  useOriginLegs: () => [],
}))
vi.mock('./local', () => ({ readLodgings: async () => [] }))
vi.mock('../map/useTransportLines', () => ({ useTransportLines: () => [] }))
vi.mock('../../shared/offline/useLive', () => ({ useLive: () => [] }))

describe('useOverviewMap stays', () => {
  it('keeps stay pins display-only on the overview map of the other desktop sections', () => {
    const { result } = renderHook(() => useOverviewMap('t'))
    const stay = result.current.markers.find((m) => m.stay)
    expect(stay).toBeDefined()
    expect(stay!.onSelect).toBeUndefined()
  })
})
