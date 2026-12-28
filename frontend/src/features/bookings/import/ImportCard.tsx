/**
 * One email or file to review: one trip, the transport legs as journeys with one code and price per ticket and one
 * button that adds the ticked legs. Other bookings keep their own form below, in the card's trip. Renders the content of
 * the item's article, which the page keeps across the item's states.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Check, TriangleAlert } from 'lucide-react'
import { Fragment, useId, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormatters } from '../../../shared/i18n'
import { syncEngine } from '../../../shared/offline/instance'
import { calendarDate } from '../../../shared/dates/calendar'
import type { Trip } from '../../trips/api'
import { formatPrice, isBookingType, parsePrice, priceInputValue, typeLabel } from '../api'
import { BookingForm } from '../BookingForm'
import { bookingErrorText, initialBookingValues, type BookingError } from '../bookingValues'
import { isTransport, TRANSPORT_TYPES } from '../transport'
import { addDrafts, failureMessage, withTicketValues, type TicketInput } from './addDrafts'
import { confirmDraft, dismissDraft, ignoreEmail, inboxEmailsQuery, type ConfirmedBooking, type Draft, type InboxEmail } from './api'
import { addedText, byTrip, MissingOriginalNotice, type Added, type AddedFrom } from './DoneCard'
import { buildImportModel, byDeparture, tripFit, type Journey, type Money, type Ticket, type TripFit } from './journey'
import { durationText, LegRow, noteText, useLegs, type Legs } from './LegRow'
import '../bookings.css'
import './import.css'

interface Props {
  email: InboxEmail
  trips: Trip[]
  online: boolean
  cardRef: RefObject<HTMLElement | null>
  titleId: string
  added: AddedFrom | undefined
  onAdded: (item: Added) => void
}

interface TicketEdit {
  code?: string
  price?: string
  currency?: string
}

/** The currency of a price typed into a ticket that had none: the booking form's default. */
const DEFAULT_CURRENCY = initialBookingValues().currency

const ticketKey = (ticket: Ticket) => ticket.code?.toLowerCase() ?? ''

/** The total as edited, else as imported; an error when the typed one cannot be read. */
function ticketAmount(ticket: Ticket, edit: TicketEdit = {}): { amount: Money | null; error?: BookingError } {
  const stored = ticket.price.kind === 'total' ? ticket.price : null
  const text = (edit.price ?? (stored ? priceInputValue(stored.minor, stored.currency) : '')).trim()
  if (!text) return { amount: null }
  const currency = (edit.currency ?? stored?.currency ?? DEFAULT_CURRENCY).trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(currency)) return { amount: null, error: { key: 'currency' } }
  const minor = parsePrice(text, currency)
  return minor === null ? { amount: null, error: { key: 'price' } } : { amount: { minor, currency } }
}

