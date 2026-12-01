import { vi } from 'vitest'

export const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

/** A response whose body the test feeds chunk by chunk, like a live stream. */
export function liveStream() {
  const enc = new TextEncoder()
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
  })
  return {
    response: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    push: (event: string, data: unknown) => controller.enqueue(enc.encode(sse(event, data))),
    close: () => controller.close(),
    /** Breaks the connection mid-reply (a network error on the reader). */
    fail: () => controller.error(new TypeError('network error')),
  }
}

type Handler = (init: RequestInit | undefined, url: string) => Response | Promise<Response>

/** Stubs fetch with `METHOD /api/path` handlers; unknown routes answer 404. Returns the call log. */
export function stubApi(handlers: Record<string, Handler>) {
  const calls: { key: string; init?: RequestInit }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init?: RequestInit) => {
      const key = `${init?.method ?? 'GET'} ${url}`
      calls.push({ key, init })
      const handler = handlers[key]
      return Promise.resolve(handler ? handler(init, url) : Response.json({ code: 'nf', message: key }, { status: 404 }))
    }),
  )
  return calls
}
