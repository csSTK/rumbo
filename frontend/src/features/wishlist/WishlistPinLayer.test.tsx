import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import type { WishlistItem } from './api'
import { WishlistPinLayer } from './WishlistPinLayer'

const item: WishlistItem = {
  id: 'w1', trip_id: 't', place_id: 'p', note: null, category: null, added_by_user_id: null, position: 0, version: 1,
  place: { id: 'p', name: 'Pasteis de Belem', longitude: -9.2, latitude: 38.69, country_code: 'PT', timezone: null },
}

describe('WishlistPinLayer', () => {
  it('disables Add to day with a hint when the trip has no days', async () => {
    await renderWithI18n(
      <WishlistPinLayer itemId="w1" items={[item]} days={[]} stays={[]} startDate={null} canEdit onClose={vi.fn()} />,
    )
    const button = screen.getByRole('button', { name: 'Add to day' })
    expect(button).toBeDisabled()
    expect(button).toHaveAccessibleDescription(/no days yet/)
  })

  it('keeps the pin card when Add to day is cancelled', async () => {
    const onClose = vi.fn()
    const days = [{ id: 'd1', trip_id: 't', position: 0, stops: [] }] as never
    await renderWithI18n(
      <WishlistPinLayer itemId="w1" items={[item]} days={days} stays={[]} startDate={null} canEdit onClose={onClose} />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Add to day' }))
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument()
  })

  describe('after the card and its pin are gone', () => {
    const days = [{ id: 'd1', trip_id: 't', position: 0, stops: [] }] as never

    it('calls onItemGone synchronously once Remove is confirmed', async () => {
      const onItemGone = vi.fn()
      await renderWithI18n(
        <WishlistPinLayer itemId="w1" items={[item]} days={days} stays={[]} startDate={null} canEdit onClose={vi.fn()} onItemGone={onItemGone} />,
      )
      await userEvent.click(screen.getByRole('button', { name: 'Remove' }))
      expect(onItemGone).not.toHaveBeenCalled()
      await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: /Remove/ }))
      expect(onItemGone).toHaveBeenCalledTimes(1)
    })

    it('calls onItemGone after a successful Add to day, not before', async () => {
      const onItemGone = vi.fn()
      await renderWithI18n(
        <WishlistPinLayer itemId="w1" items={[item]} days={days} stays={[]} startDate={null} canEdit onClose={vi.fn()} onItemGone={onItemGone} />,
      )
      await userEvent.click(screen.getByRole('button', { name: 'Add to day' }))
      expect(onItemGone).not.toHaveBeenCalled()
      await userEvent.click(screen.getByRole('button', { name: /^Day 1/ }))
      await waitFor(() => expect(onItemGone).toHaveBeenCalledTimes(1))
    })
  })
})
