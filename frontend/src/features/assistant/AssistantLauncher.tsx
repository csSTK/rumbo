import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { aiSettingsQuery } from '../settings/ai/api'
import { ChatSheet } from './ChatSheet'
import { SparkleButton } from './SparkleButton'

/** Sparkle button plus the chat sheet. The button shows only online and with a valid, active AI config; an open sheet stays mounted offline. */
export function AssistantLauncher({
  tripId,
  role,
  selectedDayId,
  selectedStopId,
  onOpenChange,
  onOpenDay,
}: {
  tripId: string
  role: 'owner' | 'editor' | 'viewer'
  selectedDayId: string | null
  /** The stop whose detail is open in the day view; sent with the day as the chat view. */
  selectedStopId?: string | null
  /** Lets the page hide the day sheet while the chat sheet covers it. */
  onOpenChange?: (open: boolean) => void
  /** A day or stop named in a reply was clicked; the chat sheet closes (the conversation is kept on the server). */
  onOpenDay?: (dayId: string, stopId?: string) => void
}) {
  const [open, setOpenState] = useState(false)
  const setOpen = (value: boolean) => {
    setOpenState(value)
    onOpenChange?.(value)
  }
  const sparkle = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(false)
  const online = useOnlineStatus()
  const { data } = useQuery({ ...aiSettingsQuery, enabled: online })
  const active = data?.providers.find((p) => p.provider === data.active_provider)
  // Closing the sheet hands focus back to the button that opened it.
  useEffect(() => {
    if (wasOpen.current && !open) sparkle.current?.focus()
    wasOpen.current = open
  }, [open])
  // A config that turns invalid while the sheet is open closes it and tells the page, so the day sheet comes back.
  const configInvalid = online && active?.status !== 'valid'
  const closeOnInvalid = open && configInvalid
  useEffect(() => {
    if (closeOnInvalid) {
      setOpenState(false)
      onOpenChange?.(false)
    }
  }, [closeOnInvalid, onOpenChange])
  // An open sheet stays when the connection drops (the draft, history and offline saves keep working).
  if (!open && (!online || active?.status !== 'valid')) return null
  if (closeOnInvalid) return null
  return (
    <>
      {!open && <SparkleButton buttonRef={sparkle} onClick={() => setOpen(true)} />}
      {open && (
        <ChatSheet
          tripId={tripId}
          canConfirm={role !== 'viewer'}
          view={selectedDayId ? { day_id: selectedDayId, ...(selectedStopId ? { stop_id: selectedStopId } : {}) } : undefined}
          onOpenDay={
            onOpenDay &&
            ((dayId, stopId) => {
              setOpen(false)
              onOpenDay(dayId, stopId)
            })
          }
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}
