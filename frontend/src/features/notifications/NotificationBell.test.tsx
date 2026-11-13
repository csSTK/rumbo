import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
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
  it('announces the unread count in its label and badge', async () => {
    stubList(3)
    renderInApp(<NotificationBell />)
    const bell = await screen.findByRole('button', { name: 'Notifications, 3 unread' })
    expect(bell).toHaveTextContent('3')
  })

  it('has a plain label and no badge when everything is read', async () => {
    stubList(0)
    renderInApp(<NotificationBell />)
    const bell = await screen.findByRole('button', { name: 'Notifications' })
    expect(bell).not.toHaveTextContent(/\d/)
  })

  it('opens the notification sheet', async () => {
    stubList(0)
    renderInApp(<NotificationBell />)
    await userEvent.click(await screen.findByRole('button', { name: 'Notifications' }))
    expect(await screen.findByRole('dialog', { name: 'Notifications' })).toBeInTheDocument()
  })
})
