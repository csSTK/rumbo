// Plugins of the service worker's TileJSON route (side-effect-free, so they are unit-tested in
// sw-tilejson.test.ts; sw.ts registers the route). `openCache` opens `rumbo-tiles`.
export interface TileCache {
  match(request: Request, options?: { ignoreVary?: boolean }): Promise<Response | undefined>
  delete(request: Request, options?: { ignoreVary?: boolean }): Promise<boolean>
}

export function tileJsonPlugins(openCache: () => Promise<TileCache>) {
  return [
    {
      // NetworkFirst falls back to the cache only when the fetch throws: turn a non-OK answer into a
      // failure while a cached copy exists, so an upstream 4xx/5xx does not blank the basemap
      // (without a copy the answer is passed through).
      fetchDidSucceed: async ({ request, response }: { request: Request; response: Response }) => {
        if (response.ok) return response
        const cache = await openCache()
        if (await cache.match(request, { ignoreVary: true })) throw new Error(`TileJSON answered ${response.status}`)
        return response
      },
      // Only refresh an entry that exists (the worker never creates entries itself).
      cacheWillUpdate: async ({ request, response }: { request: Request; response: Response }) => {
        if (response.status !== 200) return null
        const cache = await openCache()
        return (await cache.match(request, { ignoreVary: true })) ? response : null
      },
      // Workbox looks up the old entry right before the put, with the strategy's matchOptions (sw.ts sets
      // ignoreVary like the lookups above, so both agree). None means "Remove offline map" deleted the entry
      // between the check above and the write: delete what the put recreated. This narrows the window to the
      // gap between that lookup and the put; it does not close it.
      cacheDidUpdate: async ({ request, oldResponse }: { request: Request; oldResponse?: Response | null }) => {
        if (oldResponse) return
        await (await openCache()).delete(request, { ignoreVary: true })
      },
    },
  ]
}
