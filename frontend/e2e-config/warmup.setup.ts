import { e2ePort } from './port'
import { warmUp } from './warmup'

// Same port the config derives (E2E_PORT override, else from the frontend/ directory).
export default async function globalSetup(): Promise<void> {
  await warmUp(`http://localhost:${e2ePort(import.meta.dirname.replace(/\/e2e-config$/, ''))}`)
}
