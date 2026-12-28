import { describe, expect, it } from 'vitest'
import { SYNC_TABLES } from './db'
import { CLIENT_WRITABLE_COLUMNS } from './syncLabels'
import en from '../../locales/en/offline.json'
import de from '../../locales/de/offline.json'
import es from '../../locales/es/offline.json'
import fr from '../../locales/fr/offline.json'

const catalogs = { en, de, es, fr } as const

describe('conflict field labels', () => {
  it('maps every synced table to its client-writable columns', () => {
    expect(Object.keys(CLIENT_WRITABLE_COLUMNS).sort()).toEqual([...SYNC_TABLES].sort())
  })

  for (const [lang, catalog] of Object.entries(catalogs)) {
    it(`has a label in ${lang} for every client-writable column`, () => {
      const fields = (catalog as { fields: Record<string, string> }).fields
      const missing = SYNC_TABLES.flatMap((table) =>
        CLIENT_WRITABLE_COLUMNS[table]
          .filter((column) => !(typeof fields[column] === 'string' && fields[column].trim() !== ''))
          .map((column) => `${table}.${column}`),
      )
      expect(missing).toEqual([])
    })
  }

  it('labels the stop times by their synced column names, not the old ones', () => {
    expect(en.fields).toMatchObject({ planned_arrival: expect.any(String), planned_departure: expect.any(String) })
    expect(en.fields).not.toHaveProperty('arrival_time')
    expect(en.fields).not.toHaveProperty('departure_time')
  })

  it('labels the checked time of packing items', () => {
    expect(en.fields).toHaveProperty('checked_at')
  })
})
