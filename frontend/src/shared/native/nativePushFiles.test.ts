import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// Native push wiring lives in generated or native files that no native build runs here: read them as text.
const FRONTEND = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(resolve(FRONTEND, path), 'utf8')

describe('Android push', () => {
  const manifest = read('android/app/src/main/AndroidManifest.xml')
  const gradle = read('android/app/build.gradle')

  it('declares the notification permission and the FCM default channel and icon', () => {
    expect(manifest).toContain('android:name="android.permission.POST_NOTIFICATIONS"')
    expect(manifest).toContain('com.google.firebase.messaging.default_notification_channel_id')
    expect(manifest).toContain('com.google.firebase.messaging.default_notification_icon')
    const icon = manifest.match(/default_notification_icon"\s+android:resource="@mipmap\/(\w+)"/)?.[1]
    expect(icon).toBeDefined()
    expect(() => readFileSync(resolve(FRONTEND, `android/app/src/main/res/mipmap-hdpi/${icon}.png`))).not.toThrow()
  })

  it('creates the channel the meta-data names', () => {
    expect(read('android/app/src/main/res/values/strings.xml')).toContain('name="default_notification_channel_id"')
    expect(read('android/app/src/main/java/app/rumbo/trips/MainActivity.java')).toContain('default_notification_channel_id')
  })

  it('applies the google-services plugin only when google-services.json exists and is not empty', () => {
    expect(gradle).toMatch(/file\('google-services\.json'\)/)
    expect(gradle).toMatch(/if \(servicesJSON\.exists\(\) && servicesJSON\.length\(\) > 0\) \{\s*apply plugin: 'com\.google\.gms\.google-services'/)
    expect(gradle.match(/google-services'/g)).toHaveLength(1)
  })

  it('links the push plugin module (cap sync result)', () => {
    expect(read('android/capacitor.settings.gradle')).toContain("include ':capacitor-push-notifications'")
    expect(read('android/app/capacitor.build.gradle')).toContain("implementation project(':capacitor-push-notifications')")
  })

  it('git-ignores google-services.json and does not track one', () => {
    const ignored = execFileSync('git', ['check-ignore', 'android/app/google-services.json'], { cwd: FRONTEND }).toString()
    expect(ignored).toContain('google-services.json')
    const tracked = execFileSync('git', ['ls-files', '--', 'android', 'ios', '*google-services*', '*GoogleService-Info*'], { cwd: FRONTEND }).toString()
    expect(tracked).not.toMatch(/google-services\.json|GoogleService-Info/)
  })
})

describe('iOS push', () => {
  const delegate = read('ios/App/App/AppDelegate.swift')
  const entitlements = read('ios/App/App/App.entitlements')
  const pbxproj = read('ios/App/App.xcodeproj/project.pbxproj')

  it('forwards the APNs token and the failure to the Capacitor notification names', () => {
    expect(delegate).toMatch(/didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data\)\s*\{[^}]*\.capacitorDidRegisterForRemoteNotifications, object: deviceToken/)
    expect(delegate).toMatch(/didFailToRegisterForRemoteNotificationsWithError error: Error\)\s*\{[^}]*\.capacitorDidFailToRegisterForRemoteNotifications, object: error/)
    expect(read('ios/App/App/App.swift')).toContain('@UIApplicationDelegateAdaptor(AppDelegate.self)')
  })

  it('has no aps-environment key in the default entitlements, so existing signed builds keep their profile', () => {
    expect(entitlements).not.toContain('aps-environment')
    expect(entitlements).toContain('com.apple.developer.associated-domains')
    expect(pbxproj.match(/CODE_SIGN_ENTITLEMENTS = App\/App\.entitlements;/g)).toHaveLength(2)
    expect(pbxproj).not.toMatch(/aps-environment|APS_ENVIRONMENT/)
  })

  it('takes aps-environment only from RUMBO_IOS_APS_ENVIRONMENT in the push variant, next to the same associated domains', () => {
    const push = read('ios/App/App/AppPush.entitlements')
    expect(push.match(/<key>aps-environment<\/key>\s*<string>([^<]*)<\/string>/)?.[1]).toBe('$(RUMBO_IOS_APS_ENVIRONMENT)')
    expect(push).toContain('applinks:$(RUMBO_IOS_APPLINK_DOMAINS)')
  })

  it('presents a push in the foreground through the plugin config and links the plugin package', () => {
    expect(read('capacitor.config.ts')).toMatch(/PushNotifications:\s*\{\s*presentationOptions:/)
    expect(read('ios/App/CapApp-SPM/Package.swift')).toContain('CapacitorPushNotifications')
  })

  it('names the pnpm folders of the @capacitor/core version the lockfile installs (cap sync ios result)', () => {
    const locked = read('pnpm-lock.yaml').match(/^ {2}'@capacitor\/core@([^']+)':/m)?.[1]
    expect(locked).toBeDefined()
    const paths = [...read('ios/App/CapApp-SPM/Package.swift').matchAll(/path: "[^"]*node_modules\/\.pnpm\/([^/"]+)\//g)].map((m) => m[1])
    expect(paths.length).toBeGreaterThan(0)
    for (const folder of paths) expect(folder).toContain(`_@capacitor+core@${locked}`)
  })
})
