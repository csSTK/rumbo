import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { findHardcodedStrings } from '../../scripts/hardcodedStrings'
import { LANGUAGES } from '../shared/i18n/languages'

/** The invite-link page files (the older share page predates this scan). */
const JOIN_FILES = ['src/features/sharing/JoinPage.tsx', 'src/features/sharing/joinApi.ts']

function keys(obj: unknown, prefix = ''): string[] {
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
    typeof v === 'object' && v !== null ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`],
  )
}

describe('invite-link page strings', () => {
  it('uses the catalogs', () => {
    expect(findHardcodedStrings(JOIN_FILES)).toEqual([])
  })

  it.each(LANGUAGES.filter((l) => l !== 'en'))('has the same sharing keys in en and %s', (language) => {
    const read = (l: string) => [...new Set(keys(JSON.parse(readFileSync(`src/locales/${l}/sharing.json`, 'utf8'))).map((k) => k.replace(/_(zero|one|two|few|many|other)$/, '')))].sort()
    expect(read(language)).toEqual(read('en'))
  })

  it('has the join error codes in every language', () => {
    for (const l of LANGUAGES) {
      const codes = JSON.parse(readFileSync(`src/locales/${l}/errors.json`, 'utf8')).codes
      expect(codes.trip_full, l).toBeTruthy()
      expect(codes.invite_link_invalid, l).toBeTruthy()
    }
  })
})
