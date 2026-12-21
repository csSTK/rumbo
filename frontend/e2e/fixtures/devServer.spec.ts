import { expect, test } from './api'
import { cacheSize, noReloadOnDisconnect } from './devServer'

// The `context` fixture of ./api answers the app's own dev-server requests from Node, so a host
// network change (a Docker container starting) cannot abort module loads. See devServer.ts.

test.describe('dev server requests answered from Node', () => {
  test('modules load while the browser network is unusable', async ({ page, context, api }) => {
    api.signedIn()
    await page.goto('/login')
    // Chromium's own network emulation stands in for ERR_NETWORK_CHANGED: the browser network is dead.
    const cdp = await context.newCDPSession(page)
    await cdp.send('Network.enable')
    await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
    const status = await page.evaluate(async () => (await fetch(`/@vite/client?t=${Math.random()}`)).status)
    expect(status).toBe(200)
    expect(cacheSize()).toBeGreaterThan(50)
  })

  test('a context that is offline still fails module requests', async ({ page, context, api }) => {
    api.signedIn()
    await page.goto('/login')
    await context.setOffline(true)
    const failed = await page.evaluate(async () => {
      try {
        await fetch(`/@vite/client?t=${Math.random()}`)
        return false
      } catch {
        return true
      }
    })
    expect(failed).toBe(true)
    await context.setOffline(false)
    const status = await page.evaluate(async () => (await fetch(`/@vite/client?t=${Math.random()}`)).status)
    expect(status).toBe(200)
  })

  test('a route registered by the spec keeps priority', async ({ page, api }) => {
    api.signedIn()
    await page.route('**/src/main.tsx?mine=1', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: '// mine' }))
    await page.goto('/login')
    const text = await page.evaluate(async () => (await fetch('/src/main.tsx?mine=1')).text())
    expect(text).toBe('// mine')
  })

  test('the Vite client does not reload the page after its websocket closed', async ({ baseURL }) => {
    const real = await (await fetch(`${baseURL}/@vite/client`)).text()
    expect(noReloadOnDisconnect(real)).toContain('false && payload.event === "vite:ws:disconnect"')
    expect(() => noReloadOnDisconnect('nothing here')).toThrow(/not found in \/@vite\/client/)
  })
})
