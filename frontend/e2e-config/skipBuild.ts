/**
 * True only for E2E_SKIP_BUILD=1 or "true": the pwa preview then serves an existing dist/.
 * Any other value (0, empty, unset, false) builds, so a stale dist/ is never served by accident.
 */
export function skipsPreviewBuild(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.E2E_SKIP_BUILD
  return value === '1' || value === 'true'
}