export function ImportCard({ email, trips, online, cardRef, titleId, added, onAdded }: Props) {
  const { t } = useTranslation(['bookingImport', 'bookings'])
  const { formatDateRange } = useFormatters()
  const client = useQueryClient()
  const statusBox = useRef<HTMLDivElement>(null)
  const tripErrorId = useId()
  const picker = useRef<HTMLSelectElement>(null)
  const running = useRef(false)
  const [tripId, setTripId] = useState(() => {
    const matched = [...new Set(email.drafts.map((d) => d.trip_id))].filter((id) => trips.some((x) => x.id === id))
    return matched.length === 1 ? matched[0]! : ''
  })
  const [tripError, setTripError] = useState(false)
  const [unticked, setUnticked] = useState<Set<number>>(() => new Set())
  const [edits, setEdits] = useState<Record<string, TicketEdit>>({})
  const [openTickets, setOpenTickets] = useState<Record<string, boolean>>({})
  const [badTickets, setBadTickets] = useState<Record<string, boolean>>({})
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // what this page added counts as confirmed even before (or without) a refetch, so no total is sent twice
  const drafts = email.drafts.map((d) => {
    const done = added?.items.find((a) => a.index === d.index)
    return done ? { ...d, confirmed_booking_id: done.bookingId } : d
  })
  const legs = useLegs(drafts, { tripId })
  const model = buildImportModel(legs.drafts)
  const trip = trips.find((x) => x.id === tripId)
  const open = model.tickets.flatMap((ticket) => ticket.legs).sort(byDeparture)
  const ticked = open.filter((leg) => !unticked.has(leg.draft.index))

  const refresh = () => client.invalidateQueries({ queryKey: inboxEmailsQuery.queryKey })
  const ignore = useMutation({ mutationFn: () => ignoreEmail(email.id), onSuccess: refresh })

  const needTrip = () => {
    setTripError(true)
    picker.current?.focus()
  }

  const record = (draft: Draft, booking: ConfirmedBooking, withTotal: boolean) => {
    const number = String(draft.details.flight_number ?? draft.details.train_number ?? draft.details.line ?? draft.details.route_number ?? '')
    onAdded({
      index: draft.index,
      tripId: booking.trip_id ?? tripId,
      tripTitle: trips.find((x) => x.id === (booking.trip_id ?? tripId))?.title ?? '',
      bookingId: booking.id,
      type: draft.type,
      name: number || draft.provider || typeLabel(draft.type),
      originalMissing: !!booking.original_missing,
      withTotal,
    })
  }

  const sync = async () => {
    try {
      await syncEngine.syncNow() // the engine retries a failed sync itself
    } catch {
      /* offline now: the booking arrives with the next sync */
    }
  }

  async function addTicked() {
    if (running.current) return
    setError(null)
    if (!tripId) return needTrip()
    const indexes = ticked.map((leg) => leg.draft.index)
    const inputs: TicketInput[] = []
    const bad: Record<string, boolean> = {}
    for (const ticket of model.tickets) {
      const key = ticketKey(ticket)
      const editable = ticket.price.kind !== 'per_leg' && !ticket.alreadyConfirmed
      const { amount, error: priceError } = editable ? ticketAmount(ticket, edits[key]) : { amount: null, error: undefined }
      if (priceError && ticket.legs.some((l) => indexes.includes(l.draft.index))) bad[key] = true
      inputs.push({ ticket, amount, code: edits[key]?.code })
    }
    setBadTickets(bad)
    setOpenTickets((o) => ({ ...o, ...bad }))
    const bookings = legs.validate(indexes)
    if (!bookings || Object.keys(bad).length) return
    running.current = true
    setAdding(true)
    const items = withTicketValues(indexes, bookings, inputs)
    const result = await addDrafts(email.id, tripId, items, (item, booking) => {
      const ticket = model.tickets.find((x) => x.legs.some((l) => l.draft.index === item.index))!
      record(legs.leg(item.index).draft, booking, ticket.price.kind !== 'per_leg' && item.booking.price_minor !== null)
    })
    if (result.error) setError(failureMessage(result.error))
    await refresh()
    if (result.added) await sync()
    running.current = false
    setAdding(false)
    // the button was disabled meanwhile, so focus may be lost; nothing to do once the card is gone
    const card = cardRef.current
    if (card && (document.activeElement === document.body || card.contains(document.activeElement))) {
      ;(result.added ? statusBox.current : card)?.focus()
    }
  }

  const isFile = email.kind === 'file'
  const name = isFile ? (email.file_name ?? t('importedFile')) : email.subject
  // judged on all drafts, so the title does not change while legs are added
  const whole = buildImportModel(email.drafts.map((d) => ({ ...d, confirmed_booking_id: null, dismissed: false })))
  const journeys = whole.tickets.length === 1 && !whole.singles.length ? whole.tickets[0].journeys : []
  const places = journeys.length ? { from: journeys[0].from.name, to: journeys[0].to.name } : null
  const route =
    places?.from && places.to && (journeys.length === 1 || journeys[0].direction)
      ? t(journeys.length === 1 ? 'card.route' : 'card.routeBack', places)
      : null
  const received = formatDateRange(calendarDate(email.received_at), null)
  const providers = [...new Set(email.drafts.map((d) => d.provider).filter(Boolean))].join(', ')
  const meta = [
    route && providers,
    route && (isFile ? email.file_name : email.subject),
    isFile ? (route ? !email.file_name && t('importedFile') : email.file_name && t('importedFile')) : email.sender,
    received,
  ]
    .filter(Boolean)
    .join(' · ')

  // the button names the kind of the legs it adds ("flights"), "bookings" when they are mixed
  const named = ticked.length ? ticked : open
  const kind = named.length && TRANSPORT_TYPES.includes(named[0].draft.type) && named.every((l) => l.draft.type === named[0].draft.type) ? named[0].draft.type : 'booking'
  const fits = trip ? model.tickets.flatMap((x) => x.journeys).map((j) => tripFit(j, trip)) : []
  const range = trip ? formatDateRange(trip.start_date, trip.end_date) : null
  // added legs leave the journeys, so say what happened to them; other bookings keep their own "Added" line
  const addedLegs = byTrip((added?.items ?? []).filter(isTransport))
  const others = drafts.filter((d) => (isTransport(d) ? false : !!d.confirmed_booking_id || d.dismissed || model.singles.some((s) => s.index === d.index)))

  return (
    <>
      <header className="import__head">
        <h2 id={titleId} className="import__subject">
          {route ?? name}
        </h2>
        <p className="bookings__meta">{meta}</p>
      </header>

      <div className="importcard__trip">
        <label className="booking-form__field">
          <span>{t('trip')}</span>
          <select
            ref={picker}
            value={tripId}
            disabled={adding}
            aria-invalid={tripError || undefined}
            aria-describedby={tripError ? tripErrorId : undefined}
            onChange={(e) => {
              setTripId(e.target.value)
              setTripError(false)
            }}
          >
            <option value="">{t('chooseTrip')}</option>
            {trips.map((x) => (
              <option key={x.id} value={x.id}>
                {x.title}
              </option>
            ))}
          </select>
        </label>
        {tripError && (
          <p id={tripErrorId} role="alert" className="bookings__notice">
            {t('chooseTripFirst')}
          </p>
        )}
        {fits.length > 0 && fits.every((f) => f?.code === 'fits') && (
          <p className="importcard__fits">
            <Check size={16} aria-hidden="true" />
            <span>{t('fit.fits', { range })}</span>
          </p>
        )}
      </div>

      {/* always there, so that what is filled in later is announced */}
      <div ref={statusBox} role="status" tabIndex={-1} className="importcard__status">
        {addedLegs.map((items) => (
          <p key={items[0].tripId} className="importcard__fits">
            {addedText(t, items)}
          </p>
        ))}
      </div>
      <MissingOriginalNotice items={added?.items ?? []} />

      {model.tickets.map((ticket) => {
        const key = ticketKey(ticket)
        return (
          <Fragment key={key}>
            {ticket.journeys.map((journey) => (
              <JourneyView
                key={journey.legs[0].draft.index}
                journey={journey}
                cardTitle={route}
                legs={legs}
                trip={trip}
                unticked={unticked}
                disabled={adding}
                onTick={(index, on) =>
                  setUnticked((s) => {
                    const next = new Set(s)
                    if (on) next.delete(index)
                    else next.add(index)
                    return next
                  })
                }
              />
            ))}
            <TicketFacts
              ticket={ticket}
              edit={edits[key] ?? {}}
              open={!!openTickets[key]}
              invalid={!!badTickets[key]}
              several={model.tickets.length > 1}
              disabled={adding}
              onEdit={(patch) => setEdits((e) => ({ ...e, [key]: { ...e[key], ...patch } }))}
              onOpen={(value) => {
                if (!value) {
                  const invalid = !!ticketAmount(ticket, edits[key]).error
                  setBadTickets((b) => ({ ...b, [key]: invalid }))
                  if (invalid) return
                }
                setOpenTickets((o) => ({ ...o, [key]: value }))
              }}
            />
          </Fragment>
        )
      })}

      {others.map((draft) => (
          <DraftReview
            key={draft.index}
            emailId={email.id}
            draft={draft}
            tripId={tripId}
            online={online}
            disabled={adding}
            onNeedTrip={needTrip}
            onConfirmed={async (booking) => {
              record(draft, booking, false)
              void refresh()
              await sync()
            }}
            onDismissed={refresh}
          />
      ))}

      {error && (
        <p role="alert" className="bookings__notice">
          {error}
        </p>
      )}
      <div className="importcard__actions">
        <button type="button" className="bookings__button bookings__button--quiet" disabled={!online || adding || ignore.isPending} onClick={() => ignore.mutate()}>
          {isFile ? t('ignoreFile') : t('ignore')}
        </button>
        {open.length > 0 && (
          <button type="button" className="bookings__button importcard__add" disabled={!online || adding || !ticked.length} onClick={() => void addTicked()}>
            {ticked.length ? t(`add.${kind}`, { count: ticked.length }) : t(`addNone.${kind}`)}
          </button>
        )}
      </div>
      {ignore.isError && (
        <p role="alert" className="bookings__notice">
          {failureMessage(ignore.error)}
        </p>
      )}
    </>
  )
}

