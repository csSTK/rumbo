import { describe, expect, it } from 'vitest'
import { shellHandler } from './sw-shell'

const shell = async (_o: { url: URL }) => new Response('<html></html>', { headers: { 'Content-Type': 'text/html', 'Cache-Control': 'no-cache' } })

describe('app shell handler', () => {
  it.each(['/shared/tok123', '/join/tok123', '/Shared/tok123', '/JOIN/tok123', '//shared/tok123', '///Join/tok123'])('adds Referrer-Policy no-referrer to the shell for %s and keeps the other headers', async (path) => {
    const res = await shellHandler(shell)({ url: new URL('https://rumbo.test' + path) })
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer')
    expect(res.headers.get('Content-Type')).toBe('text/html')
    expect(res.headers.get('Cache-Control')).toBe('no-cache')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<html></html>')
  })

  it.each(['/', '/trips/abc', '/sharedish', '/settings'])('adds no Referrer-Policy for %s', async (path) => {
    const res = await shellHandler(shell)({ url: new URL(path, 'https://rumbo.test') })
    expect(res.headers.get('Referrer-Policy')).toBeNull()
  })
})
