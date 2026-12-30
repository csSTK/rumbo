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
  backTo,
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
  /** Names where the sheet's back button goes: the tab it was opened from. */
  backTo?: 'plan' | 'map' | 'trip'
}) {
  const [open, setOpenState] = useState(false)
  // A reply being written keeps the closed sheet mounted (hidden), so closing never cancels it.
  const [busy, setBusy] = useState(false)
  const [mounted, setMounted] = useState(false)
  // The open chat owns one history entry: browser back closes it instead of leaving the trip.
  const entry = useRef(false)
  const ignorePops = useRef(0)
  // Reopened while the back() of the last close is still pending: the entry is pushed once that pop has fired.
  const pushAfterPop = useRef(false)
  const pushEntry = () => {
    window.history.pushState({ ...(window.history.state as object | null), rumboChat: true }, '')
    entry.current = true
  }
  const setOpen = (value: boolean) => {
    setOpenState(value)
    onOpenChange?.(value)
    if (value) {
      setMounted(true)
      if (!entry.current) {
        if (ignorePops.current > 0) pushAfterPop.current = true
        else pushEntry()
      }
    } else if (entry.current) {
      entry.current = false
      ignorePops.current += 1
      window.history.back()
    } else {
      pushAfterPop.current = false
    }
  }
  const skipping = useRef(false)
  const dropEntryRef = useRef(() => {})
  dropEntryRef.current = () => {
    entry.current = false
    setOpenState(false)
    onOpenChange?.(false)
  }
  useEffect(() => {
    const onPop = () => {
      if (ignorePops.current > 0) {
        ignorePops.current -= 1
        if (ignorePops.current === 0 && pushAfterPop.current) {
          pushAfterPop.current = false
          pushEntry()
        }
        return
      }
      // Stepping over dead entries: while one more is below, keep going (a reload can leave a stack of them).
      if (skipping.current) {
        if ((window.history.state as { rumboChat?: boolean } | null)?.rumboChat && !entry.current) window.history.back()
        else skipping.current = false
        return
      }
      // Landing on the chat's own entry means something above it (a sheet's entry) was popped, not the chat.
      if ((window.history.state as { rumboChat?: boolean } | null)?.rumboChat) return
      if (entry.current) dropEntryRef.current()
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  // A chat entry left behind by navigating away (or a reload) is dead: step over it so one back leaves the page.
  const skippedDead = useRef(false)
  useEffect(() => {
    if (skippedDead.current) return
    skippedDead.current = true
    // A chat list entry carries `rumboChat` too, so stepping one entry at a time passes both.
    if ((window.history.state as { rumboChat?: boolean } | null)?.rumboChat && !entry.current) {
      skipping.current = true
      window.history.back()
    }
  }, [])
  // Once closed and idle the sheet unmounts.
  useEffect(() => {
    if (!open && !busy) setMounted(false)
  }, [open, busy])
  const sparkle = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(false)
  // A day or stop opened from a reply takes focus itself; the sparkle button must not.
  const handsFocusOn = useRef(false)
  const online = useOnlineStatus()
  const { data } = useQuery({ ...aiSettingsQuery, enabled: online })
  const active = data?.providers.find((p) => p.provider === data.active_provider)
  // Closing the sheet hands focus back to the button that opened it.
  useEffect(() => {
    if (wasOpen.current && !open) {
      if (handsFocusOn.current) handsFocusOn.current = false
      else sparkle.current?.focus()
    }
    wasOpen.current = open
  }, [open])
  // A config that turns invalid while the sheet is open closes it and tells the page, so the day sheet comes back.
  const configInvalid = online && active?.status !== 'valid'
  const closeOnInvalid = open && configInvalid
  useEffect(() => {
    if (closeOnInvalid) {
      pushAfterPop.current = false
      if (entry.current) {
        entry.current = false
        ignorePops.current += 1
        window.history.back()
      }
      setOpenState(false)
      setMounted(false)
      onOpenChange?.(false)
    }
  }, [closeOnInvalid, onOpenChange])
  // An open sheet stays when the connection drops (the draft, history and offline saves keep working).
  if (!open && !mounted && (!online || active?.status !== 'valid')) return null
  if (closeOnInvalid) return null
  return (
    <>
      {!open && <SparkleButton buttonRef={sparkle} onClick={() => setOpen(true)} />}
      {(open || mounted) && (
        <ChatSheet
          hidden={!open}
          backTo={backTo}
          onBusyChange={setBusy}
          tripId={tripId}
          canConfirm={role !== 'viewer'}
          view={selectedDayId ? { day_id: selectedDayId, ...(selectedStopId ? { stop_id: selectedStopId } : {}) } : undefined}
          onOpenDay={
            onOpenDay &&
            ((dayId, stopId) => {
              handsFocusOn.current = true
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
