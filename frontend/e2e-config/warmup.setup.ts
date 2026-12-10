import { e2ePort } from './port'
import { warmUp } from './warmup'

// playwright.config.ts writes the run's port into E2E_PORT before globalSetup runs (same process).
export default async function globalSetup(): Promise<void> {
  if (!process.env.E2E_PORT) throw new Error('E2E_PORT is set by playwright.config.ts; run the suite through it')
  await warmUp(`http://localhost:${e2ePort()}`)
}
