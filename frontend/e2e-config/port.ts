import { createHash } from 'node:crypto'

const MIN_PORT = 20000
const PORT_RANGE = 20000 // 20000-39999

/** Dev server port for e2e: E2E_PORT override, else derived from the checkout path. */
export function e2ePort(rootDir: string, env: NodeJS.ProcessEnv = process.env): number {
  const override = env.E2E_PORT
  if (override) {
    const port = Number(override)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`E2E_PORT must be a port number, got "${override}"`)
    }
    return port
  }
  const hash = createHash('sha256').update(rootDir).digest().readUInt32BE(0)
  return MIN_PORT + (hash % PORT_RANGE)
}
