import { defineConfig, devices } from '@playwright/test'
import { readdirSync } from 'node:fs'
import { e2ePort } from './e2e-config/port'
import { needsPreview } from './e2e-config/servers'

const port = e2ePort(import.meta.dirname)
const baseURL = `http://localhost:${port}`
// The PWA project needs a built app with a service worker, served by `vite preview`.
const previewPort = process.env.E2E_PORT ? port + 1 : e2ePort(`${import.meta.dirname}#preview`)
const previewURL = `http://localhost:${previewPort}`
// Build + preview only when the run can include the pwa project (focused chromium runs skip it).
// Set E2E_SKIP_BUILD=1 when dist/ is already built (CI does).
const pwaSpecs = readdirSync(`${import.meta.dirname}/e2e`).filter((f) => /^pwa.*\.spec\.ts$/.test(f))
const withPreview = needsPreview(process.argv, pwaSpecs)
const previewBuild = process.env.E2E_SKIP_BUILD ? '' : 'pnpm build && '

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: { baseURL, trace: 'on-first-retry' },
  projects: [
    { name: 'chromium', testIgnore: /pwa.*\.spec\.ts/, use: { ...devices['Desktop Chrome'] } },
    {
      name: 'pwa',
      testMatch: /pwa.*\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], baseURL: previewURL },
    },
  ],
  webServer: [
    {
      command: `pnpm exec vite --port ${port} --strictPort`,
      url: baseURL,
      reuseExistingServer: !process.env.CI,
    },
    ...(withPreview
      ? [
          {
            command: `${previewBuild}pnpm exec vite preview --port ${previewPort} --strictPort`,
            url: previewURL,
            reuseExistingServer: false,
            timeout: 120_000,
          },
        ]
      : []),
  ],
})
