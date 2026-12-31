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

describe('findHardcodedStrings: template literals, && literals and callbacks', () => {
  it('flags literals after || and ?? inside a sink value', () => {
    const source = [
      "const a = { message: fallback ?? (response.statusText || 'Request failed') }",
      "throw new Error(err.message || 'Something broke')",
      "throw await apiErrorFromResponse(response, '/x', msg ?? 'Could not load')",
    ].join('\n')
    expect(scan({ 'api.ts': source })).toEqual(['Request failed', 'Something broke', 'Could not load'])
  })

  it('ignores keys, translated fallbacks and values outside sinks after || and ??', () => {
    const source = [
      "const a = { message: x ?? t('a.b'), label: y || 'some.key' }",
      "const b = name || 'Unknown traveller'",
      "const c = { message: x, other: y || 'Not a sink' }",
    ].join('\n')
    expect(scan({ 'api.ts': source })).toEqual([])
  })

  it('does not run a sink key without a value into later lines, and follows a multi-line new Error(', () => {
    const negative = [
      'function f() {',
      '  let error: string | null = null',
      '  const text: string = ""',
      "  const x = y || 'Copy text here'",
      '}',
    ].join('\n')
    expect(scan({ 'a.ts': negative })).toEqual([])
    const positive = ['throw new Error(', "  a ?? 'Multi line failure'", ')'].join('\n')
    expect(scan({ 'b.ts': positive })).toEqual(['Multi line failure'])
  })

  it('flags the static part of a template literal handed to a sink', () => {
    const source = [
      'throw new RangeError(`A stay needs 1 to ${max} nights.`)',
      'const a = { message: `Could not load ${name}` }',
    ].join('\n')
    expect(scan({ 'helper.ts': source })).toEqual(['A stay needs 1 to {} nights.', 'Could not load {}'])
  })

  it('ignores template literals that are keys, class names, ids or not a sink', () => {
    const source = [
      'const a = <p className={`chip chip-${kind} is-on`} data-testid={`row-${id}`} aria-labelledby={`label-${id}`}>{t(`trips:kind.${kind}`)}</p>',
      'const b = { label: `trips:day.${n}`, title: `${a}-${b}`, key: `Some thing ${n}` }',
      'const c = `Not a sink ${n}`',
    ].join('\n')
    expect(scan({ 'a.tsx': source })).toEqual([])
  })

  it('flags a literal after && in a JSX child', () => {
    const source = [
      "const a = <p>{open && 'Currently open'}{a && b && 'Closed today'}</p>",
    ].join('\n')
    expect(scan({ 'a.tsx': source })).toEqual(['Currently open', 'Closed today'])
  })

  it('ignores && with keys, class names and non-copy attributes', () => {
    const source = [
      "const a = <p className={on && 'chip chip-on'}>{on && t('chips.on')}{on && 'chips.on'}</p>",
      "const b = <i data-testid={on && 'row-on x'} />",
    ].join('\n')
    expect(scan({ 'a.tsx': source })).toEqual([])
  })

  it('flags ternary literals in a callback inside a JSX child', () => {
    const source = "const a = <ul>{list.map((x) => (x.ok ? 'Good thing' : 'Bad'))}</ul>"
    expect(scan({ 'a.tsx': source })).toEqual(['Good thing', 'Bad'])
  })

  it('still ignores ternary keys in a translated callback and plain call arguments', () => {
    const source = [
      "const a = <ul>{list.map((x) => t(x.ok ? 'list.good' : 'list.bad'))}</ul>",
      "const b = <ul>{list.map((x) => fmt(x.ok ? 'Good thing' : 'Bad'))}</ul>",
      "const c = <ul>{list.map((x) => <li className={x.ok ? 'row row-ok' : 'row'}>{t('k')}</li>)}</ul>",
    ].join('\n')
    expect(scan({ 'a.tsx': source })).toEqual([])
  })

  it('does not flag a plain call argument after an arrow closed earlier in the same call', () => {
    const source = "const a = <p>{fmt(list.filter((x) => x.ok).length ? 'Some items' : 'None')}</p>"
    expect(scan({ 'a.tsx': source })).toEqual([])
  })
})

describe('findHardcodedStrings: single files', () => {
  it('scans a file given instead of a directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hc-'))
    writeFileSync(join(dir, 'money.ts'), "export const a = { label: 'Total amount' }")
    expect(findHardcodedStrings([join(dir, 'money.ts')]).map((f) => f.split(': ').slice(1).join(': '))).toEqual(['Total amount'])
  })
})
