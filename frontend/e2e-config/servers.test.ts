import { describe, expect, it } from 'vitest'
import { needsPreview } from './servers'

const pwaSpecs = ['pwa.spec.ts', 'pwa-fonts.spec.ts', 'pwa-offline-map.spec.ts']
const run = (...args: string[]) => needsPreview(['node', 'playwright', 'test', ...args], pwaSpecs)

describe('needsPreview', () => {
  it('runs for a full run', () => {
    expect(run()).toBe(true)
  })

  it('skips for chromium only', () => {
    expect(run('--project=chromium')).toBe(false)
    expect(run('--project', 'chromium')).toBe(false)
    expect(run('-p', 'chromium')).toBe(false)
  })

  it('runs when the pwa project is selected', () => {
    expect(run('--project=pwa')).toBe(true)
    expect(run('--project=chromium', '--project=pwa')).toBe(true)
  })

  it('skips for a focused non-pwa spec file', () => {
    expect(run('e2e/home.spec.ts')).toBe(false)
    expect(run('home')).toBe(false)
  })

  it('runs for a focused pwa spec file', () => {
    expect(run('e2e/pwa-fonts.spec.ts')).toBe(true)
    expect(run('pwa')).toBe(true)
    expect(run('home', 'pwa-offline')).toBe(true)
  })

  it('does not treat flag values as file filters', () => {
    expect(run('--grep', 'offline')).toBe(true)
    expect(run('--reporter=list', '--workers', '2')).toBe(true)
    expect(run('--project=chromium', '--grep', 'pwa')).toBe(false)
  })

  it('strips file:line[:col] from filters', () => {
    expect(run('e2e/pwa.spec.ts:12')).toBe(true)
    expect(run('e2e/pwa.spec.ts:12:3')).toBe(true)
    expect(run('e2e/home.spec.ts:12')).toBe(false)
  })

  it('needs preview for an invalid filter pattern', () => {
    expect(run('[')).toBe(true)
  })

  it('treats --last-failed as a boolean flag', () => {
    expect(run('--last-failed', 'home')).toBe(false)
  })

  it('matches projects case-insensitively and with wildcards', () => {
    expect(run('--project=PWA')).toBe(true)
    expect(run('--project=Chromium')).toBe(false)
    expect(run('--project=*')).toBe(true)
    expect(run('--project=p*')).toBe(true)
  })

  it('ignores the Playwright CLI argv when not running tests', () => {
    expect(needsPreview(['node', 'playwright', 'show-report'], pwaSpecs)).toBe(true)
  })
})
