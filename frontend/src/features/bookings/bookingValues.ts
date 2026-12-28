/** The editable state of a booking and the one builder of what gets saved, shared by BookingForm and the import's LegRow. */
import { knownZone } from '../../shared/dates/calendar'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { guardedTransaction } from '../trips/local'
import { BOOKING_TYPES, DETAIL_FIELDS, parsePrice, priceInputValue, type Booking, type BookingInput, type BookingType } from './api'
import { LODGING_BOOKING_TYPES } from './lodging'
import type { PlaceValue } from './TransportPlaces'
import { isTransport } from './transport'
import { deviceZone, isoToZonedLocal, zonedLocalToIso } from './dates'
import type { AccommodationResult, PlaceResult } from '../trips/api'

/** A place known only by what the review needs: its name and IANA zone. */
export interface DraftPlace {
  id: string
  name: string
  timezone: string | null
}

export interface BookingValues {
  type: BookingType
  provider: string
  code: string
  /** Typed wall-clock times; null = untouched (shown from the stored instant in the zone it belongs to). */
  typedStarts: string | null
  typedEnds: string | null
  pickedZone: string
  currency: string
  price: string
  stopId: string
  details: Record<string, string>
  /** The booking's own place (accommodation and campsite): undefined = untouched, null = removed. */
  pickedPlace: AccommodationResult | null | undefined
  /** Transport From and To: undefined = untouched, null = removed. */
  pickedFrom: PlaceValue | null | undefined
  pickedTo: PlaceValue | null | undefined
}

export function initialBookingValues(initial?: Partial<Booking>, defaultCurrency?: string | null): BookingValues {
  const type = initial?.type && (BOOKING_TYPES as readonly string[]).includes(initial.type) ? (initial.type as BookingType) : 'accommodation'
  return {
    type,
    provider: initial?.provider ?? '',
    code: initial?.confirmation_code ?? '',
    typedStarts: null,
    typedEnds: null,
    pickedZone: knownZone(initial?.timezone) ?? deviceZone() ?? 'UTC',
    currency: initial?.currency ?? defaultCurrency ?? 'EUR',
    price: initial?.price_minor != null && initial.currency ? priceInputValue(initial.price_minor, initial.currency) : '',
    stopId: initial?.stop_id ?? '',
    details: Object.fromEntries(Object.entries(initial?.details ?? {}).map(([k, v]) => [k, String(v ?? '')])),
    pickedPlace: undefined,
    pickedFrom: undefined,
    pickedTo: undefined,
  }
}

export interface BookingContext {
  initial?: Partial<Booking>
  /** The places stored on the booking (start is also the accommodation's place). */
  storedStart: DraftPlace | null
  storedEnd: DraftPlace | null
  /** Zone of the linked stop's place. */
  stopZone: string | null
  /** Import review: the time had no zone, so its stored UTC clock is the printed wall clock, read in whatever zone applies. */
  printedTimes?: { start: boolean; end: boolean }
}

const stored = (p: DraftPlace | null): PlaceValue | null => (p ? { id: p.id, name: p.name, timezone: p.timezone, result: null } : null)

/** The places, zones and wall-clock times the values stand for. */
export function resolveBooking(values: BookingValues, { initial, storedStart, storedEnd, stopZone, printedTimes }: BookingContext) {
  const transport = isTransport({ type: values.type })
  const from = transport && values.pickedFrom !== undefined ? values.pickedFrom : stored(storedStart)
  const to = transport && values.pickedTo !== undefined ? values.pickedTo : stored(storedEnd)
  const startPlaceZone = transport
    ? knownZone(from?.timezone)
    : values.pickedPlace !== undefined
      ? knownZone(values.pickedPlace?.timezone)
      : knownZone(storedStart?.timezone)
  const endPlaceZone = knownZone(to?.timezone)
  // a linked place decides the zone (like the list, .ics and day view), otherwise the user picks
  const placeZone = startPlaceZone ?? stopZone ?? null
  const startZone = placeZone ?? values.pickedZone
  const endZone = endPlaceZone ?? startZone
  // untouched times show in the place zones; without a linked place in the stored (else device) zone
  const fallbackZone = knownZone(initial?.timezone) ?? deviceZone() ?? 'UTC'
  const startShownIn = printedTimes?.start ? 'UTC' : placeZone ? startZone : fallbackZone
  const endShownIn = printedTimes?.end ? 'UTC' : (endPlaceZone ?? (placeZone ? startZone : fallbackZone))
  const starts = values.typedStarts ?? isoToZonedLocal(initial?.starts_at ?? null, startShownIn)
  const ends = values.typedEnds ?? isoToZonedLocal(initial?.ends_at ?? null, endShownIn)
  // a printed time that no place gives a zone: what is saved reads it in a borrowed one
  const unzoned = { start: !!printedTimes?.start && !placeZone, end: !!printedTimes?.end && !endPlaceZone }
  return { from, to, placeZone, startZone, endZone, starts, ends, unzoned }
}

