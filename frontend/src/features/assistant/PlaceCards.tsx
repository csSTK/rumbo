import { BedDouble, MapPin, Utensils } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { anyErrorText } from '../../shared/api/errorText'
import { db } from '../../shared/offline/db'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import type { PlaceResult } from '../trips/api'
import { POI_CHIP_LABEL } from '../pois/api'
import { haversine, dayStartPoint } from '../trips/day/optimiseOrder'
import { formatDistance } from '../trips/day/stats'
import { useDays, useLodgings, useStays } from '../trips/hooks'
import { writeAddItemOutcome } from '../wishlist/local'
import { useWishlist } from '../wishlist/hooks'
import { wishlistSaveStatus, type SaveStatus } from '../wishlist/saveStatus'
import type { ChatPlace } from './api'
import { flyTo, setPlaceMarkers } from './mapChannel'

export interface PlaceCardsProps {
  tripId: string
  places: ChatPlace[]
  /** Editors and owners: Add, Add all and Save are offered; viewers only read and tap. */
  canEdit: boolean
  /** The day open in the day view; without it a day picker is shown. */
  openDayId?: string
  /** Asks the server for an 'Add to day' proposal; rejects with an ApiError. */
  onAdd: (placeIds: string[], dayId: string) => Promise<void>
}

const FOOD = /restaurant|cafe|coffee|bar|pub|food|bakery|bistro/i
const SLEEP = /hotel|hostel|lodg|camp|guest|apartment|motel|accommodation/i

function CategoryIcon({ category }: { category: string | null }) {
  const props = { size: 20, strokeWidth: 2, 'aria-hidden': true }
  if (category && FOOD.test(category)) return <Utensils {...props} />
  if (category && SLEEP.test(category)) return <BedDouble {...props} />
  return <MapPin {...props} />
}

/** The label of a known POI category in the active language; unknown raw values are hidden rather than shown untranslated. */
const categoryLabel = (category: string | null): string | null =>
  category && Object.hasOwn(POI_CHIP_LABEL, category) ? POI_CHIP_LABEL[category as keyof typeof POI_CHIP_LABEL] : null

/** The place as the local store needs it for a wishlist item (the server knows the rest; the next pull fills it in). */
function toPlaceResult(p: ChatPlace): PlaceResult {
  return {
    id: p.place_id,
    name: p.name,
    longitude: p.lon,
    latitude: p.lat,
    address: null,
    country_code: '',
    timezone: null,
    category: p.category,
  }
}

