/**
 * One email or file to review: one trip, the transport legs as journeys with one code and price per ticket, the other
 * bookings as short summaries and one button that adds everything ticked. Renders the content of the item's article,
 * which the page keeps across the item's states.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Check, TriangleAlert } from 'lucide-react'
import { Component, Fragment, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { useFormatters } from '../../../shared/i18n'
import { db } from '../../../shared/offline/db'
import { useLive } from '../../../shared/offline/useLive'
import { syncEngine } from '../../../shared/offline/instance'
import { calendarDate } from '../../../shared/dates/calendar'
import { useDesktopLayout } from '../../../shared/styles/layout'
import type { Trip } from '../../trips/api'
import { formatPrice, parsePrice, priceInputValue, typeLabel } from '../api'
import { bookingErrorText, initialBookingValues, type BookingError } from '../bookingValues'
import { TRANSPORT_TYPES } from '../transport'
import { addDrafts, failureMessage, withTicketValues, type TicketInput } from './addDrafts'
import { ignoreEmail, inboxEmailsQuery, type ConfirmBooking, type ConfirmedBooking, type InboxEmail } from './api'
import { addedText, byTrip, MissingOriginalNotice, type Added, type AddedFrom } from './DoneCard'
import { buildImportModel, byDeparture, journeyOf, legOf, tripFit, type Journey, type Money, type SavedBooking, type Ticket, type TripFit } from './journey'
import { durationText, LegRow, useLegs, type Legs } from './LegRow'
import { singleDates, singleName, SingleBooking, SingleHead, SinglePrice } from './SingleBooking'
import '../bookings.css'
import './import.css'

interface Props {
  email: InboxEmail
  trips: Trip[]
  online: boolean
  cardRef: RefObject<HTMLElement | null>
  titleId: string
  /** What the page has to say about this item, shown under its heading. */
  notice?: ReactNode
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

/** The total the ticket has without an edit: what its saved bookings carry, else the imported one. */
function storedTotal(ticket: Ticket): Money | null {
  if (ticket.price.kind === 'per_leg') return null
  if (ticket.saved) return ticket.saved.price
  return ticket.price.kind === 'total' ? ticket.price : null
}

/** The total as edited, else as imported; an error when the typed one cannot be read. */
function ticketAmount(ticket: Ticket, edit: TicketEdit = {}): { amount: Money | null; error?: BookingError } {
  const stored = storedTotal(ticket)
  const text = (edit.price ?? (stored ? priceInputValue(stored.minor, stored.currency) : '')).trim()
  if (!text) return { amount: null }
  const currency = (edit.currency ?? stored?.currency ?? DEFAULT_CURRENCY).trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(currency)) return { amount: null, error: { key: 'currency' } }
  const minor = parsePrice(text, currency)
  return minor === null ? { amount: null, error: { key: 'price' } } : { amount: { minor, currency } }
}

async function readSaved(ids: string[]): Promise<Record<string, SavedBooking>> {
  const rows = await db.bookings.bulkGet(ids)
  return Object.fromEntries(
    rows.flatMap((row, i) =>
      row && !row.deleted_at
        ? [[ids[i], { confirmation_code: (row.confirmation_code as string | null) ?? null, price_minor: (row.price_minor as number | null) ?? null, currency: (row.currency as string | null) ?? null }]]
        : [],
    ),
  )
}

/** The one kind of transport all of these are, else null. */
function kindOf(items: { type: string }[]) {
  const first = items[0]?.type
  return first && TRANSPORT_TYPES.includes(first) && items.every((x) => x.type === first) ? (first as 'flight' | 'train' | 'bus' | 'ferry') : null
}

