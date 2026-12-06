import type { Page } from '@playwright/test'

/**
 * Pins the browser clock to `now` (an ISO instant such as '2026-11-09T10:00:00Z'). Call it before the
 * first navigation of a test. Specs whose trip dates sit near the real date need it: Today opens
 * automatically while the date is inside a trip, so an unpinned clock makes those specs depend on
 * the day they run. Pick an instant before the trip's start date to get the plan view.
 */
export async function pinClock(page: Page, now: string): Promise<void> {
  await page.clock.setFixedTime(now)
}
