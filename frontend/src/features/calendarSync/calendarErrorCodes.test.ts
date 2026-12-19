import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import de from '../../locales/de/errors.json'
import en from '../../locales/en/errors.json'
import es from '../../locales/es/errors.json'
import fr from '../../locales/fr/errors.json'

// Error codes are raised in these backend modules as `_error(status, "code", ...)` or
// `CodedHTTPException(status, "code", ...)`. Vitest runs from frontend/, so the paths are relative
// to that; the same files are listed in the ci.yml frontend filter (fsBackendPaths reads them).
const SERVICE = '../backend/src/rumbo/calendar_sync/service.py'
const LINKS = '../backend/src/rumbo/calendar_sync/links.py'

function raisedCodes(path: string): string[] {
  const source = readFileSync(join(process.cwd(), path), 'utf8')
  return [...source.matchAll(/(?:_error|CodedHTTPException)\(\s*[\w.]+,\s*"([a-z_]+)"/g)].map((m) => m[1])
}

const codes = [...new Set([...raisedCodes(SERVICE), ...raisedCodes(LINKS)])].sort()
const catalogs = { en, de, es, fr } as Record<string, { codes: Record<string, string> }>

describe('calendar error codes', () => {
  it('finds the codes the backend raises', () => {
    expect(codes).toEqual(
      expect.arrayContaining(['invalid_state', 'calendar_auth_failed', 'calendar_link_not_found', 'not_pending_removal']),
    )
  })

  it.each(['en', 'de', 'es', 'fr'])('has a %s text for every code raised by the calendar backend', (lng) => {
    const missing = codes.filter((code) => !catalogs[lng].codes[code])
    expect(missing).toEqual([])
  })
})
