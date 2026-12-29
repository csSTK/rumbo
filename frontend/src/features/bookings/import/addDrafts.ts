/** Adding the ticked bookings of an import card: one confirm after the other, and where the ticket's price and code go. */
import { ApiError } from '../../../shared/api/apiFetch'
import { apiErrorText } from '../../../shared/api/errorText'
import { i18n } from '../../../shared/i18n'
import { confirmDraft, type ConfirmBooking, type ConfirmedBooking } from './api'
import type { Money, Ticket } from './journey'

export function failureMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 409) return i18n.t('bookingImport:failure.handled')
    if (error.status === 403) return i18n.t('bookingImport:failure.forbidden')
    if (error.status === 404) return i18n.t('bookingImport:failure.gone')
    return apiErrorText(error)
  }
  return i18n.t('bookingImport:failure.network')
}

export interface TicketInput {
  ticket: Ticket
  /** The ticket total to save; only used when the ticket has no per-leg prices. */
  amount: Money | null
  /** The edited booking code; undefined = untouched, each leg keeps its own. */
  code: string | undefined
}

export interface LegAdd {
  index: number
  booking: ConfirmBooking
}

/**
 * The payloads to send, from the validated ones (same order: legs by departure, then single bookings). The ticket total
 * goes on the first leg of each ticket only, and on none when a leg of the ticket is already a booking. A booking in no
 * ticket is sent as it is.
 */
export function withTicketValues(indexes: number[], bookings: ConfirmBooking[], tickets: TicketInput[]): LegAdd[] {
  const priced = new Set<TicketInput>()
  return indexes.map((index, i) => {
    const input = tickets.find((t) => t.ticket.legs.some((l) => l.draft.index === index))
    let booking = bookings[i]
    if (!input) return { index, booking }
    const { ticket, amount, code } = input
    // a leg without its own code joined the ticket, so it gets the ticket's
    if (code !== undefined) booking = { ...booking, confirmation_code: code.trim() || null }
    // the code the earlier legs were saved with (maybe edited) goes on the later ones
    else if (ticket.saved && ticket.code !== null) booking = { ...booking, confirmation_code: ticket.saved.code }
    else if (!booking.confirmation_code) booking = { ...booking, confirmation_code: ticket.code }
    if (ticket.price.kind !== 'per_leg') {
      const carries = !ticket.alreadyConfirmed && !priced.has(input) && amount !== null
      priced.add(input)
      booking = { ...booking, price_minor: carries ? amount.minor : null, currency: carries ? amount.currency : null }
    }
    return { index, booking }
  })
}

/** Confirms one after the other and stops at the first failure. */
export async function addDrafts(
  emailId: string,
  tripId: string,
  items: LegAdd[],
  onAdded: (item: LegAdd, booking: ConfirmedBooking) => void,
): Promise<{ added: number; error: unknown }> {
  let added = 0
  for (const item of items) {
    try {
      const booking = await confirmDraft(emailId, item.index, tripId, item.booking)
      added += 1
      onAdded(item, booking)
    } catch (error) {
      return { added, error }
    }
  }
  return { added, error: null }
}
