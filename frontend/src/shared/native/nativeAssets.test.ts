import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error plain .mjs script without types
import { decodePng, faviconSvg, generate, MARK } from '../../../scripts/nativeAssets.mjs'

// The favicon, PWA icons, push badge, launcher icons and splash images are all drawn from one vector mark by
// scripts/nativeAssets.mjs. Nothing builds the native projects here, so the files are checked as files.
const FRONTEND = resolve(__dirname, '../../..')
const read = (path: string) => readFileSync(resolve(FRONTEND, path))

/** sha256 of every PNG the Capacitor template put into android/.../res and ios Assets.xcassets (rumbo-zmi.319). */
const TEMPLATE_HASHES = new Set([
  '0166fc333074c373fbd0ce6b5defd71552166165ac778121ca9c9dff6b83f0fc',
  '07fa579e1c83e04ba7f9cbcbfcf41b68e15fe3638f2c44a04e58b809103e6b69',
  '08cc34ad7713fe7ed58bceaa37b2387b670c53cd60264b4bd6442db3098e75dc',
  '0c7f1212f25b7b90e9a6e1d320013e4ff3d3e03e634cbb07b7b7981cac51627f',
  '1b5002b74a5500e697298ced06ca2811ac33f2771f236f3c720ff23243890530',
  '1ee4cd9ff371dcb2e3938097e434f6fb8731688ed7165e61fc63693ad5b2f455',
  '22f87e1e3bc89aa01a7dbc39c9a4db058cd0bf4ad3fe9f55712bf69eb997f4bf',
  '27ed3603010ebc278f64f8645741ab132ff517abb5308eb9df6c8e42a48956b2',
  '29e4777e319de3ee5a52c3a8004ec19d0568414004257e36d7c94a077d71c93b',
  '32baa10d2632a4417454a579f992bd640e0a3cec79321423559b2c9940de58a9',
  '3db071a03b2f8ffe0dfd4170fc59842d53cd15bba5e88af59401d58efabf7827',
  '40911a00922868686854a4804b93fd6e56b503664696de03f450bff690affb6d',
  '42aa26392546fcdee1b8d3ac6d4b41bfcceb41dc6a4f3a3c30c24a8a8f4db862',
  '4a82bc1e9923576275869998925ce0ae021a79aa18b24a0dd87ad6b61ca85053',
  '58e78a618778926b1f6d9472a6468de878de8530970934e94aab5ba4ba08cc00',
  '5cf98b4451bd99b20df26f9e608a46946118be6b0ae90762f9ca1786a30c76ff',
  '60393ce8636fd263e4e1fea3fd4ab2de948c6295e898fda9b50ac4e5283be809',
  '6f88083b8166cc559102f7044688de7525287632ebe09ac45d001ac8bf4b3eae',
  '72b71c3581ca3b5a23b1c168d69b9d855b3f184fa079902a01f088eb4f0607d5',
  '87cb2f2ffe992652bb4fa768c73719a37b5852ab17fbf8e170e888f7a42b0761',
  'ab93096331e7cd8ec379f73f1e9adcaaa9ee1115c9f4ff10411a811fb9700174',
  'b73049cb37fe76d6c11b87a796766bf6af0c85483b31eb6a921657b0d764a4b9',
  'bd24fd383253bf8d43f0a81f11c071d76d1d555114376dd647cd9fb38fa0a9da',
  'bfcc1b0fa931b14bb241372c76ab4f04374b67d02363c98d9cb12edfdacdf5f3',
  'c5015f4ba3628392b538386c5e210f0b94f352a3160adab934fd0311972137ca',
  'd35dbfff175b83c13ef59cf924abfc810f7b6a158595d7417c5498ea8c7c7ed1',
  'ed346eb1e3f0280f15709393705899b3ff55c20b88f4e0308006b3c33cf5fe14',
])

function pngs(dir: string): string[] {
  return readdirSync(resolve(FRONTEND, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = join(dir, entry.name)
    if (entry.isDirectory()) return pngs(rel)
    return entry.name.endsWith('.png') ? [rel] : []
  })
}

