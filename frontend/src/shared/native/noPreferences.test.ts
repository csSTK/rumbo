import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// @capacitor/preferences can address any SharedPreferences file and any UserDefaults key from the page, and both
// the bridge and the plugin are exposed to the server origin. The shell keeps the server URL and the push state
// behind fixed-purpose RumboShell methods instead; this scan keeps the plugin out.
const FRONTEND = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(resolve(FRONTEND, path), 'utf8')

describe('no Capacitor Preferences plugin', () => {
  it('is not a dependency and not in the lockfile', () => {
    expect(read('package.json')).not.toMatch(/@capacitor\/preferences/)
    expect(read('pnpm-lock.yaml')).not.toMatch(/@capacitor\/preferences/)
  })

  it('is not linked into the Android or iOS project', () => {
    for (const file of [
      'android/capacitor.settings.gradle',
      'android/app/capacitor.build.gradle',
      'ios/App/CapApp-SPM/Package.swift',
    ]) {
      expect(read(file), file).not.toMatch(/preferences/i)
    }
  })

  it('is not imported or called from the web or native sources', () => {
    let hits = ''
    try {
      hits = execFileSync(
        'git',
        ['grep', '-lE', '@capacitor/preferences|CapacitorPreferences|PreferencesPlugin|[\'"]Preferences[\'"]', '--', 'src', 'e2e', 'android/app/src', 'ios/App/App', ':!src/shared/native/noPreferences.test.ts'],
        { cwd: FRONTEND },
      ).toString()
    } catch {
      // git grep exits 1 when nothing matches
    }
    expect(hits.split('\n').filter(Boolean)).toEqual([])
  })

  it('RumboShell has no method that takes a free key or store name', () => {
    const ts = read('src/shared/native/rumboShell.ts')
    const methods = [...ts.matchAll(/^\s{2}(\w+)\(([^)]*)\)/gm)]
    expect(methods.length).toBeGreaterThanOrEqual(8)
    for (const [, name, args] of methods) expect(args, name).not.toMatch(/\b(key|group|store|name|file)\b/i)
    const java = read('android/app/src/main/java/app/rumbo/trips/RumboShellPlugin.java')
    expect(java).not.toMatch(/call\.get\w*\("(key|group|store|name|file)"/)
    const swift = read('ios/App/App/CapacitorView.swift')
    expect(swift).not.toMatch(/call\.get\w*\("(key|group|store|name|file)"/)
  })
})
