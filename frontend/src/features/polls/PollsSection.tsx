import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import type { MapMarker } from '../map/TripMap'
import { pollsQuery } from './api'
import { PollCard } from './PollCard'
import { VoteTray } from './VoteTray'
import type { VoteTray as Tray } from './useVoteTray'
import './polls.css'

interface Props {
  tripId: string
  /** The selected day, or null in the trip scope (polls without a day). */
  dayId: string | null
  dayLabel: string
  canEdit: boolean
  tray: Tray
  /** An editor chose 'Start a vote': show the form even before any candidate was added. */
  starting?: boolean
  /** The vote was created: the caller can drop its 'starting' state. */
  onStarted?: () => void
  /** Options of the open polls to draw on the map; empty when unmounted. */
  onMarkers: (markers: MapMarker[]) => void
}

/** Votes of the selected day, or of the trip without a day (and, for a day, the tray that starts a new one). Offline shows the last stored counts read-only. */
export function PollsSection({ tripId, dayId, dayLabel, canEdit, tray, starting = false, onStarted, onMarkers }: Props) {
  const { t } = useTranslation('polls')
  const online = useOnlineStatus()
  const result = useQuery(pollsQuery(tripId, dayId ?? undefined))
  const polls = (result.data ?? []).filter((p) => p.day_id === dayId)

  const open = polls.filter((p) => p.status === 'open')
  const optionKey = open.flatMap((p) => p.options.map((o) => o.id)).join()
  useEffect(() => {
    onMarkers(
      open.flatMap((p) =>
        p.options.map((o) => ({
          id: `poll-${o.id}`,
          placeId: o.place.id,
          name: o.place.name,
          lngLat: [o.place.longitude, o.place.latitude] as [number, number],
          destination: false,
          poi: true,
        })),
      ),
    )
    // The marker set only changes with the options shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [optionKey, onMarkers])
  useEffect(() => () => onMarkers([]), [onMarkers])

  if (polls.length === 0 && (!canEdit || !dayId || (tray.candidates.length === 0 && !starting))) return null
  return (
    <section className="polls" aria-label={t('title')}>
      <h2 className="polls__title">{t('title')}</h2>
      {result.isError && online && (
        <p role="alert" className="day-sheet__notice">
          {t('loadFailed')}
        </p>
      )}
      {polls.map((p) => (
        <PollCard key={p.id} tripId={tripId} poll={p} dayId={dayId} dayLabel={dayLabel} canEdit={canEdit} online={online} />
      ))}
      {canEdit && dayId && <VoteTray tripId={tripId} dayId={dayId} tray={tray} starting={starting} onStarted={onStarted} />}
    </section>
  )
}
