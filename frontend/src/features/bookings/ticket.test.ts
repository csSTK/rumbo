import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const src = join(process.cwd(), 'src')

function read(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

const ticketView = read(join(src, 'features/bookings/TicketView.tsx'))
const ticketCss = read(join(src, 'features/bookings/ticket.css'))
const todayBookings = read(join(src, 'features/trips/today/TodayBookings.tsx'))

describe('ticket styles', () => {
  it('TicketView imports its own ticket.css', () => {
    expect(ticketView).toMatch(/import ['"]\.\/ticket\.css['"]/)
  })

  it('ticket.css holds the classes TicketView renders', () => {
    for (const selector of ['.ticket {', '.ticket__image {', '.bookings__hint', '.bookings__notice {', '.bookings__button--link']) {
      expect(ticketCss).toContain(selector)
    }
  })

  it('the Today view no longer imports bookings.css', () => {
    expect(todayBookings).not.toMatch(/bookings\.css/)
  })
})