function fitText(t: ReturnType<typeof useTranslation<'bookingImport'>>['t'], fit: TripFit, dates: { start: string; end: string; range: string }) {
  if (fit.code === 'fits') return null
  if (fit.code === 'far_outside') return t('fit.far_outside', { range: dates.range })
  return t(`fit.${fit.code}`, { count: fit.days, date: fit.code.endsWith('start') ? dates.start : dates.end })
}

function JourneyView({
  journey,
  cardTitle,
  legs,
  trip,
  unticked,
  disabled,
  onTick,
}: {
  journey: Journey
  cardTitle: string | null
  legs: Legs
  trip: Trip | undefined
  unticked: Set<number>
  disabled: boolean
  onTick: (index: number, on: boolean) => void
}) {
  const { t } = useTranslation('bookingImport')
  const { formatDateRange, formatWeekday } = useFormatters()
  const headingId = useId()
  const route = t('card.route', { from: journey.from.name ?? t('leg.unknownPlace'), to: journey.to.name ?? t('leg.unknownPlace') })
  const date = (iso: string | null) => formatDateRange(iso, null) ?? ''
  const fit = trip ? tripFit(journey, trip) : null
  const warning = trip && fit ? fitText(t, fit, { start: date(trip.start_date), end: date(trip.end_date), range: formatDateRange(trip.start_date, trip.end_date) ?? '' }) : null
  const when = [
    journey.startDate && `${formatWeekday(journey.startDate)} ${date(journey.startDate)}`,
    journey.durationMinutes !== null && t('journey.total', { duration: durationText(journey.durationMinutes) }),
  ]
    .filter(Boolean)
    .join(' · ')
  const sub = [journey.direction && route, journey.changes > 0 && t('journey.changes', { count: journey.changes })].filter(Boolean).join(' · ')

  // a one-way card is already headed by this route
  const heading = journey.direction ? t(`journey.${journey.direction}`) : route === cardTitle ? null : route

  return (
    <section className="importcard__journey" aria-labelledby={heading ? headingId : undefined}>
      <div className="importcard__journey-head">
        {heading && (
          <h3 id={headingId} className="importcard__journey-title">
            {heading}
          </h3>
        )}
        <span className="bookings__meta">{when}</span>
      </div>
      {sub && <p className="bookings__meta">{sub}</p>}
      {warning && (
        <p className="legrow__warning">
          <TriangleAlert size={14} aria-hidden="true" />
          <span>{warning}</span>
        </p>
      )}
      <ul className="importcard__legs">
        {journey.legs.map((leg, i) => {
          const connection = journey.connections[i - 1]
          return (
            <Fragment key={leg.draft.index}>
              {connection && connection.minutes !== null && (
                <li className="importcard__connection">
                  {t('journey.connection', { duration: durationText(connection.minutes), place: connection.at.name ?? t('leg.unknownPlace') })}
                </li>
              )}
              <LegRow leg={legs.leg(leg.draft.index)} selected={!unticked.has(leg.draft.index)} disabled={disabled} onSelectedChange={(on) => onTick(leg.draft.index, on)} />
            </Fragment>
          )
        })}
      </ul>
    </section>
  )
}

