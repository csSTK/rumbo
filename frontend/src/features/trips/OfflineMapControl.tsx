import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import '../../shared/ui/switch.css'
import { currentFormatters, useFormatters } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import type { ReconcileResult } from '../../shared/offline/attachments'
import {
  attachmentBytes,
  attachmentCount,
  keepTicketsFlag,
  keepTicketsOffline,
  stopKeepingTickets,
  markTripOffline,
  TICKETS_WARN_BYTES,
  ticketsQuotaFlag,
  unmarkTripOffline,
} from '../../shared/offline/attachments'
import { useLive } from '../../shared/offline/useLive'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import {
  cancelTripDownload,
  corridorFingerprint,
  deleteTripTiles,
  downloadTripTiles,
  getTileDownload,
  readTripTiles,
  subscribeTileDownloads,
  tileDownloadFailed,
  tileCacheSupported,
  verifyTripTiles,
} from '../map/offlineTiles'
import type { RouteLine } from '../map/TripMap'
import { MAX_TILES, planCorridor, type LngLat } from '../map/tiles'
import './offline-map.css'

/** Fixed number of decimals in the active language (1.5 / 1,5). */
function fixed(n: number, digits: number): string {
  return new Intl.NumberFormat(currentFormatters().language, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(n)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${currentFormatters().formatNumber(Math.max(1, Math.round(bytes / 1024)))} KB`
  if (bytes < 1024 ** 3) return `${fixed(bytes / 1024 ** 2, bytes < 10 * 1024 ** 2 ? 1 : 0)} MB`
  return `${fixed(bytes / 1024 ** 3, 1)} GB`
}

interface Props {
  tripId: string
  routes: RouteLine[]
  /** Stop positions, [lon, lat]. */
  points: LngLat[]
  /**
   * True once routes and points are fully loaded from local data. Until then the corridor may be
   * partial, so no outdated hint, estimate or download is offered. Defaults to false.
   */
  ready?: boolean
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'removing' }
  | { kind: 'removeFailed' }
  | { kind: 'ticketsFailed' }
  | { kind: 'ticketsQuota' }
  | { kind: 'makeFailed' }

/** "Make available offline": downloads the map tiles around this trip's routes and stops, and keeps its booking tickets on the device. */
export function OfflineMapControl({ tripId, routes, points, ready: inputsReady = false }: Props) {
  const { t } = useTranslation('trips')
  const { formatNumber } = useFormatters()
  const online = useOnlineStatus()
  const stored = useLive(
    async () => ({
      trip: await readTripTiles(tripId),
      ticketBytes: await attachmentBytes(tripId),
      tickets: await attachmentCount(tripId),
      keep: await keepTicketsFlag(tripId),
      marked: (await db.offline_trips.get(tripId)) !== undefined,
      ticketsQuota: await ticketsQuotaFlag(tripId),
    }),
    [tripId],
  )
  // A download runs in the module registry, so it survives this control unmounting; a failure that happened meanwhile shows on the next visit.
  const live = useSyncExternalStore(subscribeTileDownloads, () => getTileDownload(tripId))
  const registryFailed = useSyncExternalStore(subscribeTileDownloads, () => tileDownloadFailed(tripId))
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const [device, setDevice] = useState<{ usage: number; quota: number } | null>(null)
  const removeRun = useRef(false)
  const keepRun = useRef(false)
  const [keeping, setKeeping] = useState(false)
  const plan = useMemo(() => planCorridor(routes.map((r) => r.coordinates), points), [routes, points])
  const info = stored?.trip
  // Local data only: the corridor of the current stops/routes against the one that was downloaded.
  const outdated =
    inputsReady && info?.complete === true && info.fingerprint !== undefined && info.fingerprint !== corridorFingerprint(plan)

  // A complete map that only the tile template made incomplete reads like an outdated corridor.
  const templateOutdated = info?.complete === false && info.templateChanged === true
  // A map downloaded before tickets were kept: mark the trip so its tickets are stored too.
  const complete = info?.complete === true
  const marked = stored?.marked
  useEffect(() => {
    // A failed re-mark stays unmarked and is retried on the next mount, so nothing is shown for it.
    if (complete && marked === false) void markTripOffline(tripId).catch(() => undefined)
  }, [complete, marked, tripId])
  // The browser may have evicted tiles since the last visit: marks the trip incomplete (resume).
  useEffect(() => {
    if (tileCacheSupported()) void verifyTripTiles(tripId).catch(() => undefined)
  }, [tripId])
  useEffect(() => {
    let live = true
    void navigator.storage?.estimate?.().then((e) => {
      if (live && e.usage !== undefined && e.quota !== undefined) setDevice({ usage: e.usage, quota: e.quota })
    })
    return () => {
      live = false
    }
  }, [info?.bytes, info?.complete, stored?.ticketBytes])

  if (stored === undefined) return null
  if (!tileCacheSupported()) return <TicketsOnly tripId={tripId} online={online} stored={stored} />

  const download = async () => {
    setPhase({ kind: 'idle' })
    // The tickets do not depend on the map: they are stored even if the tile download fails.
    const ticketRun = markTripOffline(tripId).catch((): ReconcileResult => ({ failed: 1 }))
    try {
      await downloadTripTiles(tripId, plan)
      const tickets = await ticketRun
      setPhase(ticketPhase(tickets))
    } catch {
      // Cancel and failure both show from the registry (a failure stays visible until the next download).
      await ticketRun
      setPhase({ kind: 'idle' })
    }
  }
  const remove = async () => {
    if (removeRun.current) return
    removeRun.current = true
    setPhase({ kind: 'removing' })
    try {
      // Sequential: unmarking first would let the mount effect re-mark a still-complete trip and re-download its tickets.
      await deleteTripTiles(tripId)
      await unmarkTripOffline(tripId)
      setPhase({ kind: 'idle' })
    } catch {
      setPhase({ kind: 'removeFailed' })
    } finally {
      removeRun.current = false
    }
  }

  // Local toggle, so viewers can use it too. While the map is stored or downloading it keeps the tickets itself.
  const mapActive = info !== undefined || live !== undefined
  const toggleKeep = async () => {
    if (keepRun.current) return
    keepRun.current = true
    setKeeping(true)
    try {
      if (stored.marked) await stopKeepingTickets(tripId, mapActive)
      else setPhase(ticketPhase(await keepTicketsOffline(tripId)))
    } catch {
      setPhase({ kind: 'ticketsFailed' })
    } finally {
      keepRun.current = false
      setKeeping(false)
    }
  }
  const downloading = live !== undefined
  const removing = phase.kind === 'removing'
  const ready = info?.complete === true
  const tooLarge = plan.overCap
  const empty = plan.count === 0
  const blocked = !inputsReady || !online || tooLarge || empty || downloading
  const hint = !online
    ? t('offline.needsConnection')
    : !inputsReady
      ? null
      : empty
      ? t('offline.needsStop')
      : tooLarge
        ? t('offline.tooLarge', { max: formatNumber(MAX_TILES) })
        : null

  return (
    <div className="offline-map">
      {ready && !downloading && !removing && (
        <p className="offline-map__status" aria-live="polite">
          {t('offline.available')} ·{' '}
          <span className="offline-map__figure">{formatBytes(info.bytes + (stored.ticketBytes ?? 0))}</span>
          {stored.tickets > 0 && (
            <>
              , <span className="offline-map__figure">{t('offline.ticket', { count: stored.tickets })}</span>
            </>
          )}
        </p>
      )}
      {live && (
        <div className="offline-map__progress">
          <progress
            aria-label={t('offline.downloadingLabel')}
            max={live.total}
            value={live.done}
          />
          <span className="offline-map__figure">
            {t('offline.progress', { done: formatNumber(live.done), total: formatNumber(live.total) })}
          </span>
        </div>
      )}
      {!ready && !downloading && !removing && !hint && inputsReady && (
        <p className="offline-map__status">
          <span className="offline-map__figure">{t('offline.tiles', { count: plan.count, n: formatNumber(plan.count) })}</span>, {t('offline.about')}{' '}
          <span className="offline-map__figure">{formatBytes(plan.estimatedBytes)}</span>
        </p>
      )}
      {((ready && outdated) || templateOutdated) && !downloading && (
        <p className="offline-map__outdated" role="status">
          {t('offline.outdated')}
        </p>
      )}
      {ready && info.labelsMissing === true && !downloading && (
        <p className="offline-map__outdated" role="status">
          {t('offline.labelsMissing')}
        </p>
      )}
      {removing && (
        <p className="offline-map__status" role="status" aria-live="polite">
          {t('offline.removing')}
        </p>
      )}
      {phase.kind === 'removeFailed' && (
        <p role="alert" className="offline-map__error">
          {t('offline.removeFailed')}
        </p>
      )}
      {registryFailed && !downloading && (
        <p role="alert" className="offline-map__error">
          {t('offline.failed')}
        </p>
      )}
      {phase.kind === 'ticketsFailed' && (
        <p role="alert" className="offline-map__error">
          {t('offline.ticketsFailed')}
        </p>
      )}
      {(phase.kind === 'ticketsQuota' || stored.ticketsQuota) && (
        <p role="alert" className="offline-map__error">
          {t('offline.ticketsQuota')}
        </p>
      )}
      {stored.ticketBytes > TICKETS_WARN_BYTES && (
        <p className="offline-map__hint">{t('offline.ticketsLarge', { size: formatBytes(stored.ticketBytes) })}</p>
      )}
      {hint && <p className="offline-map__hint">{hint}</p>}
      <div className="offline-map__actions">
        {!ready && !removing && !(templateOutdated && !downloading) && (
          <button type="button" className="offline-map__button" disabled={blocked} onClick={() => void download()}>
            {info && !info.complete && !downloading ? t('offline.resume') : t('offline.make')}
          </button>
        )}
        {((ready && (outdated || info.labelsMissing === true)) || templateOutdated) && !downloading && !removing && (
          <button type="button" className="offline-map__button" disabled={blocked} onClick={() => void download()}>
            {t('offline.update')}
          </button>
        )}
        {downloading && (
          <button type="button" className="offline-map__button offline-map__button--quiet" onClick={() => cancelTripDownload(tripId)}>
            {t('offline.cancel')}
          </button>
        )}
        {(info || phase.kind === 'removeFailed') && !downloading && !removing && (
          <button type="button" className="offline-map__button offline-map__button--quiet" onClick={() => void remove()}>
            {phase.kind === 'removeFailed' ? t('offline.retry') : t('offline.remove')}
          </button>
        )}
      </div>
      <label className="offline-map__switch-row">
        <span>{t('offline.keepTickets')}</span>
        <input
          type="checkbox"
          role="switch"
          aria-describedby="offline-keep-hint"
          className="switch switch--solid"
          checked={stored.marked}
          aria-busy={keeping}
          disabled={keeping || mapActive || removing || (!online && !stored.marked)}
          onChange={() => void toggleKeep()}
        />
      </label>
      <p id="offline-keep-hint" className="offline-map__hint">{mapActive ? t('offline.keepTicketsWithMap') : t('offline.keepTicketsHint')}</p>
      {device && (
        <p className="offline-map__hint">
          {t('offline.storage', { used: formatBytes(device.usage), quota: formatBytes(device.quota) })}
        </p>
      )}
    </div>
  )
}

interface TicketsOnlyProps {
  tripId: string
  online: boolean
  stored: { ticketBytes: number; tickets: number; marked: boolean; ticketsQuota: boolean }
}

function ticketPhase(result: ReconcileResult): Phase {
  if (result.quotaExceeded) return { kind: 'ticketsQuota' }
  return result.failed > 0 ? { kind: 'ticketsFailed' } : { kind: 'idle' }
}

/** Browsers without Cache Storage cannot keep map tiles, but can still keep the booking tickets. */
function TicketsOnly({ tripId, online, stored }: TicketsOnlyProps) {
  const { t } = useTranslation('trips')
  const [outcome, setOutcome] = useState<Phase>({ kind: 'idle' })
  const removeRun = useRef(false)
  const makeRun = useRef(false)
  const removing = outcome.kind === 'removing'
  // A rejected make (e.g. storage busy) shows an error with retry; nothing is marked then.
  const make = async () => {
    if (makeRun.current) return
    makeRun.current = true
    try {
      setOutcome(ticketPhase(await markTripOffline(tripId)))
    } catch {
      setOutcome({ kind: 'makeFailed' })
    } finally {
      makeRun.current = false
    }
  }
  // Sequential like the map remove: one run at a time, the Removing… status until it settles.
  const remove = async () => {
    if (removeRun.current) return
    removeRun.current = true
    setOutcome({ kind: 'removing' })
    try {
      await unmarkTripOffline(tripId)
      setOutcome({ kind: 'idle' })
    } catch {
      setOutcome({ kind: 'removeFailed' })
    } finally {
      removeRun.current = false
    }
  }
  return (
    <div className="offline-map">
      {stored.marked && !removing && (
        <p className="offline-map__status" aria-live="polite">
          {t('offline.ticketsAvailable')} ·{' '}
          <span className="offline-map__figure">{formatBytes(stored.ticketBytes)}</span>
          {stored.tickets > 0 && (
            <>
              , <span className="offline-map__figure">{t('offline.ticket', { count: stored.tickets })}</span>
            </>
          )}
        </p>
      )}
      {removing && (
        <p className="offline-map__status" role="status" aria-live="polite">
          {t('offline.removing')}
        </p>
      )}
      {outcome.kind === 'removeFailed' && (
        <p role="alert" className="offline-map__error">
          {t('offline.removeFailed')}
        </p>
      )}
      {outcome.kind === 'ticketsFailed' && (
        <p role="alert" className="offline-map__error">
          {t('offline.ticketsFailed')}
        </p>
      )}
      {outcome.kind === 'makeFailed' && !stored.marked && (
        <p role="alert" className="offline-map__error">
          {t('offline.makeFailed')}
        </p>
      )}
      {(outcome.kind === 'ticketsQuota' || stored.ticketsQuota) && (
        <p role="alert" className="offline-map__error">
          {t('offline.ticketsQuota')}
        </p>
      )}
      {stored.ticketBytes > TICKETS_WARN_BYTES && (
        <p className="offline-map__hint">{t('offline.ticketsLarge', { size: formatBytes(stored.ticketBytes) })}</p>
      )}
      {!online && !stored.marked && <p className="offline-map__hint">{t('offline.ticketsNeedConnection')}</p>}
      <div className="offline-map__actions">
        {stored.marked ? (
          !removing && (
            <button type="button" className="offline-map__button offline-map__button--quiet" onClick={() => void remove()}>
              {outcome.kind === 'removeFailed' ? t('offline.retry') : t('offline.removeTickets')}
            </button>
          )
        ) : (
          <button type="button" className="offline-map__button" disabled={!online} onClick={() => void make()}>
            {outcome.kind === 'makeFailed' ? t('offline.retry') : t('offline.makeTickets')}
          </button>
        )}
      </div>
    </div>
  )
}
