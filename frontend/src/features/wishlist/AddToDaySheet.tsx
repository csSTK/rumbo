import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { db } from '../../shared/offline/db'
import { currentFormatters } from '../../shared/i18n'
import { Sheet } from '../../shared/ui/Sheet'
import type { Day, PlaceResult, Stay } from '../trips/api'
import { writeAddStop } from '../trips/local'
import { stopKindFromPlace } from '../trips/day/stopKindFromPlace'
import '../trips/create-trip-sheet.css'
import type { WishlistItem } from './api'
import './wishlist.css'

/** ISO date `index` days after `start` (plain dates, no time zone shifts). */
function dateAt(start: string, index: number): string {
  const d = new Date(`${start}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + index)
  return d.toISOString().slice(0, 10)
}

/**
 * Picks the day a saved place goes to and appends a stop for it at the end of that day through the
 * offline-first stop write. The wishlist item stays; it shows "On Day N" afterwards.
 */
export function AddToDaySheet({
  item,
  days,
  stays,
  startDate,
  onClose,
  onAdded,
}: {
  item: WishlistItem
  days: Day[]
  stays: Stay[]
  startDate: string | null
  onClose: () => void
  /** Called after the stop was added (instead of a plain cancel). */
  onAdded?: () => void
}) {
  const { t } = useTranslation('wishlist')
  const [failed, setFailed] = useState<'noPlace' | 'failed' | null>(null)
  const name = item.place?.name ?? t('unknownPlace')

  async function pick(day: Day) {
    if (!item.place) {
      setFailed('noPlace')
      return
    }
    setFailed(null)
    try {
      // item.category is the import's label (e.g. Takeout list); only a fallback, unknown labels map to 'other'.
      const cached = (await db.places.get(item.place_id))?.category
      const category = typeof cached === 'string' ? cached : item.category
      const place: PlaceResult = { ...item.place, address: null, category }
      await writeAddStop(db, day.id, place, stopKindFromPlace(place))
      if (onAdded) onAdded()
      else onClose()
    } catch {
      setFailed('failed')
    }
  }

  return (
    <Sheet label={t('addToDay.title', { name })} onClose={onClose}>
      <div className="sheet__form">
        <h2 className="sheet__title">{t('addToDay.title', { name })}</h2>
        {days.length === 0 && <p className="wishlist__meta">{t('addToDay.noDays')}</p>}
        <ul className="wishlist__days">
          {days.map((day, index) => {
            const date = startDate ? currentFormatters().formatDateRange(dateAt(startDate, index), null) : null
            const stay = stays.find((s) => s.id === day.stay_id)?.place.name ?? null
            const meta = [date, stay].filter(Boolean).join(' · ')
            const label = [t('addToDay.day', { n: index + 1 }), meta].filter(Boolean).join(' · ')
            return (
              <li key={day.id}>
                <button type="button" className="wishlist__day" aria-label={label} onClick={() => void pick(day)}>
                  <span className="wishlist__day-name">{t('addToDay.day', { n: index + 1 })}</span>
                  {meta && <span className="wishlist__meta">{meta}</span>}
                </button>
              </li>
            )
          })}
        </ul>
        {failed !== null && (
          <p role="alert" className="wishlist__notice">
            {t(failed === 'noPlace' ? 'addToDay.noPlace' : 'addToDay.failed')}
          </p>
        )}
        <div className="sheet__actions">
          <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
            {t('cancel')}
          </button>
        </div>
      </div>
    </Sheet>
  )
}
