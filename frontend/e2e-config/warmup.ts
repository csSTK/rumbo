// Warms the Vite dev server before the chromium project starts. A cold server transforms every
// module on first request and may re-optimise dependencies mid-run (full page reload); with many
// workers that stalls pages until they time out ("Failed to fetch dynamically imported module
// .../TripMap.tsx", "Worker failed to load"). Crawling the module graph once, including lazy
// imports, makes every later request a cache hit.
const MODULE_REF = /["'](\/(?:src|node_modules|@[\w-]+)\/[^"'\s?]*(?:\?[^"'\s]*)?)["']/g

export function moduleRefs(source: string): string[] {
  return [...source.matchAll(MODULE_REF)].map((m) => m[1])
}

export interface WarmUpOptions {
  concurrency?: number
  /** Per request; an aborted request is skipped like a failed one. */
  requestTimeoutMs?: number
  /** For the whole crawl; pending requests are aborted and warmUp resolves. */
  deadlineMs?: number
}

export async function warmUp(
  baseURL: string,
  fetchFn: typeof fetch = fetch,
  { concurrency = 4, requestTimeoutMs = 30_000, deadlineMs = 120_000 }: WarmUpOptions = {},
): Promise<number> {
  const seen = new Set<string>()
  const queue = ['/src/main.tsx', '/src/features/map/TripMap.tsx']
  const overall = new AbortController()
  const timer = setTimeout(() => overall.abort(), deadlineMs)
  let active = 0
  try {
    await new Promise<void>((resolve) => {
      overall.signal.addEventListener('abort', () => resolve())
      const pump = () => {
        while (!overall.signal.aborted && active < concurrency && queue.length > 0) {
          const path = queue.shift() as string
          if (seen.has(path)) continue
          seen.add(path)
          active++
          const signal = AbortSignal.any([overall.signal, AbortSignal.timeout(requestTimeoutMs)])
          fetchFn(baseURL + path, { signal })
            .then(async (res) => {
              const type = res.headers.get('content-type') ?? ''
              if (res.ok && type.includes('javascript')) queue.push(...moduleRefs(await res.text()))
              else await res.arrayBuffer()
            })
            .catch(() => undefined)
            .finally(() => {
              active--
              pump()
            })
        }
        if (active === 0 && queue.length === 0) resolve()
      }
      pump()
    })
  } finally {
    clearTimeout(timer)
  }
  return seen.size
}
