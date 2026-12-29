import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '../../shared/api/apiFetch'
import { apiErrorText, codeText } from '../../shared/api/errorText'
import { db } from '../../shared/offline/db'
import { syncEngine } from '../../shared/offline/instance'
import { useLive } from '../../shared/offline/useLive'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { readBookings } from '../bookings/local'
import { localIsoDate } from '../home/nextUp'
import { feasibilityQuery } from '../trips/api'
import { readStoredHolidays } from '../holidays/api'
import { readDays, readStays, readTrip } from '../trips/local'
import { useTransportByDay } from '../trips/day/useTransport'
import { todaysBookings } from '../trips/today/bookingEvents'
import { GlassSheet } from '../trips/day/GlassSheet'
import {
  addPlaces,
  type ChatMessage,
  confirmProposal,
  createSession,
  deleteSession,
  listMessages,
  listSessions,
  rejectProposal,
  sendMessage,
  type StreamEvent,
  type ViewContext,
} from './api'
import { ContextChip } from './ContextChip'
import { SendIcon, TrashIcon } from './icons'
import { BackChevron } from '../../shared/ui/BackControl'
import { type ChatItem, MessageList } from './MessageList'
import { setPlaceMarkers, setPreview } from './mapChannel'
import { markdownToSpeech } from './markdown'
import { markdownToPlain } from './plainText'
import { PreviewGate, proposalTitle } from './ProposalCard'
import { Starters } from './Starters'
import { TripStatusCard } from './TripStatusCard'
import { pickStarters } from './starterPrompts'
import { toolStatusKey } from './toolStatus'
import './chat.css'

const EMPTY_DAYS: never[] = []

/** Waits between checks while a reply is still being written elsewhere (about 45 s in all). */
export const RECOVERY = { delays: [2000, 4000, 8000, 8000, 8000, 8000, 8000] }

/** Resolves after `ms`, or early (false) when `signal` aborts. */
const wait = (ms: number, signal: AbortSignal) =>
  new Promise<boolean>((resolve) => {
    if (signal.aborted) return resolve(false)
    const done = (ok: boolean) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve(ok)
    }
    const onAbort = () => done(false)
    const timer = setTimeout(() => done(true), ms)
    signal.addEventListener('abort', onAbort)
  })

function withDisplay(p: NonNullable<ChatMessage['proposal']>) {
  return p.ops.map((op, i) => ({ ...op, ...p.display?.[i] }))
}

/**
 * Which stored messages are shown. THE visibility rule, mirrored by `_is_visible` in
 * backend/src/rumbo/assistant/chat.py (the server reuses a question nothing visible follows, see
 * `_dangling_question`; change both together, ChatSheet.visibility.test.tsx and
 * tests/assistant/test_dangling_question.py pin the same cases): a message is shown when it is not
 * a tool message and has non-whitespace text or a proposal. Places and travel results never make
 * a message visible alone; they are computed for a reply that has text.
 */
function toItems(messages: ChatMessage[]): ChatItem[] {
  const items: ChatItem[] = []
  for (const m of messages) {
    if (m.role === 'tool') continue
    const text = m.content
      .filter((b) => b.type === 'text' && b.text?.trim())
      .map((b) => b.text)
      .join('\n')
    const proposal =
      m.proposal && m.proposal_status
        ? {
            messageId: m.id,
            summary: m.proposal.summary,
            summaryCode: m.proposal.summary_code,
            summaryParams: m.proposal.summary_params,
            ops: withDisplay(m.proposal),
            state: m.proposal_status,
            applied: m.proposal_applied ?? null,
            error: null,
          }
        : undefined
    // The text of a proposal built from a code is a fixed English line for the model's history.
    const shown = proposal?.summaryCode && !proposal.summary ? '' : text
    const places = m.role === 'assistant' && m.places?.length ? m.places : undefined
    const travel = m.role === 'assistant' && m.travel_results?.length ? m.travel_results : undefined
    const cutOff = m.role === 'assistant' && m.content.some((b) => b.type === 'cut_off')
    if (shown || proposal) items.push({ key: m.id, role: m.role, text: shown, proposal, messageId: m.id, places, travel, ...(cutOff ? { cutOff } : {}) })
  }
  return items
}

