/**
 * One transport leg of the import review: a read-only summary with a checkbox, edited in place.
 * `useLegs` holds the edits of all legs, so they survive a leg moving between journeys.
 */
import { placeNameOfRow } from "../../../shared/places/placeName";
import { TriangleAlert } from 'lucide-react'
import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { i18n, useFormatters } from '../../../shared/i18n'
import { db } from '../../../shared/offline/db'
import { useLive } from '../../../shared/offline/useLive'
import { useDesktopLayout } from '../../../shared/styles/layout'
import { DETAIL_FIELDS, formatPrice, isBookingType, parsePrice, typeLabel, type Booking, type DetailField } from '../api'
import {
  bookingErrorText,
  buildBookingInput,
  cachePickedPlace,
  initialBookingValues,
  resolveBooking,
  type BookingContext,
  type BookingValues,
  type DraftPlace,
} from '../bookingValues'
import { allZones, zonedLocalToIso } from '../dates'
import { LODGING_BOOKING_TYPES } from '../lodging'
import { isTransport } from '../transport'
import { TransportPlaces, type PlaceValue } from '../TransportPlaces'
import type { ConfirmBooking, Draft } from './api'
import { buildImportModel, legOf, type DraftInput } from './journey'
import '../bookings.css'
import './import.css'

const NUMBER_KEYS = ['flight_number', 'train_number', 'line', 'route_number']

const NOTE_CODES = [
  'time_assumed_utc',
  'time_not_understood',
  'time_out_of_range',
  'time_zone_unknown',
  'ends_before_start',
  'price_not_understood',
  'details_incomplete',
]
const FIELD_NOTES = ['time_assumed_utc', 'time_not_understood', 'time_out_of_range', 'time_zone_unknown']
const NOTE_FIELDS = ['starts_at', 'ends_at']

/** The translated text of a server note code; an unknown code or field gives a generic note, never the raw code. */
export function noteText(t: TFunction<'bookingImport'>, note: { code: string; params?: Record<string, string> }): string {
  if (!NOTE_CODES.includes(note.code)) return t('note.unknown')
  const field = note.params?.field
  if (FIELD_NOTES.includes(note.code) && !(field && NOTE_FIELDS.includes(field))) return t('note.unknown')
  return t(`note.${note.code}`, { field: field ? t(`note.field.${field}`) : '' })
}

/** "9 h", "45 min", "4 h 45 min". Not reactive on its own: the calling component must use `useTranslation`. */
export function durationText(minutes: number): string {
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  if (!h) return i18n.t('bookingImport:leg.minutes', { m })
  return m ? i18n.t('bookingImport:leg.hoursMinutes', { h, m }) : i18n.t('bookingImport:leg.hours', { h })
}

/** The booking a draft stands for, as the form state starts from it. */
function draftInitial(draft: Draft): Partial<Booking> {
  return {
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
  }
}

/** The times the server read as UTC for lack of a zone: their UTC clock is what the booking states. */
function printedTimes(draft: Draft): { start: boolean; end: boolean } {
  const noted = (field: string) => (draft.note_codes ?? []).some((n) => n.code === 'time_assumed_utc' && n.params?.field === field)
  return { start: noted('starts_at'), end: noted('ends_at') }
}

/** A draft as the review shows it; `unzoned` as in `DraftInput`. */
type ReviewDraft = Draft & { unzoned?: DraftInput['unzoned'] }

export interface LegState {
  /** The draft with the edits applied, except price and currency: those are only in `values` and the `validate` payload. */
  draft: ReviewDraft
  values: BookingValues
  context: BookingContext
  /** The ticket's legs have different prices, so each leg keeps and edits its own. */
  perLegPrice: boolean
  open: boolean
  error: string | null
  set: (patch: Partial<BookingValues>) => void
  cache: (place: PlaceValue | null) => void
  /** Open, or close if the values can be saved (else stay open with the error). True when it closed. */
  toggle: () => boolean
  /** Set by closing this leg: its row (which the regrouping may have moved or mounted anew) takes the focus. */
  focusPending: RefObject<number | null>
}

