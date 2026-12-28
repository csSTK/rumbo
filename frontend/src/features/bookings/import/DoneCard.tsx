/** What was added from one email or file: the status line and the card that stays once the email has left the inbox. */
import { Link } from '@tanstack/react-router'
import { Check } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { TRANSPORT_TYPES } from '../transport'
import '../bookings.css'
import './import.css'

/** One booking added from the inbox; kept in the page so it survives the inbox refetch. */
export interface Added {
  index: number
  tripId: string
  tripTitle: string
  bookingId: string
  type: string
  /** Flight number or provider, to tell several links apart. */
  name: string
  originalMissing: boolean
  /** This booking carries the ticket total. */
  withTotal: boolean
}

export interface AddedFrom {
  isFile: boolean
  items: Added[]
}

/** "4 flights" when all are one kind of transport, else "4 bookings". */
function countText(t: TFunction<'bookingImport'>, items: Added[]): string {
  const [first] = items
  const type = TRANSPORT_TYPES.includes(first.type) && items.every((i) => i.type === first.type) ? first.type : 'booking'
  return t(`count.${type}`, { count: items.length })
}

/** The added bookings per trip, in the order they were added. */
export function byTrip(items: Added[]): Added[][] {
  return [...new Set(items.map((i) => i.tripId))].map((id) => items.filter((i) => i.tripId === id))
}

export function addedText(t: TFunction<'bookingImport'>, items: Added[]): string {
  return t('done.title', { things: countText(t, items), trip: items[0].tripTitle })
}

export function MissingOriginalNotice({ items }: { items: Added[] }) {
  const { t } = useTranslation('bookingImport')
  const missing = items.filter((i) => i.originalMissing)
  if (!missing.length) return null
  return (
    <p role="status" className="bookings__notice">
      <span>{t('originalMissing')}</span>
      {missing.map((item) => (
        <span key={item.bookingId}>
          {' '}
          <Link to="/trips/$tripId/bookings/$bookingId" params={{ tripId: item.tripId, bookingId: item.bookingId }} className="bookings__notice-link importcard__notice-link">
            {missing.length > 1 ? t('openBookingNamed', { name: item.name }) : t('openBooking')}
          </Link>
        </span>
      ))}
    </p>
  )
}

export function DoneCard({ added }: { added: AddedFrom }) {
  const { t } = useTranslation('bookingImport')
  const first = useRef<HTMLHeadingElement>(null)
  // the review card is gone, so take the focus it had
  useEffect(() => first.current?.focus(), [])
  return (
    <div className="bookings__facts importcard importcard--done">
      <span className="importcard__check" aria-hidden="true">
        <Check size={22} />
      </span>
      {byTrip(added.items).map((items, i) => {
        const hints = [
          added.isFile && items.length > 1 && !items.some((x) => x.originalMissing) && t('done.attached'),
          // each ticket's total is on one booking, so two of them mean two tickets
          items.length > 1 && items.some((x) => x.withTotal) && t(items.filter((x) => x.withTotal).length > 1 ? 'done.prices' : 'done.price'),
        ].filter(Boolean)
        return (
          <div key={items[0].tripId} className="importcard__done">
            <h2 ref={i === 0 ? first : undefined} tabIndex={-1} className="import__subject">
              {addedText(t, items)}
            </h2>
            {hints.length > 0 && <p className="bookings__meta">{hints.join(' ')}</p>}
            <MissingOriginalNotice items={items} />
            <Link to="/trips/$tripId/bookings" params={{ tripId: items[0].tripId }} className="bookings__button importcard__open">
              {t('done.open')}
            </Link>
          </div>
        )
      })}
    </div>
  )
}
