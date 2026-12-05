import { useEffect, useState } from 'react'
import { getProposalPreview, type ProposalPreview } from './api'
import { type MapPreview, setPreview } from './mapChannel'

const DEBOUNCE_MS = 250

/** The card that currently owns the map preview, so a card that scrolls away never clears another's. */
let owner: string | null = null

/** The server's preview as map data: ghost markers, faded stops and the changed routes. */
export function toMapPreview(p: ProposalPreview): MapPreview {
  return {
    added: p.added_stops.map((s) => ({ lat: s.lat, lon: s.lon, name: s.name ?? '' })),
    removed: p.removed_stops.flatMap((s) => (s.stop_id ? [s.stop_id] : [])),
    // A moved stop keeps its place, so its marker is highlighted; the route lines show the change.
    movedIds: p.moved_stops.flatMap((s) => (s.stop_id ? [s.stop_id] : [])),
    routes: p.days.flatMap((d) => d.route.map((r) => ({ type: 'LineString' as const, coordinates: r.geometry }))),
  }
}

/**
 * Fetches the preview of the ticked ops (debounced, refetched when the ticks change) while
 * `enabled`, and publishes it on the map. Disabling or unmounting clears the map preview.
 * A failed request (also a 429) leaves `preview` null: the card just has no summary.
 */
export function useProposalPreview(
  messageId: string | undefined,
  ops: number[],
  enabled: boolean,
): { preview: ProposalPreview | null; updating: boolean } {
  const [preview, setLocal] = useState<ProposalPreview | null>(null)
  // The ticks the last request settled for (answer or failure); differs from `key` while one is pending.
  const [settled, setSettled] = useState<string | null>(null)
  const key = ops.join(',')
  const active = enabled && messageId !== undefined && ops.length > 0

  useEffect(() => {
    if (!active || !messageId) {
      setLocal(null)
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      getProposalPreview(messageId, key.split(',').map(Number), controller.signal)
        .then((out) => {
          if (controller.signal.aborted) return
          setLocal(out)
          setSettled(key)
          owner = messageId
          setPreview(toMapPreview(out))
        })
        .catch(() => {
          if (controller.signal.aborted) return
          setLocal(null)
          setSettled(key)
          if (owner === messageId) {
            owner = null
            setPreview(null)
          }
        })
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [active, messageId, key])

  // Leaving (disabled, unmounted) takes the preview off the map.
  useEffect(() => {
    if (!active || !messageId) return
    return () => {
      if (owner === messageId) {
        owner = null
        setPreview(null)
      }
    }
  }, [active, messageId])

  return { preview: active ? preview : null, updating: active && settled !== key }
}