export interface Legs {
  /**
   * All drafts with the edits applied (same order), for `buildImportModel`. An edited price or currency is not applied
   * here, only in the leg's `values` and the `validate` payload.
   */
  drafts: Draft[]
  /** The drafts as imported, without any edit, with their printed times read like those in `drafts`. */
  imported: Draft[]
  /**
   * What to group into journeys: `drafts`, but as they were when the first transport panel opened while one is open, so
   * that no row moves (and no input is remounted) under the user's hands.
   */
  grouping: Draft[]
  leg: (index: number) => LegState
  /**
   * The confirm payloads of these legs, in the given order; null when any cannot be saved, and those open with their
   * error. Without per-leg prices `price_minor` and `currency` are null: the caller puts the ticket total on one leg.
   * `confirmation_code` is the draft's own.
   */
  validate: (indexes: number[]) => ConfirmBooking[] | null
}

export function useLegs(drafts: Draft[], { tripId }: { tripId: string }): Legs {
  const [edits, setEdits] = useState<Record<number, BookingValues>>({})
  const [open, setOpen] = useState<Record<number, boolean>>({})
  const [checked, setChecked] = useState<Record<number, boolean>>({})
  const [settled, setSettled] = useState<Draft[]>([])
  const focusPending = useRef<number | null>(null)
  const placeIds = [...new Set(drafts.flatMap((d) => [d.start_place_id, d.end_place_id]).filter((id): id is string => !!id))]
  const local = useLive(async () => {
    const rows = await db.places.bulkGet(placeIds)
    return new Map(
      rows.flatMap((r) => (r ? [[r.id, { id: r.id, name: placeNameOfRow(r), timezone: (r.timezone as string | null | undefined) ?? null }]] : [])),
    )
  }, [placeIds.join(',')])
  // judged on the drafts as imported, so editing a price never turns per-leg prices into a total
  const { tickets } = buildImportModel(drafts)
  const legIndexes = (wanted: (kind: string) => boolean) =>
    new Set(tickets.filter((ticket) => wanted(ticket.price.kind)).flatMap((ticket) => ticket.legs.map((l) => l.draft.index)))
  const perLeg = legIndexes((kind) => kind === 'per_leg')
  // legs whose price is the ticket's; single bookings are in no ticket and keep their own
  const shared = legIndexes((kind) => kind !== 'per_leg')

  const byIndex = (index: number) => drafts.find((d) => d.index === index)!
  const storedPlace = (id: string | null, resolved: DraftPlace | null | undefined) => (id ? (local?.get(id) ?? resolved ?? null) : (resolved ?? null))
  const contextOf = (draft: Draft): BookingContext => ({
    initial: draftInitial(draft),
    storedStart: storedPlace(draft.start_place_id, draft.start_place),
    storedEnd: storedPlace(draft.end_place_id, draft.end_place),
    stopZone: null,
    printedTimes: printedTimes(draft),
  })
  const valuesOf = (draft: Draft): BookingValues => {
    const values = edits[draft.index] ?? initialBookingValues(draftInitial(draft))
    return shared.has(draft.index) ? { ...values, price: '' } : values
  }

  function payload(draft: Draft): { booking: ConfirmBooking; error?: never } | { error: string; booking?: never } {
    const context = contextOf(draft)
    const built = buildBookingInput(valuesOf(draft), context)
    if (built.error) return { error: bookingErrorText(built.error) }
    const { input } = built
    // only a place the user picked or cleared is in the input; an untouched one keeps what the import resolved,
    // unless the type changed to one whose form does not show that place
    const changed = input.type !== context.initial?.type
    const transport = isTransport({ type: input.type })
    const keep = (id: string | null, shown: boolean) => (!changed || shown ? id : null)
    return {
      booking: {
        ...input,
        start_place_id:
          input.start_place_id !== undefined ? input.start_place_id : keep(draft.start_place_id, transport || LODGING_BOOKING_TYPES.includes(input.type)),
        end_place_id: input.end_place_id !== undefined ? input.end_place_id : keep(draft.end_place_id, transport),
      },
    }
  }

  function edited(draft: Draft, edit: BookingValues | null | undefined = edits[draft.index]): ReviewDraft {
    const printed = printedTimes(draft)
    // a printed time is no instant yet: it becomes one in the zone that applies, like an edited draft
    const values = edit ?? (printed.start || printed.end ? initialBookingValues(draftInitial(draft)) : undefined)
    if (!values) return draft
    const { from, to, starts, ends, startZone, endZone, unzoned } = resolveBooking(values, contextOf(draft))
    const place = (v: PlaceValue | null) => (v ? { id: v.id, name: v.name, timezone: v.timezone } : null)
    return {
      ...draft,
      starts_at: starts ? zonedLocalToIso(starts, startZone) : null,
      ends_at: ends ? zonedLocalToIso(ends, endZone) : null,
      start_location: values.pickedFrom !== undefined ? (values.pickedFrom?.name ?? null) : draft.start_location,
      end_location: values.pickedTo !== undefined ? (values.pickedTo?.name ?? null) : draft.end_location,
      start_place_id: values.pickedFrom !== undefined ? (values.pickedFrom?.id ?? null) : draft.start_place_id,
      end_place_id: values.pickedTo !== undefined ? (values.pickedTo?.id ?? null) : draft.end_place_id,
      start_place: place(from),
      end_place: place(to),
      timezone: startZone,
      details: values.details,
      unzoned,
    }
  }

  const frozen = drafts.some((d) => open[d.index] && !d.confirmed_booking_id && !d.dismissed && isTransport(d))
  const settle = () => {
    if (!frozen) setSettled(drafts.map((d) => edited(d)))
  }
  const grouping = drafts.map((d) => {
    const before = frozen ? settled.find((s) => s.index === d.index) : undefined
    return before ? { ...before, confirmed_booking_id: d.confirmed_booking_id, dismissed: d.dismissed } : edited(d)
  })

  return {
    drafts: drafts.map((d) => edited(d)),
    imported: drafts.map((d) => edited(d, null)),
    grouping,
    leg: (index) => {
      const draft = byIndex(index)
      return {
        draft: edited(draft),
        values: valuesOf(draft),
        context: contextOf(draft),
        perLegPrice: perLeg.has(index),
        open: !!open[index],
        error: checked[index] ? (payload(draft).error ?? null) : null,
        set: (patch) => setEdits((e) => ({ ...e, [index]: { ...(e[index] ?? initialBookingValues(draftInitial(draft))), ...patch } })),
        cache: (place) => {
          if (place?.result) cachePickedPlace(tripId, place.result)
        },
        toggle: () => {
          if (!open[index]) {
            settle()
            setOpen((o) => ({ ...o, [index]: true }))
            return false
          }
          setChecked((c) => ({ ...c, [index]: true }))
          if (payload(draft).error) return false
          focusPending.current = index
          setOpen((o) => ({ ...o, [index]: false }))
          return true
        },
        focusPending,
      }
    },
    validate: (indexes) => {
      const results = indexes.map((index) => ({ index, ...payload(byIndex(index)) }))
      const bad = results.filter((r) => r.error)
      if (!bad.length) return results.map((r) => r.booking!)
      const flags = Object.fromEntries(bad.map((r) => [r.index, true]))
      setChecked((c) => ({ ...c, ...flags }))
      settle()
      setOpen((o) => ({ ...o, ...flags }))
      return null
    },
  }
}

