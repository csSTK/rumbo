import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// The WebView cookie store (session), IndexedDB (offline trips, attachments) and the stored server URL must not
// reach cloud backup or device transfer. Native files are not built here: read them as text.
const FRONTEND = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(resolve(FRONTEND, path), 'utf8')
const DOMAINS = ['root', 'file', 'database', 'sharedpref', 'external']

const manifest = read('android/app/src/main/AndroidManifest.xml')
const application = manifest.match(/<application\b[^>]*>/)?.[0] ?? ''

function excludes(block: string): string[] {
  return [...block.matchAll(/<exclude\s+[^>]*domain="([^"]+)"[^>]*path="([^"]*)"/g)]
    .filter((m) => m[2] === '.' || m[2] === '')
    .map((m) => m[1])
}

describe('Android backup', () => {
  it('turns auto backup off and points at both rule files', () => {
    expect(application).toContain('android:allowBackup="false"')
    expect(application).not.toContain('android:allowBackup="true"')
    expect(application).toContain('android:dataExtractionRules="@xml/data_extraction_rules"')
    expect(application).toContain('android:fullBackupContent="@xml/backup_rules"')
  })

  it('excludes every domain from cloud backup and device transfer (Android 12+)', () => {
    const rules = read('android/app/src/main/res/xml/data_extraction_rules.xml')
    const cloud = rules.match(/<cloud-backup[^>]*>[\s\S]*?<\/cloud-backup>/)?.[0] ?? ''
    const transfer = rules.match(/<device-transfer[^>]*>[\s\S]*?<\/device-transfer>/)?.[0] ?? ''
    expect(excludes(cloud).sort()).toEqual([...DOMAINS].sort())
    expect(excludes(transfer).sort()).toEqual([...DOMAINS].sort())
    expect(rules).not.toMatch(/<include\b/)
  })

  it('excludes every domain from the legacy full backup (Android 11 and older)', () => {
    const rules = read('android/app/src/main/res/xml/backup_rules.xml')
    expect(rules).toMatch(/<full-backup-content/)
    expect(excludes(rules).sort()).toEqual([...DOMAINS].sort())
    expect(rules).not.toMatch(/<include\b/)
  })
})

describe('README native apps', () => {
  it('says app data and the sign-in are not backed up or transferred', () => {
    const readme = read('../README.md')
    const section = readme.split(/^## Native apps$/m)[1]?.split(/^## /m)[0] ?? ''
    expect(section).toContain(
      'App data and the sign-in are not backed up or transferred (Android auto-backup and device transfer are off)',
    )
  })
})
