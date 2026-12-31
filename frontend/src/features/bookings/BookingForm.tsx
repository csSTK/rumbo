import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import { dateOfPosition } from '../trips/day/transportDefaults'
import { useDays, useStays, useTrip } from '../trips/hooks'
import { memberName } from '../trips/members/memberName'
import { useMeId, useTripMembersSource } from '../trips/members/storedMembers'
import { BOOKING_TYPES, DETAIL_FIELDS, typeLabel, type Booking, type BookingInput, type BookingType } from './api'
import { BookingPlaceField } from './BookingPlaceField'
import {
  bookingErrorText,
  buildBookingInput,
  cachePickedPlace,
  initialBookingValues,
  resolveBooking,
  type BookingContext,
  type BookingValues,
  type DraftPlace,
} from './bookingValues'
import { LODGING_BOOKING_TYPES } from './lodging'
import { TransportPlaces, type PlaceValue } from './TransportPlaces'
import { isTransport } from './transport'
import { knownZone } from '../../shared/dates/calendar'
import { allZones } from './dates'
import { searchArea } from '../trips/day/searchArea'

export type { DraftPlace } from './bookingValues'

interface Props {
  tripId: string
  initial?: Partial<Booking>
  defaultCurrency?: string | null
  onSubmit?: (input: BookingInput) => void
  /** The caller holds the form state and builds the payload itself (import review): submitting only calls `onDone`. */
  state?: { values: BookingValues; error: string | null; onChange: (patch: Partial<BookingValues>) => void; onDone: () => void }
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
  /** Import review: see `BookingContext.printedTimes`. */
  printedTimes?: BookingContext['printedTimes']
}

/** Create or edit a booking; the details fields follow the chosen type. */
export function BookingForm({
  tripId,
  initial,
  defaultCurrency,
  onSubmit,
  state,
  onCancel,
  submitLabel,
  hideStop,
  hideTravellers,
  actions,
  submitDisabled,
  draftPlaces,
  printedTimes,
}: Props) {
  const { t } = useTranslation('bookings')
  const days = useDays(tripId)
  const [own, setOwn] = useState(() => initialBookingValues(initial, defaultCurrency))
  const values = state?.values ?? own
  const set = state?.onChange ?? ((patch: Partial<BookingValues>) => setOwn((v) => ({ ...v, ...patch })))
  const { type, provider, code, pickedZone, currency, price, stopId, details, pickedPlace } = values
  const zoneHintId = useId()
  const { members, fromStore } = useTripMembersSource(tripId, !hideTravellers)
  const meId = useMeId()
  const [travellers, setTravellers] = useState<string[]>(initial?.traveller_ids ?? [])
  const [ownError, setError] = useState<string | null>(null)
  const error = state ? state.error : ownError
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
  const hasTransportPlaces = isTransport({ type })
  const localEnd = useLive(
    async () => (initial?.end_place_id ? ((await db.places.get(initial.end_place_id)) ?? null) : null),
    [initial?.end_place_id],
  )
  const storedEnd: DraftPlace | null = localEnd ? asDraftPlace(localEnd) : (draftPlaces?.end ?? null)
  const stopPlace = (days ?? []).flatMap((d) => d.stops).find((s) => s.id === stopId)?.place
  const stopZone = knownZone((days ?? []).flatMap((d) => d.stops).find((s) => s.id === stopId)?.place.timezone)
  const context = { initial, storedStart: storedPlace, storedEnd, stopZone, printedTimes }
  const { from: fromValue, to: toValue, placeZone, startZone, endZone, starts, ends } = resolveBooking(values, context)
  const cachePicked = (v: PlaceValue | null) => {
    if (v?.result) cachePickedPlace(tripId, v.result)
  }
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
    if (state) return state.onDone()
    const built = buildBookingInput(values, context)
    if (built.error) return setError(bookingErrorText(built.error))
    setError(null)
    onSubmit?.({
      ...built.input,
      // only sent when the picker was shown, so an offline edit keeps what the server has
      ...(members && !hideTravellers ? { traveller_ids: travellerIds(members.map((m) => m.user_id)) } : {}),
    })
  }

  return (
    <form className="booking-form" onSubmit={submit} noValidate>
      <label className="booking-form__field">
        <span>{t('form.type')}</span>
        <select value={type} onChange={(e) => set({ type: e.target.value as BookingType })}>
          {BOOKING_TYPES.map((ty) => (
            <option key={ty} value={ty}>
              {typeLabel(ty)}
            </option>
          ))}
        </select>
      </label>
      <label className="booking-form__field">
        <span>{t('form.provider')}</span>
        <input value={provider} maxLength={200} onChange={(e) => set({ provider: e.target.value })} />
      </label>
      <label className="booking-form__field">
        <span>{t('form.code')}</span>
        <input value={code} maxLength={100} onChange={(e) => set({ code: e.target.value })} />
      </label>
      <div className="booking-form__row booking-form__row--stacked">
        <label className="booking-form__field">
          <span>{t('form.starts')}</span>
          <input type="datetime-local" value={starts} onChange={(e) => set({ typedStarts: e.target.value })} />
        </label>
        <label className="booking-form__field">
          <span>{t('form.ends')}</span>
          <input type="datetime-local" value={ends} onChange={(e) => set({ typedEnds: e.target.value })} />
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
            <select value={pickedZone} aria-describedby={zoneHintId} onChange={(e) => set({ pickedZone: e.target.value })}>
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
          <input inputMode="decimal" value={price} onChange={(e) => set({ price: e.target.value })} />
        </label>
        <label className="booking-form__field">
          <span>{t('form.currency')}</span>
          <input value={currency} maxLength={3} autoCapitalize="characters" onChange={(e) => set({ currency: e.target.value })} />
        </label>
      </div>
      {hasPlaceField && (
        <BookingPlaceField
          name={placeName}
          near={anchor ? [anchor.longitude, anchor.latitude] : null}
          bbox={trip?.travel_style === 'city_trip' ? searchArea(anchor ?? undefined, trip.destination ?? null) : null}
          onPick={(p) => {
            set({ pickedPlace: p })
            cachePickedPlace(tripId, p)
          }}
          onClear={() => set({ pickedPlace: null })}
        />
      )}
      {hasTransportPlaces && (
        <TransportPlaces
          variant="form"
          from={fromValue}
          to={toValue}
          onFrom={(v) => {
            set({ pickedFrom: v })
            cachePicked(v)
          }}
          onTo={(v) => {
            set({ pickedTo: v })
            cachePicked(v)
          }}
        />
      )}
      {!hideStop && (
      <label className="booking-form__field">
        <span>{t('form.stop')}</span>
        <select value={stopId} onChange={(e) => set({ stopId: e.target.value })}>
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
                onChange={(e) => set({ details: { ...details, [f.key]: e.target.value } })}
              />
            ) : (
              <input
                type={f.kind === 'text' ? 'text' : f.kind}
                inputMode={f.kind === 'number' ? 'numeric' : undefined}
                maxLength={f.maxLength}
                value={details[f.key] ?? ''}
                onChange={(e) => set({ details: { ...details, [f.key]: e.target.value } })}
              />
            )}
          </label>
        ))}
        {unsaved.length > 0 && (
          <p className="bookings__hint">{t('form.unsaved', { fields: unsaved.join(', ') })}</p>
        )}
      </fieldset>
      {error && (
        <p role="alert" tabIndex={-1} className="bookings__notice">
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
        <button type="submit" className={`bookings__button${state ? ' bookings__button--quiet' : ''}`} disabled={submitDisabled}>
          {submitLabel ?? t('form.save')}
        </button>
      </div>
    </form>
  )
}
