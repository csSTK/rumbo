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

describe('WishlistPinCard focus and Escape', () => {
  const renderCard = (onClose = vi.fn()) =>
    renderWithI18n(
      <WishlistPinCard item={item} dayNumber={null} canEdit onAddToDay={vi.fn()} onRemove={vi.fn()} onClose={onClose} />,
    )

  it('moves focus into the card when it opens', async () => {
    await renderCard()
    expect(screen.getByRole('region', { name: /Pasteis de Belem/ })).toHaveFocus()
  })

  it('closes on Escape and returns focus to the pin, found again by its id after a rebuild', async () => {
    const onClose = vi.fn()
    const pin = document.createElement('div')
    pin.setAttribute('data-marker-id', 'wish-w1')
    pin.tabIndex = 0
    document.body.appendChild(pin)
    pin.focus()
    await renderCard(onClose)
    pin.remove() // the map rebuilt its markers meanwhile
    const rebuilt = document.createElement('div')
    rebuilt.setAttribute('data-marker-id', 'wish-w1')
    rebuilt.tabIndex = 0
    document.body.appendChild(rebuilt)
    await userEvent.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(rebuilt).toHaveFocus()
    rebuilt.remove()
  })

  it('does not let Escape reach listeners behind the card', async () => {
    const behind = vi.fn()
    document.addEventListener('keydown', behind)
    await renderCard()
    await userEvent.keyboard('{Escape}')
    document.removeEventListener('keydown', behind)
    expect(behind).not.toHaveBeenCalled()
  })

  it('is not a modal: Tab leaves the card', async () => {
    await renderWithI18n(
      <>
        <WishlistPinCard item={item} dayNumber={null} canEdit onAddToDay={vi.fn()} onRemove={vi.fn()} onClose={vi.fn()} />
        <button type="button">Behind</button>
      </>,
    )
    const card = screen.getByRole('region', { name: /Pasteis de Belem/ })
    for (let i = 0; i < 4; i++) await userEvent.tab() // close, Remove, Add to day, then out
    expect(screen.getByRole('button', { name: 'Behind' })).toHaveFocus()
    expect(card).not.toContainElement(document.activeElement as HTMLElement)
  })

  it('focuses the pin without scrolling the map container', async () => {
    const pin = document.createElement('div')
    pin.setAttribute('data-marker-id', 'wish-w1')
    pin.tabIndex = 0
    document.body.appendChild(pin)
    const spy = vi.spyOn(pin, 'focus')
    await renderCard()
    await userEvent.keyboard('{Escape}')
    expect(spy).toHaveBeenCalledWith({ preventScroll: true })
    pin.remove()
  })

  it('when switching straight to another pin, Escape finds the new pin by id, not the card', async () => {
    const pinB = document.createElement('div')
    pinB.setAttribute('data-marker-id', 'wish-w2')
    pinB.tabIndex = 0
    document.body.appendChild(pinB)
    const itemB = { ...item, id: 'w2' }
    const onClose = vi.fn()
    const view = await renderWithI18n(
      <WishlistPinCard item={item} dayNumber={null} canEdit onAddToDay={vi.fn()} onRemove={vi.fn()} onClose={onClose} />,
    )
    view.rerender(<WishlistPinCard item={itemB} dayNumber={null} canEdit onAddToDay={vi.fn()} onRemove={vi.fn()} onClose={onClose} />)
    await userEvent.keyboard('{Escape}')
    expect(pinB).toHaveFocus()
    pinB.remove()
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
