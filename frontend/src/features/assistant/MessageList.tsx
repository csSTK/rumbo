import { type ReactNode, useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useDays } from '../trips/hooks'
import type { ChatPlace, ProposalApplied, ProposalOp, TravelSearch } from './api'
import { Markdown } from './markdown'
import { PlaceCards } from './PlaceCards'
import { type CardState, ProposalCard } from './ProposalCard'
import { TravelCards } from './TravelCards'
import { findReferences, type RefContext } from './references'

export interface ChatItem {
  key: string
  role: 'user' | 'assistant'
  text: string
  proposal?: {
    messageId: string
    summary: string
    summaryCode?: string | null
    summaryParams?: Record<string, string | number | boolean> | null
    ops: ProposalOp[]
    state: CardState
    /** What the confirm applied (op subset, undo plan). */
    applied?: ProposalApplied | null
    error: string | null
  }
  /** Id of the stored reply the places belong to (what 'Add to day' is sent for). */
  messageId?: string
  /** Places the reply names; shown as cards under it. */
  places?: ChatPlace[]
  /** Travel searches of the reply; shown as cards and search links under it. */
  travel?: TravelSearch[]
  /** The reply hit the provider's output limit and stops mid-answer. */
  cutOff?: boolean
}

export function MessageList({
  items,
  tool,
  working = false,
  workingLabel,
  canConfirm,
  busyId,
  onConfirm,
  onReject,
  tripId,
  onOpenDay,
  openDayId,
  onAddPlaces,
  onCopy,
  copiedKey,
  onRetry,
  retryDisabled = false,
}: {
  items: ChatItem[]
  tool: string | null
  /** The assistant is answering but no text is streaming right now. */
  working?: boolean
  /** Accessible status text of the indicator; defaults to 'Thinking…'. One slot for per-tool phrases. */
  workingLabel?: string
  canConfirm: boolean
  busyId: string | null
  onConfirm: (messageId: string, opIndexes?: number[]) => void
  onReject: (messageId: string) => void
  /** Trip whose days and stops replies may name; without it (or without `onOpenDay`) replies show no buttons. */
  tripId?: string
  /** Opens a day (and selects one of its stops) in the day view and brings the sheet to half height. */
  onOpenDay?: (dayId: string, stopId?: string) => void
  /** The day open in the day view ('Add to day N' targets it; without it the cards offer a day picker). */
  openDayId?: string
  /** Asks for an add-to-day proposal for places of a reply; rejects with an ApiError. */
  onAddPlaces?: (messageId: string, placeIds: string[], dayId: string) => Promise<void>
  /** Per-message Copy on finished replies (not while one is streaming). */
  onCopy?: (key: string, text: string) => void
  /** The reply whose Copy button shows the confirmation. */
  copiedKey?: string | null
  /** Re-sends the last user message; offered under the last reply. */
  onRetry?: () => void
  /** The retry action is shown but not usable (offline). */
  retryDisabled?: boolean
}) {
  const { t } = useTranslation('assistant')
  const days = useDays(tripId ?? '')
  const refs = useMemo<RefContext | null>(() => {
    if (!tripId || !onOpenDay || !days) return null
    return {
      dayCount: days.length,
      stops: days.flatMap((d) => d.stops.map((s) => ({ id: s.id, dayId: d.id, name: s.place.name }))),
    }
  }, [tripId, onOpenDay, days])
  const renderText = (text: string): ReactNode => {
    if (!refs || !onOpenDay) return text
    return findReferences(text, refs).map((seg, i) => {
      if (seg.type === 'text') return seg.text
      const dayId = seg.type === 'day' ? days?.[seg.day - 1]?.id : seg.stop.dayId
      if (!dayId) return seg.text
      const stopId = seg.type === 'stop' ? seg.stop.id : undefined
      return (
        <button
          key={i}
          type="button"
          className="chat__ref"
          aria-label={t(seg.type === 'day' ? 'ref.openDay' : 'ref.openStop', { name: seg.text })}
          onClick={() => onOpenDay(dayId, stopId)}
        >
          {seg.text}
        </button>
      )
    })
  }
  const end = useRef<HTMLDivElement>(null)
  const size = items.length + items.reduce((n, i) => n + i.text.length, 0)
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'end' })
  }, [size, tool, working])

  return (
    <div className="chat__list">
      {items.length === 0 && <p className="chat__hint">{t('hint')}</p>}
      {/* A plain list, not a live region: the streaming text is announced once through the sheet's own status. */}
      {items.length > 0 && (
        <div role="list" aria-label={t('messagesLabel')} className="chat__messages">
          {items.map((item, index) => (
            <div key={item.key} role="listitem" className={`chat__message chat__message--${item.role}`}>
              <span className="visually-hidden">{t(`author.${item.role}`)}</span>
              {item.text.trim() &&
                (item.role === 'assistant' ? (
                  <div className="chat__bubble chat__bubble--md">
                    <Markdown text={item.text} renderText={renderText} />
                  </div>
                ) : (
                  <p className="chat__bubble">{item.text}</p>
                ))}
              {item.cutOff && (
                <p className="chat__cutoff" role="note">
                  {t('cutOff')}
                </p>
              )}
              {tripId && item.messageId && item.places && item.places.length > 0 && (
                <PlaceCards
                  tripId={tripId}
                  places={item.places}
                  canEdit={canConfirm && onAddPlaces !== undefined}
                  openDayId={openDayId}
                  onAdd={(ids, dayId) => onAddPlaces?.(item.messageId!, ids, dayId) ?? Promise.resolve()}
                />
              )}
              {item.travel && item.travel.length > 0 && <TravelCards searches={item.travel} />}
              {item.role === 'assistant' && item.text.trim() && !working && (onCopy || (onRetry && index === items.length - 1)) && (
                <div className="chat__actions">
                  {onCopy && (
                    <button type="button" className="chat__action" aria-label={t('copyLabel')} onClick={() => onCopy(item.key, item.text)}>
                      {copiedKey === item.key ? t('copied') : t('copy')}
                    </button>
                  )}
                  {onRetry && index === items.length - 1 && (
                    <button type="button" className="chat__action" disabled={retryDisabled} onClick={onRetry}>
                      {t('retry')}
                    </button>
                  )}
                </div>
              )}
              {item.proposal && (
                <ProposalCard
                  messageId={item.proposal.messageId}
                  summary={item.proposal.summary}
                  summaryCode={item.proposal.summaryCode}
                  summaryParams={item.proposal.summaryParams}
                  ops={item.proposal.ops}
                  tripId={tripId}
                  state={item.proposal.state}
                  applied={item.proposal.applied}
                  canConfirm={canConfirm}
                  busy={busyId === item.proposal.messageId}
                  error={item.proposal.error}
                  onConfirm={(indexes) => onConfirm(item.proposal!.messageId, indexes)}
                  onReject={() => onReject(item.proposal!.messageId)}
                />
              )}
            </div>
          ))}
        </div>
      )}
      {working && (
        <div className="chat__message chat__message--assistant">
          <div className="chat__working" role="img" aria-label={workingLabel ?? t('working')}>
            <span className="chat__dot" />
            <span className="chat__dot" />
            <span className="chat__dot" />
            {workingLabel && (
              <span className="chat__working-label" aria-hidden="true">
                {workingLabel}
              </span>
            )}
          </div>
        </div>
      )}
      {/* Always mounted so the phrase of a starting tool is announced politely. */}
      <p className="chat__tool" aria-live="polite">
        {tool}
      </p>
      <div ref={end} />
    </div>
  )
}
