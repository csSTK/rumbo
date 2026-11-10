import { useEffect, useMemo, useRef, useState } from 'react'
import { db } from '../../shared/offline/db'
import { attachmentBytes, attachmentCount, markTripOffline, unmarkTripOffline } from '../../shared/offline/attachments'
import { useLive } from '../../shared/offline/useLive'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import {
  corridorFingerprint,
  deleteTripTiles,
  downloadTripTiles,
  readTripTiles,
  tileCacheSupported,
  verifyTripTiles,
} from '../map/offlineTiles'
import type { RouteLine } from '../map/TripMap'
import { MAX_TILES, planCorridor, type LngLat } from '../map/tiles'
import './offline-map.css'

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(bytes < 10 * 1024 ** 2 ? 1 : 0)} MB`
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`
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
  | { kind: 'downloading'; done: number; total: number }
  | { kind: 'failed' }
  | { kind: 'ticketsFailed' }

/** "Make available offline": downloads the map tiles around this trip's routes and stops, and keeps its booking tickets on the device. */
export function OfflineMapControl({ tripId, routes, points, ready: inputsReady = false }: Props) {
  const online = useOnlineStatus()
  const stored = useLive(
    async () => ({
      trip: await readTripTiles(tripId),
      ticketBytes: await attachmentBytes(tripId),
      tickets: await attachmentCount(tripId),
      marked: (await db.offline_trips.get(tripId)) !== undefined,
    }),
    [tripId],
  )
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const [device, setDevice] = useState<{ usage: number; quota: number } | null>(null)
  const abort = useRef<AbortController | null>(null)
  const plan = useMemo(() => planCorridor(routes.map((r) => r.coordinates), points), [routes, points])
  const info = stored?.trip
  // Local data only: the corridor of the current stops/routes against the one that was downloaded.
  const outdated =
    inputsReady && info?.complete === true && info.fingerprint !== undefined && info.fingerprint !== corridorFingerprint(plan)

  useEffect(() => () => abort.current?.abort(), [])
  // A map downloaded before tickets were kept: mark the trip so its tickets are stored too.
  const complete = info?.complete === true
  const marked = stored?.marked
  useEffect(() => {
    if (complete && marked === false) void markTripOffline(tripId)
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
    const controller = new AbortController()
    abort.current = controller
    setPhase({ kind: 'downloading', done: 0, total: plan.count })
    // The tickets do not depend on the map: they are stored even if the tile download fails.
    const ticketRun = markTripOffline(tripId).catch(() => ({ failed: 1 }))
    try {
      await downloadTripTiles(tripId, plan, {
        signal: controller.signal,
        onProgress: (done, total) => setPhase({ kind: 'downloading', done, total }),
      })
      const tickets = await ticketRun
      setPhase(tickets.failed > 0 ? { kind: 'ticketsFailed' } : { kind: 'idle' })
    } catch (error) {
      const cancelled = error instanceof DOMException && error.name === 'AbortError'
      await ticketRun
      setPhase(cancelled ? { kind: 'idle' } : { kind: 'failed' })
    } finally {
      abort.current = null
    }
  }
  const remove = async () => {
    // Sequential: unmarking first would let the mount effect re-mark a still-complete trip and re-download its tickets.
    await deleteTripTiles(tripId)
    await unmarkTripOffline(tripId)
    setPhase({ kind: 'idle' })
  }

  const downloading = phase.kind === 'downloading'
  const ready = info?.complete === true
  const tooLarge = plan.overCap
  const empty = plan.count === 0
  const blocked = !inputsReady || !online || tooLarge || empty || downloading
  const hint = !online
    ? 'Connect to the internet to download the map.'
    : !inputsReady
      ? null
      : empty
      ? 'Add a stop to make this trip’s map available offline.'
      : tooLarge
        ? `This trip’s area is too large to store (${plan.count.toLocaleString('en')} tiles, limit ${MAX_TILES.toLocaleString('en')}). Shorten the route or split it into trips.`
        : null

  return (
    <div className="offline-map">
      {ready && !downloading && (
        <p className="offline-map__status" aria-live="polite">
          Available offline ·{' '}
          <span className="offline-map__figure">{formatBytes(info.bytes + (stored.ticketBytes ?? 0))}</span>
          {stored.tickets > 0 && (
            <>
              , <span className="offline-map__figure">{stored.tickets === 1 ? '1 ticket' : `${stored.tickets} tickets`}</span>
            </>
          )}
        </p>
      )}
      {downloading && (
        <div className="offline-map__progress">
          <progress
            aria-label="Downloading offline map"
            max={phase.total}
            value={phase.done}
          />
          <span className="offline-map__figure">
            {phase.done.toLocaleString('en')} of {phase.total.toLocaleString('en')} tiles
          </span>
        </div>
      )}
      {!ready && !downloading && !hint && inputsReady && (
        <p className="offline-map__status">
          <span className="offline-map__figure">{plan.count.toLocaleString('en')} tiles</span>, about{' '}
          <span className="offline-map__figure">{formatBytes(plan.estimatedBytes)}</span>
        </p>
      )}
      {ready && outdated && !downloading && (
        <p className="offline-map__outdated" role="status">
          Offline map outdated · stops or routes changed since it was downloaded.
        </p>
      )}
      {phase.kind === 'failed' && (
        <p role="alert" className="offline-map__error">
          The download failed. Your progress is kept.
        </p>
      )}
      {phase.kind === 'ticketsFailed' && (
        <p role="alert" className="offline-map__error">
          Some tickets could not be downloaded. They are retried when you are back online.
        </p>
      )}
      {hint && <p className="offline-map__hint">{hint}</p>}
      <div className="offline-map__actions">
        {!ready && (
          <button type="button" className="offline-map__button" disabled={blocked} onClick={() => void download()}>
            {info && !info.complete && !downloading ? 'Resume download' : 'Make available offline'}
          </button>
        )}
        {ready && outdated && !downloading && (
          <button type="button" className="offline-map__button" disabled={blocked} onClick={() => void download()}>
            Update offline map
          </button>
        )}
        {downloading && (
          <button type="button" className="offline-map__button offline-map__button--quiet" onClick={() => abort.current?.abort()}>
            Cancel
          </button>
        )}
        {info && !downloading && (
          <button type="button" className="offline-map__button offline-map__button--quiet" onClick={() => void remove()}>
            Remove offline map
          </button>
        )}
      </div>
      {device && (
        <p className="offline-map__hint">
          Device storage: {formatBytes(device.usage)} of {formatBytes(device.quota)} used
        </p>
      )}
    </div>
  )
}

interface TicketsOnlyProps {
  tripId: string
  online: boolean
  stored: { ticketBytes: number; tickets: number; marked: boolean }
}

/** Browsers without Cache Storage cannot keep map tiles, but can still keep the booking tickets. */
function TicketsOnly({ tripId, online, stored }: TicketsOnlyProps) {
  const [failed, setFailed] = useState(false)
  return (
    <div className="offline-map">
      {stored.marked && (
        <p className="offline-map__status" aria-live="polite">
          Tickets available offline ·{' '}
          <span className="offline-map__figure">{formatBytes(stored.ticketBytes)}</span>
          {stored.tickets > 0 && (
            <>
              , <span className="offline-map__figure">{stored.tickets === 1 ? '1 ticket' : `${stored.tickets} tickets`}</span>
            </>
          )}
        </p>
      )}
      {failed && (
        <p role="alert" className="offline-map__error">
          Some tickets could not be downloaded. They are retried when you are back online.
        </p>
      )}
      {!online && !stored.marked && <p className="offline-map__hint">Connect to the internet to download tickets.</p>}
      <div className="offline-map__actions">
        {stored.marked ? (
          <button type="button" className="offline-map__button offline-map__button--quiet" onClick={() => void unmarkTripOffline(tripId)}>
            Remove offline tickets
          </button>
        ) : (
          <button
            type="button"
            className="offline-map__button"
            disabled={!online}
            onClick={() => void markTripOffline(tripId).then((r) => setFailed(r.failed > 0))}
          >
            Make tickets available offline
          </button>
        )}
      </div>
    </div>
  )
}
