import { defineConfig, devices, type PlaywrightTestConfig } from '@playwright/test'
import { readdirSync } from 'node:fs'
import { cpus } from 'node:os'
import { e2ePort } from './e2e-config/port'
import { needsPreview } from './e2e-config/servers'
import { skipsPreviewBuild } from './e2e-config/skipBuild'

// One port per run (random unless E2E_PORT is set), written back so the workers and globalSetup
// read the same value. Concurrent runs in one checkout therefore get different dev/preview ports.
if (!process.env.E2E_PORT) process.env.E2E_PORT = String(e2ePort())
const port = e2ePort()
const baseURL = `http://localhost:${port}`
// The PWA project needs a built app with a service worker, served by `vite preview` on the port after the dev one.
const previewPort = port + 1
const previewURL = `http://localhost:${previewPort}`
// Build + preview only when the run can include the pwa project (focused chromium runs skip it).
// Set E2E_SKIP_BUILD=1 (or true) when dist/ is already built (CI does); 0 or empty still builds.
const pwaSpecs = readdirSync(`${import.meta.dirname}/e2e`).filter((f) => /^pwa.*\.spec\.ts$/.test(f))
const withPreview = needsPreview(process.argv, pwaSpecs)
const previewBuild = skipsPreviewBuild() ? '' : 'pnpm build && '

const visualProjects: PlaywrightTestConfig['projects'] = [
    {
      name: 'visual-phone',
      testMatch: /visual.*\.spec\.ts/,
      use: {
        ...devices['iPhone 13'],
        defaultBrowserType: 'chromium',
        viewport: { width: 390, height: 844 },
        reducedMotion: 'reduce',
      },
    },
    {
      name: 'visual-desktop',
      testMatch: /visual.*\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' },
    },
]

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // The Vite dev server is one process: too many workers stall page loads on its lazy modules.
  workers: process.env.CI ? 2 : Math.min(4, Math.max(1, Math.floor(cpus().length / 2))),
  globalSetup: './e2e-config/warmup.setup.ts',
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: { baseURL, trace: 'on-first-retry' },
  // Baselines live in e2e/__screenshots__/<project>/<name>.png, with no platform suffix: they are
  // only ever generated and compared inside the Playwright Docker image (see `pnpm e2e:visual`).
  snapshotPathTemplate: '{testDir}/__screenshots__/{projectName}/{arg}{ext}',
  // x86_64 emulation on Apple Silicon is slow: give the visual run more room.
  ...(process.env.E2E_VISUAL ? { timeout: 120_000 } : {}),
  expect: {
    ...(process.env.E2E_VISUAL ? { timeout: 30_000 } : {}),
    // Tolerance: the old ratio 0.01 hid a lost 44px button (two are ~0.75% of a 1280x800 shot).
    // 0.001 (~1000 px desktop, ~330 px phone) fails on a missing or moved 44px control (~1900 px);
    // visual.spec.ts also asserts the key controls are visible. Baselines come from one Docker
    // image, so only small anti-aliasing noise is left to absorb.
    toHaveScreenshot: { maxDiffPixelRatio: 0.001, animations: 'disabled', caret: 'hide' },
  },
  projects: [
    { name: 'chromium', testIgnore: /(pwa|visual|phone).*\.spec\.ts/, use: { ...devices['Desktop Chrome'] } },
    {
      name: 'pwa',
      testMatch: /pwa.*\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], baseURL: previewURL },
    },
    // Real touch gestures on a phone viewport (iPhone 13, 390x844, hasTouch), against the dev server.
    // The dev server is cold on every run: the setup project warms it first (see the file), so the
    // parallel phone specs never hit Vite's dependency re-optimization reload.
    {
      name: 'phone-warmup',
      testMatch: /phone-warmup\.phone\.setup\.ts/,
      use: { ...devices['iPhone 13'], defaultBrowserType: 'chromium' },
    },
    {
      name: 'phone',
      testMatch: /phone.*\.spec\.ts/,
      dependencies: ['phone-warmup'],
      // Each test renders a WebGL map in software (several busy threads per browser): with the default
      // worker count the phone run saturates the CPU (load 16 on 16 cores), pages then stay blank
      // because the Vite dev server answers too late. Two workers keep it deterministic.
      workers: 2,
      use: { ...devices['iPhone 13'], defaultBrowserType: 'chromium' },
    },
    // Only defined inside the Docker image (e2e-config/visual-docker.sh sets E2E_VISUAL=1), so a
    // plain `pnpm e2e` never renders screenshots on a machine that differs from the baselines.
    ...(process.env.E2E_VISUAL ? visualProjects : []),
  ],
  webServer: [
    {
      // --bypass-lock: Vite refuses a second dev server for the same project (its command lock ignores
      // the port). Each run has its own port, so concurrent runs in one checkout need it.
      command: `pnpm exec vite --port ${port} --strictPort --bypass-lock`,
      // No file watcher: an edit while the suite runs (another agent, an editor) would invalidate
      // modules or reload pages mid-test; specs always run against the code present at start-up.
      env: { E2E_NO_WATCH: '1' },
      url: baseURL,
      reuseExistingServer: !process.env.CI,
    },
    ...(withPreview
      ? [
          {
            command: `${previewBuild}pnpm exec vite preview --port ${previewPort} --strictPort --bypass-lock`,
            url: previewURL,
            reuseExistingServer: false,
            timeout: 120_000,
          },
        ]
      : []),
  ],
})
