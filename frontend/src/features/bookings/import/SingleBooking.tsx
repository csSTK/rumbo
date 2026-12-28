/**
 * A booking that is no transport (hotel, car, activity) in the import review: a short summary with a checkbox, edited
 * in place with the booking form. Its state is the leg state of `useLegs`, so edits survive closing the form.
 */
import { BedDouble, Bookmark, Car, Tent, Ticket, TriangleAlert, type LucideIcon } from 'lucide-react'
import { useId, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormatters } from '../../../shared/i18n'
import { daysBetween } from '../../../shared/dates/calendar'
import type { Trip } from '../../trips/api'
import { formatPrice, parsePrice, typeLabel, type BookingType } from '../api'
import { BookingForm } from '../BookingForm'
import { resolveBooking } from '../bookingValues'
import { LODGING_BOOKING_TYPES } from '../lodging'
import { isTransport } from '../transport'
import { tripFit } from './journey'
import { noteText, type LegState } from './LegRow'
import '../bookings.css'
import './import.css'

const ICONS: Partial<Record<BookingType, LucideIcon>> = { accommodation: BedDouble, campsite: Tent, car_rental: Car, activity: Ticket }

/** The local calendar dates the booking form shows. */
export function singleDates(leg: LegState): { startDate: string | null; endDate: string | null } {
  const { starts, ends } = resolveBooking(leg.values, leg.context)
  return { startDate: starts.slice(0, 10) || null, endDate: ends.slice(0, 10) || null }
}

/** The provider, else the type. Not reactive on its own: the calling component must use `useTranslation`. */
export const singleName = (leg: LegState) => leg.values.provider.trim() || typeLabel(leg.values.type)

/** The places the booking is saved with, as far as the form shows them. */
function placeText(leg: LegState): string {
  const { draft, values, context } = leg
  const transport = isTransport({ type: values.type })
  const lodging = LODGING_BOOKING_TYPES.includes(values.type)
  // after a type change, a place without a field in the form is not sent, so not shown either
  const same = values.type === context.initial?.type
  const imported = (text: string | null, resolved: { name: string } | null) => text?.trim() || resolved?.name || ''
  let start = imported(draft.start_location, context.storedStart)
  let end = imported(draft.end_location, context.storedEnd)
  if (transport) {
    // a removed From or To is sent as null, not as what the import resolved
    if (values.pickedFrom !== undefined) start = values.pickedFrom?.name ?? ''
    if (values.pickedTo !== undefined) end = values.pickedTo?.name ?? ''
  } else if (lodging) {
    if (values.pickedPlace !== undefined) start = values.pickedPlace?.name ?? ''
    end = ''
  } else {
    if (!same) start = end = ''
    if (values.type === 'car_rental') {
      start = values.details.pickup_location?.trim() || start
      end = values.details.return_location?.trim() || end
    }
  }
  return [...new Set([start, end].filter((x) => x && x !== values.provider.trim()))].join(' → ')
}

function priceText(leg: LegState): string | null {
  const { price, currency } = leg.values
  if (!price.trim()) return null
  const code = currency.trim().toUpperCase()
  const minor = parsePrice(price, code)
  return minor === null ? price.trim() : formatPrice(minor, code)
}

function TypeIcon({ type, size }: { type: BookingType; size: number }) {
  const Icon = ICONS[type] ?? Bookmark
  return <Icon size={size} aria-hidden="true" />
}

export function SingleHead({ type }: { type: BookingType }) {
  return (
    <span className="singlebooking__icon">
      <TypeIcon type={type} size={20} />
    </span>
  )
}

/** The price of the card's only booking, set apart like a ticket total. */
export function SinglePrice({ leg }: { leg: LegState }) {
  const { t } = useTranslation('bookingImport')
  const price = priceText(leg)
  if (!price) return null
  return (
    <dl className="importcard__facts">
      <dt>{t('ticket.total')}</dt>
      <dd className="bookings__code">{price}</dd>
    </dl>
  )
}

interface Props {
  tripId: string
  leg: LegState
  /** The card's trip, to warn about dates outside it. */
  trip?: Trip
  /** The card's only booking: the card shows its icon, name, type and price itself, and there is nothing to untick. */
  sole?: boolean
  selected: boolean
  onSelectedChange: (selected: boolean) => void
  /** While the bookings are being added. */
  disabled?: boolean
}

