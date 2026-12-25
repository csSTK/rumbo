import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import type { AccommodationResult } from '../trips/api'
import { dateOfPosition } from '../trips/day/transportDefaults'
import { useDays, useStays, useTrip } from '../trips/hooks'
import { guardedTransaction } from '../trips/local'
import { memberName } from '../trips/members/memberName'
import { useMeId, useTripMembersSource } from '../trips/members/storedMembers'
import {
  BOOKING_TYPES,
  DETAIL_FIELDS,
  parsePrice,
  priceInputValue,
  typeLabel,
  type Booking,
  type BookingInput,
  type BookingType,
  isBookingType,
} from './api'
import { BookingPlaceField } from './BookingPlaceField'
import { LODGING_BOOKING_TYPES } from './lodging'
import { TransportPlaces, type PlaceValue } from './TransportPlaces'
import { isTransport } from './transport'
import { knownZone } from '../../shared/dates/calendar'
import { allZones, deviceZone, isoToZonedLocal, zonedLocalToIso } from './dates'

interface Props {
  tripId: string
  initial?: Partial<Booking>
  defaultCurrency?: string | null
  onSubmit: (input: BookingInput) => void
  onCancel?: () => void
  /** Label of the submit button (default: "Save booking"). */
  submitLabel?: string
  /** Hide the linked-stop picker (e.g. while the target trip is still being chosen). */
  hideStop?: boolean
  /** Hide the traveller picker (import review: the importing user is the default traveller). */
  hideTravellers?: boolean
  /** Extra buttons next to the submit button. */
  actions?: ReactNode
  /** Disable the submit button (e.g. offline). */
  submitDisabled?: boolean
  /** Places the import resolved on the server (not on this device yet): shown and used for the zone until the user picks another. */
  draftPlaces?: { start: DraftPlace | null; end: DraftPlace | null }
}

/** A place known only by what the review needs: its name and IANA zone. */
export interface DraftPlace {
  id: string
  name: string
  timezone: string | null
}

