// Runtime cache of the Natural Earth countries chunk of "Where I've been" (side-effect-free, so it is
// unit-tested in sw-countries.test.ts; sw.ts registers the route). The chunk is out of the Workbox
// precache (vite.config.ts globIgnores) and its file name carries a content hash.
export const COUNTRIES_CACHE = 'rumbo-countries'
export const COUNTRIES_CHUNK = /\/countries110m-[^/]+\.js$/

export interface CountriesCache {
  keys(): Promise<readonly Request[]>
  delete(request: Request): Promise<boolean>
}

/** Matches the hashed chunk URL, same origin only. */
export function isCountriesChunk(url: URL, origin: string): boolean {
  return url.origin === origin && COUNTRIES_CHUNK.test(url.pathname)
}

/**
 * Plugin of the CacheFirst route: after a new version is stored, older hashed versions are deleted so
 * they do not pile up. The data is public geometry (no user data), so sign-out leaves it in place.
 */
export function countriesPlugins(openCache: () => Promise<CountriesCache>) {
  return [
    {
      cacheDidUpdate: async ({ request }: { request: Request }) => {
        const cache = await openCache()
        for (const other of await cache.keys()) {
          if (other.url !== request.url) await cache.delete(other)
        }
      },
    },
  ]
}