export function SingleBooking({ tripId, leg, trip, sole, selected, onSelectedChange, disabled }: Props) {
  const { t } = useTranslation(['bookingImport', 'bookings'])
  const { formatDateRange, formatClock } = useFormatters()
  const panelId = useId()
  const editButton = useRef<HTMLButtonElement>(null)
  const { draft, values, context, open, error } = leg
  const name = singleName(leg)
  const { startDate, endDate } = singleDates(leg)
  const lodging = LODGING_BOOKING_TYPES.includes(values.type)
  const nights = lodging && startDate && endDate ? daysBetween(startDate, endDate) : 0
  const when = [formatDateRange(startDate ?? endDate, endDate) ?? t('single.noDates'), nights > 0 && t('single.nights', { count: nights })]
    .filter(Boolean)
    .join(' · ')
  const checkIn = values.type === 'accommodation' ? values.details.check_in_time?.trim() : ''
  const where = [checkIn && /^\d{2}:\d{2}$/.test(checkIn) && t('single.checkIn', { time: formatClock(checkIn) }), placeText(leg)].filter(Boolean).join(' · ')
  const price = sole ? null : priceText(leg)
  const fit = trip ? tripFit({ startDate, endDate }, trip) : null
  const outside =
    trip && fit && fit.code !== 'fits'
      ? t(fit.code === 'far_outside' ? 'fit.far_outside' : 'single.outside', { range: formatDateRange(trip.start_date, trip.end_date) })
      : null
  const warnings = [...(outside ? [outside] : []), ...(draft.note_codes ?? []).map((n) => noteText(t, n)), ...draft.notes]
  const hasProvider = !!values.provider.trim()

  return (
    <li className={`legrow singlebooking${sole ? ' singlebooking--sole' : ''}`} data-selected={selected}>
      <div className="legrow__main">
        {!sole && (
          <label className="legrow__pick">
            <input type="checkbox" checked={selected} disabled={disabled} aria-label={t('single.pick', { name })} onChange={(e) => onSelectedChange(e.target.checked)} />
          </label>
        )}
        <div className="singlebooking__text">
          {/* a small icon after the text, so names stay in line with the leg times above */}
          {!sole && (
            <span className="singlebooking__line">
              {name}
              {!hasProvider && <TypeIcon type={values.type} size={14} />}
            </span>
          )}
          {!sole && hasProvider && (
            <span className="singlebooking__line legrow__meta">
              <TypeIcon type={values.type} size={14} />
              {typeLabel(values.type)}
            </span>
          )}
          <span>{when}</span>
          {where && <span className="legrow__meta">{where}</span>}
          {price && <span>{price}</span>}
          {!selected && <span className="legrow__meta">{t('leg.notSelected')}</span>}
        </div>
        <button
          ref={editButton}
          type="button"
          className="legrow__link"
          disabled={disabled}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-label={open ? t('leg.closeNamed', { name }) : t('leg.editNamed', { name })}
          onClick={leg.toggle}
        >
          {open ? t('leg.close') : t('leg.edit')}
        </button>
      </div>
      {warnings.map((text, i) => (
        <p key={`${i}-${text}`} className="legrow__warning">
          <TriangleAlert size={14} aria-hidden="true" />
          <span className="visually-hidden">{t('leg.warning')}: </span>
          <span>{text}</span>
        </p>
      ))}
      {open && (
        <fieldset id={panelId} className="legrow__panel" disabled={disabled}>
          <BookingForm
            tripId={tripId}
            hideStop
            hideTravellers
            initial={context.initial}
            draftPlaces={{ start: context.storedStart, end: context.storedEnd }}
            printedTimes={context.printedTimes}
            submitLabel={t('leg.done')}
            state={{
              values,
              error,
              onChange: leg.set,
              // Done goes away with the form: hand its focus to the Edit button
              onDone: () => {
                if (leg.toggle()) editButton.current?.focus()
              },
            }}
          />
        </fieldset>
      )}
    </li>
  )
}
