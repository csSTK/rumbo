import { useTranslation } from 'react-i18next'
import type { TransportRow } from '../bookings/transport'
import { type DayHolidays, holidayNames } from '../holidays/api'
import type { Day, PlaceBrief, Stay } from '../trips/api'
import { computeReadiness, isNightCovered } from '../trips/plan/readiness'

export interface TripStatusCardProps {
  days: Day[]
  stays: Stay[]
  /** Transport rows per day id. */
  transport: ReadonlyMap<string, TransportRow[]>
  origin: PlaceBrief | null
  startDate: string | null
  /** Holiday rows kept on this device. */
  holidays: DayHolidays[]
  /** Editors and owners get the actions; viewers read the lines only. */
  canEdit: boolean
  /** The chat cannot take a message right now (offline, answering). */
  disabled: boolean
  /** Opens a day in the planner; without it the day lines have no action. */
  onOpenDay?: (dayId: string) => void
  onSend: (text: string) => void
}

type Line = { key: string; text: string; action?: () => void; sends?: boolean }

/** What is still missing from the trip, from the local store only; each line opens a day or sends a prompt. */
export function TripStatusCard({ days, stays, transport, origin, startDate, holidays, canEdit, disabled, onOpenDay, onSend }: TripStatusCardProps) {
  const { t, i18n } = useTranslation('assistant')
  const readiness = computeReadiness({ days, stays, transport, origin, startDate })
  const ordered = [...days].sort((a, b) => a.position - b.position)
  const numberOf = (dayId: string) => ordered.findIndex((d) => d.id === dayId) + 1
  const lastPosition = ordered.length > 0 ? ordered[ordered.length - 1].position : -1
  const placed = stays.filter((s) => s.days.length > 0).sort((a, b) => Math.min(...a.days.map((d) => d.position)) - Math.min(...b.days.map((d) => d.position)))

  const open = (dayId: string) => (onOpenDay ? () => onOpenDay(dayId) : undefined)
  const send = (key: string) => (canEdit ? () => onSend(t(`status.prompt.${key}`)) : undefined)

  const lines: Line[] = []
  if (!readiness.hasStays) {
    lines.push({ key: 'route', text: t('status.noRoute'), action: send('route'), sends: true })
  }
  for (const s of placed) {
    const openDays = [...s.days].sort((a, b) => a.position - b.position).filter((d) => d.position !== lastPosition && !isNightCovered(d, transport.get(d.id) ?? []))
    if (openDays.length > 0) {
      lines.push({ key: `nights-${s.id}`, text: t('status.nightsOpen', { name: s.place.name, count: openDays.length }), action: open(openDays[0].id) })
    }
  }
  if (readiness.transfersOpen > 0) {
    lines.push({ key: 'transfers', text: t('status.transfersOpen', { count: readiness.transfersOpen }), action: send('transfers'), sends: true })
  }
  const empty = ordered.filter((d) => d.stops.length === 0)
  if (empty.length > 0) lines.push({ key: 'empty', text: t('status.emptyDays', { count: empty.length }), action: open(empty[0].id) })
  for (const row of holidays) {
    const n = numberOf(row.day_id)
    if (n === 0 || row.holidays.length === 0) continue
    const names = [...new Set(row.holidays.flatMap((h) => holidayNames(h, row.country, i18n.language)))].join(', ')
    lines.push({ key: `holiday-${row.day_id}`, text: t('status.holiday', { day: n, names }), action: open(row.day_id) })
  }

  const route = readiness.hasStays ? placed.map((s) => t('status.routeStay', { name: s.place.name, count: s.nights })).join(' · ') : null

  return (
    <section className="chat__status" aria-label={t('status.label')}>
      {route && <p className="chat__status-route">{route}</p>}
      {lines.length === 0 ? (
        <p className="chat__status-done">{t('status.complete')}</p>
      ) : (
        <ul className="chat__status-list">
          {lines.map((line) => (
            <li key={line.key}>
              {line.action ? (
                <button type="button" className="chat__status-line" disabled={line.sends && disabled} onClick={line.action}>
                  <span>{line.text}</span>
                  {line.sends && <span className="chat__sr">{t('status.asksAssistant')}</span>}
                  <span className="chat__status-cue" aria-hidden="true">
                    {line.sends ? '✦' : '›'}
                  </span>
                </button>
              ) : (
                <p className="chat__status-line chat__status-line--plain">{line.text}</p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
