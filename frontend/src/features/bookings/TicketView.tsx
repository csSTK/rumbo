import { useEffect, useState } from 'react'
import { fetchAttachment } from './api'

type Ticket = { state: 'loading' } | { state: 'error'; message: string } | { state: 'ready'; url: string; type: string }

/** The booking's attached file: an image (a QR code or scan) shown large, a PDF as an "Open ticket" link. Needs a connection. */
export function TicketView({ tripId, bookingId, online }: { tripId: string; bookingId: string; online: boolean }) {
  const [ticket, setTicket] = useState<Ticket>({ state: 'loading' })

  useEffect(() => {
    if (!online) return
    let url: string | null = null
    let cancelled = false
    setTicket({ state: 'loading' })
    fetchAttachment(tripId, bookingId).then(
      (blob) => {
        if (cancelled) return
        url = URL.createObjectURL(blob)
        setTicket({ state: 'ready', url, type: blob.type })
      },
      (error: unknown) => {
        if (!cancelled) setTicket({ state: 'error', message: error instanceof Error ? error.message : 'Could not load the ticket.' })
      },
    )
    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [tripId, bookingId, online])

  if (!online) {
    return (
      <p role="status" className="bookings__hint">
        The ticket can only be opened online for now.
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
        <img src={ticket.url} alt="Ticket" className="ticket__image" />
        <figcaption className="bookings__hint">Turn your screen brightness up to scan the code.</figcaption>
      </figure>
    )
  }
  return (
    <a className="bookings__button bookings__button--link" href={ticket.url} target="_blank" rel="noopener noreferrer">
      Open ticket
    </a>
  )
}
