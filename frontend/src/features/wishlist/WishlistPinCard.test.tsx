import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import type { WishlistItem } from './api'
import { WishlistPinCard } from './WishlistPinCard'

const item: WishlistItem = {
  id: 'w1', trip_id: 't', place_id: 'p', note: 'Try the pasteis', category: null, added_by_user_id: null, position: 0, version: 1,
  place: { id: 'p', name: 'Pasteis de Belem', longitude: -9.2, latitude: 38.69, country_code: 'PT', timezone: null },
}

describe('WishlistPinCard', () => {
  it('shows name and note with Add to day and Remove for editors', async () => {
    const onAdd = vi.fn()
    const onRemove = vi.fn()
    await renderWithI18n(<WishlistPinCard item={item} dayNumber={null} canEdit onAddToDay={onAdd} onRemove={onRemove} onClose={vi.fn()} />)
    expect(screen.getByText('Pasteis de Belem')).toBeInTheDocument()
    expect(screen.getByText('Try the pasteis')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Add to day' }))
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(onAdd).toHaveBeenCalled()
    expect(onRemove).toHaveBeenCalled()
  })

  it('shows the On Day badge when the place is a stop', async () => {
    await renderWithI18n(<WishlistPinCard item={item} dayNumber={3} canEdit onAddToDay={vi.fn()} onRemove={vi.fn()} onClose={vi.fn()} />)
    expect(screen.getByText('On Day 3')).toBeInTheDocument()
  })

  it('offers viewers no actions', async () => {
    await renderWithI18n(<WishlistPinCard item={item} dayNumber={null} canEdit={false} onAddToDay={vi.fn()} onRemove={vi.fn()} onClose={vi.fn()} />)
    expect(screen.getByText('Pasteis de Belem')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add to day' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument()
  })
})

describe('WishlistPinCard in German', () => {
  it('shows the German labels', async () => {
    await renderWithI18n(
      <WishlistPinCard item={item} dayNumber={2} canEdit onAddToDay={vi.fn()} onRemove={vi.fn()} onClose={vi.fn()} />,
      { language: 'de' },
    )
    expect(screen.getByText('An Tag 2')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Zu Tag hinzufügen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Entfernen' })).toBeInTheDocument()
  })
})