/** The booking code and the total price of one ticket, with one Edit for both. */
function TicketFacts({
  ticket,
  edit,
  open,
  invalid,
  several,
  disabled,
  onEdit,
  onOpen,
}: {
  ticket: Ticket
  edit: TicketEdit
  open: boolean
  invalid: boolean
  several: boolean
  disabled: boolean
  onEdit: (patch: TicketEdit) => void
  onOpen: (open: boolean) => void
}) {
  const { t } = useTranslation(['bookingImport', 'bookings'])
  const panelId = useId()
  const editButton = useRef<HTMLButtonElement>(null)
  // legs without a shared code never share a price; different prices are shown at their legs
  const showPrice = ticket.price.kind === 'total' || (ticket.price.kind === 'none' && !ticket.alreadyConfirmed && (ticket.code !== null || ticket.legs.length === 1))
  const editPrice = showPrice && !ticket.alreadyConfirmed
  const code = edit.code ?? ticket.code ?? ''
  const { amount, error } = ticketAmount(ticket, edit)
  const stored = ticket.price.kind === 'total' ? ticket.price : null
  const type = ticket.legs[0].draft.type
  const kind = ticket.legs.every((l) => l.draft.type === type) ? type : 'booking'
  const label = [editPrice ? t('ticket.editBoth') : t('ticket.editCode'), several && code].filter(Boolean).join(' ')

  return (
    <div className="importcard__ticket">
      <dl className="importcard__facts">
        <dt>{t('ticket.code')}</dt>
        <dd className="bookings__code">{code.trim() || t('ticket.noCode')}</dd>
        {showPrice && (
          <>
            <dt>{t('ticket.total')}</dt>
            <dd className="bookings__code">{amount ? formatPrice(amount.minor, amount.currency) : edit.price?.trim() || t('ticket.noPrice')}</dd>
          </>
        )}
      </dl>
      <div className="importcard__ticket-foot">
        <span className="bookings__meta">
          {showPrice && ticket.alreadyConfirmed
            ? t('ticket.saved')
            : showPrice && ticket.legs.length > 1
              ? t(`ticket.together.${kind}`, { count: ticket.legs.length })
              : ''}
        </span>
        <button
          ref={editButton}
          type="button"
          className="legrow__link"
          disabled={disabled}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-label={open ? t('ticket.close') : label}
          onClick={() => onOpen(!open)}
        >
          {open ? t('leg.close') : t('leg.edit')}
        </button>
      </div>
      {invalid && error && (
        <p role="alert" className="bookings__notice">
          {bookingErrorText(error)}
        </p>
      )}
      {open && (
        <fieldset id={panelId} className="legrow__panel" disabled={disabled}>
          <div className="legrow__grid">
            <label className="booking-form__field legrow__wide">
              <span>{t('ticket.code')}</span>
              <input value={code} maxLength={100} autoCapitalize="characters" onChange={(e) => onEdit({ code: e.target.value })} />
            </label>
            {editPrice && (
              <>
                <label className="booking-form__field">
                  <span>{t('ticket.total')}</span>
                  <input
                    inputMode="decimal"
                    value={edit.price ?? (stored ? priceInputValue(stored.minor, stored.currency) : '')}
                    onChange={(e) => onEdit({ price: e.target.value })}
                  />
                </label>
                <label className="booking-form__field">
                  <span>{t('bookings:form.currency')}</span>
                  <input value={edit.currency ?? stored?.currency ?? DEFAULT_CURRENCY} maxLength={3} autoCapitalize="characters" onChange={(e) => onEdit({ currency: e.target.value })} />
                </label>
              </>
            )}
          </div>
          <div className="booking-form__actions">
            <button
              type="button"
              className="bookings__button bookings__button--quiet"
              onClick={() => {
                onOpen(false)
                editButton.current?.focus()
              }}
            >
              {t('leg.done')}
            </button>
          </div>
        </fieldset>
      )}
    </div>
  )
}

