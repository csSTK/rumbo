import { describe, expect, it } from 'vitest'
import { findHardcodedStrings } from '../../scripts/hardcodedStrings'

describe('no hard-coded strings (home, auth, settings, notifications, shared ui/offline/pwa, app)', () => {
  it('finds none', () => {
    const dirs = [
      'src/features/home',
      'src/features/auth',
      'src/features/settings',
      'src/features/notifications',
      'src/shared/ui',
      'src/shared/offline',
      'src/shared/pwa',
      'src/app',
    ]
    expect(findHardcodedStrings(dirs)).toEqual([])
  })
})

describe('findHardcodedStrings', () => {
  it('flags JSX text and attribute literals but not translated code', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'hc-'))
    writeFileSync(
      join(dir, 'A.tsx'),
      `const a = <p className="x">Hello there</p>
const b = <input aria-label="Name" placeholder={'Type'} />
const c = <p>
  Multi line
</p>
const d = <p aria-label={t('k')}>{t('k')}</p>
const e = useState<Foo>(() => x) > 3 && y < 4
`,
    )
    const found = findHardcodedStrings([dir])
    expect(found.map((f) => f.split(': ').slice(1).join(': '))).toEqual(['Name', 'Type', 'Hello there', 'Multi line'])
  })

  async function scan(source: string) {
    const { mkdtempSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = mkdtempSync(join(tmpdir(), 'hc-'))
    writeFileSync(join(dir, 'B.tsx'), source)
    return findHardcodedStrings([dir]).map((f) => f.split(': ').slice(1).join(': '))
  }

  it('flags text that follows an expression', async () => {
    expect(await scan('const a = <p>{n} days to go</p>\nconst b = <p>{name} Settings</p>\n')).toEqual([
      'days to go',
      'Settings',
    ])
  })

  it('keeps copy with parentheses', async () => {
    expect(await scan('const a = <p>Plan trip (beta)</p>\n')).toEqual(['Plan trip (beta)'])
  })

  it('does not read code after generics, one-line returns or object entries as text', async () => {
    const source = [
      'const m = raw as Partial<FixMemory>',
      'return <p>{t("k")}</p>',
      'if (!ok) return <section className="a" />',
      '  const { a } = b',
      'const icons = {',
      '  cloudy: <path d={CLOUD} />,',
      '  fog: <path d={FOG} />,',
      '}',
      '',
    ].join('\n')
    expect(await scan(source)).toEqual([])
  })
})
