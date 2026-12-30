/// <reference types="node" />
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'

// Build check. `pnpm build` runs it right after `vite build` with SW_BUILD_REQUIRED=1, where a missing
// dist/sw.js fails it. Without the variable (plain `pnpm test`, no build yet) it is skipped.
const dist = join(process.cwd(), 'dist')
const swPath = join(dist, 'sw.js')
const required = process.env.SW_BUILD_REQUIRED === '1'

it.runIf(required)('the build produced dist/sw.js', () => {
  expect(existsSync(swPath), 'dist/sw.js is missing after vite build').toBe(true)
})

// The push badge is a monochrome asset in public/; Workbox precaches every png there (vite.config.ts globPatterns).
it('ships the monochrome push badge in public/', () => {
  expect(existsSync(join(process.cwd(), 'public', 'badge-96.png')), 'public/badge-96.png is missing').toBe(true)
})

describe.skipIf(!required && !existsSync(swPath))('built service worker', () => {
  // Read lazily: the describe factory also runs when the suite is skipped, and dist/ may not exist then.
  let sw = ''
  beforeAll(() => {
    expect(existsSync(swPath), 'dist/sw.js is missing after vite build').toBe(true)
    sw = readFileSync(swPath, 'utf8')
  })

  it('precaches the app shell and the JS bundle', () => {
    expect(sw).not.toContain('self.__WB_MANIFEST')
    expect(sw).toMatch(/"url":\s*"index\.html"/)
    expect(sw).toMatch(/"url":\s*"assets\/index-[^"]+\.js"/)
  })

  it('keeps the navigation fallback, tile cache and push handlers', () => {
    expect(sw).toContain('rumbo-tiles')
    expect(sw).toContain('tiles.openfreemap.org')
    expect(sw).toContain('notificationclick')
    expect(sw).toContain('SKIP_WAITING')
  })

  it('precaches the monochrome push badge', () => {
    expect(sw).toMatch(/"url":\s*"badge-96\.png"/)
  })

  it('caches journal photo thumbnails', () => {
    expect(sw).toContain('rumbo-photo-thumbs')
  })
})