/** A booking that is no transport: its own form and buttons, in the card's trip. */
function DraftReview({
  emailId,
  draft,
  tripId,
  online,
  disabled,
  onNeedTrip,
  onConfirmed,
  onDismissed,
}: {
  emailId: string
  draft: Draft
  tripId: string
  online: boolean
  disabled: boolean
  onNeedTrip: () => void
  onConfirmed: (booking: ConfirmedBooking) => Promise<void>
  onDismissed: () => void
}) {
  const { t } = useTranslation('bookingImport')
  const [error, setError] = useState<string | null>(null)

  const confirm = useMutation({
    mutationFn: (vars: { tripId: string; input: Parameters<typeof confirmDraft>[3] }) =>
      confirmDraft(emailId, draft.index, vars.tripId, vars.input),
    onSuccess: onConfirmed,
    onError: (e) => setError(failureMessage(e)),
  })
  const dismiss = useMutation({
    mutationFn: () => dismissDraft(emailId, draft.index),
    onSuccess: onDismissed,
    onError: (e) => setError(failureMessage(e)),
  })

  if (draft.confirmed_booking_id) return <p className="import__status">{t('added', { name: draft.provider ?? typeLabel(draft.type) })}</p>
  if (draft.dismissed) return <p className="import__status">{t('dismissed', { name: draft.provider ?? typeLabel(draft.type) })}</p>

  const price = draft.price_minor != null && draft.currency ? formatPrice(draft.price_minor, draft.currency) : null
  const places = [draft.start_location, draft.end_location].filter(Boolean).join(' → ')

  return (
    <div className="import__draft">
      <p className="bookings__meta">
        {typeLabel(draft.type)}
        {places && ` · ${places}`}
        {price && ` · ${price}`}
      </p>
      {(draft.note_codes ?? []).map((n, i) => (
        <p key={`code-${i}-${n.code}`} className="bookings__hint">
          {noteText(t, n)}
        </p>
      ))}
      {draft.notes.map((n, i) => (
        <p key={`${i}-${n}`} className="bookings__hint">
          {n}
        </p>
      ))}
      <BookingForm
        tripId={tripId}
        hideStop
        hideTravellers
        initial={{
          type: isBookingType(draft.type) ? draft.type : 'other',
          provider: draft.provider,
          confirmation_code: draft.confirmation_code,
          starts_at: draft.starts_at,
          ends_at: draft.ends_at,
          price_minor: draft.price_minor,
          currency: draft.currency,
          details: draft.details,
          timezone: draft.timezone ?? null,
          start_place_id: draft.start_place_id,
          end_place_id: draft.end_place_id,
        }}
        draftPlaces={{ start: draft.start_place ?? null, end: draft.end_place ?? null }}
        submitLabel={t('confirm')}
        submitDisabled={!online || disabled || confirm.isPending}
        onSubmit={(input) => {
          if (!tripId) return onNeedTrip()
          setError(null)
          // the form only sends a place the user picked or cleared; an untouched one keeps what the import resolved
          const startPlace = input.start_place_id !== undefined ? input.start_place_id : draft.start_place_id
          const endPlace = input.end_place_id !== undefined ? input.end_place_id : draft.end_place_id
          confirm.mutate({ tripId, input: { ...input, start_place_id: startPlace, end_place_id: endPlace } })
        }}
        actions={
          <button type="button" className="bookings__button bookings__button--quiet" disabled={!online || disabled || dismiss.isPending} onClick={() => dismiss.mutate()}>
            {t('dismiss')}
          </button>
        }
      />
      {error && (
        <p role="alert" className="bookings__notice">
          {error}
        </p>
      )}
    </div>
  )
}
