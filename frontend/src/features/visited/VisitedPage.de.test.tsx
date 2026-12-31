import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { visitedMetaKey } from './api'
import { renderVisitedPage as renderPage } from './renderVisitedPage'
import { PAYLOAD } from './visitedFixture'

const apiFetch = vi.hoisted(() => vi.fn())
vi.mock('../../shared/api/apiFetch', async (orig) => ({
  ...(await orig<typeof import('../../shared/api/apiFetch')>()),
  apiFetch,
}))
vi.mock('./VisitedMap', () => ({ default: () => <div data-testid="visited-map" /> }))

beforeEach(async () => {
  apiFetch.mockReset()
  await db.meta.clear()
})

describe('VisitedPage (de)', () => {
  it('translates the page, country names and number formats', async () => {
    apiFetch.mockResolvedValue(PAYLOAD)
    await renderPage('de')
    expect(await screen.findByLabelText('Überblick')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Wo ich war' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Zurück' })).toHaveAttribute('href', '/')
  })

  it('translates the stale note and its retry button', async () => {
    await db.setMeta(visitedMetaKey, { payload: PAYLOAD, fetchedAt: '2026-12-01T10:00:00.000Z' })
    apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await renderPage('de')
    expect(await screen.findByText(/Das könnte veraltet sein/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Erneut versuchen' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Überblick' })).toBeInTheDocument()
    const stats = screen.getByLabelText('Überblick')
    expect(within(stats).getByText('Länder')).toBeInTheDocument()
    expect(within(stats).getByText('Gefahren').nextSibling).toHaveTextContent('1.234 km')
    expect(within(stats).getByText('Erste Reise').nextSibling).toHaveTextContent('Iberia, 01.05.2025')
    expect(screen.getByRole('button', { name: 'Alle' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Spanien' })).toBeInTheDocument()
    expect(screen.getByText('2 Reisen')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: /Weltkarte/ })).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: '2026' }))
    expect(screen.queryByRole('heading', { name: 'Spanien' })).not.toBeInTheDocument()
  })
})
