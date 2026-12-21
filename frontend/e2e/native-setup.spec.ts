import type { BrowserContext, Page } from '@playwright/test'
import { expect, test } from './fixtures/api'
import { noReloadOnDisconnect } from './fixtures/devServer'

// The native journey of the Capacitor shell without a native build: `window.Capacitor` is stubbed in the page
// (androidBridge makes Capacitor core report 'android', the PluginHeaders send plugin calls to `nativePromise`),
// so the web bundle runs as it does inside the app. The first-run screen only runs on the bundled origin
// https://localhost (no port); the dev server is served under that origin from Node.

const SHELL_ORIGIN = 'https://localhost'

type NativeCall = { plugin: string; method: string; options?: Record<string, unknown> }
type NativeStub = { calls: NativeCall[]; http: 'ok' | 'unreachable' | 'not_rumbo' }

/** Installs the Capacitor stub before any page script runs. */
async function stubCapacitor(context: BrowserContext) {
  await context.addInitScript(() => {
    const stub = { calls: [] as NativeCall[], http: 'ok' as NativeStub['http'] }
    ;(window as unknown as { __native: NativeStub }).__native = stub
    ;(window as unknown as { androidBridge: unknown }).androidBridge = {}
    const header = (name: string, methods: string[]) => ({ name, methods: methods.map((m) => ({ name: m, rtype: 'promise' })) })
    ;(window as unknown as { Capacitor: unknown }).Capacitor = {
      // The web bundle asks these before (and without) loading Capacitor core, which only runs on its first plugin call.
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      PluginHeaders: [
        header('RumboShell', ['info', 'restart']),
        header('CapacitorHttp', ['get']),
        header('Preferences', ['get', 'set', 'remove']),
      ],
      nativePromise: async (plugin: string, method: string, options?: Record<string, unknown>) => {
        stub.calls.push({ plugin, method, options })
        if (plugin === 'RumboShell' && method === 'info') return { debuggable: false, domains: [], unreachable: false, host: null }
        if (plugin === 'CapacitorHttp') {
          if (stub.http === 'unreachable') throw new Error('network')
          if (stub.http === 'not_rumbo') return { status: 200, data: { hello: 'world' } }
          return { status: 200, data: { status: 'ok', database: 'ok' } }
        }
        return {}
      },
    }
  })
}

/** Serves the dev server's app under the bundled origin https://localhost. */
async function serveShellOrigin(context: BrowserContext, baseURL: string) {
  await context.route(`${SHELL_ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url())
    try {
      const res = await fetch(new URL(`${url.pathname}${url.search}`, baseURL), { redirect: 'manual', signal: AbortSignal.timeout(20_000) })
      let body = Buffer.from(await res.arrayBuffer())
      const headers: Record<string, string> = {}
      res.headers.forEach((value, key) => {
        if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'etag'].includes(key)) headers[key] = value
      })
      if (url.pathname === '/@vite/client') body = Buffer.from(noReloadOnDisconnect(body.toString('utf8')))
      await route.fulfill({ status: res.status, headers, body })
    } catch {
      await route.abort()
    }
  })
}

const calls = (page: Page) => page.evaluate(() => (window as unknown as { __native: NativeStub }).__native.calls)
const setHttp = (page: Page, mode: NativeStub['http']) =>
  page.evaluate((m) => ((window as unknown as { __native: NativeStub }).__native.http = m), mode)

test.describe('first-run server screen on the bundled origin', () => {
  test.beforeEach(async ({ page, context, baseURL }) => {
    await stubCapacitor(context)
    await serveShellOrigin(context, baseURL!)
    await page.goto(`${SHELL_ORIGIN}/`)
    await expect(page.getByRole('heading', { level: 1, name: 'Connect to your Rumbo server' })).toBeVisible()
  })

  test('rejects an invalid address without asking the server', async ({ page }) => {
    await page.getByLabel('Server address').fill('rumbo example')
    await page.getByRole('button', { name: 'Connect' }).click()
    await expect(page.getByRole('alert')).toHaveText('That is not a valid server address.')
    expect((await calls(page)).filter((c) => c.plugin === 'CapacitorHttp')).toEqual([])
    expect((await calls(page)).filter((c) => c.method === 'restart')).toEqual([])
  })

  test('says so when the server cannot be reached', async ({ page }) => {
    await setHttp(page, 'unreachable')
    await page.getByLabel('Server address').fill('rumbo.example.org')
    await page.getByRole('button', { name: 'Connect' }).click()
    await expect(page.getByRole('alert')).toHaveText('The server could not be reached. Check the address and your connection.')
    expect((await calls(page)).filter((c) => c.plugin === 'Preferences')).toEqual([])
  })

  test('says so when the address is not a Rumbo server', async ({ page }) => {
    await setHttp(page, 'not_rumbo')
    await page.getByLabel('Server address').fill('example.org')
    await page.getByRole('button', { name: 'Connect' }).click()
    await expect(page.getByRole('alert')).toHaveText('That address does not belong to a Rumbo server.')
  })

  test('stores the checked server and restarts the shell on it', async ({ page }) => {
    await page.getByLabel('Server address').fill('rumbo.example.org')
    await page.getByRole('button', { name: 'Connect' }).click()
    await expect.poll(async () => (await calls(page)).some((c) => c.method === 'restart')).toBe(true)
    const all = await calls(page)
    expect(all.find((c) => c.plugin === 'CapacitorHttp')?.options).toMatchObject({ url: 'https://rumbo.example.org/api/health' })
    expect(all.find((c) => c.plugin === 'Preferences' && c.method === 'set')?.options).toEqual({
      key: 'rumbo.serverUrl',
      value: 'https://rumbo.example.org',
    })
    await expect(page.getByRole('alert')).toHaveCount(0)
  })
})

test.describe('Change server in Settings', () => {
  test.beforeEach(async ({ page, context, api }) => {
    await stubCapacitor(context)
    api.signedIn()
    api.mock('POST', '/api/auth/logout', { status: 204 })
    await page.goto('/settings')
    await expect(page.getByRole('heading', { level: 2, name: 'Server' })).toBeVisible()
  })

  test('cancel keeps the server and signs nobody out', async ({ page }) => {
    await page.getByRole('button', { name: 'Change server' }).click()
    const dialog = page.getByRole('alertdialog', { name: 'Change server?' })
    await expect(dialog).toContainText('You will be signed out')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toHaveCount(0)
    expect((await calls(page)).filter((c) => c.options?.key === 'rumbo.serverUrl' || c.method === 'restart')).toEqual([])
  })

  test('confirm signs out, forgets the server and restarts the shell', async ({ page }) => {
    const loggedOut = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/api/auth/logout'))
    await page.getByRole('button', { name: 'Change server' }).click()
    await page.getByRole('alertdialog', { name: 'Change server?' }).getByRole('button', { name: 'Sign out and change' }).click()
    await loggedOut
    await expect.poll(async () => (await calls(page)).some((c) => c.method === 'restart')).toBe(true)
    const all = await calls(page)
    expect(all.filter((c) => c.plugin === 'Preferences' && c.method === 'remove').map((c) => c.options?.key)).toContain('rumbo.serverUrl')
  })
})
