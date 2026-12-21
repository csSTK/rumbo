import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { NewTabHint } from '../../shared/ui/NewTabHint'
import { ApiError } from '../../shared/api/apiFetch'
import { anyErrorText } from '../../shared/api/errorText'
import { readAttachment } from '../../shared/offline/attachments'
import { fetchAttachment } from './api'
import './ticket.css'

type Ticket = { state: 'loading' } | { state: 'unavailable' } | { state: 'error'; message: string } | { state: 'ready'; url: string; type: string }

const DOWNLOAD_TYPES: [string, string][] = [
  ['application/vnd.apple.pkpass', '.pkpass'],
  ['text/calendar', '.ics'],
]

/**
 * The booking's attached file: an image (a QR code or scan, incl. WebP) shown large, a PDF as an "Open ticket" link,
 * a Wallet pass or calendar file (.pkpass, .ics) as a Download button.
 * Read from the device first (trips marked offline keep their tickets); the network is the fallback,
 * and a stored file of an older booking version is only used when there is no connection.
 */
export function TicketView({
  tripId,
  bookingId,
  version,
  online,
}: {
  tripId: string
  bookingId: string
  version: number
  online: boolean
}) {
  const { t } = useTranslation('bookings')
  const [ticket, setTicket] = useState<Ticket>({ state: 'loading' })

  useEffect(() => {
    let url: string | null = null
    let cancelled = false
    const show = (blob: Blob) => {
      url = URL.createObjectURL(blob)
      setTicket({ state: 'ready', url, type: blob.type })
    }
    setTicket({ state: 'loading' })
    void (async () => {
      const local = await readAttachment(bookingId).catch(() => undefined)
      if (cancelled) return
      if (local && (local.version === version || !online)) return show(local.blob)
      if (!online) return setTicket({ state: 'unavailable' })
      try {
        const blob = await fetchAttachment(tripId, bookingId)
        if (!cancelled) show(blob)
      } catch (error: unknown) {
        if (cancelled) return
        if (local) show(local.blob)
        else {
          // A non-JSON error body becomes code unknown_error: say what failed here instead of the generic sentence.
          const message = error instanceof ApiError && error.code === 'unknown_error' ? t('ticketView.loadError') : anyErrorText(error)
          setTicket({ state: 'error', message })
        }
      }
    })()
    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [tripId, bookingId, version, online])

  if (ticket.state === 'unavailable') {
    return (
      <p role="status" className="bookings__hint">
        {t('ticketView.unavailable')}
      </p>
    )
  }
  if (ticket.state === 'loading') return <div aria-busy="true" />
  if (ticket.state === 'error') {
    return (
      <p role="alert" className="bookings__notice">
        {ticket.message}
      </p>
    )
  }
  if (ticket.type.startsWith('image/')) {
    return (
      <figure className="ticket">
        <img src={ticket.url} alt={t('ticketView.alt')} className="ticket__image" />
        <figcaption className="bookings__hint">{t('ticketView.brightness')}</figcaption>
      </figure>
    )
  }
  const extension = DOWNLOAD_TYPES.find(([type]) => ticket.type.startsWith(type))?.[1]
  if (extension) {
    // A Wallet pass or calendar file is not shown by the browser: the user saves it and opens it in Wallet or Calendar.
    return (
      <a className="bookings__button bookings__button--link" href={ticket.url} download={`${t('ticketView.downloadName')}${extension}`}>
        {t('ticketView.download')}
      </a>
    )
  }
  return (
    <a className="bookings__button bookings__button--link" href={ticket.url} target="_blank" rel="noopener noreferrer">
      {t('ticketView.open')}
      <NewTabHint />
    </a>
  )
}
