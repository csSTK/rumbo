import { render, screen } from '@testing-library/react'
import { i18n } from '../../shared/i18n'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { describeTransportStatus, type TransportStatus } from './transportStatus'
import { TransportStatusBadge } from './TransportStatusBadge'
import type { Booking } from './api'

const NOW = new Date('2027-05-01T14:30:00Z')
const FETCHED = '2027-05-01T14:05:00Z'

const booking = (details: Record<string, unknown> = {}) => ({ id: 'b1', type: 'train', details }) as unknown as Booking
const status = (over: Partial<TransportStatus> = {}): TransportStatus => ({
  id: 's1', version: 1, deleted_at: null, booking_id: 'b1', trip_id: 't1', status: 'on_time', delay_minutes: null,
  departure_platform: null, arrival_platform: null, expected_departure: null, expected_arrival: null,
  fetched_at: FETCHED, ...over,
}) as TransportStatus

afterEach(() => vi.restoreAllMocks())

describe('describeTransportStatus', () => {
  it('maps states, hides scheduled and unknown', () => {
    expect(describeTransportStatus(status({ status: 'on_time' }), booking())?.kind).toBe('on_time')
    expect(describeTransportStatus(status({ status: 'delayed', delay_minutes: 12 }), booking())).toMatchObject({ kind: 'delayed', minutes: 12, tone: 'warn' })
    expect(describeTransportStatus(status({ status: 'cancelled' }), booking())).toMatchObject({ kind: 'cancelled', tone: 'bad' })
    expect(describeTransportStatus(status({ status: 'scheduled' }), booking())).toBeNull()
    expect(describeTransportStatus(status({ status: 'unknown' }), booking())).toBeNull()
  })
  it('flags a platform that differs from the booking', () => {
    const s = status({ status: 'on_time', departure_platform: '7' })
    expect(describeTransportStatus(s, booking({ platform: '5' }))).toMatchObject({ platform: '7', platformChanged: true })
    expect(describeTransportStatus(s, booking({ platform: '7' }))).toMatchObject({ platformChanged: false })
    expect(describeTransportStatus(s, booking())).toMatchObject({ platform: '7', platformChanged: false })
  })
})

describe('TransportStatusBadge', () => {
  it('shows on time with the update time while online', () => {
    render(<TransportStatusBadge status={status()} booking={booking()} online now={NOW} />)
    expect(screen.getByRole('group', { name: 'Live status' })).toHaveTextContent('On time')
    expect(screen.getByText(/^Updated \d{1,2}:\d{2}/)).toBeInTheDocument()
  })
  it('shows the delay in minutes', () => {
    render(<TransportStatusBadge status={status({ status: 'delayed', delay_minutes: 12 })} booking={booking()} online now={NOW} />)
    expect(screen.getByText('+12 min')).toBeInTheDocument()
    expect(screen.getByText('Delayed by 12 minutes')).toBeInTheDocument()
  })
  it('shows cancelled as text', () => {
    render(<TransportStatusBadge status={status({ status: 'cancelled' })} booking={booking()} online now={NOW} />)
    expect(screen.getByText('Cancelled')).toBeInTheDocument()
  })
  it('shows departed and arrived', () => {
    const { rerender } = render(<TransportStatusBadge status={status({ status: 'departed' })} booking={booking()} online now={NOW} />)
    expect(screen.getByText('Departed')).toBeInTheDocument()
    rerender(<TransportStatusBadge status={status({ status: 'arrived' })} booking={booking()} online now={NOW} />)
    expect(screen.getByText('Arrived')).toBeInTheDocument()
  })
  it('shows the platform and highlights a change', () => {
    const { rerender } = render(<TransportStatusBadge status={status({ departure_platform: '7' })} booking={booking({ platform: '7' })} online now={NOW} />)
    expect(screen.getByText('Platform 7')).toBeInTheDocument()
    expect(screen.queryByText(/changed/i)).toBeNull()
    rerender(<TransportStatusBadge status={status({ departure_platform: '7' })} booking={booking({ platform: '5' })} online now={NOW} />)
    expect(screen.getByText('Platform 7 (changed)')).toBeInTheDocument()
  })
  it('renders nothing for scheduled or unknown without a platform', () => {
    const { container } = render(<TransportStatusBadge status={status({ status: 'unknown' })} booking={booking()} online now={NOW} />)
    expect(container).toBeEmptyDOMElement()
  })
  it('offline shows the last known state with its age', () => {
    render(<TransportStatusBadge status={status({ status: 'delayed', delay_minutes: 5 })} booking={booking()} online={false} now={NOW} />)
    expect(screen.getByText('+5 min')).toBeInTheDocument()
    expect(screen.getByText('Last known 25 min. ago')).toBeInTheDocument()
    expect(screen.queryByText(/^Updated/)).toBeNull()
  })
  it('speaks German', async () => {
    await i18n.changeLanguage('de')
    render(<TransportStatusBadge status={status({ status: 'delayed', delay_minutes: 12, departure_platform: '7' })} booking={booking({ platform: '5' })} online={false} now={NOW} />)
    expect(screen.getByText('+12 Min.')).toBeInTheDocument()
    expect(screen.getByText('Gleis 7 (geändert)')).toBeInTheDocument()
    expect(screen.getByText(/^Zuletzt bekannt vor 25 Min\./)).toBeInTheDocument()
    await i18n.changeLanguage('en')
  })
})
