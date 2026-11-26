import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { anyErrorText } from '../../shared/api/errorText'
import { useFormatters } from '../../shared/i18n'
import { Sheet } from '../../shared/ui/Sheet'
import '../trips/create-trip-sheet.css'
import {
  calendarFeedKey,
  calendarFeedQuery,
  createCalendarFeed,
  isHttps,
  revokeCalendarFeed,
  webcalUrl,
} from './calendarFeedApi'
import './export.css'

/**
 * Calendar subscription of the current member: create (the URL is shown once), replace (rotate)
 * and revoke. The full URL lives only in this component's state; reopening shows the status.
 * Rendered in a portal so a glass ancestor (backdrop-filter) cannot capture its fixed layout.
 */
export function CalendarFeedSheet({ tripId, onClose }: { tripId: string; onClose: () => void }) {
  const { t } = useTranslation('export')
  const { formatDateRange } = useFormatters()
  const client = useQueryClient()
  const status = useQuery(calendarFeedQuery(tripId))
  const [url, setUrl] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<'replace' | 'revoke' | null>(null)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const fieldRef = useRef<HTMLInputElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const actionsRef = useRef<HTMLDivElement>(null)
  const lastTrigger = useRef<'replace' | 'revoke' | null>(null)
  const wasConfirming = useRef(false)
  const questionId = useId()

  const create = useMutation({
    mutationFn: () => createCalendarFeed(tripId),
    // The token URL must not outlive the sheet in the mutation cache.
    gcTime: 0,
    onSuccess: (created) => {
      setUrl(created.url)
      setCopyState('idle')
      setConfirm(null)
      client.setQueryData(calendarFeedKey(tripId), { active: true, created_at: created.created_at })
    },
  })
  const revoke = useMutation({
    mutationFn: () => revokeCalendarFeed(tripId),
    onSuccess: () => {
      setUrl(null)
      setConfirm(null)
      client.setQueryData(calendarFeedKey(tripId), { active: false, created_at: null })
    },
  })

  useEffect(() => () => create.reset(), [create.reset]) // eslint-disable-line react-hooks/exhaustive-deps

  // Focus follows the confirm block: Cancel when it opens, the action that opened it when it closes.
  useEffect(() => {
    if (confirm !== null) {
      wasConfirming.current = true
      cancelRef.current?.focus()
      return
    }
    if (!wasConfirming.current) return
    wasConfirming.current = false
    const actions = actionsRef.current
    const target =
      (lastTrigger.current && actions?.querySelector<HTMLButtonElement>(`[data-action="${lastTrigger.current}"]`)) ||
      actions?.querySelector<HTMLButtonElement>('button')
    target?.focus()
  }, [confirm, status.data?.active])

  async function copy() {
    if (url === null) return
    try {
      await navigator.clipboard.writeText(url)
      setCopyState('copied')
    } catch {
      // Clipboard blocked: select the text so it can be copied by hand, and say so.
      setCopyState('failed')
      fieldRef.current?.select()
    }
  }

  const busy = create.isPending || revoke.isPending
  const failure = create.error ?? revoke.error
  const active = status.data?.active ?? false
  const since = status.data?.created_at ? formatDateRange(status.data.created_at.slice(0, 10), null) : null

  const run = (action: 'create' | 'replace' | 'revoke') => {
    create.reset()
    revoke.reset()
    if (action === 'revoke') revoke.mutate()
    else create.mutate()
  }

  return createPortal(
    <Sheet label={t('feed.title')} onClose={onClose}>
      <div className="sheet__form feed">
        <h2 className="sheet__title">{t('feed.title')}</h2>
        <p className="sheet__text">{t('feed.intro')}</p>
        <p className="sheet__text">{t('feed.anyone')}</p>
        <p className="sheet__text">{t('feed.refresh')}</p>

        {status.isPending && <div aria-busy="true" />}
        {status.isError && (
          <p role="alert" className="sheet__notice">
            {t('feed.loadFailed')}
          </p>
        )}

        {url !== null && (
          <div className="feed__link">
            <label className="sheet__label" htmlFor="feed-link">
              {t('feed.linkLabel')}
            </label>
            <div className="feed__row">
              <input
                id="feed-link"
                ref={fieldRef}
                className="sheet__input"
                readOnly
                value={url}
                onFocus={(e) => e.currentTarget.select()}
              />
              <button type="button" className="sheet__button feed__copy" onClick={() => void copy()}>
                {copyState === 'copied' ? t('feed.copied') : t('feed.copy')}
              </button>
            </div>
            <p role="status" className="sheet__text">
              {copyState === 'copied' ? t('feed.copiedNote') : copyState === 'failed' ? t('feed.copyFailed') : ''}
            </p>
            <a className="feed__open" href={webcalUrl(url)}>
              {t('feed.open')}
            </a>
            <p className="sheet__text">{t('feed.onlyOnce')}</p>
            {!isHttps(url) && <p className="sheet__text">{t('feed.httpsHint')}</p>}
          </div>
        )}

        {url === null && status.data && (
          <p className="sheet__text">
            {!active ? t('feed.inactive') : since ? t('feed.activeSince', { date: since }) : t('feed.active')}
          </p>
        )}

        {failure && (
          <p role="alert" className="sheet__notice">
            {anyErrorText(failure)}
          </p>
        )}

        {confirm !== null && (
          <div className="feed__confirm" role="group" aria-labelledby={questionId}>
            <p id={questionId} className="sheet__text">{confirm === 'replace' ? t('feed.confirmReplace') : t('feed.confirmRevoke')}</p>
            <div className="sheet__actions">
              <button
                type="button"
                ref={cancelRef}
                className="sheet__button sheet__button--quiet"
                disabled={busy}
                onClick={() => setConfirm(null)}
              >
                {t('feed.cancel')}
              </button>
              <button
                type="button"
                className={confirm === 'revoke' ? 'sheet__button sheet__button--danger' : 'sheet__button'}
                disabled={busy}
                onClick={() => run(confirm)}
              >
                {t('feed.confirm')}
              </button>
            </div>
          </div>
        )}

        {confirm === null && status.data && (
          <div className="sheet__actions" ref={actionsRef}>
            {active ? (
              <>
                <button type="button" className="sheet__button sheet__button--quiet" data-action="replace" disabled={busy} onClick={() => { lastTrigger.current = 'replace'; setConfirm('replace') }}>
                  {t('feed.replace')}
                </button>
                <button type="button" className="sheet__button sheet__button--danger" data-action="revoke" disabled={busy} onClick={() => { lastTrigger.current = 'revoke'; setConfirm('revoke') }}>
                  {t('feed.revoke')}
                </button>
              </>
            ) : (
              <button type="button" className="sheet__button" disabled={busy} onClick={() => run('create')}>
                {t('feed.create')}
              </button>
            )}
          </div>
        )}
        <div className="sheet__actions">
          <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
            {t('feed.close')}
          </button>
        </div>
      </div>
    </Sheet>,
    document.body,
  )
}
