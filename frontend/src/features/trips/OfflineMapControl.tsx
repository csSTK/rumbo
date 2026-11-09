import { useEffect, useMemo, useRef, useState } from 'react'
import { useLive } from '../../shared/offline/useLive'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import {
  deleteTripTiles,
  downloadTripTiles,
  readTripTiles,
  tileCacheSupported,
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
}

type Phase = { kind: 'idle' } | { kind: 'downloading'; done: number; total: number } | { kind: 'failed' }

/** "Make available offline": downloads the map tiles around this trip's routes and stops. */
export function OfflineMapControl({ tripId, routes, points }: Props) {
  const online = useOnlineStatus()
  const stored = useLive(async () => ({ trip: await readTripTiles(tripId) }), [tripId])
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const [device, setDevice] = useState<{ usage: number; quota: number } | null>(null)
  const abort = useRef<AbortController | null>(null)
  const plan = useMemo(() => planCorridor(routes.map((r) => r.coordinates), points), [routes, points])
  const info = stored?.trip

  useEffect(() => () => abort.current?.abort(), [])
  useEffect(() => {
    let live = true
    void navigator.storage?.estimate?.().then((e) => {
      if (live && e.usage !== undefined && e.quota !== undefined) setDevice({ usage: e.usage, quota: e.quota })
    })
    return () => {
      live = false
    }
  }, [info?.bytes, info?.complete])

  if (!tileCacheSupported() || stored === undefined) return null

  const download = async () => {
    const controller = new AbortController()
    abort.current = controller
    setPhase({ kind: 'downloading', done: 0, total: plan.count })
    try {
      await downloadTripTiles(tripId, plan, {
        signal: controller.signal,
        onProgress: (done, total) => setPhase({ kind: 'downloading', done, total }),
      })
      setPhase({ kind: 'idle' })
    } catch (error) {
      const cancelled = error instanceof DOMException && error.name === 'AbortError'
      setPhase(cancelled ? { kind: 'idle' } : { kind: 'failed' })
    } finally {
      abort.current = null
    }
  }
  const remove = async () => {
    await deleteTripTiles(tripId)
    setPhase({ kind: 'idle' })
  }

  const downloading = phase.kind === 'downloading'
  const ready = info?.complete === true
  const tooLarge = plan.overCap
  const empty = plan.count === 0
  const blocked = !online || tooLarge || empty || downloading
  const hint = !online
    ? 'Connect to the internet to download the map.'
    : empty
      ? 'Add a stop to make this trip’s map available offline.'
      : tooLarge
        ? `This trip’s area is too large to store (${plan.count.toLocaleString('en')} tiles, limit ${MAX_TILES.toLocaleString('en')}). Shorten the route or split it into trips.`
        : null

  return (
    <div className="offline-map">
      {ready && !downloading && (
        <p className="offline-map__status" aria-live="polite">
          Available offline · <span className="offline-map__figure">{formatBytes(info.bytes)}</span>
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
      {!ready && !downloading && !hint && (
        <p className="offline-map__status">
          <span className="offline-map__figure">{plan.count.toLocaleString('en')} tiles</span>, about{' '}
          <span className="offline-map__figure">{formatBytes(plan.estimatedBytes)}</span>
        </p>
      )}
      {phase.kind === 'failed' && (
        <p role="alert" className="offline-map__error">
          The download failed. Your progress is kept.
        </p>
      )}
      {hint && <p className="offline-map__hint">{hint}</p>}
      <div className="offline-map__actions">
        {!ready && (
          <button type="button" className="offline-map__button" disabled={blocked} onClick={() => void download()}>
            {info && !info.complete && !downloading ? 'Resume download' : 'Make available offline'}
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
