import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import type { MapMarker } from '../map/TripMap'
import { aiSettingsQuery } from '../settings/ai/api'
import { isOpenRun, runsQuery } from './api'
import { DraftIcon } from './icons'
import { PlannerSheet } from './PlannerSheet'
import './planner.css'

/**
 * Draft button plus the planner sheet. Editors need an online, valid AI key to start a draft;
 * everyone with trip access sees existing runs (a viewer only while there are some).
 */
export function PlannerLauncher({
  tripId,
  role,
  hidden = false,
  onOpenChange,
  onPreview,
}: {
  tripId: string
  role: 'owner' | 'editor' | 'viewer'
  /** Another sheet covers the screen. */
  hidden?: boolean
  onOpenChange?: (open: boolean) => void
  /** The proposed stops to draw on the map; empty when none or the sheet is closed. */
  onPreview: (markers: MapMarker[]) => void
}) {
  const { t } = useTranslation('planner')
  const [open, setOpenState] = useState(false)
  const setOpen = (value: boolean) => {
    setOpenState(value)
    onOpenChange?.(value)
  }
  const button = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(false)
  const online = useOnlineStatus()
  const ai = useQuery({ ...aiSettingsQuery, enabled: online && role !== 'viewer' })
  const runs = useQuery({ ...runsQuery(tripId), enabled: online })
  const active = ai.data?.providers.find((p) => p.provider === ai.data.active_provider)
  const canDraft = role !== 'viewer' && active?.status === 'valid'
  const pending = (runs.data ?? []).filter((r) => r.kind === 'draft' && isOpenRun(r))

  useEffect(() => {
    if (wasOpen.current && !open) button.current?.focus()
    wasOpen.current = open
  }, [open])

  if (!online || (!canDraft && pending.length === 0 && !open)) return null
  const running = pending.some((r) => r.status === 'running')
  const waiting = pending.some((r) => r.status === 'proposed')
  return (
    <>
      {!open && !hidden && (
        <button
          ref={button}
          type="button"
          className="planner-button"
          data-sheet-clear
          aria-label={t('launcher.open')}
          data-state={running ? 'running' : waiting ? 'proposed' : undefined}
          onClick={() => setOpen(true)}
        >
          <DraftIcon />
        </button>
      )}
      {open && !hidden && (
        <PlannerSheet
          tripId={tripId}
          runs={runs.data ?? []}
          canDraft={canDraft}
          canEdit={role !== 'viewer'}
          onClose={() => setOpen(false)}
          onPreview={onPreview}
        />
      )}
    </>
  )
}
