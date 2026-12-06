import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeCache } from '../../test/fakeCaches'
import { renderWithI18n } from '../../test/renderWithI18n'
import { db } from '../../shared/offline/db'
import { OfflineMapControl, formatBytes } from './OfflineMapControl'

const route = { id: 'r', coordinates: [[-9.14, 38.72], [-9.0, 38.8]] as [number, number][], computed: true }
const points: [number, number][] = [[-9.14, 38.72], [-9.0, 38.8]]

beforeEach(async () => {
  await db.clearAll()
  vi.stubGlobal('caches', { open: async () => new FakeCache() })
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: 404 })))
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('OfflineMapControl (de)', () => {
  it('shows the estimate with German number formatting and the German action', async () => {
    await renderWithI18n(<OfflineMapControl tripId="t1" routes={[route]} points={points} ready />, { language: 'de' })
    expect(await screen.findByRole('button', { name: 'Offline verfügbar machen' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText(/Kacheln/)).toBeInTheDocument())
  })

  it('asks for a stop when the trip is empty', async () => {
    await renderWithI18n(<OfflineMapControl tripId="t1" routes={[]} points={[]} ready />, { language: 'de' })
    expect(await screen.findByText(/Füge einen Stopp hinzu/)).toBeInTheDocument()
  })

  it('labels the keep-tickets switch in German', async () => {
    await renderWithI18n(<OfflineMapControl tripId="t1" routes={[route]} points={points} ready />, { language: 'de' })
    expect(await screen.findByRole('switch', { name: 'Tickets offline behalten' })).toBeInTheDocument()
  })

  it('formats sizes with the active language', async () => {
    await renderWithI18n(<span />, { language: 'de' })
    expect(formatBytes(1_572_864)).toBe('1,5 MB')
    expect(formatBytes(2048)).toBe('2 KB')
  })
})

describe('formatBytes (en)', () => {
  it('keeps the English decimal point', () => {
    render(<span />)
    expect(formatBytes(1_572_864)).toBe('1.5 MB')
  })
})
