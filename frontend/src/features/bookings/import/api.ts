import { queryOptions } from '@tanstack/react-query'
import { apiFetch } from '../../../shared/api/apiFetch'
import { i18n } from '../../../shared/i18n'
import type { Booking, BookingInput } from '../api'

export type InboxStatus = 'pending' | 'parsed' | 'needs_review' | 'failed' | 'ignored'

/** A booking the model read from a mail, plus its review state. */
export interface Draft {
  index: number
  type: string
  provider: string | null
  confirmation_code: string | null
  starts_at: string | null
  ends_at: string | null
  start_location: string | null
  end_location: string | null
  start_place_id: string | null
  end_place_id: string | null
  price_minor: number | null
  currency: string | null
  details: Record<string, unknown>
  trip_id: string | null
  notes: string[]
  confirmed_booking_id: string | null
  dismissed: boolean
}

export interface InboxEmail {
  id: string
  received_at: string
  subject: string
  sender: string
  status: InboxStatus
  error: string | null
  drafts: Draft[]
  raw_available: boolean
}

export interface InboxAddress {
  address: string
}

export const inboxEmailsQuery = queryOptions({
  queryKey: ['inbox', 'emails'],
  queryFn: () => apiFetch<InboxEmail[]>('/inbox/emails'),
})

export const inboxAddressQuery = queryOptions({
  queryKey: ['inbox', 'address'],
  queryFn: () => apiFetch<InboxAddress>('/inbox/address'),
  retry: false,
})

/** Replaces the inbox token; the old forwarding address stops working. */
export function rotateInboxAddress(): Promise<InboxAddress> {
  return apiFetch<InboxAddress>('/inbox/address/rotate', { method: 'POST' })
}

/** What the user confirms: the (edited) booking and the trip it goes into. */
export type ConfirmBooking = BookingInput & { start_place_id: string | null; end_place_id: string | null }

export function confirmDraft(emailId: string, index: number, tripId: string, booking: ConfirmBooking): Promise<Booking> {
  return apiFetch<Booking>(`/inbox/emails/${emailId}/drafts/${index}/confirm`, {
    method: 'POST',
    body: JSON.stringify({ trip_id: tripId, booking }),
  })
}

export function dismissDraft(emailId: string, index: number): Promise<InboxEmail> {
  return apiFetch<InboxEmail>(`/inbox/emails/${emailId}/drafts/${index}/dismiss`, { method: 'POST' })
}

export function ignoreEmail(emailId: string): Promise<InboxEmail> {
  return apiFetch<InboxEmail>(`/inbox/emails/${emailId}/ignore`, { method: 'POST' })
}

export function retryEmail(emailId: string): Promise<InboxEmail> {
  return apiFetch<InboxEmail>(`/inbox/emails/${emailId}/retry`, { method: 'POST' })
}

/** The fixed extraction error codes the server sends (wording lives in the `bookingImport` catalog). */
export const ERROR_CODES = [
  'mail_unreadable',
  'mail_too_large',
  'no_readable_content',
  'ai_key_required',
  'ai_key_invalid',
  'extraction_refused',
  'extraction_invalid_output',
  'ai_provider_error',
  'extraction_failed',
  'ai_daily_limit',
] as const

export const NEEDS_AI_SETTINGS = new Set(['ai_key_required', 'ai_key_invalid'])

/** Human wording per error code (never raw server text). Not reactive: the calling component must use `useTranslation`. */
export function errorMessage(code: string | null): string {
  return code && (ERROR_CODES as readonly string[]).includes(code)
    ? i18n.t(`bookingImport:error.${code}`)
    : i18n.t('bookingImport:error.default')
}
