import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { LOCAL_WRITE_TIMEOUT } from '../../test/waits'
import { NotificationBell } from './NotificationBell'
import { renderInApp } from './testSupport'

afterEach(async () => {
  await db.meta.clear()
  vi.unstubAllGlobals()
})

function stubList(unread: number) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(Response.json({ items: [], unread_count: unread, has_more: false }))),
  )
}

describe('NotificationBell', () => {
  // Per-test budget: the settle wait (5 s) must fit inside the test, which the 5 s default cap would not allow.
  it('announces the unread count in its label and badge', async () => {
    stubList(3)
    renderInApp(<NotificationBell />)
    // The label only changes once the count query has settled (fetch, then the Dexie meta write).
    const bell = await screen.findByRole('button', { name: 'Notifications, 3 unread' }, { timeout: LOCAL_WRITE_TIMEOUT })
    expect(bell).toHaveTextContent('3')
  }, LOCAL_WRITE_TIMEOUT * 2)

  it('has a plain label and no badge when everything is read', async () => {
    stubList(0)
    renderInApp(<NotificationBell />)
    const bell = await screen.findByRole('button', { name: 'Notifications' })
    expect(bell).not.toHaveTextContent(/\d/)
  })

  it('draws the bell as a decorative Lucide icon that keeps its 1.75 stroke and size class', async () => {
    stubList(0)
    renderInApp(<NotificationBell />)
    const bell = await screen.findByRole('button', { name: 'Notifications' })
    const svg = bell.querySelector('svg')
    expect(svg?.getAttribute('class')).toContain('lucide')
    expect(svg?.getAttribute('class')).toContain('notification-bell__icon')
    expect(svg?.getAttribute('aria-hidden')).toBe('true')
    expect(svg?.getAttribute('stroke')).toBe('currentColor')
    expect(svg?.getAttribute('stroke-width')).toBe('1.75')
  })

  it('opens the notification sheet', async () => {
    stubList(0)
    renderInApp(<NotificationBell />)
    await userEvent.click(await screen.findByRole('button', { name: 'Notifications' }))
    expect(await screen.findByRole('dialog', { name: 'Notifications' })).toBeInTheDocument()
  })
})
