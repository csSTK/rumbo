import { describe, expect, it } from 'vitest'
import { TILEJSON_URL } from './features/map/tileConstants'
import { tileJsonPlugins, type TileCache } from './sw-tilejson'

const URL_ = TILEJSON_URL
const request = new Request(URL_)

/** Map-backed cache; Workbox's put is simulated by `put`. */
function fakeCache() {
  const entries = new Map<string, Response>()
  const cache: TileCache = {
    match: async (req) => entries.get(req.url),
    delete: async (req) => entries.delete(req.url),
  }
  return { entries, cache, put: (res: Response) => void entries.set(URL_, res) }
}

function setup() {
  const fake = fakeCache()
  const [plugin] = tileJsonPlugins(async () => fake.cache)
  return { ...fake, plugin: plugin as Required<typeof plugin> & { cacheDidUpdate: (a: { request: Request; oldResponse?: Response | null }) => Promise<void> } }
}

describe('TileJSON plugins', () => {
  it('keeps a 200 answer for an existing entry', async () => {
    const { plugin, put } = setup()
    put(new Response('old'))
    const fresh = new Response('new')
    expect(await plugin.cacheWillUpdate({ request, response: fresh })).toBe(fresh)
  })

  it('does not write a 200 answer when no entry exists, nor a non-200 one', async () => {
    const { plugin, put } = setup()
    expect(await plugin.cacheWillUpdate({ request, response: new Response('new') })).toBeNull()
    put(new Response('old'))
    expect(await plugin.cacheWillUpdate({ request, response: new Response('x', { status: 500 }) })).toBeNull()
  })

  it('deletes the entry recreated by a put after the entry was removed', async () => {
    const { plugin, entries, put } = setup()
    put(new Response('old'))
    await plugin.cacheWillUpdate({ request, response: new Response('new') })
    entries.clear() // Remove offline map between the check and the put
    put(new Response('new')) // Workbox's put
    await plugin.cacheDidUpdate({ request, oldResponse: undefined })
    expect(entries.size).toBe(0)
  })

  it('keeps the entry when an old entry was replaced', async () => {
    const { plugin, entries, put } = setup()
    put(new Response('old'))
    const oldResponse = entries.get(URL_)
    put(new Response('new'))
    await plugin.cacheDidUpdate({ request, oldResponse })
    expect(entries.size).toBe(1)
  })

  it('fails a non-OK answer while a cached copy exists and passes it through otherwise', async () => {
    const { plugin, put } = setup()
    const bad = new Response('', { status: 503 })
    expect(await plugin.fetchDidSucceed({ request, response: bad })).toBe(bad)
    put(new Response('old'))
    await expect(plugin.fetchDidSucceed({ request, response: bad })).rejects.toThrow('503')
    const ok = new Response('fine')
    expect(await plugin.fetchDidSucceed({ request, response: ok })).toBe(ok)
  })
})