export interface BookingError {
  key: 'required' | 'wholeNumber' | 'endBeforeStart' | 'currency' | 'price'
  /** The details field the error is about. */
  field?: string
}

/** Translated error text. Not reactive on its own: the calling component must use `useTranslation`. */
export function bookingErrorText({ key, field }: BookingError): string {
  return i18n.t(`bookings:form.errors.${key}`, { field: field ? i18n.t(`bookings:field.${field}`) : '' })
}

/** What saving these values sends (without travellers), or why it cannot be saved. */
export function buildBookingInput(values: BookingValues, context: BookingContext): { input: BookingInput; error?: never } | { error: BookingError; input?: never } {
  const { type, details, initial } = { ...values, initial: context.initial }
  const { startZone, endZone, starts, ends } = resolveBooking(values, context)
  // an edited flight stored without a number (an assistant proposal) can be saved without inventing one
  const numberless = !!initial?.id && initial.type === 'flight' && !initial.details?.flight_number
  const cleaned: Record<string, unknown> = {}
  for (const f of DETAIL_FIELDS[type]) {
    const value = (details[f.key] ?? '').trim()
    if (!value) {
      if (f.required && !(numberless && f.key === 'flight_number')) return { error: { key: 'required', field: f.key } }
      continue
    }
    if (f.kind === 'number') {
      const n = Number(value)
      if (!Number.isInteger(n) || n < 1 || n > 1000) return { error: { key: 'wholeNumber', field: f.key } }
      cleaned[f.key] = n
    } else {
      cleaned[f.key] = value
    }
  }
  const startIso = starts ? zonedLocalToIso(starts, startZone) : null
  const endIso = ends ? zonedLocalToIso(ends, endZone) : null
  if (startIso && endIso && endIso < startIso) return { error: { key: 'endBeforeStart' } }

  let priceMinor: number | null = null
  let currency: string | null = null
  if (values.price.trim()) {
    currency = values.currency.trim().toUpperCase()
    if (!/^[A-Z]{3}$/.test(currency)) return { error: { key: 'currency' } }
    priceMinor = parsePrice(values.price, currency)
    if (priceMinor === null) return { error: { key: 'price' } }
  }
  const hasPlaceField = LODGING_BOOKING_TYPES.includes(type)
  const transport = isTransport({ type })
  const { pickedPlace, pickedFrom, pickedTo } = values
  return {
    input: {
      type,
      stop_id: values.stopId || null,
      provider: values.provider.trim() || null,
      confirmation_code: values.code.trim() || null,
      starts_at: startIso,
      ends_at: endIso,
      price_minor: priceMinor,
      currency,
      details: cleaned,
      timezone: startZone,
      // only a changed place is sent, and only for the types that have the field (transport keeps its places)
      ...(hasPlaceField && pickedPlace !== undefined ? { start_place_id: pickedPlace?.id ?? null } : {}),
      ...(transport && pickedFrom !== undefined ? { start_place_id: pickedFrom?.id ?? null } : {}),
      ...(transport && pickedTo !== undefined ? { end_place_id: pickedTo?.id ?? null } : {}),
    },
  }
}

/** A searched place exists on the server already; cache it so its zone, 'Use as lodging' and offline reading work. */
export function cachePickedPlace(tripId: string, result: PlaceResult) {
  void guardedTransaction(db, tripId, 'editor', (tx) => tx.cachePlace(result)).catch(() => undefined)
}
