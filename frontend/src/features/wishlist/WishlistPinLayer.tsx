import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { db } from '../../shared/offline/db'
import type { Day, Stay } from '../trips/api'
import { ConfirmDialog } from '../trips/ConfirmDialog'
import { AddToDaySheet } from './AddToDaySheet'
import type { WishlistItem } from './api'
import { writeDeleteItem } from './local'
import { wishlistDayNumbers } from './wishlistMarkers'
import { WishlistPinCard } from './WishlistPinCard'

/** The card of the tapped wishlist pin on the trip map, with its Add to day sheet and the remove confirmation. */
export function WishlistPinLayer({
  itemId,
  items,
  days,
  stays,
  startDate,
  canEdit,
  onClose,
  onItemGone,
}: {
  itemId: string | null
  items: WishlistItem[]
  days: Day[]
  stays: Stay[]
  startDate: string | null
  canEdit: boolean
  onClose: () => void
  /** The card and its pin are gone (removed or added to a day): the owner puts focus somewhere stable. */
  onItemGone?: () => void
}) {
  const { t } = useTranslation('wishlist')
  const [planning, setPlanning] = useState(false)
  const [removing, setRemoving] = useState(false)
  const item = items.find((i) => i.id === itemId)
  if (!item) return null
  const name = item.place?.name ?? t('unknownPlace')
  return (
    <>
      <WishlistPinCard
        item={item}
        dayNumber={wishlistDayNumbers([item], days).get(item.id) ?? null}
        canEdit={canEdit}
        noDays={days.length === 0}
        onAddToDay={() => setPlanning(true)}
        onRemove={() => setRemoving(true)}
        onClose={onClose}
      />
      {planning && (
        <AddToDaySheet
          item={item}
          days={days}
          stays={stays}
          startDate={startDate}
          onClose={() => setPlanning(false)}
          onAdded={() => {
            setPlanning(false)
            onClose()
            onItemGone?.()
          }}
        />
      )}
      {removing && (
        <ConfirmDialog
          title={t('removeTitle')}
          message={t('removeMessage', { name })}
          confirmLabel={t('removeConfirm')}
          onCancel={() => setRemoving(false)}
          onConfirm={() => {
            void writeDeleteItem(db, item.id)
            setRemoving(false)
            onClose()
            onItemGone?.()
          }}
        />
      )}
    </>
  )
}
