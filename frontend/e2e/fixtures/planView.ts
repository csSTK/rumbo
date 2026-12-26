import type { Page } from '@playwright/test'

/**
 * Stores the plan's Cities / Day by day choice for a trip before the app loads. Specs written for the day rows of a
 * stay use 'days'; without a choice a trip with several stays starts in the Cities view with every city folded.
 */
export async function setPlanView(page: Page, tripId: string, view: 'cities' | 'days'): Promise<void> {
  await page.addInitScript(([id, v]) => localStorage.setItem(`rumbo:plan-view:${id}`, v), [tripId, view])
}