export function ImportCard({ email, trips, online, cardRef, titleId, notice, added, onAdded }: Props) {
  const { t } = useTranslation(['bookingImport', 'bookings'])
  const { formatDateRange } = useFormatters()
  const client = useQueryClient()
  const desktop = useDesktopLayout()
  const statusBox = useRef<HTMLDivElement>(null)
  const tripErrorId = useId()
  const picker = useRef<HTMLSelectElement>(null)
  const createLink = useRef<HTMLAnchorElement>(null)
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
  // counts the adds stopped by an invalid booking, to bring its error into view
  const [rejected, setRejected] = useState(0)
  // counts the adds that ran into an error, to bring it into view
  const [failed, setFailed] = useState(0)
  const errorBox = useRef<HTMLParagraphElement>(null)
  const [error, setError] = useState<string | null>(null)

  // what this page added counts as confirmed even before (or without) a refetch, so no total is sent twice
  const drafts = email.drafts.map((d) => {
    const done = added?.items.find((a) => a.index === d.index)
    return done ? { ...d, confirmed_booking_id: done.bookingId } : d
  })
  const legs = useLegs(drafts, { tripId })
  // the code and total of the bookings already saved from this item, as saved (edits are not in the drafts)
  const confirmedIds = drafts.flatMap((d) => (d.confirmed_booking_id ? [d.confirmed_booking_id] : []))
  const saved = useLive(() => readSaved(confirmedIds), [confirmedIds.join()]) ?? {}
  // `model` is what is added (the edited values); `shown` is what is laid out, which stays put while a leg is edited
  const model = buildImportModel(legs.drafts, saved)
  const shown = buildImportModel(legs.grouping, saved)
  const journeyNow = (journey: Journey): Journey => ({
    ...journeyOf(journey.legs.map((l) => legOf(legs.leg(l.draft.index).draft))),
    direction: journey.direction,
  })
  const trip = trips.find((x) => x.id === tripId)
  const open = model.tickets.flatMap((ticket) => ticket.legs).sort(byDeparture)
  const singles = model.singles.map((d) => legs.leg(d.index))
  // legs by departure, then the single bookings in draft order; the order they are added in
  const openItems = [
    ...open.map((leg) => ({ index: leg.draft.index, type: leg.draft.type })),
    ...singles.map((s) => ({ index: s.draft.index, type: s.values.type })),
  ]
  const ticked = openItems.filter((item) => !unticked.has(item.index))
  const tick = (index: number, on: boolean) =>
    setUnticked((s) => {
      const next = new Set(s)
      if (on) next.delete(index)
      else next.add(index)
      return next
    })

  const refresh = () => client.invalidateQueries({ queryKey: inboxEmailsQuery.queryKey })
  const ignore = useMutation({ mutationFn: () => ignoreEmail(email.id), onSuccess: refresh })

  const needTrip = () => {
    setTripError(true)
    ;(picker.current ?? createLink.current)?.focus()
  }

  const record = (index: number, sent: ConfirmBooking, booking: ConfirmedBooking, withTotal: boolean) => {
    const number = String(sent.details.flight_number ?? sent.details.train_number ?? sent.details.line ?? sent.details.route_number ?? '')
    onAdded({
      index,
      tripId: booking.trip_id ?? tripId,
      tripTitle: trips.find((x) => x.id === (booking.trip_id ?? tripId))?.title ?? '',
      bookingId: booking.id,
      type: sent.type,
      name: number || sent.provider || typeLabel(sent.type),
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
    const indexes = ticked.map((item) => item.index)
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
    if (!bookings) setRejected((n) => n + 1)
    if (!bookings || Object.keys(bad).length) return
    running.current = true
    setAdding(true)
    const items = withTicketValues(indexes, bookings, inputs)
    const result = await addDrafts(email.id, tripId, items, (item, booking) => {
      const ticket = model.tickets.find((x) => x.legs.some((l) => l.draft.index === item.index))
      record(item.index, item.booking, booking, !!ticket && ticket.price.kind !== 'per_leg' && item.booking.price_minor !== null)
    })
    if (result.error) setError(failureMessage(result.error))
    await refresh()
    if (result.added) await sync()
    running.current = false
    setAdding(false)
    // the button was disabled meanwhile, so focus may be lost; nothing to do once the card is gone
    const card = cardRef.current
    if (card && (document.activeElement === document.body || card.contains(document.activeElement))) {
      // the error sits by the button, far below the status on a phone; the status is announced on its own
      if (result.error) setFailed((n) => n + 1)
      else (result.added ? statusBox.current : card)?.focus()
    }
  }

  // after the rows with errors have opened; focus also scrolls there
  useEffect(() => {
    if (rejected) cardRef.current?.querySelector<HTMLElement>('.legrow [role="alert"]')?.focus()
  }, [rejected, cardRef])
  useEffect(() => {
    if (failed) errorBox.current?.focus()
  }, [failed])

  const isFile = email.kind === 'file'
  const name = isFile ? (email.file_name ?? t('importedFile')) : email.subject
  // judged on all drafts, so the title does not change while legs are added
  const whole = buildImportModel(legs.imported.map((d) => ({ ...d, confirmed_booking_id: null, dismissed: false })))
  const journeys = whole.tickets.length === 1 && !whole.singles.length ? whole.tickets[0].journeys : []
  const places = journeys.length ? { from: journeys[0].from.name, to: journeys[0].to.name } : null
  const route =
    places?.from && places.to && (journeys.length === 1 || journeys[0].direction)
      ? t(journeys.length === 1 ? 'card.route' : 'card.routeBack', places)
      : null
  // a file with one booking and nothing else is headed by it
  const sole = !whole.tickets.length && whole.singles.length === 1 ? legs.leg(whole.singles[0].index) : null
  const soleOpen = !!sole && model.singles.length === 1
  const heading = route ?? (sole ? singleName(sole) : null)
  const received = formatDateRange(calendarDate(email.received_at), null)
  const providers = [...new Set(email.drafts.map((d) => d.provider).filter(Boolean))].join(', ')
  const meta = [
    route && providers,
    sole?.values.provider.trim() && typeLabel(sole.values.type),
    heading && (isFile ? email.file_name : email.subject),
    isFile ? (heading ? !email.file_name && t('importedFile') : email.file_name && t('importedFile')) : email.sender,
    received,
  ]
    .filter(Boolean)
    .join(' · ')

  // the button names what it adds: "flights" for legs of one kind, "hotel" for one booking, else "bookings"
  const named = ticked.length ? ticked : openItems
  const first = named[0]?.type
  const transportKind = kindOf(named)
  const addLabel = !transportKind && named.length === 1
    ? t(`addOne.${first as 'accommodation' | 'campsite' | 'car_rental' | 'activity' | 'other'}`)
    : ticked.length
      ? t(`add.${transportKind ?? 'booking'}`, { count: ticked.length })
      : t(`addNone.${transportKind ?? 'booking'}`)
  // what has no dates can neither fit nor not
  const dated = [...shown.tickets.flatMap((x) => x.journeys.map(journeyNow)), ...singles.map(singleDates)].filter((x) => x.startDate || x.endDate)
  const fits = trip ? dated.map((x) => tripFit(x, trip)) : []
  const range = trip ? formatDateRange(trip.start_date, trip.end_date) : null
  // added bookings leave the card, so say what happened to them
  const addedByTrip = byTrip(added?.items ?? [])
  const singleRows = singles.length > 0 && (
    <ul className="importcard__legs importcard__singles">
      {singles.map((single) => (
        <SingleBooking
          key={single.draft.index}
          tripId={tripId}
          leg={single}
          trip={trip}
          sole={soleOpen}
          selected={!unticked.has(single.draft.index)}
          disabled={adding}
          onSelectedChange={(on) => tick(single.draft.index, on)}
        />
      ))}
    </ul>
  )

  // code and price have their own block below the journeys, so say whose they are when there is more than one thing
  const captioned = shown.tickets.length > 1 || (shown.tickets.length > 0 && singles.length > 0)
  const ticketRoute = (ticket: Ticket) =>
    t('card.route', { from: ticket.journeys[0].from.name ?? t('leg.unknownPlace'), to: ticket.journeys[0].to.name ?? t('leg.unknownPlace') })

  const head = (
    <header key="head" className="importcard__head">
      {sole && <SingleHead type={sole.values.type} />}
      <div className="import__head">
        <h2 id={titleId} className="import__subject">
          {heading ?? name}
        </h2>
        <p className="bookings__meta">{meta}</p>
        {notice}
      </div>
    </header>
  )

  const tripBlock = (
    <div key="trip" className="importcard__trip">
      {trips.length === 0 ? (
        <div className="importcard__notrip">
          <p>{t('noTrip.text')}</p>
          <p className="importcard__notrip-hint">{t('noTrip.hint')}</p>
          <Link ref={createLink} to="/" search={{ new: true }} className="importcard__notrip-link">
            {t('noTrip.create')}
          </Link>
        </div>
      ) : (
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
      )}
      {tripError && trips.length === 0 && (
        <p role="alert" className="bookings__notice">
          {t('noTrip.alert')}
        </p>
      )}
      {tripError && trips.length > 0 && (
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
      {/* always there, so that what is filled in later is announced */}
      <div ref={statusBox} role="status" tabIndex={-1} className="importcard__status">
        {addedByTrip.map((items) => (
          <p key={items[0].tripId} className="importcard__fits">
            {addedText(t, items)}
          </p>
        ))}
        {addedByTrip.length > 0 && openItems.length > 0 && (
          <p className="bookings__meta">{t(`left.${kindOf(openItems) ?? 'booking'}`, { count: openItems.length })}</p>
        )}
      </div>
      <MissingOriginalNotice items={added?.items ?? []} />
    </div>
  )

  const body = (
    <div key="body" className="importcard__body">
      {shown.tickets.map((ticket) => (
        <Fragment key={ticketKey(ticket)}>
          {ticket.journeys.map((journey) => (
            <JourneyView
              key={journey.legs[0].draft.index}
              journey={journeyNow(journey)}
              cardTitle={route}
              legs={legs}
              trip={trip}
              unticked={unticked}
              disabled={adding}
              onTick={tick}
            />
          ))}
        </Fragment>
      ))}
      {singleRows}
    </div>
  )

  const ignoreButton = (
    <button key="ignore" type="button" className="bookings__button bookings__button--quiet" disabled={!online || adding || ignore.isPending} onClick={() => ignore.mutate()}>
      {isFile ? t('ignoreFile') : t('ignore')}
    </button>
  )
  const addButton = openItems.length > 0 && (
    <button key="add" type="button" className="bookings__button importcard__add" disabled={!online || adding || !ticked.length} onClick={() => void addTicked()}>
      {addLabel}
    </button>
  )

  const summary = (
    <div key="summary" className="importcard__summary">
      {shown.tickets.map((ticket) => {
        const key = ticketKey(ticket)
        return (
          <TicketFacts
            key={key}
            ticket={ticket}
            caption={captioned ? ticketRoute(ticket) : null}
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
        )
      })}
      {soleOpen && <SinglePrice leg={singles[0]} />}
      {error && (
        <p ref={errorBox} role="alert" tabIndex={-1} className="bookings__notice">
          {error}
        </p>
      )}
      {/* the wide column has Add above Ignore; the order in the DOM follows what is seen */}
      <div className="importcard__actions">{desktop ? [addButton, ignoreButton] : [ignoreButton, addButton]}</div>
      {ignore.isError && (
        <p role="alert" className="bookings__notice">
          {failureMessage(ignore.error)}
        </p>
      )}
    </div>
  )

  // Wide: the bookings on the left, the summary column after them. Narrow: the trip comes first, except for a card
  // with one booking, which is its own head. Keyed, so crossing the breakpoint only moves the blocks.
  return <KeepFocus layout={desktop}>{desktop || soleOpen ? [head, body, tripBlock, summary] : [head, tripBlock, body, summary]}</KeepFocus>
}

/** Moving a block in the DOM drops the focus inside it; give it back when the layout changes. */
class KeepFocus extends Component<{ layout: boolean; children: ReactNode }> {
  getSnapshotBeforeUpdate(previous: { layout: boolean }) {
    return previous.layout === this.props.layout ? null : document.activeElement
  }

  componentDidUpdate(_props: unknown, _state: unknown, focused: Element | null) {
    if (focused instanceof HTMLElement && focused.isConnected && focused !== document.activeElement) focused.focus({ preventScroll: true })
  }

  render() {
    return this.props.children
  }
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
  caption,
  edit,
  open,
  invalid,
  several,
  disabled,
  onEdit,
  onOpen,
}: {
  ticket: Ticket
  /** The ticket's route, when the block alone does not say which ticket it is. */
  caption: string | null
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
  const showPrice = ticket.price.kind === 'total' || (ticket.price.kind === 'none' &&
      (ticket.alreadyConfirmed ? !!ticket.saved?.price : ticket.code !== null || ticket.legs.length === 1))
  const editPrice = showPrice && !ticket.alreadyConfirmed
  const code = edit.code ?? (ticket.saved ? ticket.saved.code : ticket.code) ?? ''
  const { amount, error } = ticketAmount(ticket, edit)
  const stored = storedTotal(ticket)
  const type = ticket.legs[0].draft.type
  const kind = ticket.legs.every((l) => l.draft.type === type) ? type : 'booking'
  const label = [editPrice ? t('ticket.editBoth') : t('ticket.editCode'), several && code].filter(Boolean).join(' ')

  return (
    <div className="importcard__ticket" role={caption ? 'group' : undefined} aria-label={caption ?? undefined}>
      {caption && <p className="bookings__meta">{caption}</p>}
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
