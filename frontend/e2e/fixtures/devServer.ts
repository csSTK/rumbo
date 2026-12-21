import type { BrowserContext, Route } from '@playwright/test'

/**
 * Answers the app's own dev-server requests (modules, css, the HTML document) from Node instead of
 * the browser's network stack.
 *
 * Why: when any Docker container starts or stops on the host, a network interface changes and
 * Chromium aborts every in-flight request with net::ERR_NETWORK_CHANGED. The dev server serves about
 * 630 unbundled modules per page load, so a page being loaded then loses dozens of them and hangs
 * until the test times out. Requests that Node makes are not affected by that.
 *
 * Successful module responses are kept per worker, keyed by full URL. This is safe because the e2e
 * dev server runs with E2E_NO_WATCH (modules do not change during a run).
 */
const cache = new Map<string, { status: number; headers: Record<string, string>; body: Buffer }>()

// Headers the browser must not get from us: Node already decoded the body and knows its length.
const SKIP_RESPONSE_HEADERS = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'date', 'etag'])
// Conditional headers would make the dev server answer 304 with no body.
const SKIP_REQUEST_HEADERS = new Set(['host', 'connection', 'if-none-match', 'if-modified-since', 'range', 'content-length', 'accept-encoding', 'cookie'])

/**
 * Vite's client reloads the page once its HMR websocket closed and the server answers again. A host
 * network change can close the socket; with no file watching there is nothing to hot-update, so the
 * reload would only throw away the page under test.
 */
const DISCONNECT_CHECK = 'payload.event === "vite:ws:disconnect"'
export function noReloadOnDisconnect(source: string): string {
  if (!source.includes(DISCONNECT_CHECK)) {
    // A Vite update moved the code: fail loudly instead of silently leaving the reload in place.
    throw new Error(`devServer fixture: ${DISCONNECT_CHECK} not found in /@vite/client; update noReloadOnDisconnect`)
  }
  return source.replace(DISCONNECT_CHECK, `false && ${DISCONNECT_CHECK}`)
}

// Errors that only mean the page went away or the route was already answered.
const BENIGN = /closed|already handled|cancelled|canceled|aborted|Target page|Route is already/i

export function cacheSize(): number {
  return cache.size
}

async function fetchOnce(url: string, headers: Record<string, string>) {
  const res = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(20_000) })
  const out: Record<string, string> = {}
  res.headers.forEach((value, key) => {
    if (!SKIP_RESPONSE_HEADERS.has(key)) out[key] = value
  })
  return { status: res.status, headers: out, body: Buffer.from(await res.arrayBuffer()) }
}

/**
 * Route same-origin non-/api GET requests of every page in `context` through Node. Specs'
 * own `page.route` handlers sit above context routes and keep priority; `route.fallback()` reaches this.
 * While the context is offline the requests go to the browser as before, so offline behaviour is real.
 */
export async function serveDevServerFromNode(context: BrowserContext, baseURL: string): Promise<void> {
  const origin = new URL(baseURL).origin
  let offline = false

  const originalSetOffline = context.setOffline.bind(context)
  context.setOffline = async (value: boolean) => {
    offline = value
    await originalSetOffline(value)
  }

  const handle = async (route: Route) => {
    const request = route.request()
    try {
      if (offline || request.method() !== 'GET') {
        await route.fallback()
        return
      }
      const url = request.url()
      const cacheable = request.resourceType() !== 'document'
      let hit = cacheable ? cache.get(url) : undefined
      if (!hit) {
        const headers: Record<string, string> = {}
        for (const [key, value] of Object.entries(request.headers())) {
          if (!SKIP_REQUEST_HEADERS.has(key) && !key.startsWith(':')) headers[key] = value
        }
        try {
          hit = await fetchOnce(url, headers)
        } catch {
          hit = await fetchOnce(url, headers) // one retry; a second failure goes to the browser below
        }
        if (new URL(url).pathname === '/@vite/client') hit = { ...hit, body: Buffer.from(noReloadOnDisconnect(hit.body.toString('utf8'))) }
        if (cacheable && hit.status === 200) cache.set(url, hit)
      }
      if (offline) {
        await route.fallback()
        return
      }
      await route.fulfill({ status: hit.status, headers: hit.headers, body: hit.body })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Closed page or an already handled route are normal at navigation; anything else is a fixture fault.
      if (!BENIGN.test(message)) console.error(`[devServer fixture] ${request.url()}: ${message}`)
      // Node could not reach the server (or similar): let the browser try.
      await route.fallback().catch(() => undefined)
    }
  }

  await context.route(
    (url) => url.origin === origin && !url.pathname.startsWith('/api/'),
    handle,
  )
}