/** Create or edit a booking; the details fields follow the chosen type. */
export function BookingForm({
  tripId,
  initial,
  defaultCurrency,
  onSubmit,
  onCancel,
  submitLabel,
  hideStop,
  hideTravellers,
  actions,
  submitDisabled,
  draftPlaces,
}: Props) {
  const { t } = useTranslation('bookings')
  const days = useDays(tripId)
  const [type, setType] = useState<BookingType>(initial?.type && isBookingType(initial.type) ? initial.type : 'accommodation')
  const [provider, setProvider] = useState(initial?.provider ?? '')
  const [code, setCode] = useState(initial?.confirmation_code ?? '')
  // typed wall-clock times; null = untouched (shown from the stored instant in the zone it belongs to)
  const [typedStarts, setStarts] = useState<string | null>(null)
  const [typedEnds, setEnds] = useState<string | null>(null)
  const zoneHintId = useId()
  const [pickedZone, setPickedZone] = useState(knownZone(initial?.timezone) ?? deviceZone() ?? 'UTC')
  const [currency, setCurrency] = useState(initial?.currency ?? defaultCurrency ?? 'EUR')
  const [price, setPrice] = useState(
    initial?.price_minor != null && initial.currency ? priceInputValue(initial.price_minor, initial.currency) : '',
  )
  const [stopId, setStopId] = useState(initial?.stop_id ?? '')
  const [details, setDetails] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(initial?.details ?? {}).map(([k, v]) => [k, String(v ?? '')])),
  )
  const { members, fromStore } = useTripMembersSource(tripId, !hideTravellers)
  const meId = useMeId()
  const [travellers, setTravellers] = useState<string[]>(initial?.traveller_ids ?? [])
  const [error, setError] = useState<string | null>(null)

  // the booking's own place (accommodation and campsite only): undefined = untouched, null = removed
  const [pickedPlace, setPickedPlace] = useState<AccommodationResult | null | undefined>(undefined)
  const hasPlaceField = LODGING_BOOKING_TYPES.includes(type)
  const trip = useTrip(tripId).data
  const stays = useStays(tripId)
  const localPlace = useLive(
    async () => (initial?.start_place_id ? ((await db.places.get(initial.start_place_id)) ?? null) : null),
    [initial?.start_place_id],
  )
  const asDraftPlace = (p: NonNullable<typeof localPlace>): DraftPlace => ({ id: p.id, name: String(p.name ?? ''), timezone: (p.timezone as string | null | undefined) ?? null })
  const storedPlace: DraftPlace | null = localPlace ? asDraftPlace(localPlace) : (draftPlaces?.start ?? null)
  const placeName = pickedPlace !== undefined ? (pickedPlace?.name ?? null) : (storedPlace?.name ?? null)
  // transport: From and To (undefined = untouched, null = removed)
  const hasTransportPlaces = isTransport({ type })
  const [pickedFrom, setPickedFrom] = useState<PlaceValue | null | undefined>(undefined)
  const [pickedTo, setPickedTo] = useState<PlaceValue | null | undefined>(undefined)
  const localEnd = useLive(
    async () => (initial?.end_place_id ? ((await db.places.get(initial.end_place_id)) ?? null) : null),
    [initial?.end_place_id],
  )
  const storedEnd: DraftPlace | null = localEnd ? asDraftPlace(localEnd) : (draftPlaces?.end ?? null)
  const stored = (p: DraftPlace | null): PlaceValue | null => (p ? { id: p.id, name: p.name, timezone: p.timezone, result: null } : null)
  const fromValue = hasTransportPlaces && pickedFrom !== undefined ? pickedFrom : stored(storedPlace)
  const toValue = hasTransportPlaces && pickedTo !== undefined ? pickedTo : stored(storedEnd)
  const startPlaceZone = hasTransportPlaces
    ? knownZone(fromValue?.timezone)
    : pickedPlace !== undefined
      ? knownZone(pickedPlace?.timezone)
      : knownZone(storedPlace?.timezone)
  const endPlaceZone = knownZone(toValue?.timezone)
  // a searched place exists on the server already; cache it so its zone and offline reading work
  const cachePicked = (v: PlaceValue | null) => {
    if (v?.result) void guardedTransaction(db, tripId, 'editor', (tx) => tx.cachePlace(v.result!)).catch(() => undefined)
  }
  const stopPlace = (days ?? []).flatMap((d) => d.stops).find((s) => s.id === stopId)?.place
  const stopZone = knownZone((days ?? []).flatMap((d) => d.stops).find((s) => s.id === stopId)?.place.timezone)
  // a linked place decides the zone (like the list, .ics and day view), otherwise the user picks
  const placeZone = startPlaceZone ?? stopZone ?? null
  const startZone = placeZone ?? pickedZone
  const endZone = endPlaceZone ?? startZone
  // untouched times show in the place zones; without a linked place in the stored (else device) zone
  const fallbackZone = knownZone(initial?.timezone) ?? deviceZone() ?? 'UTC'
  const starts = typedStarts ?? isoToZonedLocal(initial?.starts_at ?? null, placeZone ? startZone : fallbackZone)
  const ends = typedEnds ?? isoToZonedLocal(initial?.ends_at ?? null, endPlaceZone ?? (placeZone ? startZone : fallbackZone))
  // the stay of the day the booking starts on, else the first stay, else the destination
  const startDate = starts.slice(0, 10)
  const startStay = trip?.start_date && startDate ? stays?.find((st) => st.days.some((d) => dateOfPosition(trip.start_date, d.position) === startDate)) : undefined
  const stayPlace = startStay?.place ?? (stays ?? []).slice().sort((a, b) => a.position - b.position)[0]?.place
  const anchor = stopPlace ?? stayPlace ?? trip?.destination ?? null
  const zones = allZones()
  const zoneOptions = zones.includes(pickedZone) ? zones : [pickedZone, ...zones]

  const stops = (days ?? []).flatMap((d) => d.stops.map((s) => ({ id: s.id, label: t('dayLabel', { n: d.position + 1, date: s.place.name }) })))
  const fields = DETAIL_FIELDS[type]
  // details the chosen type has no field for: kept in state but never sent, so say so
  // an edited flight stored without a number (an assistant proposal) can be saved without inventing one
  const numberless = !!initial?.id && initial.type === 'flight' && !initial.details?.flight_number
  const unsaved = Object.keys(details).filter((k) => !fields.some((f) => f.key === k))

  /**
   * The ticked members. From the stored (maybe stale) list, travellers it doesn't know stay: the user could not see
   * or untick them. From the server's fresh list they are dropped (the member was removed).
   */
  function travellerIds(known: string[]): string[] {
    const ticked = known.filter((id) => travellers.includes(id))
    return fromStore ? [...ticked, ...travellers.filter((id) => !known.includes(id))] : ticked
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    const cleaned: Record<string, unknown> = {}
    for (const f of fields) {
      const value = (details[f.key] ?? '').trim()
      if (!value) {
        if (f.required && !(numberless && f.key === 'flight_number')) return setError(t('form.errors.required', { field: t(`field.${f.key}`) }))
        continue
      }
      if (f.kind === 'number') {
        const n = Number(value)
        if (!Number.isInteger(n) || n < 1 || n > 1000) return setError(t('form.errors.wholeNumber', { field: t(`field.${f.key}`) }))
        cleaned[f.key] = n
      } else {
        cleaned[f.key] = value
      }
    }
    const startIso = starts ? zonedLocalToIso(starts, startZone) : null
    const endIso = ends ? zonedLocalToIso(ends, endZone) : null
    if (startIso && endIso && endIso < startIso) return setError(t('form.errors.endBeforeStart'))

    let priceMinor: number | null = null
    let code3: string | null = null
    if (price.trim()) {
      code3 = currency.trim().toUpperCase()
      if (!/^[A-Z]{3}$/.test(code3)) return setError(t('form.errors.currency'))
      priceMinor = parsePrice(price, code3)
      if (priceMinor === null) return setError(t('form.errors.price'))
    }
    setError(null)
    onSubmit({
      type,
      stop_id: stopId || null,
      provider: provider.trim() || null,
      confirmation_code: code.trim() || null,
      starts_at: startIso,
      ends_at: endIso,
      price_minor: priceMinor,
      currency: code3,
      details: cleaned,
      timezone: startZone,
      // only a changed place is sent, and only for the types that have the field (transport keeps its places)
      ...(hasPlaceField && pickedPlace !== undefined ? { start_place_id: pickedPlace?.id ?? null } : {}),
      ...(hasTransportPlaces && pickedFrom !== undefined ? { start_place_id: pickedFrom?.id ?? null } : {}),
      ...(hasTransportPlaces && pickedTo !== undefined ? { end_place_id: pickedTo?.id ?? null } : {}),
      // only sent when the picker was shown, so an offline edit keeps what the server has
      ...(members && !hideTravellers ? { traveller_ids: travellerIds(members.map((m) => m.user_id)) } : {}),
    })
  }

  return (
    <form className="booking-form" onSubmit={submit} noValidate>
      <label className="booking-form__field">
        <span>{t('form.type')}</span>
        <select value={type} onChange={(e) => setType(e.target.value as BookingType)}>
          {BOOKING_TYPES.map((ty) => (
            <option key={ty} value={ty}>
              {typeLabel(ty)}
            </option>
          ))}
        </select>
      </label>
      <label className="booking-form__field">
        <span>{t('form.provider')}</span>
        <input value={provider} maxLength={200} onChange={(e) => setProvider(e.target.value)} />
      </label>
      <label className="booking-form__field">
        <span>{t('form.code')}</span>
        <input value={code} maxLength={100} onChange={(e) => setCode(e.target.value)} />
      </label>
      <div className="booking-form__row booking-form__row--stacked">
        <label className="booking-form__field">
          <span>{t('form.starts')}</span>
          <input type="datetime-local" value={starts} onChange={(e) => setStarts(e.target.value)} />
        </label>
        <label className="booking-form__field">
          <span>{t('form.ends')}</span>
          <input type="datetime-local" value={ends} onChange={(e) => setEnds(e.target.value)} />
        </label>
      </div>
      {placeZone ? (
        <p className="bookings__hint" id={zoneHintId}>
          {endZone !== startZone ? t('form.zoneFixedEnd', { start: startZone, end: endZone }) : t('form.zoneFixed', { zone: startZone })}
        </p>
      ) : (
        <>
          <label className="booking-form__field">
            <span>{t('form.timezone')}</span>
            <select value={pickedZone} aria-describedby={zoneHintId} onChange={(e) => setPickedZone(e.target.value)}>
              {zoneOptions.map((z) => (
                <option key={z} value={z}>
                  {z}
                </option>
              ))}
            </select>
          </label>
          <p className="bookings__hint" id={zoneHintId}>{t('form.timezoneHint')}</p>
        </>
      )}
      <div className="booking-form__row">
        <label className="booking-form__field">
          <span>{t('form.price')}</span>
          <input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
        </label>
        <label className="booking-form__field">
          <span>{t('form.currency')}</span>
          <input value={currency} maxLength={3} autoCapitalize="characters" onChange={(e) => setCurrency(e.target.value)} />
        </label>
      </div>
      {hasPlaceField && (
        <BookingPlaceField
          name={placeName}
          near={anchor ? [anchor.longitude, anchor.latitude] : null}
          bbox={trip?.travel_style === 'city_trip' ? (anchor?.bbox ?? null) : null}
          onPick={(p) => {
            setPickedPlace(p)
            // the place exists on the server already; cache it so the zone, 'Use as lodging' and offline reading work
            void guardedTransaction(db, tripId, 'editor', (tx) => tx.cachePlace(p)).catch(() => undefined)
          }}
          onClear={() => setPickedPlace(null)}
        />
      )}
      {hasTransportPlaces && (
        <TransportPlaces
          variant="form"
          from={fromValue}
          to={toValue}
          onFrom={(v) => {
            setPickedFrom(v)
            cachePicked(v)
          }}
          onTo={(v) => {
            setPickedTo(v)
            cachePicked(v)
          }}
        />
      )}
      {!hideStop && (
      <label className="booking-form__field">
        <span>{t('form.stop')}</span>
        <select value={stopId} onChange={(e) => setStopId(e.target.value)}>
          <option value="">{t('form.none')}</option>
          {stops.map((s) => (
            <option key={s.id} value={s.id}>
              {s.label}
            </option>
          ))}
        </select>
      </label>
      )}
      {!hideTravellers && members && members.length > 0 && (
        <fieldset className="booking-form__details booking-form__travellers">
          <legend>{t('form.travellers')}</legend>
          {members.map((m) => (
            <label key={m.user_id} className="booking-form__check">
              <input
                type="checkbox"
                checked={travellers.includes(m.user_id)}
                onChange={(e) => setTravellers(e.target.checked ? [...travellers, m.user_id] : travellers.filter((id) => id !== m.user_id))}
              />
              <span>{memberName(m, meId)}</span>
            </label>
          ))}
          <p className="bookings__hint">{t('form.travellersHint')}</p>
        </fieldset>
      )}
      <fieldset className="booking-form__details">
        <legend>{t('form.details', { type: typeLabel(type) })}</legend>
        {fields.map((f) => (
          <label key={f.key} className="booking-form__field">
            <span>{t(`field.${f.key}`)}</span>
            {f.kind === 'textarea' ? (
              <textarea
                rows={3}
                maxLength={f.maxLength}
                value={details[f.key] ?? ''}
                onChange={(e) => setDetails({ ...details, [f.key]: e.target.value })}
              />
            ) : (
              <input
                type={f.kind === 'text' ? 'text' : f.kind}
                inputMode={f.kind === 'number' ? 'numeric' : undefined}
                maxLength={f.maxLength}
                value={details[f.key] ?? ''}
                onChange={(e) => setDetails({ ...details, [f.key]: e.target.value })}
              />
            )}
          </label>
        ))}
        {unsaved.length > 0 && (
          <p className="bookings__hint">{t('form.unsaved', { fields: unsaved.join(', ') })}</p>
        )}
      </fieldset>
      {error && (
        <p role="alert" className="bookings__notice">
          {error}
        </p>
      )}
      <div className="booking-form__actions">
        {onCancel && (
          <button type="button" className="bookings__button bookings__button--quiet" onClick={onCancel}>
            {t('form.cancel')}
          </button>
        )}
        {actions}
        <button type="submit" className="bookings__button" disabled={submitDisabled}>
          {submitLabel ?? t('form.save')}
        </button>
      </div>
    </form>
  )
}
