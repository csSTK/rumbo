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
  /** Free text (older drafts); shown as is. */
  notes: string[]
  /** Server notes as codes with params; absent on older servers. */
  note_codes?: { code: string; params?: Record<string, string> }[]
  confirmed_booking_id: string | null
  dismissed: boolean
  /** IANA zone of the file (.ics), else of the resolved start place; null when unknown. Absent on older servers. */
  timezone?: string | null
  /** The places the import resolved, with their names and zones. Absent on older servers. */
  start_place?: { id: string; name: string; timezone: string | null } | null
  end_place?: { id: string; name: string; timezone: string | null } | null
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
  /** A file import (PDF, screenshot, Wallet pass, .ics) has a file name instead of sender and subject. Absent on older servers: an email. */
  kind?: 'email' | 'file'
  file_name?: string | null
  /** Upload only: the same file is already waiting for review and this is that entry. */
  already_waiting?: boolean
  /** Only with `already_waiting`: the trip the entry belongs to (when I am a member of it). */
  waiting_trip_id?: string | null
  waiting_trip_title?: string | null
}

export interface InboxAddress {
  address: string
}

/** How often the list is re-read while an item is still being extracted in the background. */
export const INBOX_POLL_MS = 2000

export const inboxEmailsQuery = queryOptions({
  queryKey: ['inbox', 'emails'],
  queryFn: () => apiFetch<InboxEmail[]>('/inbox/emails'),
  // Polls only while something is pending (a new file, or a retried one the worker picks up); stops by itself afterwards.
  refetchInterval: (query) => (query.state.data?.some((e) => e.status === 'pending') ? INBOX_POLL_MS : false),
})

/** The item to scroll to and focus on the review screen after an upload (read once by ImportInboxPage). */
let focusId: string | null = null
/** The trip the upload started from, for the "Back to bookings" link (read once, in memory only). */
let returnTripId: string | null = null
export const setInboxFocus = (id: string | null, tripId: string | null = null) => {
  focusId = id
  returnTripId = tripId
}
export const takeInboxReturnTrip = (): string | null => {
  const id = returnTripId
  returnTripId = null
  return id
}
/** The entry the upload found already waiting for review; `otherTrip` is set when it belongs to another trip than the upload came from. */
export interface AlreadyWaiting {
  id: string
  otherTrip: { id: string; title: string } | null
}
/** Read once, like the focus. */
let alreadyWaiting: AlreadyWaiting | null = null
export const setInboxAlreadyWaiting = (value: AlreadyWaiting | null) => {
  alreadyWaiting = value
}
export const takeInboxAlreadyWaiting = (): AlreadyWaiting | null => {
  const value = alreadyWaiting
  alreadyWaiting = null
  return value
}

/** The trip that holds the bookings of an already imported file (409 `file_already_imported`), when the server names one. */
export function alreadyImportedTrip(error: unknown): { id: string; title: string } | null {
  const body = (error as { body?: { trip_id?: unknown; trip_title?: unknown } } | null)?.body
  return typeof body?.trip_id === 'string' && typeof body.trip_title === 'string' ? { id: body.trip_id, title: body.trip_title } : null
}
export const takeInboxFocus = (): string | null => {
  const id = focusId
  focusId = null
  return id
}

/**
 * Uploads one booking file. PDFs and images answer 202 (pending, extracted in the background), .pkpass/.ics 201 (already read).
 * A file already waiting for review answers 200 with that entry (`already_waiting`); one whose bookings were saved before
 * answers 409 `file_already_imported` unless `again` asks to import it once more.
 */
export function uploadBookingFile(file: File, tripId: string, again = false): Promise<InboxEmail> {
  const body = new FormData()
  body.append('file', file)
  body.append('trip_id', tripId)
  return apiFetch<InboxEmail>(again ? '/inbox/files?again=true' : '/inbox/files', { method: 'POST', body })
}

/** The file types the file picker offers (the server checks the content, not this list). */
export const IMPORT_FILE_ACCEPT =
  '.pdf,.jpg,.jpeg,.png,.webp,.pkpass,.ics,application/pdf,image/jpeg,image/png,image/webp,application/vnd.apple.pkpass,text/calendar'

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

/** The saved booking; `original_missing` is true when a file import's original could not be attached to it. */
export type ConfirmedBooking = Booking & { original_missing?: boolean }

export function confirmDraft(emailId: string, index: number, tripId: string, booking: ConfirmBooking): Promise<ConfirmedBooking> {
  return apiFetch<ConfirmedBooking>(`/inbox/emails/${emailId}/drafts/${index}/confirm`, {
    method: 'POST',
    body: JSON.stringify({ trip_id: tripId, booking }),
  })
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
  'file_unreadable',
  'image_input_unsupported',
] as const

/** Failed file items for which a retry cannot help (the same file gives the same result). */
export const NO_RETRY_FOR_FILES = new Set(['file_unreadable', 'no_booking_found'])

export const NEEDS_AI_SETTINGS = new Set(['ai_key_required', 'ai_key_invalid', 'image_input_unsupported'])

/** Human wording per error code (never raw server text). Not reactive: the calling component must use `useTranslation`. */
export function errorMessage(code: string | null, isFile = false): string {
  if (isFile) {
    const key = `bookingImport:errorFile.${code}`
    return code && i18n.exists(key) ? i18n.t(key) : i18n.t(code && (ERROR_CODES as readonly string[]).includes(code) && !code.startsWith('mail_') ? `bookingImport:error.${code}` : 'bookingImport:errorFile.default')
  }
  return code && (ERROR_CODES as readonly string[]).includes(code)
    ? i18n.t(`bookingImport:error.${code}`)
    : i18n.t('bookingImport:error.default')
}
