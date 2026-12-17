import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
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

describe('App id', () => {
  it('feeds the Android applicationId from RUMBO_APP_ID with the default for an empty value', () => {
    const gradle = read('android/app/build.gradle')
    expect(gradle).toMatch(/RUMBO_APP_ID/)
    expect(gradle).toMatch(/applicationId rumboAppId/)
    expect(gradle).toMatch(/\?: "app\.rumbo\.trips"/)
    expect(gradle).toContain('namespace = "app.rumbo.trips"')
  })

  it('uses the RUMBO_APP_ID build setting as the iOS bundle id in both configurations, defaulted at project level', () => {
    const pbxproj = read('ios/App/App.xcodeproj/project.pbxproj')
    expect(pbxproj.match(/PRODUCT_BUNDLE_IDENTIFIER = "\$\(RUMBO_APP_ID\)";/g)).toHaveLength(2)
    expect(pbxproj.match(/RUMBO_APP_ID = app\.rumbo\.trips;/g)).toHaveLength(2)
  })

  it('maps the iOS signing settings of the App target from RUMBO_IOS_* variables with local defaults', () => {
    const pbxproj = read('ios/App/App.xcodeproj/project.pbxproj')
    expect(pbxproj.match(/CODE_SIGN_STYLE = "\$\(RUMBO_IOS_CODE_SIGN_STYLE\)";/g)).toHaveLength(2)
    expect(pbxproj.match(/DEVELOPMENT_TEAM = "\$\(RUMBO_IOS_TEAM_ID\)";/g)).toHaveLength(2)
    expect(pbxproj.match(/PROVISIONING_PROFILE_SPECIFIER = "\$\(RUMBO_IOS_PROFILE_SPECIFIER\)";/g)).toHaveLength(2)
    expect(pbxproj.match(/RUMBO_IOS_CODE_SIGN_STYLE = Automatic;/g)).toHaveLength(2)
    expect(pbxproj.match(/RUMBO_IOS_TEAM_ID = "";/g)).toHaveLength(2)
    expect(pbxproj.match(/RUMBO_IOS_PROFILE_SPECIFIER = "";/g)).toHaveLength(2)
  })

  it('treats an empty RUMBO_APP_ID as the default in the Capacitor config', () => {
    expect(read('capacitor.config.ts')).toContain("process.env.RUMBO_APP_ID || 'app.rumbo.trips'")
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

describe('iOS app-bound domains and offline storage', () => {
  const pbxproj = read('ios/App/App.xcodeproj/project.pbxproj')
  const scriptPath = resolve(FRONTEND, 'ios/App/app-bound-domains.sh')
  const capacitorConfig = read('capacitor.config.ts')

  it('limits WKWebView navigations to app-bound domains so the service worker runs', () => {
    expect(capacitorConfig).toMatch(/ios:\s*\{[^}]*limitsNavigationsToAppBoundDomains:\s*true/)
  })

  it('runs the app-bound-domains script as the last build phase of the App target, outside the user-script sandbox', () => {
    expect(pbxproj).toMatch(/isa = PBXShellScriptBuildPhase;[\s\S]*?shellScript = "\\"\$\{SRCROOT\}\/app-bound-domains\.sh\\"/)
    const phases = pbxproj.match(/buildPhases = \(([\s\S]*?)\);/)![1]
    expect(phases.trim().split('\n').pop()).toContain('App-bound domains')
    expect(pbxproj.match(/ENABLE_USER_SCRIPT_SANDBOXING = NO;/g)).toHaveLength(2)
  })

  describe('script', { timeout: 30_000 }, () => {
    const run = (domains: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'abd-'))
      const plist = join(dir, 'Info.plist')
      const log = join(dir, 'calls.log')
      const stub = join(dir, 'pb.sh')
      writeFileSync(plist, '')
      writeFileSync(stub, `#!/bin/sh\necho "$2" >> "${log}"\n`, { mode: 0o755 })
      const result = spawnSync('sh', [scriptPath], {
        env: { PATH: process.env.PATH, RUMBO_PLIST: plist, PLISTBUDDY: stub, RUMBO_IOS_SERVER_DOMAINS: domains },
        encoding: 'utf8',
      })
      const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
      rmSync(dir, { recursive: true })
      return { status: result.status, stderr: result.stderr, domains: calls.filter((c) => c.includes(':WKAppBoundDomains:')).map((c) => c.split(' ').pop()) }
    }

    it('lists only localhost when no server is allowed', () => {
      const r = run('')
      expect(r.status).toBe(0)
      expect(r.domains).toEqual(['localhost'])
    })

    it('splits the list, strips wildcards, lowercases and drops duplicates', () => {
      const r = run(' Trips.Example.com, *.example.org ,trips.example.com,,')
      expect(r.status).toBe(0)
      expect(r.domains).toEqual(['localhost', 'trips.example.com', 'example.org'])
    })

    it('fails on more than 10 domains including localhost', () => {
      const ten = Array.from({ length: 10 }, (_, i) => `h${i}.example.com`).join(',')
      const r = run(ten)
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('allows at most 10 domains')
      expect(r.domains).toEqual([])
      const nine = Array.from({ length: 9 }, (_, i) => `h${i}.example.com`)
      const ok = run(nine.join(','))
      expect(ok.status).toBe(0)
      expect(ok.domains).toEqual(['localhost', ...nine])
    })

    it('fails on entries that are not plain domains', () => {
      for (const bad of ['example.com:8443', 'https://example.com', 'exa mple.com', 'a/b.com', '..']) {
        const r = run(bad)
        expect(r.status, bad).toBe(1)
        expect(r.stderr, bad).toContain('is not a plain domain')
        expect(r.domains, bad).toEqual([])
      }
    })
  })
})

describe('Unreachable-server fallback hooks', () => {
  const dir = 'android/app/src/main/java/app/rumbo/trips'

  it('Android: MainActivity relaunches through LoadFallback on a main-frame error and the plugin reports it', () => {
    const activity = read(`${dir}/MainActivity.java`)
    expect(activity).toContain('onReceivedError(WebView view, WebResourceRequest request, WebResourceError error)')
    expect(activity).toMatch(/coldStart\.onError\(request\.isForMainFrame\(\)/)
    expect(activity).toContain('coldStart.onPageFinished(url)')
    expect(activity).toContain('LoadFallback.request(')
    expect(activity).toContain('LoadFallback.take()')
    expect(activity).toContain('recreate()')
    const plugin = read(`${dir}/RumboShellPlugin.java`)
    expect(plugin).toContain('result.put("unreachable"')
    expect(plugin).toContain('result.put("host"')
    expect(existsSync(resolve(FRONTEND, 'android/app/src/test/java/app/rumbo/trips/LoadFallbackTest.java'))).toBe(true)
  })

  it('iOS: CapacitorView.swift hooks both failure callbacks, takes the one-shot flag and reports it in info()', () => {
    const swift = read('ios/App/App/CapacitorView.swift')
    expect(swift).toContain('didFailProvisionalNavigation')
    expect(swift).toContain('didFail navigation')
    expect(swift).toContain('coldStart.onError(')
    expect(swift).toContain('coldStart.onFinish(')
    expect(swift).toContain('didFinish navigation')
    expect(swift).toContain('LoadFallback.take()')
    expect(swift).toContain('ShellState.restartNotification')
    expect(swift).toContain('result["unreachable"] = true')
    expect(swift).toContain('result["host"] = host')
  })
})
