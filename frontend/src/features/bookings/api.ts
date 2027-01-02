import { apiErrorFromResponse, apiFetch } from '../../shared/api/apiFetch'
import { currentFormatters, i18n } from '../../shared/i18n'
import { appLanguage, decimalSeparator, parseAmountMinor } from '../../shared/i18n/amount'

export const BOOKING_TYPES = [
  'accommodation',
  'campsite',
  'flight',
  'train',
  'bus',
  'ferry',
  'car_rental',
  'activity',
  'other',
] as const
export type BookingType = (typeof BOOKING_TYPES)[number]

/** A booking as the UI sees it: the sync row without the tombstone. */
export interface Booking {
  id: string
  version: number
  trip_id: string
  stop_id: string | null
  type: string
  provider: string | null
  confirmation_code: string | null
  starts_at: string | null
  ends_at: string | null
  start_place_id: string | null
  end_place_id: string | null
  /** IANA zone the booking's times are local to; null/absent = unknown (the viewer's zone stands in). */
  timezone?: string | null
  price_minor: number | null
  currency: string | null
  details: Record<string, unknown>
  has_attachment: boolean
  /** Bumped only when the attachment changes; absent on rows pulled before it existed (the booking version stands in). */
  attachment_version?: number
  source: string
  /** Members the booking is for, sorted; empty = everyone. Absent on rows pulled before this existed (read as everyone). */
  traveller_ids?: string[]
}

/** The editable columns (what a create or an edit writes). */
export type BookingInput = Pick<
  Booking,
  | 'stop_id'
  | 'provider'
  | 'confirmation_code'
  | 'starts_at'
  | 'ends_at'
  | 'price_minor'
  | 'currency'
  | 'details'
> & {
  type: BookingType
  traveller_ids?: string[]
  /** IANA zone of the booking's times; omitted lets the server default it from the linked place. */
  timezone?: string
  /** Where a transport booking starts and ends (places on the server already). */
  start_place_id?: string | null
  end_place_id?: string | null
}

export interface DetailField {
  /** Also the key of the label in the `bookings` catalog (`field.<key>`). */
  key: string
  kind: 'text' | 'time' | 'number' | 'textarea'
  required?: boolean
  maxLength?: number
}

const text = (key: string, maxLength = 100): DetailField => ({ key, kind: 'text', maxLength })

const NOTE: DetailField = { key: 'note', kind: 'textarea', maxLength: 1000 }

/** The type-specific `details` fields, mirroring the backend's strict models. */
export const DETAIL_FIELDS: Record<BookingType, DetailField[]> = {
  accommodation: [
    { key: 'check_in_time', kind: 'time' },
    text('room'),
    text('address', 300),
  ],
  campsite: [text('pitch')],
  flight: [
    { key: 'flight_number', kind: 'text', required: true, maxLength: 20 },
    text('seat'),
    text('terminal'),
    text('gate'),
    NOTE,
  ],
  train: [text('train_number'), text('carriage'), text('seat'), text('platform'), NOTE],
  bus: [text('line'), text('seat'), text('platform'), NOTE],
  ferry: [text('vessel'), text('route_number'), text('cabin'), text('vehicle_plate', 20), NOTE],
  car_rental: [
    text('pickup_location', 300),
    text('return_location', 300),
    text('vehicle_class'),
  ],
  activity: [{ key: 'participants', kind: 'number' }, text('meeting_point', 300)],
  other: [{ key: 'note', kind: 'textarea', maxLength: 1000 }],
}

export const isBookingType = (value: string): value is BookingType => (BOOKING_TYPES as readonly string[]).includes(value)

/** Translated type name. Not reactive on its own: the calling component must use `useTranslation`. */
export function typeLabel(type: string): string {
  return isBookingType(type) ? i18n.t(`bookings:type.${type}`) : type
}

function fractionDigits(currency: string): number {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2
  } catch {
    return 2
  }
}

/** Price in the app language. Not reactive on its own: the calling component must use `useTranslation`/`useFormatters`. */
export function formatPrice(minor: number, currency: string): string {
  const digits = fractionDigits(currency)
  try {
    return currentFormatters().formatCurrency(minor / 10 ** digits, currency)
  } catch {
    return `${(minor / 10 ** digits).toFixed(digits)} ${currency}`
  }
}

/**
 * "12.50" -> 1250 minor units; null for anything that is not a non-negative amount, or has more decimals than the
 * currency. An ambiguous "1,500" / "1.250" is read by the UI language (see `parseAmount`).
 */
export function parsePrice(value: string, currency: string): number | null {
  return parseAmountMinor(value, appLanguage(), fractionDigits(currency))
}

/** The amount as edit-field text with the UI language's decimal separator, so `parsePrice` reads it back unchanged. */
export function priceInputValue(minor: number, currency: string): string {
  const digits = fractionDigits(currency)
  return (minor / 10 ** digits).toFixed(digits).replace('.', decimalSeparator())
}

// ---- attachment (online only) ---------------------------------------------------------------

export const attachmentPath = (tripId: string, bookingId: string) => `/trips/${tripId}/bookings/${bookingId}/attachment`

export function uploadAttachment(tripId: string, bookingId: string, file: File): Promise<Booking> {
  const body = new FormData()
  body.append('file', file)
  return apiFetch<Booking>(attachmentPath(tripId, bookingId), { method: 'POST', body })
}

export function fetchBooking(tripId: string, bookingId: string): Promise<Booking> {
  return apiFetch<Booking>(`/trips/${tripId}/bookings/${bookingId}`)
}

export function deleteAttachment(tripId: string, bookingId: string): Promise<void> {
  return apiFetch<void>(attachmentPath(tripId, bookingId), { method: 'DELETE' })
}

/** The attached file (a PDF or an image) as a blob. */
export async function fetchAttachment(tripId: string, bookingId: string, signal?: AbortSignal): Promise<Blob> {
  const response = await fetch(`/api${attachmentPath(tripId, bookingId)}`, { credentials: 'include', signal })
  if (!response.ok) throw await apiErrorFromResponse(response, '/bookings', i18n.t('bookings:ticketView.loadError'))
  return response.blob()
}