describe('app icons, launcher icons and splash', () => {
  const files = [...pngs('android/app/src/main/res'), ...pngs('ios/App/App/Assets.xcassets')]

  it('keeps none of the Capacitor template images', () => {
    expect(files.length).toBeGreaterThan(20)
    const left = files.filter((f) => TEMPLATE_HASHES.has(createHash('sha256').update(read(f)).digest('hex')))
    expect(left).toEqual([])
  })

  it('drops the template splash drawables, grid vectors and storyboard image', () => {
    for (const gone of [
      'android/app/src/main/res/drawable/splash.png',
      'android/app/src/main/res/drawable-port-hdpi',
      'android/app/src/main/res/drawable-land-hdpi',
      'android/app/src/main/res/drawable-v24/ic_launcher_foreground.xml',
      'android/app/src/main/res/drawable/ic_launcher_background.xml',
      'ios/App/App/Assets.xcassets/Splash.imageset',
    ]) {
      expect(existsSync(resolve(FRONTEND, gone)), gone).toBe(false)
    }
    expect(read('ios/App/App/Base.lproj/LaunchScreen.storyboard').toString()).not.toContain('"Splash"')
  })

  // One small and one large size per kind (launcher, round, foreground, splash light/night, iOS icon and splash icon),
  // plus every web file (favicon, PWA icons, touch icon, badge).
  const SUBSET = /mipmap-(mdpi|xxxhdpi)\/|drawable-(night-)?(mdpi|xxxhdpi)\/splash_icon|AppIcon-512|splash-icon(-dark)?-(1|3)x|^public\//
  let rendered: Map<string, Buffer>
  // Drawing the subset takes about 1 s here; the full set takes 2.6 s, so a loaded CI machine gets 30 s of room.
  beforeAll(() => {
    rendered = generate(FRONTEND, (path: string) => SUBSET.test(path)) as Map<string, Buffer>
  }, 30_000)

  it('renders the same pixels as the script', () => {
    expect(rendered.size).toBe(22)
    for (const [path, body] of rendered) {
      if (!path.endsWith('.png')) {
        expect(read(path).equals(body), path).toBe(true)
        continue
      }
      const a = decodePng(body)
      const b = decodePng(read(path))
      expect(b.width, path).toBe(a.width)
      expect(b.data.equals(a.data), path).toBe(true)
    }
  }, 30_000)

  it('writes public/favicon.svg from the same mark', () => {
    const svg = read('public/favicon.svg').toString()
    expect(svg).toBe(faviconSvg())
    expect(svg).toContain(`rx="${MARK.radius}"`)
    expect(svg).toContain('fill="#0B6E8F"')
    expect(svg).toContain('fill="#FF6B4A"')
  })

  it('has web icons in the declared sizes, the touch icon without alpha and an ICO with 16, 32 and 48 px', () => {
    for (const [file, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['icon-maskable-512.png', 512], ['badge-96.png', 96]] as const) {
      expect(decodePng(read(`public/${file}`)).width, file).toBe(size)
    }
    const touch = decodePng(read('public/apple-touch-icon.png'))
    expect([touch.width, touch.channels]).toEqual([180, 3])
    const ico = read('public/favicon.ico')
    expect(ico.readUInt16LE(2)).toBe(1)
    expect([0, 1, 2].map((i) => ico[6 + 16 * i])).toEqual([16, 32, 48])
  })

  it('has an iOS app icon of 1024 px without alpha', () => {
    const icon = decodePng(read('ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png'))
    expect([icon.width, icon.height, icon.channels]).toEqual([1024, 1024, 3])
  })

  it('has Android icons for every density, with the foreground ring inside the 66/108 safe zone', () => {
    for (const [density, scale] of [['mdpi', 1], ['hdpi', 1.5], ['xhdpi', 2], ['xxhdpi', 3], ['xxxhdpi', 4]] as const) {
      const dir = `android/app/src/main/res/mipmap-${density}`
      expect(decodePng(read(`${dir}/ic_launcher.png`)).width).toBe(48 * scale)
      expect(decodePng(read(`${dir}/ic_launcher_round.png`)).width).toBe(48 * scale)
      const fg = decodePng(read(`${dir}/ic_launcher_foreground.png`))
      expect(fg.width).toBe(108 * scale)
      let farthest = 0
      for (let y = 0; y < fg.height; y++) {
        for (let x = 0; x < fg.width; x++) {
          if (fg.data[(y * fg.width + x) * 4 + 3] > 0) {
            farthest = Math.max(farthest, Math.hypot(x + 0.5 - fg.width / 2, y + 0.5 - fg.height / 2))
          }
        }
      }
      expect(farthest).toBeLessThanOrEqual((66 / 108) * fg.width * 0.5)
      expect(statSync(resolve(FRONTEND, `android/app/src/main/res/drawable-${density}/splash_icon.png`)).size).toBeGreaterThan(0)
      expect(statSync(resolve(FRONTEND, `android/app/src/main/res/drawable-night-${density}/splash_icon.png`)).size).toBeGreaterThan(0)
    }
  })

  it('declares the adaptive icon with a monochrome layer and light/dark launch backgrounds', () => {
    const res = 'android/app/src/main/res'
    for (const f of ['ic_launcher', 'ic_launcher_round']) {
      const xml = read(`${res}/mipmap-anydpi-v26/${f}.xml`).toString()
      expect(xml).toContain('<monochrome android:drawable="@mipmap/ic_launcher_foreground"/>')
    }
    expect(read(`${res}/values/rumbo_colors.xml`).toString()).toContain('rumbo_launch_bg">#F3F7F8<')
    expect(read(`${res}/values-night/rumbo_colors.xml`).toString()).toContain('rumbo_launch_bg">#0C161B<')
    const styles = read(`${res}/values/styles.xml`).toString()
    expect(styles).toContain('windowSplashScreenBackground">@color/rumbo_launch_bg')
    expect(styles).toContain('android:statusBarColor">@color/rumbo_bar')
    expect(styles).not.toContain('@drawable/splash<')
  })

  it('gives iOS a launch background colour with a dark variant', () => {
    const colorset = JSON.parse(read('ios/App/App/Assets.xcassets/SplashBackground.colorset/Contents.json').toString())
    expect(colorset.colors).toHaveLength(2)
    expect(JSON.stringify(colorset.colors[1])).toContain('dark')
    const board = read('ios/App/App/Base.lproj/LaunchScreen.storyboard').toString()
    expect(board).toContain('name="SplashBackground"')
  })
})

describe('node engines', () => {
  it('states the range the web app tooling supports (jsdom), not an older one', () => {
    const pkg = JSON.parse(read('package.json').toString())
    expect(pkg.engines.node).toBe('^22.22.2 || ^24.15.0 || >=26.0.0')
  })
})
