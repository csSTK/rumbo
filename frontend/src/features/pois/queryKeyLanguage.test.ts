import { afterEach, expect, it } from 'vitest'
import { i18n } from '../../shared/i18n'
import { indoorIdeasQuery } from '../indoor/api'
import { accommodationSearchQuery } from '../trips/api'
import { chargingSuggestionsQuery, poiAlongQuery, poiNearbyQuery } from './api'

afterEach(async () => {
  await i18n.changeLanguage('en')
})

/** The server names results per language and the query function bakes the category label of an unnamed place, so a language switch must not reuse the old result. */
const queries: Record<string, () => readonly unknown[]> = {
  nearby: () => poiNearbyQuery([8.5, 47.3], ['campsite']).queryKey,
  along: () => poiAlongQuery('t1', 'l1', ['fuel']).queryKey,
  charging: () => chargingSuggestionsQuery('t1', 'l1').queryKey,
  accommodation: () => accommodationSearchQuery('Lisboa', [-9.1, 38.7], null).queryKey,
  indoor: () => indoorIdeasQuery('t1', 'd1').queryKey,
}

for (const [name, key] of Object.entries(queries)) {
  it(`${name} query key changes with the UI language`, async () => {
    await i18n.changeLanguage('en')
    const en = JSON.stringify(key())
    await i18n.changeLanguage('de')
    expect(JSON.stringify(key())).not.toBe(en)
  })
}
