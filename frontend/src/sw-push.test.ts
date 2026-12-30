import { describe, expect, it, vi } from 'vitest'
import {
  FALLBACK_TITLE,
  handleNotificationClick,
  handlePush,
  safeTarget,
  type PushScope,
  type WindowClientLike,
} from './sw-push'

const ORIGIN = 'https://rumbo.example'

function makeScope(windows: WindowClientLike[] = []) {
  const showNotification = vi.fn().mockResolvedValue(undefined)
  const openWindow = vi.fn().mockResolvedValue(null)
  const scope: PushScope = {
    location: { origin: ORIGIN },
    registration: { showNotification },
    clients: { matchAll: vi.fn().mockResolvedValue(windows), openWindow },
  }
  return { scope, showNotification, openWindow }
}

async function push(scope: PushScope, json: unknown | (() => never)) {
  const waits: Promise<unknown>[] = []
  handlePush(
    {
      data: { json: typeof json === 'function' ? (json as () => never) : () => json },
      waitUntil: (p) => void waits.push(p),
    },
    scope,
  )
  await Promise.all(waits)
}

async function click(scope: PushScope, data: unknown) {
  const waits: Promise<unknown>[] = []
  const close = vi.fn()
  handleNotificationClick({ notification: { data, close }, waitUntil: (p) => void waits.push(p) }, scope)
  await Promise.all(waits)
  return close
}

describe('safeTarget', () => {
  it('accepts same-origin paths only', () => {
    expect(safeTarget('/trips/1?x=2', ORIGIN)).toBe(`${ORIGIN}/trips/1?x=2`)
    for (const bad of ['https://evil.example/x', '//evil.example/x', '/\\evil.example', 'javascript:alert(1)', 'trips/1', 42, null]) {
      expect(safeTarget(bad, ORIGIN)).toBeNull()
    }
  })
})

describe('push', () => {
  it('shows title and body as given with icon, badge and tag', async () => {
    const { scope, showNotification } = makeScope()
    await push(scope, { kind: 'invite', title: 'Neue Reise', body: 'Anna hat dich eingeladen', url: '/trips/abc', tag: 't1' })
    expect(showNotification).toHaveBeenCalledWith('Neue Reise', {
      body: 'Anna hat dich eingeladen',
      icon: '/icon-192.png',
      badge: '/badge-96.png',
      data: { url: '/trips/abc', kind: 'invite' },
      tag: 't1',
    })
  })

  it('uses the monochrome badge, not the full-colour icon, as the status-bar badge', async () => {
    const { scope, showNotification } = makeScope()
    await push(scope, { kind: 'x', title: 't', body: 'b', url: '/' })
    const options = showNotification.mock.calls[0]?.[1] as NotificationOptions
    expect(options.badge).toBe('/badge-96.png')
    expect(options.icon).toBe('/icon-192.png')
  })

  it('falls back to a generic title when missing or the payload is unusable', async () => {
    const a = makeScope()
    await push(a.scope, { kind: 'x', body: 'b', url: '/' })
    expect(a.showNotification.mock.calls[0]?.[0]).toBe(FALLBACK_TITLE)
    const b = makeScope()
    await push(b.scope, () => {
      throw new Error('bad json')
    })
    expect(b.showNotification.mock.calls[0]?.[0]).toBe(FALLBACK_TITLE)
  })

  it('stores an off-origin url as the app root', async () => {
    const { scope, showNotification } = makeScope()
    await push(scope, { kind: 'x', title: 't', body: 'b', url: 'https://evil.example/x' })
    expect(showNotification.mock.calls[0]?.[1].data).toMatchObject({ url: '/' })
  })
})

describe('notificationclick', () => {
  it('closes the notification and focuses an open client on the deep link', async () => {
    const client = { url: `${ORIGIN}/`, focus: vi.fn().mockResolvedValue(undefined), navigate: vi.fn().mockResolvedValue(undefined) }
    const { scope, openWindow } = makeScope([client])
    const close = await click(scope, { url: '/trips/abc' })
    expect(close).toHaveBeenCalled()
    expect(client.navigate).toHaveBeenCalledWith(`${ORIGIN}/trips/abc`)
    expect(client.focus).toHaveBeenCalled()
    expect(openWindow).not.toHaveBeenCalled()
  })

  it('opens the target when navigate rejects for an uncontrolled client', async () => {
    const client = { url: `${ORIGIN}/`, focus: vi.fn().mockResolvedValue(undefined), navigate: vi.fn().mockRejectedValue(new TypeError('uncontrolled')) }
    const { scope, openWindow } = makeScope([client])
    await click(scope, { url: '/trips/abc' })
    expect(openWindow).toHaveBeenCalledWith(`${ORIGIN}/trips/abc`)
  })

  it('focuses the client when navigate and openWindow both fail', async () => {
    const client = { url: `${ORIGIN}/`, focus: vi.fn().mockResolvedValue(undefined), navigate: vi.fn().mockRejectedValue(new TypeError('uncontrolled')) }
    const { scope, openWindow } = makeScope([client])
    openWindow.mockRejectedValue(new Error('blocked'))
    await click(scope, { url: '/trips/abc' })
    expect(client.focus).toHaveBeenCalled()
  })

  it('opens a window when no client is open', async () => {
    const { scope, openWindow } = makeScope()
    await click(scope, { url: '/trips/abc' })
    expect(openWindow).toHaveBeenCalledWith(`${ORIGIN}/trips/abc`)
  })

  it('ignores off-origin links', async () => {
    for (const url of ['https://evil.example/x', '//evil.example/x', 'javascript:alert(1)', undefined]) {
      const { scope, openWindow } = makeScope()
      await click(scope, { url })
      expect(openWindow).toHaveBeenCalledWith(`${ORIGIN}/`)
    }
  })

  it('never navigates an open client to an off-origin link', async () => {
    const client = { url: `${ORIGIN}/`, focus: vi.fn().mockResolvedValue(undefined), navigate: vi.fn().mockResolvedValue(undefined) }
    const { scope } = makeScope([client])
    await click(scope, { url: 'https://evil.example/x' })
    expect(client.navigate).toHaveBeenCalledWith(`${ORIGIN}/`)
  })
})
