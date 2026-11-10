import { queryOptions } from '@tanstack/react-query'
import { apiFetch } from '../../../shared/api/apiFetch'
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

/** Human wording per fixed extraction error code (never raw server text). */
export const ERROR_MESSAGE: Record<string, string> = {
  mail_unreadable: 'We could not read this email.',
  mail_too_large: 'This email is too large to read.',
  no_readable_content: 'This email has no readable text (only an attachment such as a PDF).',
  ai_key_required: 'Add your AI key to read booking emails.',
  ai_key_invalid: 'Your AI key was rejected. Check it in the AI settings.',
  extraction_refused: 'The AI declined to read this email.',
  extraction_invalid_output: 'The AI answer could not be understood.',
  ai_provider_error: 'The AI provider had a problem. Try again in a moment.',
  extraction_failed: 'Something went wrong while reading this email.',
  ai_daily_limit: 'The daily AI limit is reached. Try again tomorrow.',
}

export const NEEDS_AI_SETTINGS = new Set(['ai_key_required', 'ai_key_invalid'])

export function errorMessage(code: string | null): string {
  return (code && ERROR_MESSAGE[code]) || 'This email could not be read.'
}