interface Props {
  leg: LegState
  selected: boolean
  onSelectedChange: (selected: boolean) => void
  /** While the legs are being added. */
  disabled?: boolean
}

export function LegRow({ leg, selected, onSelectedChange, disabled }: Props) {
  const { t } = useTranslation(['bookingImport', 'bookings'])
  const { formatTime } = useFormatters()
  const desktop = useDesktopLayout()
  const panelId = useId()
  const editButton = useRef<HTMLButtonElement>(null)
  const { draft, values, open, error, focusPending } = leg
  useLayoutEffect(() => {
    if (focusPending.current !== draft.index) return
    focusPending.current = null
    editButton.current?.focus()
  })
  const summary = legOf(draft)
  const number = NUMBER_KEYS.map((k) => (DETAIL_FIELDS[values.type].some((f) => f.key === k) ? values.details[k]?.trim() : '')).find(Boolean)
  const name = number || typeLabel(draft.type)
  const from = summary.from.name ?? t('leg.unknownPlace')
  const to = summary.to.name ?? t('leg.unknownPlace')
  const time = (iso: string | null, zone: string | null) => (iso ? formatTime(iso, zone) : t('leg.unknownTime'))
  const minor = leg.perLegPrice && values.price.trim() ? parsePrice(values.price, values.currency) : null
  const duration = summary.durationMinutes === null ? '' : durationText(summary.durationMinutes)
  const price = minor === null ? '' : formatPrice(minor, values.currency.trim().toUpperCase())
  // one line per leg on a wide screen has the number and the duration in their own places
  const meta = [!desktop && number, !desktop && duration, price, !selected && t('leg.notSelected')].filter(Boolean).join(' · ')
  const departure = <span className="legrow__time">{time(summary.startsAt, summary.startZone)}</span>
  const arrival = <span className="legrow__time">{time(summary.endsAt, summary.endZone)}</span>
  const offset = summary.dayOffset !== 0 && (
    <>
      {' '}
      <span className="legrow__offset" aria-hidden="true">
        {summary.dayOffset > 0 ? t('bookings:list.dayOffset', { n: summary.dayOffset }) : summary.dayOffset}
      </span>
      <span className="visually-hidden">
        {summary.dayOffset > 0 ? t('bookings:list.nextDay', { count: summary.dayOffset }) : t('leg.previousDay')}
      </span>
    </>
  )
  const warnings = [...(draft.note_codes ?? []).map((n) => noteText(t, n)), ...draft.notes]

  return (
    <li className="legrow" data-selected={selected}>
      <div className="legrow__main">
        <label className="legrow__pick">
          <input type="checkbox" checked={selected} disabled={disabled} aria-label={t('leg.pick', { name, from, to })} onChange={(e) => onSelectedChange(e.target.checked)} />
        </label>
        {desktop ? (
          <div className="legrow__summary legrow__summary--line">
            <span className="legrow__end">
              {departure}
              <span className="legrow__place">{from}</span>
            </span>
            <span className="legrow__duration">{duration}</span>
            <span className="legrow__end">
              <span>
                {arrival}
                {offset}
              </span>
              <span className="legrow__place">{to}</span>
            </span>
            <span className="legrow__number">{number}</span>
            {meta && <span className="legrow__meta">{meta}</span>}
          </div>
        ) : (
          <div className="legrow__summary">
            {departure}
            <span className="legrow__place">{from}</span>
            {arrival}
            <span className="legrow__place">
              {to}
              {offset}
            </span>
            <span className="legrow__meta">{meta}</span>
          </div>
        )}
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
      {error && (
        <p role="alert" tabIndex={-1} className="bookings__notice">
          {error}
        </p>
      )}
      {open && (
        <LegFields
          id={panelId}
          leg={leg}
          disabled={disabled}
          onDone={leg.toggle}
        />
      )}
    </li>
  )
}

