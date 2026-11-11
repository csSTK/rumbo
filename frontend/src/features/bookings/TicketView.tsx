import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { i18n } from '../../shared/i18n'
import { readAttachment } from '../../shared/offline/attachments'
import { fetchAttachment } from './api'
import './ticket.css'

type Ticket = { state: 'loading' } | { state: 'unavailable' } | { state: 'error'; message: string } | { state: 'ready'; url: string; type: string }

/**
 * The booking's attached file: an image (a QR code or scan) shown large, a PDF as an "Open ticket" link.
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
        else setTicket({ state: 'error', message: error instanceof Error ? error.message : i18n.t('bookings:ticketView.loadError') })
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
  return (
    <a className="bookings__button bookings__button--link" href={ticket.url} target="_blank" rel="noopener noreferrer">
      {t('ticketView.open')}
    </a>
  )
}
