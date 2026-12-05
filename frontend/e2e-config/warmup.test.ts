import { describe, expect, it } from 'vitest'
import { moduleRefs, warmUp } from './warmup'

describe('moduleRefs', () => {
  it('finds static and lazy module paths in transformed source', () => {
    const src = `import a from "/src/a.ts?t=1";\nconst m = () => import("/src/features/map/TripMap.tsx");\nimport r from "/node_modules/.vite/deps/react.js?v=abc";\nconst s = "/api/trips";`
    expect(moduleRefs(src)).toEqual([
      '/src/a.ts?t=1',
      '/src/features/map/TripMap.tsx',
      '/node_modules/.vite/deps/react.js?v=abc',
    ])
  })
})

describe('warmUp', () => {
  it('crawls the module graph once per module, following lazy imports', async () => {
    const files: Record<string, string> = {
      '/src/main.tsx': 'import "/src/a.ts"; import("/src/features/map/TripMap.tsx")',
      '/src/a.ts': 'import "/src/main.tsx"',
      '/src/features/map/TripMap.tsx': 'export {}',
    }
    const calls: string[] = []
    const fake = (async (url: string) => {
      const path = url.replace('http://x', '')
      calls.push(path)
      return new Response(files[path] ?? '', { headers: { 'content-type': 'text/javascript' } })
    }) as unknown as typeof fetch
    const count = await warmUp('http://x', fake)
    expect(count).toBe(3)
    expect([...calls].sort()).toEqual(Object.keys(files).sort())
  })

  const graph: Record<string, string> = {
    '/src/main.tsx': 'import "/src/bad.ts"; import "/src/hang.ts"; import "/src/css.css"; import "/src/ok.ts"',
    '/src/ok.ts': 'import "/src/after.ts"',
  }
  const js = (body: string) => new Response(body, { headers: { 'content-type': 'text/javascript' } })

  it('keeps crawling when a request rejects or the server answers with a non-ok or non-JS response', async () => {
    const calls: string[] = []
    const fake = (async (url: string) => {
      const path = url.replace('http://x', '')
      calls.push(path)
      if (path === '/src/bad.ts') throw new Error('connection reset')
      if (path === '/src/hang.ts') return new Response('nope', { status: 500, headers: { 'content-type': 'text/javascript' } })
      if (path === '/src/css.css') return new Response('a{}', { headers: { 'content-type': 'text/css' } })
      return js(graph[path] ?? '')
    }) as unknown as typeof fetch
    await warmUp('http://x', fake)
    expect(calls).toContain('/src/after.ts')
  })

  it('aborts a hanging request after the request timeout and still crawls the rest', async () => {
    const calls: string[] = []
    const fake = ((url: string, init?: RequestInit) => {
      const path = url.replace('http://x', '')
      calls.push(path)
      if (path === '/src/hang.ts') {
        return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))
      }
      return Promise.resolve(js(graph[path] ?? ''))
    }) as unknown as typeof fetch
    await warmUp('http://x', fake, { requestTimeoutMs: 50 })
    expect(calls).toContain('/src/hang.ts')
    expect(calls).toContain('/src/after.ts')
  })

  it('resolves at the overall deadline when every request hangs', async () => {
    const fake = ((_url: string, init?: RequestInit) =>
      new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) as unknown as typeof fetch
    const count = await warmUp('http://x', fake, { requestTimeoutMs: 60_000, deadlineMs: 50 })
    expect(count).toBeGreaterThan(0)
  })
})
