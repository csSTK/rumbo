import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import '../trips/create-trip-sheet.css'
import {
  createShareLink,
  revokeShareLink,
  shareLinkKey,
  shareLinkQuery,
  shareUrl,
} from './api'
import './sharing.css'

const dateFormat = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric' })

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'Something went wrong.'
}

/** Owner dialog: create, copy and revoke the public read-only link of a trip. Online only. */
export function ShareDialog({ tripId, onClose }: { tripId: string; onClose: () => void }) {
  const client = useQueryClient()
  const status = useQuery(shareLinkQuery(tripId))
  // The server never returns the token again, so the full link lives only in this state.
  const [url, setUrl] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const fieldRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const create = useMutation({
    mutationFn: () => createShareLink(tripId),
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

  const failure = create.error ?? revoke.error
  const busy = create.isPending || revoke.isPending
  const active = status.data?.active ?? false
  const since = status.data?.created_at ? dateFormat.format(new Date(status.data.created_at)) : null

  return (
    <div className="sheet-backdrop share__backdrop" onClick={onClose}>
      <div
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="share-title" className="sheet__title">
          Share this trip
        </h2>
        <p className="share__text">
          Anyone with the link can view the itinerary and copy it to their own trips. They cannot
          change yours.
        </p>

        {status.isPending && <div aria-busy="true" />}
        {status.isError && (
          <p role="alert" className="sheet__notice">
            Could not load the sharing status.
          </p>
        )}

        {url !== null && (
          <div className="share__link">
            <label className="sheet__label" htmlFor="share-link">
              Share link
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
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            <p className="share__text">This is the only time the full link is shown. Copy it now.</p>
          </div>
        )}

        {url === null && active && (
          <p className="share__text">
            A link is active{since ? ` since ${since}` : ''}. For safety it cannot be shown again.
            Creating a new link turns the old one off.
          </p>
        )}

        {failure && (
          <p role="alert" className="sheet__notice">
            {errorText(failure)}
          </p>
        )}

        <div className="sheet__actions">
          {status.data && !active && url === null && (
            <button type="button" className="sheet__button" disabled={busy} onClick={() => create.mutate()}>
              Create link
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
                Revoke link
              </button>
              {url === null && (
                <button type="button" className="sheet__button" disabled={busy} onClick={() => create.mutate()}>
                  Create new link
                </button>
              )}
            </>
          )}
          <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  )
}