/** Compact cards for the places a reply names: tap to see one on the map, add to a day (as a proposal) or save to the wishlist. */
export function PlaceCards({ tripId, places, canEdit, openDayId, onAdd }: PlaceCardsProps) {
  const { t } = useTranslation('assistant')
  const days = useDays(tripId)
  const stays = useStays(tripId)
  const lodgings = useLodgings(tripId)
  const wishlist = useWishlist(tripId)
  const [picked, setPicked] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saveNotice, setSaveNotice] = useState<SaveStatus | null>(null)
  const [savedNow, setSavedNow] = useState<Set<string>>(new Set())
  const [saving, setSaving] = useState<Set<string>>(new Set())
  const online = useOnlineStatus()

  const dayId = openDayId ?? picked ?? days?.[0]?.id
  const dayIndex = days?.findIndex((d) => d.id === dayId) ?? -1
  const day = dayIndex >= 0 ? days![dayIndex] : undefined
  const anchor = useMemo(() => {
    if (!day || !days) return null
    const start = dayStartPoint(day, days, lodgings ?? [], stays ?? [], null)
    if (start) return start
    const own = day.stay_id ? stays?.find((s) => s.id === day.stay_id)?.place : undefined
    return own ?? day.stops[0]?.place ?? null
  }, [day, days, lodgings, stays])
  const onWishlist = useMemo(() => new Set((wishlist ?? []).map((i) => i.place_id)), [wishlist])

  if (places.length === 0) return null

  const add = async (ids: string[]) => {
    if (!dayId) return
    setBusy(true)
    setError(null)
    setSaveNotice(null)
    try {
      await onAdd(ids, dayId)
    } catch (err) {
      setError(anyErrorText(err))
    } finally {
      setBusy(false)
    }
  }
  const save = async (p: ChatPlace) => {
    if (saving.has(p.place_id)) return
    setSaving((s) => new Set(s).add(p.place_id))
    setError(null)
    setSaveNotice(null)
    try {
      const status = await wishlistSaveStatus(
        async () => ((await writeAddItemOutcome(db, tripId, toPlaceResult(p))).already ? 'already' : 'saved'),
        p.name,
        t,
      )
      if (!status.error) setSavedNow((s) => new Set(s).add(p.place_id))
      if (status.outcome !== 'saved') setSaveNotice(status)
    } finally {
      setSaving((s) => {
        const next = new Set(s)
        next.delete(p.place_id)
        return next
      })
    }
  }
  const show = (p: ChatPlace) => {
    setPlaceMarkers(places.map((x) => ({ id: x.place_id, name: x.name, lat: x.lat, lon: x.lon })))
    flyTo({ lat: p.lat, lon: p.lon })
  }
  const dayNumber = dayIndex + 1
  const canAdd = canEdit && dayId !== undefined && dayIndex >= 0
  const addDisabled = busy || !online

  return (
    <div className="places">
      {canEdit && !openDayId && days && days.length > 0 && (
        <select
          className="places__day"
          aria-label={t('places.day')}
          value={dayId ?? ''}
          onChange={(e) => setPicked(e.target.value)}
        >
          {days.map((d, i) => (
            <option key={d.id} value={d.id}>
              {t('places.dayOption', { n: i + 1 })}
            </option>
          ))}
        </select>
      )}
      <ul className="places__list">
        {places.map((p) => {
          const saved = onWishlist.has(p.place_id) || savedNow.has(p.place_id)
          return (
            <li key={p.place_id} className="places__card">
              <button
                type="button"
                className="places__main"
                aria-label={t('places.show', { name: p.name })}
                onClick={() => show(p)}
              >
                <span className="places__icon">
                  <CategoryIcon category={p.category} />
                </span>
                <span className="places__text">
                  <span className="places__name">{p.name}</span>
                  <span className="places__meta">
                    {categoryLabel(p.category) && <span>{categoryLabel(p.category)}</span>}
                    {anchor && <span>{formatDistance(haversine(anchor, { id: p.place_id, longitude: p.lon, latitude: p.lat }))}</span>}
                  </span>
                  {p.opening_hours && <span className="places__hours">{p.opening_hours}</span>}
                </span>
              </button>
              {canEdit && (
                <div className="places__actions">
                  {canAdd && (
                    <button
                      type="button"
                      className="chat__button chat__button--primary"
                      disabled={addDisabled}
                      aria-busy={busy}
                      aria-label={t('places.addNamed', { name: p.name, n: dayNumber })}
                      onClick={() => void add([p.place_id])}
                    >
                      {t('places.add', { n: dayNumber })}
                    </button>
                  )}
                  {saved ? (
                    <span className="places__saved">{t('places.onWishlist')}</span>
                  ) : (
                    <button
                      type="button"
                      className="chat__button"
                      disabled={saving.has(p.place_id)}
                      aria-busy={saving.has(p.place_id)}
                      aria-label={t('wishlist:saveNamed', { name: p.name })}
                      onClick={() => void save(p)}
                    >
                      {t('wishlist:saveToWishlist')}
                    </button>
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {canAdd && places.length >= 2 && (
        <button
          type="button"
          className="chat__button chat__button--primary places__all"
          disabled={addDisabled}
          aria-busy={busy}
          onClick={() => void add(places.map((p) => p.place_id))}
        >
          {t('places.addAll', { count: places.length, n: dayNumber })}
        </button>
      )}
      {canAdd && !online && <p className="places__hint">{t('places.offline')}</p>}
      {saveNotice && (
        <p role={saveNotice.error ? 'alert' : 'status'} className={saveNotice.error ? 'chat__error' : 'places__hint'}>
          {saveNotice.text}
        </p>
      )}
      {error && (
        <p role="alert" className="chat__error">
          {error}
        </p>
      )}
    </div>
  )
}
