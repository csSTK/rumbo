import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LANGUAGES } from '../../shared/i18n/languages'

const catalogs = import.meta.glob<{ codes: Record<string, string> }>('../../locales/*/errors.json', {
  eager: true,
  import: 'default',
})
const codesOf = (language: string) => catalogs[`../../locales/${language}/errors.json`]?.codes ?? {}

// The chat stream's error codes are defined on the server (ERROR_EVENTS and SESSION_GONE in
// chat.py). They are read from the source here, so a new code cannot ship without catalog texts.
// Vitest runs from frontend/, so the path is relative to that.
const CHAT_PY = join(process.cwd(), '../backend/src/rumbo/assistant/chat.py')

function chatErrorCodes(): string[] {
  const source = readFileSync(CHAT_PY, 'utf8')
  const start = source.indexOf('ERROR_EVENTS: list[')
  const end = source.indexOf('\n]\n', start)
  expect(start, 'ERROR_EVENTS not found in chat.py').toBeGreaterThan(-1)
  expect(end, 'ERROR_EVENTS end not found in chat.py').toBeGreaterThan(start)
  const block = source.slice(start, end)
  const codes = [...block.matchAll(/"([A-Z][A-Z_]+)"/g)].map((match) => match[1])
  const session = /^SESSION_GONE = \(\s*"([A-Z][A-Z_]+)"/m.exec(source)
  if (session) codes.push(session[1])
  return [...new Set(codes)]
}

describe('chat error codes catalog', () => {
  const codes = chatErrorCodes()

  it('finds the chat error codes in chat.py', () => {
    expect(codes).toEqual(
      expect.arrayContaining([
        'AI_KEY_INVALID',
        'AI_QUOTA_EXCEEDED',
        'AI_RATE_LIMITED',
        'AI_PROVIDER_UNREACHABLE',
        'AI_REFUSED',
        'AI_OUTPUT_TRUNCATED',
        'AI_PROVIDER_ERROR',
        'CHAT_SESSION_GONE',
      ]),
    )
  })

  const pairs = codes.flatMap((code) => LANGUAGES.map((language) => [language, code] as const))

  it.each(pairs)('has %s text for %s', (language, code) => {
    const text = codesOf(language)[code]
    expect(text, `${language} text for ${code}`).toEqual(expect.any(String))
    expect(text.trim(), `${language} text for ${code}`).not.toBe('')
  })

  it.each(codes)('uses du-form German for %s', (code) => {
    const deText = codesOf('de')[code] ?? ''
    expect(deText).not.toMatch(/\b(Sie|Ihnen|Ihr|Ihre|Ihrem|Ihren|Ihrer)\b/)
  })
})
