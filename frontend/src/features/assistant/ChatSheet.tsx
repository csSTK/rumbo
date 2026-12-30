import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { type FormEvent, type Ref, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { ApiError } from '../../shared/api/apiFetch'
import { apiErrorText, codeText } from '../../shared/api/errorText'
import { useFormatters } from '../../shared/i18n'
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
  type ChatSession,
  confirmProposal,
  createSession,
  listMessages,
  listSessions,
  rejectProposal,
  sendMessage,
  type StreamEvent,
  type ViewContext,
} from './api'
import { ChatList, chatTitle } from './ChatList'
import { ContextChip } from './ContextChip'
import { ChatsIcon, NewChatIcon, SendIcon } from './icons'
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
/** The longest message the server takes, in characters (`ChatMessageIn`). */
const MAX_MESSAGE = 8000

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

/**
 * The chat on screen; every switch makes a new one. Async work keeps the one it started for, so it can
 * tell that its results belong to a chat that is no longer shown.
 */
type Chat = {
  sessionId: string | null
  /** Started with New chat: there is no history to load, the session is created on the first send. */
  fresh: boolean
}

export interface ChatSheetHandle {
  /** Shows another chat of this trip, or a new empty one (null). A running reply is left to finish. */
  switchChat: (sessionId: string | null) => void
}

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
  ref,
  tripId,
  canConfirm,
  view,
  onOpenDay,
  onClose,
  hidden = false,
  onBusyChange,
  backTo = 'trip',
}: {
  ref?: Ref<ChatSheetHandle>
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
  const { formatNumber, formatDateTime } = useFormatters()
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
  const [listOpen, setListOpen] = useState(false)
  const [opened, setOpened] = useState('') // announces the chat picked from the list
  const [restored, setRestored] = useState(false) // the failed message went back into the composer
  const [focusRequest, setFocusRequest] = useState(0) // counts stops and switches, to put focus back in the input
  const [chatKey, setChatKey] = useState(0) // counts switches: loads the history of the chat now shown
  const [sends, setSends] = useState(0) // replies still being read, also those of chats switched away from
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
  const chatRef = useRef<Chat>({ sessionId: null, fresh: false })
  const streams = useRef(
    new Set<{ chat: Chat; controller: AbortController; key: string; message: string; giveBack: () => void }>(),
  )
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
  const listButton = useRef<HTMLButtonElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  const listOpenRef = useRef(false)
  const turn = useRef(0) // bumped per send and per stop, so an aborted send never resets a newer turn
  const itemsRef = useRef<ChatItem[]>([])
  const canSendRef = useRef(false)
  canSendRef.current = canConfirm && online
  const runningRef = useRef(false) // the loaded session has a turn running
  const restoreSettled = useRef(false) // the interrupted-question restore ran, or no longer applies
  const textRef = useRef('')
  // A question the server stored for the shown chat, put back into the composer and not edited since.
  const restoredQuestion = useRef<string | null>(null)
  const storedKeys = useRef(new Set<string>()) // question bubbles added here that the server is known to hold
  const streamingRef = useRef(false)
  itemsRef.current = items
  textRef.current = text
  streamingRef.current = streaming
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  listOpenRef.current = listOpen
  const busyRef = useRef(onBusyChange)
  busyRef.current = onBusyChange
  const busy = streaming || sends > 0
  useEffect(() => busyRef.current?.(busy), [busy])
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
  // The list owns a history entry above the chat's, so browser back closes it first.
  const openList = () => {
    window.history.pushState({ ...(window.history.state as object | null), rumboChat: true, rumboChatList: true }, '')
    setListOpen(true)
    setOpened('')
  }
  /** Hides the list and drops its history entry; the caller places focus. */
  const hideList = () => {
    setListOpen(false)
    if ((window.history.state as { rumboChatList?: boolean } | null)?.rumboChatList) window.history.back()
  }
  const closeList = () => {
    hideList()
    listButton.current?.focus()
  }
  const closeListRef = useRef(closeList)
  closeListRef.current = closeList

  useEffect(() => {
    const onPop = () => {
      if (!listOpenRef.current) return
      if ((window.history.state as { rumboChatList?: boolean } | null)?.rumboChatList) return
      closeListRef.current()
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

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
    if (focusRequest > 0) input.current?.focus() // a stopped reply or a new chat hands over to the input
  }, [focusRequest])

  // Closing the sheet (or leaving the trip) stops every reply, also those of chats switched away from.
  useEffect(() => {
    const running = streams.current
    return () => running.forEach((s) => s.controller.abort())
  }, [tripId])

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
      if (listOpenRef.current) closeListRef.current() // Escape closes the list first
      else onCloseRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [hidden])

  /**
   * Puts a sent message back into the composer, after any draft typed meanwhile (a space, as the single-line
   * input drops line breaks). One the server stored belongs to the shown chat and leaves with it (see
   * switchChat); one it never took is the user's draft.
   */
  const putBack = (message: string, stored: boolean) => {
    restoredQuestion.current = stored ? message : null
    setText((current) => (current ? `${current} ${message}` : message))
    setRestored(true)
  }

  // The last visible item is the user's question: its turn was cut off. Give the text back, once per open sheet,
  // at the first moment the user can send (history load, or coming back online after a load offline).
  const restoreInterrupted = (list: ChatItem[]) => {
    if (restoreSettled.current || !canSendRef.current) return
    restoreSettled.current = true
    const last = list[list.length - 1]
    if (runningRef.current || streamingRef.current || textRef.current !== '' || last?.role !== 'user') return
    putBack(last.text, true)
    setError(t('interrupted'))
  }

  useEffect(() => {
    if (ready && online) restoreInterrupted(itemsRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, online, canConfirm])

  useEffect(() => {
    const chat = chatRef.current
    if (chat.fresh) return
    let live = true
    let controller: AbortController | null = null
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
        const shown = sessions.find((s) => s.id === chat.sessionId) ?? latest
        if (shown && live) {
          chat.sessionId = shown.id
          // A reply still being read for this chat counts too: the server may not have marked it yet.
          running = shown.turn_running === true || [...streams.current].some((s) => s.chat.sessionId === shown.id)
          runningRef.current = running
          const messages = await listMessages(shown.id)
          const loaded = toItems(messages)
          if (live) {
            setItems(loaded)
            itemsRef.current = loaded
            restoreInterrupted(loaded)
          }
        }
        if (live) loadOk.current = true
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
      controller = new AbortController()
      abort.current = controller
      setStreaming(true)
      const result = await recover(chat, controller.signal)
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
      controller?.abort() // only the wait: replies being read are not cancelled by a switch
    }
  }, [tripId, reloadKey, chatKey])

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

  /** Shows another chat (null: a new one). The composer keeps the user's draft; everything else starts over. */
  function switchChat(id: string | null) {
    if (id !== null && id === chatRef.current.sessionId) return
    const fresh = id === null
    chatRef.current = { sessionId: id, fresh }
    // Not aborted: the server cancels a turn whose client disconnects.
    abort.current = null
    // An unedited stored question stays with its chat. A draft can sit before it (putBack) or after it (giveBack).
    const stored = restoredQuestion.current
    if (stored !== null) {
      const held = textRef.current
      if (held === stored) textRef.current = ''
      else if (held.startsWith(`${stored} `)) textRef.current = held.slice(stored.length + 1)
      else if (held.endsWith(` ${stored}`)) textRef.current = held.slice(0, -(stored.length + 1))
      setText(textRef.current)
    }
    restoredQuestion.current = null
    // A question Stop left behind that the server is not known to hold is still the user's draft. A send still
    // running is not one: it gives its text back itself if it fails.
    const sending = new Set([...streams.current].filter((s) => !s.controller.signal.aborted).map((s) => s.key))
    for (const item of itemsRef.current) {
      if (item.role !== 'user' || item.messageId !== undefined || storedKeys.current.has(item.key) || sending.has(item.key)) continue
      const held = textRef.current
      if (held === item.text || held.startsWith(`${item.text} `) || held.endsWith(` ${item.text}`)) continue
      textRef.current = held ? `${held} ${item.text}` : item.text
      setText(textRef.current)
    }
    itemsRef.current = []
    streamingRef.current = false
    loadOk.current = fresh
    loadingRef.current = !fresh
    runningRef.current = false
    restoreSettled.current = fresh
    refocus.current = false
    setItems([])
    setReady(fresh)
    setLoading(!fresh)
    setLoadFailed(false)
    setResend(null)
    setStreaming(false)
    setWaiting(false)
    setRecovering(false)
    setTool(null)
    setError(null)
    setRestored(false)
    setAnnounce('')
    setLimitReached(false)
    setBusyId(null)
    setCopiedKey(null)
    setOpened('')
    setPlaceMarkers(null)
    setPreview(null)
    setFocusRequest((n) => n + 1)
    setChatKey((k) => k + 1)
  }
  useImperativeHandle(ref, () => ({ switchChat }))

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
  async function recover(chat: Chat, signal: AbortSignal): Promise<{ messages: ChatMessage[] | null; unreachable: boolean }> {
    setWaiting(true)
    setRecovering(true)
    setAnnounce(t('recovering'))
    setTool(null)
    if (!navigator.onLine) return { messages: null, unreachable: true } // nothing to wait for
    let failures = 0
    for (const delay of RECOVERY.delays) {
      if (!(await wait(delay, signal)) || chatRef.current !== chat) return { messages: null, unreachable: false }
      const id = chat.sessionId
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
    // Sent again unedited from the composer, where it came back as a stored question.
    const sentAgain = restoredQuestion.current === message
    restoredQuestion.current = null
    setText('')
    setError(null)
    setAnnounce('')
    setLimitReached(false)
    setOpened('')
    setRestored(false)
    const chat = chatRef.current
    const mine = () => chatRef.current === chat
    const myTurn = ++turn.current
    setStreaming(true)
    setWaiting(true)
    const draftKey = `draft-${Date.now()}`
    // A question left without a reply by an interrupted turn is reused by the server on a resend: show it once.
    const last = itemsRef.current[itemsRef.current.length - 1]
    const reuse = last?.role === 'user' && last.text === message
    const questionKey = reuse ? last.key : `user-${draftKey}`
    // A reused bubble proves storage only if it is from the history or its POST was accepted: Stop can leave one behind that never arrived.
    const storedBefore = sentAgain || (reuse && (last.messageId !== undefined || storedKeys.current.has(last.key)))
    setItems((all) => [
      ...all,
      ...(reuse ? [] : [{ key: questionKey, role: 'user' as const, text: message }]),
      { key: draftKey, role: 'assistant', text: '' },
    ])
    const controller = new AbortController()
    abort.current = controller
    let reply = ''
    let received = false
    let accepted = false // the server answered the POST, so it stored the question
    let proven = false // the reloaded history holds the question
    // Is this text stored for this chat? The one answer for every way it can come back.
    const onServer = () => accepted || proven || storedBefore
    if (storedBefore) storedKeys.current.add(questionKey) // Stop may leave this bubble behind
    const onAccepted = () => {
      accepted = true
      storedKeys.current.add(questionKey)
    }
    // The chat is no longer shown: only a message the server never took comes back, after any draft.
    const giveBack = () => {
      if (!onServer()) setText((current) => (current ? `${current} ${message}` : message))
    }
    const stream = { chat, controller, key: questionKey, message, giveBack }
    streams.current.add(stream)
    setSends((n) => n + 1)
    let summary = ''
    const userCountBefore = itemsRef.current.filter((i) => i.role === 'user' && i.key !== `user-${draftKey}`).length
    afterTool.current = false
    try {
      if (!chat.sessionId) chat.sessionId = (await createSession(tripId)).id
      for await (const event of sendMessage(chat.sessionId, message, activeView, controller.signal, onAccepted)) {
        received = true
        // Switched away: read on to the end so the server finishes the reply, but show none of it here.
        if (!mine()) continue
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
      if (!controller.signal.aborted && !mine()) giveBack()
      else if (!controller.signal.aborted) {
        const busy = err instanceof ApiError && err.status === 409 // another turn is running in this chat
        if ((busy || !(err instanceof ApiError)) && !chat.sessionId) {
          // No chat was created, so there is nothing to wait for.
          setItems((all) => all.filter((i) => i.key !== `user-${draftKey}`))
          putBack(message, onServer())
          setError(t('unreachable'))
        } else if (busy || !(err instanceof ApiError)) {
          // The server may still be writing the reply: wait for it, then show what it stored.
          const { messages: stored, unreachable } = await recover(chat, controller.signal)
          if (controller.signal.aborted) return
          const next = stored ? toItems(stored) : null
          if (next) {
            // One more user message than the server is known to hold, and the last one is this text. A 409
            // took nothing, so it only proves a question sent before.
            const users = next.filter((i) => i.role === 'user')
            const known = userCountBefore - (reuse ? 1 : 0)
            proven = (reuse || !busy) && users.length > known && users[users.length - 1].text === message
          }
          if (!mine()) return giveBack()
          refocus.current = true
          if (next) {
            setItems(next)
            // Did this send arrive? Never on 409; a reused question in the history does not tell.
            const echoed = !busy && (accepted || (!reuse && proven))
            const lastUser = next.map((i) => i.role).lastIndexOf('user')
            const reply = next
              .slice(lastUser + 1)
              .filter((i) => i.role === 'assistant')
              .map((i) => i.text || (i.proposal ? proposalTitle(t, i.proposal) : ''))
              .join(' ')
            setAnnounce(markdownToSpeech(reply))
            if (!echoed) {
              putBack(message, onServer()) // busy, or neither answered nor in the history
              if (!busy) setError(t('unreachable')) // this send never arrived
            } else if (!reply) {
              // The turn was cut off before any reply was stored: send the message again.
              putBack(message, onServer())
              setError(t('interrupted'))
            }
          } else {
            // Nothing to show: drop the question and the half-written reply, give the text back.
            setItems((all) => all.filter((i) => i.key !== `user-${draftKey}` && i.key !== draftKey))
            putBack(message, onServer())
            setError(unreachable ? t('unreachable') : t('turnBusy'))
          }
        } else {
          if (!received) {
            // Nothing was sent or answered: take the message back so it can be retried.
            setItems((all) => all.filter((i) => i.key !== `user-${draftKey}`))
            putBack(message, onServer())
          }
          setError(apiErrorText(err))
        }
      }
    } finally {
      streams.current.delete(stream)
      setSends((n) => n - 1)
      if (abort.current === controller) abort.current = null
      if (mine()) {
        setItems((all) => all.filter((i) => i.key !== draftKey || i.text.trim() || i.proposal || i.places || i.travel || i.cutOff))
        if (turn.current === myTurn) {
          setTool(null)
          setWaiting(false)
          setRecovering(false)
        }
        if (!controller.signal.aborted) setStreaming(false)
      }
    }
  }

  /**
   * Aborts every reply being read for a chat. One started before the chat was left has no bubble in the
   * reloaded history, so a text the server never accepted goes back to the composer (unless the history holds it).
   */
  function abortStreams(sessionId: string) {
    const last = itemsRef.current[itemsRef.current.length - 1]
    streams.current.forEach((s) => {
      if (s.chat.sessionId !== sessionId || s.controller.signal.aborted) return
      s.controller.abort()
      if (s.chat === chatRef.current) return // its bubble is on screen: switchChat keeps the text
      if (chatRef.current.sessionId === sessionId && last?.role === 'user' && last.messageId && last.text === s.message) return
      s.giveBack()
    })
  }

  /** Stops the running reply (or the wait for one): the stream is aborted, what arrived stays, input returns. */
  function stop() {
    turn.current += 1
    abort.current?.abort() // the server cancels the turn when the client disconnects
    abort.current = null
    // Also a reply of this chat that was started before switching away and back.
    const id = chatRef.current.sessionId
    if (id) abortStreams(id)
    setTool(null)
    setWaiting(false)
    setRecovering(false)
    setStreaming(false)
    setFocusRequest((n) => n + 1)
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

  /** A chat was picked in the list: show it, say which, and keep focus somewhere until the composer is ready. */
  function pickChat(session: ChatSession) {
    hideList()
    listButton.current?.focus() // the composer is disabled while the chat loads; it takes focus once ready
    if (session.id !== chatRef.current.sessionId) switchChat(session.id)
    else setFocusRequest((n) => n + 1)
    setOpened(t('list.opened', { title: chatTitle(t, formatDateTime, session) }))
  }

  /** A chat was deleted. Its replies have nowhere to go; the open one hands over to the next most recent. */
  function chatDeleted(id: string, next: ChatSession | undefined) {
    abortStreams(id)
    if (!next) backButton.current?.focus() // no row is left to take the focus
    if (chatRef.current.sessionId !== id) return
    switchChat(next?.id ?? null)
    if (next) setOpened(t('list.opened', { title: chatTitle(t, formatDateTime, next) }))
  }

  async function currentStatus(chat: Chat, messageId: string) {
    if (!chat.sessionId) return null
    try {
      const all = await listMessages(chat.sessionId)
      return all.find((m) => m.id === messageId)?.proposal_status ?? null
    } catch {
      return null
    }
  }

  /** Asks for the proposal and appends it as a card; errors go back to the place cards. */
  async function addPlacesToDay(messageId: string, placeIds: string[], dayId: string) {
    const chat = chatRef.current
    const created = await addPlaces(messageId, placeIds, dayId)
    if (chatRef.current !== chat) return // stored there; it shows when that chat is opened again
    const fresh = toItems([created]).filter((n) => !itemsRef.current.some((i) => i.key === n.key))
    setItems((all) => [...all, ...fresh.filter((n) => !all.some((i) => i.key === n.key))])
    const title = fresh.map((i) => i.text || (i.proposal ? proposalTitle(t, i.proposal) : '')).join(' ')
    setAnnounce('') // the same title twice must change the live region again
    setTimeout(() => {
      if (chatRef.current === chat) setAnnounce(title)
    }, 50)
  }

  async function answer(messageId: string, kind: 'confirm' | 'reject', opIndexes?: number[]) {
    const chat = chatRef.current
    // The map belongs to the chat on screen: a late answer must not wipe another chat's markers.
    const clearMap = () => {
      if (chatRef.current !== chat) return
      setPlaceMarkers(null)
      setPreview(null)
    }
    setBusyId(messageId)
    patchProposal(messageId, { error: null })
    try {
      if (kind === 'confirm') {
        const confirmed = await confirmProposal(messageId, opIndexes)
        clearMap()
        patchProposal(messageId, { state: 'confirmed', applied: confirmed.proposal_applied ?? confirmed.message.proposal_applied ?? null })
        // The server changed the itinerary: pull it and refresh the warnings.
        await syncEngine.syncNow()
        void client.invalidateQueries({ queryKey: feasibilityQuery(tripId).queryKey })
      } else {
        await rejectProposal(messageId)
        clearMap()
        patchProposal(messageId, { state: 'rejected' })
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        // Already answered elsewhere, or the trip moved on: show what the server says.
        const current = await currentStatus(chat, messageId)
        if (current && current !== 'pending') patchProposal(messageId, { state: current })
        else patchProposal(messageId, { state: 'stale', error: apiErrorText(err) })
      } else {
        patchProposal(messageId, { error: err instanceof ApiError ? apiErrorText(err) : t('genericError') })
      }
    } finally {
      setBusyId((current) => (current === messageId ? null : current))
    }
  }

  const tooLong = [...text.trim()].length > MAX_MESSAGE // code points, as the server counts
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
          <button
            type="button"
            ref={backButton}
            className="back-control back-control--chat"
            aria-label={listOpen ? t('list.back.label') : t(`back.${backTo}.label`)}
            onClick={listOpen ? closeList : onClose}
          >
            <BackChevron />
            <span aria-hidden="true">{listOpen ? t('list.back.text') : t(`back.${backTo}.text`)}</span>
          </button>
          <h2 className="chat__title">{listOpen ? t('list.title') : t('title')}</h2>
          <div className="chat__header-actions">
            <button
              type="button"
              className="chat__icon-button"
              ref={listButton}
              aria-label={t('list.open')}
              aria-expanded={listOpen}
              onClick={listOpen ? closeList : openList}
            >
              <ChatsIcon />
            </button>
            <button
              type="button"
              className="chat__icon-button"
              aria-label={t('newChat')}
              disabled={!online}
              onClick={() => {
                if (listOpen) hideList()
                switchChat(null)
              }}
            >
              <NewChatIcon />
            </button>
          </div>
        </div>
        {listOpen && (
          <ChatList
            tripId={tripId}
            openId={chatRef.current.sessionId}
            online={online}
            onPick={pickChat}
            onDeleted={chatDeleted}
          />
        )}
        <div className="chat__body" hidden={listOpen}>
          <div className="chat__scroll" aria-busy={loading}>
            <MessageList
              key={chatKey}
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
              onChange={(e) => {
                restoredQuestion.current = null // edited: now the user's own draft
                setText(e.target.value)
              }}
            />
            <button
              type="submit"
              className="chat__send"
              aria-label={t('send')}
              disabled={!ready || loading || streaming || !online || text.trim() === '' || tooLong}
            >
              <SendIcon />
            </button>
          </form>
          {tooLong && (
            <p role="status" className="chat__offline">
              {t('tooLong', { max: formatNumber(MAX_MESSAGE) })}
            </p>
          )}
          {!online && (
            <p role="status" className="chat__offline">
              {t('offline')}
            </p>
          )}
        </div>
        {/* Outside the body above, which is hidden while the list is open: a region that just reappeared is not read. */}
        <div aria-live="polite" className="visually-hidden" data-announce="chat">
          {opened}
        </div>
      </div>
    </GlassSheet>
  )
  return (
    <div className="chat-host" hidden={hidden}>
      <PreviewGate.Provider value={!hidden && !listOpen}>{sheet}</PreviewGate.Provider>
    </div>
  )
}
