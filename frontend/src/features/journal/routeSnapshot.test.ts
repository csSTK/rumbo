import { afterEach, describe, expect, it, vi } from 'vitest'

const remove = vi.fn()
let fail = false
let handlers: Record<string, () => void> = {}
vi.mock('maplibre-gl', () => ({
  setWorkerUrl: () => undefined,
  Map: class {
    constructor() {
      if (fail) throw new Error('no webgl')
    }
    on(event: string, fn: () => void) {
      handlers[event] = fn
    }
    once(event: string, fn: () => void) {
      handlers[`once:${event}`] = fn
    }
    addSource = vi.fn()
    addLayer = vi.fn()
    jumpTo = vi.fn()
    fitBounds = vi.fn()
    getCanvas = () => ({ toDataURL: () => 'data:image/png;base64,SNAP' })
    remove = remove
  },
}))

const { snapshotRoute } = await import('./routeSnapshot')
const input = { lines: [{ coordinates: [[1, 1], [2, 2]] as [number, number][], computed: true }], points: [[1, 1]] as [number, number][] }

afterEach(() => {
  fail = false
  handlers = {}
  remove.mockClear()
  vi.restoreAllMocks()
})

describe('snapshotRoute', () => {
  it('returns null without anything to draw', async () => {
    expect(await snapshotRoute({ lines: [], points: [] })).toBeNull()
  })

  it('returns null offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    expect(await snapshotRoute(input)).toBeNull()
  })

  it('returns null when the map cannot start, and leaves no host element behind', async () => {
    fail = true
    expect(await snapshotRoute(input)).toBeNull()
    expect(document.body.children).toHaveLength(0)
  })

  it('exports the canvas once the map is idle, then disposes the map', async () => {
    const result = snapshotRoute(input)
    await vi.waitFor(() => expect(handlers['style.load']).toBeDefined())
    handlers['style.load']()
    handlers['once:idle']()
    expect(await result).toBe('data:image/png;base64,SNAP')
    expect(remove).toHaveBeenCalledOnce()
    expect(document.body.children).toHaveLength(0)
  })
})
