import { useQuery } from '@tanstack/react-query'
import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { anyErrorText } from '../../shared/api/errorText'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { AsyncListState } from '../../shared/ui/AsyncListState'
import { accommodationSearchQuery, type AccommodationResult, type Bbox } from '../trips/api'

const KINDS = ['hotel', 'hostel', 'guest_house', 'camp_site', 'caravan_site', 'motel', 'apartment', 'chalet', 'address']

interface Props {
  /** Name of the chosen place (picked now or stored), if any. */
  name: string | null
  /** Search centre [lon, lat]: the linked stop, else the trip destination. */
  near: [number, number] | null
  /** City trips only: the destination's area. */
  bbox: Bbox | null
  /** No trip chosen yet (import review): the hint asks for the trip first. */
  needsTrip: boolean
  onPick: (place: AccommodationResult) => void
  onClear: () => void
}

/** The place of an accommodation or campsite booking: the lodging picker's name search (online), the chosen place stays readable offline. */
export function BookingPlaceField({ name, near, bbox, needsTrip, onPick, onClear }: Props) {
  const { t } = useTranslation('bookings')
  const online = useOnlineStatus()
  const id = useId()
  const [text, setText] = useState('')
  const [q, setQ] = useState('')
  const [changing, setChanging] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => setQ(text.trim()), 250)
    return () => clearTimeout(timer)
  }, [text])

  const searching = name === null || changing
  const enabled = searching && online && near !== null && q.length >= 2
  const results = useQuery({ ...accommodationSearchQuery(q, near ?? [0, 0], bbox), enabled })
  const failure = (error: unknown) => {
    if (!(error instanceof ApiError)) return anyErrorText(error)
    if (error.status === 503) return t('form.place.notSetUp')
    if (error.status === 429) return t('form.place.rate')
    return t('form.place.failed')
  }
  const kindLabel = (kind: string) => t(`form.place.kind.${KINDS.includes(kind) ? kind : 'other'}`)

  return (
    <div className="booking-form__place">
      <span className="booking-form__place-label" id={`${id}-label`}>
        {t('form.place.label')}
      </span>
      {name !== null && !changing && (
        <div className="booking-form__place-chosen">
          <span className="booking-form__place-name">{name}</span>
          <button type="button" className="bookings__button bookings__button--quiet" disabled={!online} onClick={() => setChanging(true)}>
            {t('form.place.change')}
          </button>
          <button type="button" className="bookings__button bookings__button--quiet" onClick={onClear}>
            {t('form.place.remove')}
          </button>
        </div>
      )}
      {searching && (
        <>
          <input
            type="search"
            className="booking-form__place-input"
            aria-labelledby={`${id}-label`}
            placeholder={t('form.place.placeholder')}
            value={text}
            autoComplete="off"
            disabled={!online || near === null}
            onChange={(e) => setText(e.target.value)}
          />
          {!online && <p className="bookings__hint">{t('form.place.needsConnection')}</p>}
          {online && near === null && <p className="bookings__hint">{t(needsTrip ? 'form.place.needsTrip' : 'form.place.needsAnchor')}</p>}
          {enabled && (
            <AsyncListState loading={results.isLoading} error={results.isError ? failure(results.error) : null} onRetry={() => void results.refetch()} />
          )}
          {enabled && results.data?.length === 0 && <p className="bookings__hint">{t('form.place.none')}</p>}
          {enabled && (
            <div className="booking-form__place-results">
              {results.data?.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  className="booking-form__place-result"
                  onClick={() => {
                    setChanging(false)
                    setText('')
                    setQ('')
                    onPick(p)
                  }}
                >
                  <span className="booking-form__place-name">{p.name}</span>
                  <span className="bookings__hint">{[kindLabel(p.kind), p.address].filter(Boolean).join(' · ')}</span>
                </button>
              ))}
            </div>
          )}
        </>
      )}
      {name === null && <p className="bookings__hint">{t('form.place.hint')}</p>}
    </div>
  )
}