function LegFields({ id, leg, disabled, onDone }: { id: string; leg: LegState; disabled?: boolean; onDone: () => void }) {
  const { t } = useTranslation(['bookingImport', 'bookings'])
  const { values, context, set } = leg
  const [more, setMore] = useState(false)
  const zoneHintId = useId()
  const moreId = useId()
  const { from, to, placeZone, startZone, endZone, starts, ends } = resolveBooking(values, context)
  const fields = DETAIL_FIELDS[values.type]
  const numberField = fields.find((f) => NUMBER_KEYS.includes(f.key))
  const seatField = fields.find((f) => f.key === 'seat')
  const otherFields = fields.filter((f) => f !== numberField && f !== seatField)
  // kept but never sent, so say so
  const unsaved = Object.keys(values.details).filter((k) => !fields.some((f) => f.key === k))
  const zones = allZones()
  const zoneOptions = zones.includes(values.pickedZone) ? zones : [values.pickedZone, ...zones]

  const detail = (f: DetailField) => (
    <label key={f.key} className="booking-form__field">
      <span>{t(`bookings:field.${f.key}`)}</span>
      {f.kind === 'textarea' ? (
        <textarea rows={3} maxLength={f.maxLength} value={values.details[f.key] ?? ''} onChange={(e) => set({ details: { ...values.details, [f.key]: e.target.value } })} />
      ) : (
        <input type="text" maxLength={f.maxLength} value={values.details[f.key] ?? ''} onChange={(e) => set({ details: { ...values.details, [f.key]: e.target.value } })} />
      )}
    </label>
  )

  return (
    <fieldset id={id} className="legrow__panel" disabled={disabled}>
      <div className="legrow__grid">
        {numberField && detail(numberField)}
        <TransportPlaces
          variant="form"
          from={from}
          to={to}
          onFrom={(v) => {
            set({ pickedFrom: v })
            leg.cache(v)
          }}
          onTo={(v) => {
            set({ pickedTo: v })
            leg.cache(v)
          }}
        />
        {seatField && detail(seatField)}
        <label className="booking-form__field legrow__wide">
          <span>{t('leg.departs')}</span>
          <input type="datetime-local" value={starts} onChange={(e) => set({ typedStarts: e.target.value })} />
        </label>
        <label className="booking-form__field legrow__wide">
          <span>{t('leg.arrives')}</span>
          <input type="datetime-local" value={ends} onChange={(e) => set({ typedEnds: e.target.value })} />
        </label>
        {leg.perLegPrice && (
          <>
            <label className="booking-form__field">
              <span>{t('bookings:form.price')}</span>
              <input inputMode="decimal" value={values.price} onChange={(e) => set({ price: e.target.value })} />
            </label>
            <label className="booking-form__field">
              <span>{t('bookings:form.currency')}</span>
              <input value={values.currency} maxLength={3} autoCapitalize="characters" onChange={(e) => set({ currency: e.target.value })} />
            </label>
          </>
        )}
        {!placeZone && (
          <label className="booking-form__field">
            <span>{t('bookings:form.timezone')}</span>
            <select value={values.pickedZone} aria-describedby={zoneHintId} onChange={(e) => set({ pickedZone: e.target.value })}>
              {zoneOptions.map((z) => (
                <option key={z} value={z}>
                  {z}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <p className="bookings__hint" id={zoneHintId}>
        {!placeZone
          ? t('bookings:form.timezoneHint')
          : endZone !== startZone
            ? t('bookings:form.zoneFixedEnd', { start: startZone, end: endZone })
            : t('bookings:form.zoneFixed', { zone: startZone })}
      </p>
      {more && (
        <div id={moreId} className="legrow__grid">
          {otherFields.map(detail)}
        </div>
      )}
      {unsaved.length > 0 && <p className="bookings__hint">{t('bookings:form.unsaved', { fields: unsaved.join(', ') })}</p>}
      <div className="legrow__actions">
        <button type="button" className="legrow__link legrow__more" aria-expanded={more} aria-controls={more ? moreId : undefined} onClick={() => setMore(!more)}>
          {t('leg.more')}
        </button>
        <button type="button" className="bookings__button bookings__button--quiet" onClick={onDone}>
          {t('leg.done')}
        </button>
      </div>
    </fieldset>
  )
}
