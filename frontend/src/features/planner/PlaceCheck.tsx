import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useFormatters } from '../../shared/i18n'
import { haversine } from '../trips/day/optimiseOrder'
import { type PickTarget, pickPlace, type PlaceCheckFields, type PlannerRun, runsQuery } from './api'

interface Point {
  longitude?: number | null
  latitude?: number | null
}

/**
 * "Check this place" for one flagged stop, stay or lodging: the reason and the stored alternatives.
 * Editors pick one (the run query takes the updated proposal); viewers only see the badge. Never
 * blocks applying.
 */
export function PlaceCheck({
  tripId,
  runId,
  item,
  name,
  target,
  canEdit,
}: {
  tripId: string
  runId: string
  item: PlaceCheckFields & Point
  /** The flagged item's name, so each list says which item its buttons replace. */
  name: string
  target: PickTarget
  canEdit: boolean
}) {
  const { t } = useTranslation('planner')
  const { formatNumber } = useFormatters()
  const client = useQueryClient()
  const pick = useMutation({
    mutationFn: (placeId: string) => pickPlace(tripId, runId, target, placeId),
    onSuccess: (updated) =>
      client.setQueryData<PlannerRun[]>(runsQuery(tripId).queryKey, (all) => (all ?? []).map((r) => (r.id === updated.id ? updated : r))),
  })
  if (!item.check_place) return null
  const alternatives = item.alternatives ?? []
  const from = item.longitude != null && item.latitude != null ? { longitude: item.longitude, latitude: item.latitude } : null
  const distance = (alt: Point & { longitude: number; latitude: number }) => {
    if (!from) return null
    const km = haversine({ id: '', ...from }, { id: '', ...alt }) / 1000
    return t('proposal.placeCheck.distance', { km: formatNumber(km < 10 ? Math.round(km * 10) / 10 : Math.round(km)) })
  }
  return (
    <div className="planner__check">
      <span className="planner__issue" data-severity="warning">
        {t(`proposal.placeCheck.${item.check_place}`)}
      </span>
      {canEdit && alternatives.length > 0 && (
        <ul className="planner__alternatives" aria-label={t('proposal.placeCheck.alternatives', { name })}
          aria-busy={pick.isPending}>
          {alternatives.map((alt) => (
            <li key={alt.place_id}>
              <button type="button" className="planner__alternative" disabled={pick.isPending} onClick={() => pick.mutate(alt.place_id)}>
                <span className="planner__stop-name">{alt.name}</span>
                <span className="planner__stop-meta">{[alt.country, distance(alt)].filter(Boolean).join(' · ')}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {pick.isError && (
        <p role="alert" className="planner__error">
          {t('proposal.placeCheck.pickFailed')}
        </p>
      )}
    </div>
  )
}
