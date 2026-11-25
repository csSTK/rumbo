import { useState, type FormEvent, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { useDays } from '../trips/hooks'
import { useTripMembersSource } from '../trips/members/storedMembers'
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

const pad = (n: number) => String(n).padStart(2, '0')

/** ISO instant -> the `datetime-local` value in the device's time zone. */
function toLocalInput(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** `datetime-local` value -> ISO instant with an offset (UTC), as the API requires. */
function toIso(local: string): string | null {
  if (!local) return null
  const d = new Date(local)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/**
 * The zone the form's times were typed in. A new booking linked to a stop or place lets the server default it
 * from that place; one without links takes the device zone. An existing zone is kept.
 */
function bookingZone(initial: Partial<Booking> | undefined, stopId: string): { timezone?: string } {
  if (initial?.timezone) return { timezone: initial.timezone }
  if (initial?.id || stopId || initial?.start_place_id || initial?.end_place_id) return {}
  const device = Intl.DateTimeFormat().resolvedOptions().timeZone
  return device ? { timezone: device } : {}
}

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
}: Props) {
  const { t } = useTranslation('bookings')
  const days = useDays(tripId)
  const [type, setType] = useState<BookingType>(initial?.type && isBookingType(initial.type) ? initial.type : 'accommodation')
  const [provider, setProvider] = useState(initial?.provider ?? '')
  const [code, setCode] = useState(initial?.confirmation_code ?? '')
  const [starts, setStarts] = useState(toLocalInput(initial?.starts_at ?? null))
  const [ends, setEnds] = useState(toLocalInput(initial?.ends_at ?? null))
  const [currency, setCurrency] = useState(initial?.currency ?? defaultCurrency ?? 'EUR')
  const [price, setPrice] = useState(
    initial?.price_minor != null && initial.currency ? priceInputValue(initial.price_minor, initial.currency) : '',
  )
  const [stopId, setStopId] = useState(initial?.stop_id ?? '')
  const [details, setDetails] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(initial?.details ?? {}).map(([k, v]) => [k, String(v ?? '')])),
  )
  const { members, fromStore } = useTripMembersSource(tripId, !hideTravellers)
  const [travellers, setTravellers] = useState<string[]>(initial?.traveller_ids ?? [])
  const [error, setError] = useState<string | null>(null)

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
    const cleaned: Record<string, unknown> = {}
    for (const f of fields) {
      const value = (details[f.key] ?? '').trim()
      if (!value) {
        if (f.required) return setError(t('form.errors.required', { field: t(`field.${f.key}`) }))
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
    const startIso = toIso(starts)
    const endIso = toIso(ends)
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
      ...bookingZone(initial, stopId),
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
      <div className="booking-form__row">
        <label className="booking-form__field">
          <span>{t('form.starts')}</span>
          <input type="datetime-local" value={starts} onChange={(e) => setStarts(e.target.value)} />
        </label>
        <label className="booking-form__field">
          <span>{t('form.ends')}</span>
          <input type="datetime-local" value={ends} onChange={(e) => setEnds(e.target.value)} />
        </label>
      </div>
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
              <span>{m.display_name || m.email}</span>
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
