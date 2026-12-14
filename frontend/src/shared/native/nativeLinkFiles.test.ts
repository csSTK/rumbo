import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// The app-link wiring lives in generated/native files that no native build runs here: read them as text.
const FRONTEND = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(resolve(FRONTEND, path), 'utf8')

describe('Android app link', () => {
  const manifest = read('android/app/src/main/AndroidManifest.xml')
  const gradle = read('android/app/build.gradle')

  it('declares an autoVerify https intent filter for the configured host and the confirm path', () => {
    const filter = manifest.match(/<intent-filter[^>]*android:autoVerify="true"[^>]*>[\s\S]*?<\/intent-filter>/)?.[0]
    expect(filter).toBeDefined()
    expect(filter).toContain('android.intent.action.VIEW')
    expect(filter).toContain('android.intent.category.BROWSABLE')
    expect(filter).toContain('android.intent.category.DEFAULT')
    expect(filter).toContain('android:scheme="https"')
    expect(filter).toContain('android:host="${rumboAppLinkHost}"')
    expect(filter).toContain('android:path="/login/confirm"')
  })

  it('feeds the host placeholder from the RUMBO_APP_LINK_HOST build property', () => {
    expect(gradle).toMatch(/RUMBO_APP_LINK_HOST/)
    expect(gradle).toMatch(/manifestPlaceholders\s*\+?=\s*\[[^\]]*rumboAppLinkHost/)
  })
})

describe('iOS associated domains', () => {
  const entitlements = read('ios/App/App/App.entitlements')
  const pbxproj = read('ios/App/App.xcodeproj/project.pbxproj')

  it('lists applinks entries from the RUMBO_IOS_APPLINK_DOMAINS build setting', () => {
    expect(entitlements).toContain('com.apple.developer.associated-domains')
    expect(entitlements).toContain('applinks:$(RUMBO_IOS_APPLINK_DOMAINS)')
  })

  it('points both configurations at the entitlements file and defaults the setting to the reserved placeholder host', () => {
    expect(pbxproj.match(/CODE_SIGN_ENTITLEMENTS = App\/App\.entitlements;/g)).toHaveLength(2)
    expect(pbxproj.match(/RUMBO_IOS_APPLINK_DOMAINS = "rumbo.invalid";/g)).toHaveLength(2)
  })

  it('references the entitlements file in the project', () => {
    expect(pbxproj).toMatch(/App\.entitlements \*\/ = \{isa = PBXFileReference;/)
  })
})
