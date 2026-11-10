import { apiFetch, ApiError } from '../../shared/api/apiFetch'
import { reportUnauthorized } from '../../shared/api/unauthorized'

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

export const TYPE_LABEL: Record<BookingType, string> = {
  accommodation: 'Accommodation',
  campsite: 'Campsite',
  flight: 'Flight',
  train: 'Train',
  bus: 'Bus',
  ferry: 'Ferry',
  car_rental: 'Car rental',
  activity: 'Activity',
  other: 'Other',
}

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
  price_minor: number | null
  currency: string | null
  details: Record<string, unknown>
  has_attachment: boolean
  source: string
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
> & { type: BookingType }

export interface DetailField {
  key: string
  label: string
  kind: 'text' | 'time' | 'number' | 'textarea'
  required?: boolean
  maxLength?: number
}

const text = (key: string, label: string, maxLength = 100): DetailField => ({ key, label, kind: 'text', maxLength })

/** The type-specific `details` fields, mirroring the backend's strict models. */
export const DETAIL_FIELDS: Record<BookingType, DetailField[]> = {
  accommodation: [
    { key: 'check_in_time', label: 'Check-in time', kind: 'time' },
    text('room', 'Room'),
    text('address', 'Address', 300),
  ],
  campsite: [text('pitch', 'Pitch')],
  flight: [
    { key: 'flight_number', label: 'Flight number', kind: 'text', required: true, maxLength: 20 },
    text('seat', 'Seat'),
    text('terminal', 'Terminal'),
    text('gate', 'Gate'),
  ],
  train: [text('train_number', 'Train number'), text('carriage', 'Carriage'), text('seat', 'Seat'), text('platform', 'Platform')],
  bus: [text('line', 'Line'), text('seat', 'Seat'), text('platform', 'Platform')],
  ferry: [text('vessel', 'Vessel'), text('cabin', 'Cabin'), text('vehicle_plate', 'Vehicle plate', 20)],
  car_rental: [
    text('pickup_location', 'Pickup location', 300),
    text('return_location', 'Return location', 300),
    text('vehicle_class', 'Vehicle class'),
  ],
  activity: [{ key: 'participants', label: 'Participants', kind: 'number' }, text('meeting_point', 'Meeting point', 300)],
  other: [{ key: 'note', label: 'Note', kind: 'textarea', maxLength: 1000 }],
}

export const isBookingType = (value: string): value is BookingType => (BOOKING_TYPES as readonly string[]).includes(value)

export function typeLabel(type: string): string {
  return isBookingType(type) ? TYPE_LABEL[type] : type
}

function fractionDigits(currency: string): number {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2
  } catch {
    return 2
  }
}

export function formatPrice(minor: number, currency: string): string {
  const digits = fractionDigits(currency)
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(minor / 10 ** digits)
  } catch {
    return `${(minor / 10 ** digits).toFixed(digits)} ${currency}`
  }
}

/** "12.50" -> 1250 minor units; null for anything that is not a non-negative amount. */
export function parsePrice(value: string, currency: string): number | null {
  const normalized = value.trim().replace(',', '.')
  if (!/^\d+(\.\d+)?$/.test(normalized)) return null
  return Math.round(Number(normalized) * 10 ** fractionDigits(currency))
}

export function priceInputValue(minor: number, currency: string): string {
  return (minor / 10 ** fractionDigits(currency)).toFixed(fractionDigits(currency))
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
export async function fetchAttachment(tripId: string, bookingId: string): Promise<Blob> {
  const response = await fetch(`/api${attachmentPath(tripId, bookingId)}`, { credentials: 'include' })
  if (!response.ok) {
    if (response.status === 401) reportUnauthorized('/bookings')
    const body: { code?: string; message?: string } | null = await response.json().catch(() => null)
    throw new ApiError(response.status, {
      code: body?.code ?? 'unknown_error',
      message: body?.message ?? 'Could not load the ticket',
    })
  }
  return response.blob()
}