/** Chat with the trip assistant in a glass sheet. Replies stream in; changes need a confirm. */
export function ChatSheet({
  tripId,
  canConfirm,
  view,
  onOpenDay,
  onClose,
  hidden = false,
  onBusyChange,
  backTo = 'trip',
}: {
  tripId: string
  canConfirm: boolean
  view?: ViewContext
  onOpenDay?: (dayId: string, stopId?: string) => void
  onClose: () => void
  /** Closed but kept mounted so a running reply is not cancelled; reopening shows it as it is. */
  hidden?: boolean
  /** True while a reply is being written or awaited, so the launcher knows whether a closed sheet must stay alive. */
  onBusyChange?: (busy: boolean) => void
  /** Where the back button goes: the tab the chat was opened from ('trip' on desktop). */
  backTo?: 'plan' | 'map' | 'trip'
}) {
  const { t } = useTranslation('assistant')
  const client = useQueryClient()
  const online = useOnlineStatus()
  const [items, setItems] = useState<ChatItem[]>([])
  const [ready, setReady] = useState(false)
  const [text, setText] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [tool, setTool] = useState<string | null>(null)
  const [waiting, setWaiting] = useState(false) // streaming, but no text arriving right now
  const [recovering, setRecovering] = useState(false) // waiting for the server to finish a turn
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [announce, setAnnounce] = useState('')
  const [limitReached, setLimitReached] = useState(false) // the last reply hit the tool-call limit
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [restored, setRestored] = useState(false) // the failed message went back into the composer
  const [stopped, setStopped] = useState(0) // counts stops, to put focus back in the input
  // The chip of the open day or stop; removing it drops the view until another one opens.
  const viewKey = `${view?.day_id ?? ''}|${view?.stop_id ?? ''}`
  const [removedKey, setRemovedKey] = useState<string | null>(null)
  const activeView = view && removedKey !== viewKey ? view : undefined
  const trip = useLive(() => readTrip(db, tripId), [tripId])?.trip
  const days = useLive(() => readDays(db, tripId), [tripId])
  const bookings = useLive(() => readBookings(db, tripId), [tripId])
  const stays = useLive(() => readStays(db, tripId), [tripId])
  const holidays = useLive(() => readStoredHolidays(tripId), [tripId])
  const transport = useTransportByDay(tripId, trip ?? undefined, days ?? EMPTY_DAYS)
  // Cached warnings only: the sheet never fetches them itself.
  const issues = useQuery({ ...feasibilityQuery(tripId), enabled: false }).data
  const sessionId = useRef<string | null>(null)
  const loadOk = useRef(false) // the sessions and the latest session's messages were loaded
  const loadingRef = useRef(false) // a history load is running: sends wait for it
  const [loading, setLoading] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [resend, setResend] = useState<string | null>(null) // a message waiting for a retried history load
  const [reloadKey, setReloadKey] = useState(0)
  const abort = useRef<AbortController | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const afterTool = useRef(false)
  const refocus = useRef(false)
  const clearButton = useRef<HTMLButtonElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  const confirmRef = useRef(false)
  const turn = useRef(0) // bumped per send and per stop, so an aborted send never resets a newer turn
  const itemsRef = useRef<ChatItem[]>([])
  const canSendRef = useRef(false)
  canSendRef.current = canConfirm && online
  const runningRef = useRef(false) // the loaded session has a turn running
  const restoreSettled = useRef(false) // the interrupted-question restore ran, or no longer applies
  const textRef = useRef('')
  const streamingRef = useRef(false)
  itemsRef.current = items
  textRef.current = text
  streamingRef.current = streaming
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  confirmRef.current = confirmClear
  const busyRef = useRef(onBusyChange)
  busyRef.current = onBusyChange
  useEffect(() => busyRef.current?.(streaming), [streaming])
  // Markers and the proposal preview belong to the visible chat only; showing it again puts focus back in the input.
  const wasHidden = useRef(hidden)
  useEffect(() => {
    if (hidden) {
      setPlaceMarkers(null)
      setPreview(null)
    } else if (wasHidden.current) input.current?.focus()
    wasHidden.current = hidden
  }, [hidden])
  /** Focus for an element that is about to unmount: the input, or the back button while the input is disabled (recovering). */
  const focusComposer = () => {
    const field = input.current
    if (field && !field.disabled) field.focus()
    else backButton.current?.focus()
  }
  const closeConfirm = () => {
    setConfirmClear(false)
    clearButton.current?.focus() // the focused confirm button unmounts
  }

  // Markers set by a place-card tap belong to the open chat.
  useEffect(
    () => () => {
      setPlaceMarkers(null)
      setPreview(null)
    },
    [],
  )

  useEffect(() => {
    if (ready) input.current?.focus() // the input is disabled until the conversation has loaded
  }, [ready])

  useEffect(() => {
    if (stopped > 0) input.current?.focus() // a stopped reply gives the input back
  }, [stopped])

  useEffect(() => {
    if (!copiedKey) return
    const timer = setTimeout(() => setCopiedKey(null), 2000)
    return () => clearTimeout(timer)
  }, [copiedKey])

  useEffect(() => {
    if (!recovering && refocus.current) {
      refocus.current = false
      input.current?.focus() // the capped wait gave the text back: continue where it was
    }
  }, [recovering])

  useEffect(() => {
    if (hidden) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (confirmRef.current) closeConfirm() // Escape backs out of the confirm first
      else onCloseRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [hidden])

  // The last visible item is the user's question: its turn was cut off. Give the text back, once per open sheet,
  // at the first moment the user can send (history load, or coming back online after a load offline).
  const restoreInterrupted = (list: ChatItem[]) => {
    if (restoreSettled.current || !canSendRef.current) return
    restoreSettled.current = true
    const last = list[list.length - 1]
    if (runningRef.current || streamingRef.current || textRef.current !== '' || last?.role !== 'user') return
    setText(last.text)
    setRestored(true)
    setError(t('interrupted'))
  }

  useEffect(() => {
    if (ready && online) restoreInterrupted(itemsRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, online, canConfirm])

  useEffect(() => {
    let live = true
    restoreSettled.current = false
    runningRef.current = false
    loadOk.current = false
    loadingRef.current = true
    setLoading(true)
    setLoadFailed(false)
    if (reloadKey > 0) setError(null)
    ;(async () => {
      let running = false
      try {
        const sessions = await listSessions(tripId)
        const latest = [...sessions].sort((a, b) => b.last_message_at.localeCompare(a.last_message_at))[0]
        if (latest) {
          sessionId.current = latest.id
          running = latest.turn_running === true
          runningRef.current = running
          const messages = await listMessages(latest.id)
          const loaded = toItems(messages)
          if (live) {
            setItems(loaded)
            itemsRef.current = loaded
            restoreInterrupted(loaded)
          }
        }
        loadOk.current = true
      } catch {
        if (live) {
          setError(t('loadFailed'))
          setLoadFailed(true)
        }
      }
      if (!live) return
      loadingRef.current = false
      setLoading(false)
      setReady(true)
      if (!running) return
      // A reply is still being written (another tab, or a stream that dropped): wait for it.
      const controller = new AbortController()
      abort.current = controller
      setStreaming(true)
      const result = await recover(controller.signal)
      if (controller.signal.aborted) return
      if (result.messages) setItems(toItems(result.messages))
      else setError(result.unreachable ? t('unreachable') : t('turnBusy'))
      refocus.current = true
      setWaiting(false)
      setRecovering(false)
      setStreaming(false)
      if (abort.current === controller) abort.current = null
    })()
    return () => {
      live = false
      abort.current?.abort() // closing the sheet stops the reply
    }
  }, [tripId, reloadKey])

  // A failed history load is tried again as soon as the device is back online.
  useEffect(() => {
    if (online && loadFailed && !streaming && !loadingRef.current) setReloadKey((k) => k + 1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online])

  // A message typed after a failed load goes out once the retried load succeeded.
  useEffect(() => {
    if (resend === null || loading) return
    const message = resend
    setResend(null)
    if (loadOk.current) void send(message)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resend, loading])

  function reloadHistory() {
    if (loadingRef.current) return
    loadingRef.current = true
    setLoading(true)
    setReloadKey((k) => k + 1)
  }

  const patchProposal = useCallback((messageId: string, patch: Partial<NonNullable<ChatItem['proposal']>>) => {
    setItems((all) =>
      all.map((i) => (i.proposal?.messageId === messageId ? { ...i, proposal: { ...i.proposal, ...patch } } : i)),
    )
  }, [])

  function apply(draftKey: string, event: StreamEvent) {
    if (event.type === 'text') {
      setTool(null)
      setWaiting(false)
      // Text after a tool call starts a new paragraph.
      const gap = afterTool.current ? '\n\n' : ''
      afterTool.current = false
      setItems((all) =>
        all.map((i) => (i.key === draftKey ? { ...i, text: i.text + (i.text ? gap : '') + event.delta } : i)),
      )
    } else if (event.type === 'tool') {
      afterTool.current = true
      setWaiting(true)
      setTool(event.status === 'running' ? t(toolStatusKey(event.name)) : null)
    } else if (event.type === 'proposal') {
      patchDraft(draftKey, {
        messageId: event.message_id,
        summary: event.summary,
        ops: event.ops,
        state: event.status,
        error: null,
      })
    } else if (event.type === 'done') {
      setLimitReached(event.limit_reached)
      const places = event.places.length > 0 ? event.places : undefined
      const travel = event.travel_results.length > 0 ? event.travel_results : undefined
      if (places || travel || event.cut_off) {
        setItems((all) =>
          all.map((i) =>
            i.key === draftKey
              ? { ...i, messageId: event.message_id, ...(places ? { places } : {}), ...(travel ? { travel } : {}), ...(event.cut_off ? { cutOff: true } : {}) }
              : i,
          ),
        )
      }
    } else if (event.type === 'error') {
      setError(codeText(event.code, event.message))
    }
  }

  function patchDraft(draftKey: string, proposal: NonNullable<ChatItem['proposal']>) {
    setItems((all) => all.map((i) => (i.key === draftKey ? { ...i, proposal } : i)))
  }

  /**
   * Waits (with backoff) until the server has finished or dropped the turn, then returns the
   * stored messages. Null when the wait is capped. Keeps the working indicator on meanwhile.
   */
  async function recover(signal: AbortSignal): Promise<{ messages: ChatMessage[] | null; unreachable: boolean }> {
    setWaiting(true)
    setRecovering(true)
    setAnnounce(t('recovering'))
    setTool(null)
    if (!navigator.onLine) return { messages: null, unreachable: true } // nothing to wait for
    let failures = 0
    for (const delay of RECOVERY.delays) {
      if (!(await wait(delay, signal))) return { messages: null, unreachable: false }
      const id = sessionId.current
      if (!id) return { messages: null, unreachable: true }
      try {
        const sessions = await listSessions(tripId)
        if (signal.aborted) return { messages: null, unreachable: false }
        if (sessions.find((s) => s.id === id)?.turn_running) {
          failures = 0
          continue
        }
        const messages = await listMessages(id)
        return { messages: signal.aborted ? null : messages, unreachable: false }
      } catch {
        failures += 1 // offline or a hiccup: try again on the next tick
      }
    }
    return { messages: null, unreachable: failures === RECOVERY.delays.length }
  }

  function submit(e: FormEvent) {
    e.preventDefault()
    void send(text.trim())
  }

  async function send(message: string) {
    if (!message || streaming || !ready || !online) return
    if (loadingRef.current) return
    if (!loadOk.current) {
      // The history never loaded: never create a session before the server confirmed there is none.
      setResend(message)
      reloadHistory()
      return
    }
    restoreSettled.current = true
    setText('')
    setError(null)
    setAnnounce('')
    setLimitReached(false)
    setConfirmClear(false)
    setRestored(false)
    const myTurn = ++turn.current
    setStreaming(true)
    setWaiting(true)
    const draftKey = `draft-${Date.now()}`
    // A question left without a reply by an interrupted turn is reused by the server on a resend: show it once.
    const last = itemsRef.current[itemsRef.current.length - 1]
    const reuse = last?.role === 'user' && last.text === message
    setItems((all) => [
      ...all,
      ...(reuse ? [] : [{ key: `user-${draftKey}`, role: 'user' as const, text: message }]),
      { key: draftKey, role: 'assistant', text: '' },
    ])
    const controller = new AbortController()
    abort.current = controller
    let reply = ''
    let received = false
    let accepted = false // the server answered the POST, so it stored the question
    let summary = ''
    const userCountBefore = itemsRef.current.filter((i) => i.role === 'user' && i.key !== `user-${draftKey}`).length
    afterTool.current = false
    try {
      if (!sessionId.current) sessionId.current = (await createSession(tripId)).id
      for await (const event of sendMessage(sessionId.current, message, activeView, controller.signal, () => (accepted = true))) {
        received = true
        if (event.type === 'text') reply += event.delta
        if (event.type === 'proposal') summary = event.summary
        apply(draftKey, event)
        if (event.type === 'done') setAnnounce(markdownToSpeech(reply.trim() || summary))
        // A reply without text or proposal would leave the question unanswered on screen.
        if (
          event.type === 'done' &&
          !reply.trim() &&
          !summary &&
          !event.places?.length &&
          !event.travel_results?.length &&
          !event.cut_off // the cut-off note explains this case
        )
          setError(t('emptyReply'))
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const busy = err instanceof ApiError && err.status === 409 // another turn is running in this chat
        if ((busy || !(err instanceof ApiError)) && !sessionId.current) {
          // No chat was created, so there is nothing to wait for.
          setItems((all) => all.filter((i) => i.key !== `user-${draftKey}`))
          setText(message)
          setRestored(true)
          setError(t('unreachable'))
        } else if (busy || !(err instanceof ApiError)) {
          // The server may still be writing the reply: wait for it, then show what it stored.
          const { messages: stored, unreachable } = await recover(controller.signal)
          if (controller.signal.aborted) return
          refocus.current = true
          if (stored) {
            const next = toItems(stored)
            setItems(next)
            // Stored when the server answered the POST, or (normal send) the history now proves it: one more
            // user message than before, and the last one is this text. Never on 409.
            const users = next.filter((i) => i.role === 'user')
            const proven = !reuse && users.length > userCountBefore && users[users.length - 1].text === message
            const echoed = !busy && (accepted || proven)
            const lastUser = next.map((i) => i.role).lastIndexOf('user')
            const reply = next
              .slice(lastUser + 1)
              .filter((i) => i.role === 'assistant')
              .map((i) => i.text || (i.proposal ? proposalTitle(t, i.proposal) : ''))
              .join(' ')
            setAnnounce(markdownToSpeech(reply))
            if (!echoed) {
              setText(message)
              setRestored(true)
              if (!busy) setError(t('unreachable')) // this send never arrived
            } else if (!reply) {
              // The turn was cut off before any reply was stored: send the message again.
              setText(message)
              setRestored(true)
              setError(t('interrupted'))
            }
          } else {
            // Nothing to show: drop the question and the half-written reply, give the text back.
            setItems((all) => all.filter((i) => i.key !== `user-${draftKey}` && i.key !== draftKey))
            setText(message)
            setRestored(true)
            setError(unreachable ? t('unreachable') : t('turnBusy'))
          }
        } else {
          if (!received) {
            // Nothing was sent or answered: take the message back so it can be retried.
            setItems((all) => all.filter((i) => i.key !== `user-${draftKey}`))
            setText(message)
            setRestored(true)
          }
          setError(apiErrorText(err))
        }
      }
    } finally {
      setItems((all) => all.filter((i) => i.key !== draftKey || i.text.trim() || i.proposal || i.places || i.travel || i.cutOff))
      if (turn.current === myTurn) {
        setTool(null)
        setWaiting(false)
        setRecovering(false)
      }
      if (abort.current === controller) abort.current = null
      if (!controller.signal.aborted) setStreaming(false)
    }
  }

  /** Stops the running reply (or the wait for one): the stream is aborted, what arrived stays, input returns. */
  function stop() {
    turn.current += 1
    abort.current?.abort() // the server cancels the turn when the client disconnects
    abort.current = null
    setTool(null)
    setWaiting(false)
    setRecovering(false)
    setStreaming(false)
    setStopped((n) => n + 1)
  }

  async function copyReply(key: string, reply: string) {
    try {
      await navigator.clipboard.writeText(markdownToPlain(reply))
    } catch {
      return // no clipboard access: nothing was copied, so nothing is confirmed
    }
    setCopiedKey(key)
    setAnnounce('') // a second copy must change the live region again to be announced
    setTimeout(() => setAnnounce(t('copied')), 50)
  }

  async function clearChat() {
    setConfirmClear(false)
    clearButton.current?.focus()
    try {
      // Every session of this trip goes, so no older conversation comes back on the next open.
      const ids = new Set((await listSessions(tripId)).map((s) => s.id))
      if (sessionId.current) ids.add(sessionId.current)
      for (const id of ids) {
        try {
          await deleteSession(id)
        } catch (err) {
          if (!(err instanceof ApiError && err.status === 404)) throw err
        }
      }
    } catch {
      setError(t('clear.failed'))
      clearButton.current?.focus()
      return
    }
    sessionId.current = null
    setPlaceMarkers(null)
    setPreview(null)
    setItems([])
    setError(null)
    setAnnounce('')
    setLimitReached(false)
    input.current?.focus()
  }

  async function currentStatus(messageId: string) {
    if (!sessionId.current) return null
    try {
      const all = await listMessages(sessionId.current)
      return all.find((m) => m.id === messageId)?.proposal_status ?? null
    } catch {
      return null
    }
  }

  /** Asks for the proposal and appends it as a card; errors go back to the place cards. */
  async function addPlacesToDay(messageId: string, placeIds: string[], dayId: string) {
    const created = await addPlaces(messageId, placeIds, dayId)
    const fresh = toItems([created]).filter((n) => !itemsRef.current.some((i) => i.key === n.key))
    setItems((all) => [...all, ...fresh.filter((n) => !all.some((i) => i.key === n.key))])
    const title = fresh.map((i) => i.text || (i.proposal ? proposalTitle(t, i.proposal) : '')).join(' ')
    setAnnounce('') // the same title twice must change the live region again
    setTimeout(() => setAnnounce(title), 50)
  }

  async function answer(messageId: string, kind: 'confirm' | 'reject', opIndexes?: number[]) {
    setBusyId(messageId)
    patchProposal(messageId, { error: null })
    try {
      if (kind === 'confirm') {
        const confirmed = await confirmProposal(messageId, opIndexes)
        setPlaceMarkers(null)
        setPreview(null)
        patchProposal(messageId, { state: 'confirmed', applied: confirmed.proposal_applied ?? confirmed.message.proposal_applied ?? null })
        // The server changed the itinerary: pull it and refresh the warnings.
        await syncEngine.syncNow()
        void client.invalidateQueries({ queryKey: feasibilityQuery(tripId).queryKey })
      } else {
        await rejectProposal(messageId)
        setPlaceMarkers(null)
        setPreview(null)
        patchProposal(messageId, { state: 'rejected' })
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        // Already answered elsewhere, or the trip moved on: show what the server says.
        const current = await currentStatus(messageId)
        if (current && current !== 'pending') patchProposal(messageId, { state: current })
        else patchProposal(messageId, { state: 'stale', error: apiErrorText(err) })
      } else {
        patchProposal(messageId, { error: err instanceof ApiError ? apiErrorText(err) : t('genericError') })
      }
    } finally {
      setBusyId(null)
    }
  }

  const lastUserText = [...items].reverse().find((i) => i.role === 'user' && i.text)?.text
  // Chosen by the load state, not by the error text: another error or a language change keeps the reload Retry.
  const reloadRetry =
    loadFailed && !loading && online
      ? () => {
          focusComposer() // the button unmounts with the error row
          reloadHistory()
        }
      : undefined
  const retry = lastUserText && !streaming && ready && !restored ? () => void send(lastUserText) : undefined
  const dayInfo = (days ?? []).map((d, i) => ({ id: d.id, number: i + 1, sleepsSomewhere: d.lodging_id != null || d.overnight_stop_id != null }))
  const openDay = dayInfo.find((d) => d.id === view?.day_id)
  const chipName = (() => {
    if (!activeView) return null
    const day = (days ?? []).find((d) => d.id === activeView.day_id)
    const stop = activeView.stop_id ? day?.stops.find((s) => s.id === activeView.stop_id) : undefined
    if (stop) return stop.place.name
    if (!day) return t('chip.dayUnknown')
    return day.title || t('chip.day', { n: (openDay?.number ?? 0) })
  })()

  const sheet = (
    <GlassSheet label={t('title')}>
      <div className="chat">
        <div className="chat__header">
          <button type="button" ref={backButton} className="back-control back-control--chat" aria-label={t(`back.${backTo}.label`)} onClick={onClose}>
            <BackChevron />
            <span aria-hidden="true">{t(`back.${backTo}.text`)}</span>
          </button>
          <h2 className="chat__title">{t('title')}</h2>
          <div className="chat__header-actions">
            {(items.length > 0 || sessionId.current) && (
              <button
                type="button"
                className="chat__icon-button"
                ref={clearButton}
                aria-label={t('clear.open')}
                disabled={streaming || !online}
                onClick={() => setConfirmClear(true)}
              >
                <TrashIcon />
              </button>
            )}
          </div>
        </div>
        {confirmClear && (
          <div role="group" aria-label={t('clear.title')} className="chat__confirm">
            <p className="chat__confirm-text">{t('clear.title')}</p>
            <div className="proposal__actions">
              <button type="button" className="chat__button" autoFocus onClick={closeConfirm}>
                {t('clear.cancel')}
              </button>
              <button type="button" className="chat__button chat__button--primary" onClick={() => void clearChat()}>
                {t('clear.confirm')}
              </button>
            </div>
          </div>
        )}
        <div className="chat__scroll" aria-busy={loading}>
          <MessageList
            items={items}
            tool={tool}
            working={waiting}
            workingLabel={recovering ? t('recovering') : undefined}
            canConfirm={canConfirm}
            busyId={busyId}
            onConfirm={(id, indexes) => void answer(id, 'confirm', indexes)}
            onReject={(id) => void answer(id, 'reject')}
            tripId={tripId}
            onOpenDay={onOpenDay}
            openDayId={view?.day_id}
            onAddPlaces={addPlacesToDay}
            onCopy={(key, reply) => void copyReply(key, reply)}
            copiedKey={copiedKey}
            onRetry={error ? undefined : retry}
            retryDisabled={!online}
          />
          {streaming && (
            <button type="button" className="chat__button chat__stop" onClick={stop}>
              {t('stop')}
            </button>
          )}
          {limitReached && !streaming && (
            <button
              type="button"
              disabled={!online}
              className="chat__button chat__button--primary chat__continue"
              onClick={() => void send(t('continuePrompt'))}
            >
              {t('continue')}
            </button>
          )}
          {items.length === 0 && ready && trip && days && stays && (
            <TripStatusCard
              days={days}
              stays={stays}
              transport={transport}
              origin={trip.origin}
              startDate={trip.start_date}
              holidays={holidays ?? EMPTY_DAYS}
              canEdit={canConfirm}
              disabled={streaming || recovering || !online}
              onOpenDay={onOpenDay}
              onSend={(message) => {
                focusComposer()
                void send(message)
              }}
            />
          )}
          {items.length === 0 && ready && trip && (
            <Starters
              starters={pickStarters({
                style: trip.travel_style,
                issues: issues ?? [],
                openDay: openDay && { id: openDay.id, number: openDay.number },
                days: dayInfo,
                budgetSet: trip.daily_budget_minor != null,
                bookingsToday: todaysBookings(bookings ?? [], localIsoDate(new Date()), null).length,
              })}
              disabled={streaming || recovering || !online}
              onPick={(message) => {
                focusComposer() // the tapped starter unmounts
                void send(message)
              }}
            />
          )}
          {/* Announced once the reply is complete, so deltas don't flood screen readers. */}
          <div role="status" aria-live="polite" className="visually-hidden">
            {announce}
          </div>
          {loading && (
            <p role="status" className="chat__hint">
              {t('loadingHistory')}
            </p>
          )}
          {error && (
            <div className="chat__error-row">
              <p role="alert" className="chat__error">
                {error}
              </p>
              {(reloadRetry ?? retry) && (
                <button type="button" className="chat__button" disabled={!online} onClick={reloadRetry ?? retry}>
                  {t('retry')}
                </button>
              )}
            </div>
          )}
        </div>
        {chipName && <ContextChip name={chipName} onRemove={() => {
            setRemovedKey(viewKey)
            focusComposer() // the focused remove button unmounts
          }} />}
        <form className="chat__composer" onSubmit={submit}>
          <input
            ref={input}
            className="chat__input"
            aria-label={t('messageLabel')}
            placeholder={t('placeholder')}
            value={text}
            disabled={!ready || recovering}
            onChange={(e) => setText(e.target.value)}
          />
          <button
            type="submit"
            className="chat__send"
            aria-label={t('send')}
            disabled={!ready || loading || streaming || !online || text.trim() === ''}
          >
            <SendIcon />
          </button>
        </form>
        {!online && (
          <p role="status" className="chat__offline">
            {t('offline')}
          </p>
        )}
      </div>
    </GlassSheet>
  )
  return (
    <div className="chat-host" hidden={hidden}>
      <PreviewGate.Provider value={!hidden}>{sheet}</PreviewGate.Provider>
    </div>
  )
}
