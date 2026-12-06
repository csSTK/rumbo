import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { findHardcodedStrings } from './hardcodedStrings'

function scan(files: Record<string, string>, allow: (string | RegExp)[] = []): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'hc-'))
  for (const [name, source] of Object.entries(files)) writeFileSync(join(dir, name), source)
  return findHardcodedStrings([dir], allow).map((f) => f.split(': ').slice(1).join(': '))
}

describe('findHardcodedStrings: string props', () => {
  it('flags label, text, message and hint props with a literal', () => {
    const source = [
      'const a = <Field label="Email address" />',
      "const b = <Note text={'Nothing here'} />",
      'const c = <Banner message="Saved" hint={"Try again later"} />',
    ].join('\n')
    expect(scan({ 'a.tsx': source })).toEqual(['Email address', 'Nothing here', 'Saved', 'Try again later'])
  })

  it('ignores translated props and short or empty values', () => {
    expect(scan({ 'a.tsx': "const a = <Field label={t('x.label')} text=\"\" hint=\"--\" />" })).toEqual([])
  })
})

describe('findHardcodedStrings: ternary literals in JSX', () => {
  it('flags English literals in a child ternary and fallback', () => {
    const source = [
      "const a = <p>{ok ? 'Everything fine' : 'Failed'}</p>",
      "const b = <p>{name ?? 'Unknown traveller'}</p>",
    ].join('\n')
    expect(scan({ 'a.tsx': source })).toEqual(['Everything fine', 'Failed', 'Unknown traveller'])
  })

  it('ignores keys, attribute expressions and call arguments', () => {
    const source = [
      "const a = <p className={on ? 'chip chip-on' : 'chip'}>{t(on ? 'chips.on' : 'chips.off')}</p>",
      "const b = <p>{on ? t('chips.on') : t('chips.off')}</p>",
      "const c = <p>{on ? 'chips.on' : 'chips.off'}</p>",
      "const d = <a href={ok ? 'Home page' : '/x'} />",
    ].join('\n')
    expect(scan({ 'a.tsx': source })).toEqual([])
  })
})

describe('findHardcodedStrings: user-facing sinks in .ts files', () => {
  it('flags the apiErrorFromResponse fallback', () => {
    const source = "throw await apiErrorFromResponse(response, '/bookings', 'Could not load the ticket')\n"
    expect(scan({ 'api.ts': source })).toEqual(['Could not load the ticket'])
  })

  it('ignores a translated fallback and a path-only call', () => {
    const source = [
      "throw await apiErrorFromResponse(response, '/bookings', i18n.t('bookings:ticketView.loadError'))",
      "throw await apiErrorFromResponse(response, '/bookings')",
    ].join('\n')
    expect(scan({ 'api.ts': source })).toEqual([])
  })

  it('flags thrown error copy and label/title/message object values', () => {
    const source = [
      "throw new Error('Something went wrong here')",
      "const items = [{ label: 'Open map', title: 'Close' }, { message: 'Nothing found' }]",
    ].join('\n')
    expect(scan({ 'helper.ts': source })).toEqual(['Something went wrong here', 'Open map', 'Close', 'Nothing found'])
  })

  it('ignores ids, keys, urls, comments and test helpers', () => {
    const files = {
      'helper.ts': [
        "const a = { label: 'trips:day.title', title: 'day-title', text: 'x' }",
        "// throw new Error('Commented out error')",
        "const url = { message: 'https://example.com/x' }",
      ].join('\n'),
      'testUtil.ts': "export const m = { message: 'Network error here' }",
      'thing.test.ts': "export const m = { message: 'Test only text' }",
    }
    expect(scan(files)).toEqual([])
  })

  it('respects the allowlist', () => {
    expect(scan({ 'helper.ts': "throw new Error('Impossible state reached')" }, ['Impossible state reached'])).toEqual([])
  })
})

describe('findHardcodedStrings: ternaries in attribute expressions', () => {
  it('flags literals in title, aria-label and label expressions', () => {
    const source = [
      "const a = <Btn title={ok ? 'Close dialog' : 'Open'} />",
      "const b = <Btn aria-label={x ? 'Mute sound' : 'Unmute'} />",
      "const c = <Field label={a ? 'Yes' : 'No'} hint={n ?? 'Nothing here'} />",
    ].join('\n')
    expect(scan({ 'a.tsx': source })).toEqual([
      'Close dialog', 'Open', 'Mute sound', 'Unmute', 'Yes', 'Nothing here',
    ])
  })

  it('still ignores className, href and keys in copy attributes', () => {
    const source = [
      "const a = <p className={on ? 'chip chip-on' : 'Chip Off'} href={ok ? 'Home page' : '/x'} />",
      "const b = <Btn title={t(ok ? 'a.close' : 'a.open')} label={ok ? 'a.yes' : 'a.no'} />",
    ].join('\n')
    expect(scan({ 'a.tsx': source })).toEqual([])
  })
})
