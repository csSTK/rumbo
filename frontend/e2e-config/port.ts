const MIN_PORT = 20000
// The dev server takes the chosen port and the preview server the one after it, so the top
// usable port is 39998 (preview 39999).
const MAX_PORT = 39998

/**
 * Dev server port for one e2e run. E2E_PORT wins when set; otherwise a random port in 20000-39998.
 * A per-run port (not one derived from the checkout path) lets concurrent `pnpm e2e` runs in one
 * checkout, or in parallel worktrees, each start their own dev and preview servers. The config
 * writes the chosen value back into E2E_PORT before workers start, so workers and globalSetup
 * read the same port; the preview server then uses port + 1.
 */
export function e2ePort(env: NodeJS.ProcessEnv = process.env, random: () => number = Math.random): number {
  const override = env.E2E_PORT
  if (override) {
    const port = Number(override)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`E2E_PORT must be a port number, got "${override}"`)
    }
    return port
  }
  return MIN_PORT + Math.floor(random() * (MAX_PORT - MIN_PORT + 1))
}
