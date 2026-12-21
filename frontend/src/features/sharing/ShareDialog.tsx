import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useFormatters } from '../../shared/i18n'
import { anyErrorText } from '../../shared/api/errorText'
import { useDialogFocus } from '../../shared/ui/useDialogFocus'
import '../trips/create-trip-sheet.css'
import {
  createShareLink,
  revokeShareLink,
  shareLinkKey,
  shareLinkQuery,
  shareUrl,
  updateShareLink,
  updateShareLinkWishlist,
} from './api'
import './sharing.css'

/** Owner dialog: create, copy and revoke the public read-only link of a trip. Online only. */
export function ShareDialog({ tripId, hasOrigin = false, onClose }: { tripId: string; hasOrigin?: boolean; onClose: () => void }) {
  const { t } = useTranslation('sharing')
  const { formatDateRange } = useFormatters()
  const errorText = (error: unknown): string =>
    anyErrorText(error)
  const client = useQueryClient()
  const status = useQuery(shareLinkQuery(tripId))
  // The server never returns the token again, so the full link lives only in this state.
  const [url, setUrl] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  // The switch value before a link exists; it goes with the create call.
  const [draftOrigin, setDraftOrigin] = useState(false)
  const [draftWishlist, setDraftWishlist] = useState(false)
  const fieldRef = useRef<HTMLInputElement>(null)

  const dialogRef = useRef<HTMLDivElement>(null)
  useDialogFocus(dialogRef, { onClose })

  const updateOrigin = useMutation({
    mutationFn: (include: boolean) => updateShareLink(tripId, include),
    onSuccess: (next) => client.setQueryData(shareLinkKey(tripId), next),
  })
  const linked = status.data?.active ?? false
  const shownOrigin = updateOrigin.isPending
    ? updateOrigin.variables
    : linked
      ? (status.data?.include_origin ?? false)
      : draftOrigin

  const updateWishlist = useMutation({
    mutationFn: (include: boolean) => updateShareLinkWishlist(tripId, include),
    onSuccess: (next) => client.setQueryData(shareLinkKey(tripId), next),
  })
  const shownWishlist = updateWishlist.isPending
    ? updateWishlist.variables
    : linked
      ? (status.data?.include_wishlist ?? false)
      : draftWishlist

  const create = useMutation({
    mutationFn: () => createShareLink(tripId, hasOrigin && shownOrigin, shownWishlist),
    onSuccess: (created) => {
      setUrl(shareUrl(created.token))
      setCopied(false)
      void client.invalidateQueries({ queryKey: shareLinkKey(tripId) })
    },
  })
  const revoke = useMutation({
    mutationFn: () => revokeShareLink(tripId),
    onSuccess: () => {
      setUrl(null)
      setDraftOrigin(false)
      setDraftWishlist(false)
      void client.invalidateQueries({ queryKey: shareLinkKey(tripId) })
    },
  })

  async function copy() {
    if (url === null) return
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
    } catch {
      // Clipboard blocked: select the text so the visitor can copy it by hand.
      fieldRef.current?.select()
    }
  }

  const failure = create.error ?? revoke.error ?? updateOrigin.error ?? updateWishlist.error
  const busy = create.isPending || revoke.isPending || updateOrigin.isPending || updateWishlist.isPending
  const active = status.data?.active ?? false
  const since = status.data?.created_at ? formatDateRange(status.data.created_at.slice(0, 10), null) : null

  // Portaled: the trip header's backdrop-filter would otherwise be the containing block of this fixed backdrop.
  return createPortal(
    <div className="sheet-backdrop share__backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="share-title" className="sheet__title">
          {t('dialog.title')}
        </h2>
        <p className="share__text">
          {t('dialog.text')}
        </p>

        {status.isPending && <div aria-busy="true" />}
        {status.isError && (
          <p role="alert" className="sheet__notice">
            {t('dialog.loadFailed')}
          </p>
        )}

        {url !== null && (
          <div className="share__link">
            <label className="sheet__label" htmlFor="share-link">
              {t('dialog.linkLabel')}
            </label>
            <div className="share__row">
              <input
                id="share-link"
                ref={fieldRef}
                className="sheet__input"
                readOnly
                value={url}
                onFocus={(e) => e.currentTarget.select()}
              />
              <button type="button" className="sheet__button share__copy" onClick={() => void copy()}>
                {copied ? t('dialog.copied') : t('dialog.copy')}
              </button>
            </div>
            <p className="share__text">{t('dialog.onlyOnce')}</p>
          </div>
        )}

        {url === null && active && (
          <p className="share__text">
            {since ? t('dialog.activeSince', { date: since }) : t('dialog.active')}
          </p>
        )}

        {hasOrigin && status.data && (
          <div className="share__origin">
            <label className="share__switch">
              <input
                type="checkbox"
                role="switch"
                className="share__switch-box"
                aria-describedby="share-origin-hint"
                checked={shownOrigin}
                disabled={busy}
                onChange={(e) => {
                  create.reset()
                  revoke.reset()
                  updateWishlist.reset()
                  if (linked) updateOrigin.mutate(e.target.checked)
                  else setDraftOrigin(e.target.checked)
                }}
              />
              <span>{t('dialog.showOrigin')}</span>
            </label>
            <p id="share-origin-hint" className="share__text">
              {t('dialog.showOriginHint')}
            </p>
          </div>
        )}

        {status.data && (
          <div className="share__origin">
            <label className="share__switch">
              <input
                type="checkbox"
                role="switch"
                className="share__switch-box"
                aria-describedby="share-wishlist-hint"
                checked={shownWishlist}
                disabled={busy}
                onChange={(e) => {
                  create.reset()
                  revoke.reset()
                  updateOrigin.reset()
                  if (linked) updateWishlist.mutate(e.target.checked)
                  else setDraftWishlist(e.target.checked)
                }}
              />
              <span>{t('dialog.includeWishlist')}</span>
            </label>
            <p id="share-wishlist-hint" className="share__text">
              {t('dialog.includeWishlistHint')}
            </p>
          </div>
        )}

        {failure && (
          <p role="alert" className="sheet__notice">
            {errorText(failure)}
          </p>
        )}

        <div className="sheet__actions">
          {status.data && !active && url === null && (
            <button type="button" className="sheet__button" disabled={busy} onClick={() => create.mutate()}>
              {t('dialog.create')}
            </button>
          )}
          {status.data && (active || url !== null) && (
            <>
              <button
                type="button"
                className="sheet__button sheet__button--quiet"
                disabled={busy}
                onClick={() => revoke.mutate()}
              >
                {t('dialog.revoke')}
              </button>
              {url === null && (
                <button type="button" className="sheet__button" disabled={busy} onClick={() => create.mutate()}>
                  {t('dialog.createNew')}
                </button>
              )}
            </>
          )}
          <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
            {t('dialog.done')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
