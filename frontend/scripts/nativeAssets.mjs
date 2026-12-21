// Renders the launcher icons and splash images of the Android and iOS apps from the PWA icon (public/icon-512.png),
// with no dependency beyond Node: it decodes that PNG, measures the ring (colours and radii) and draws it again at every
// size with 4x4 supersampling, so the native icons are crisp at 1024 px and the shapes follow the PWA source.
// Usage (from frontend/): node scripts/nativeAssets.mjs [outRoot]   (default: frontend/, files are overwritten)
// Colours are the Glass Coast tokens (docs/DESIGN.md, src/shared/styles/tokens.css): bg #f3f7f8 / #0c161b, accent #0b6e8f / #4fb3d4.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync, inflateSync } from 'node:zlib'

const FRONTEND = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE = 'public/icon-512.png'
const ANDROID = 'android/app/src/main/res'
const IOS = 'ios/App/App/Assets.xcassets'

const LIGHT = { bg: [0xf3, 0xf7, 0xf8], ring: [0x0b, 0x6e, 0x8f] }
const DARK = { bg: [0x0c, 0x16, 0x1b], ring: [0x4f, 0xb3, 0xd4] }

// ---- PNG decode (8-bit RGB or RGBA, non-interlaced) and encode -------------------------------------------------

export function decodePng(buf) {
  let pos = 8
  let width = 0
  let height = 0
  let channels = 0
  const idat = []
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      if (data[8] !== 8 || data[12] !== 0) throw new Error('only 8-bit non-interlaced PNG')
      channels = { 2: 3, 6: 4 }[data[9]]
      if (!channels) throw new Error('only RGB or RGBA PNG')
    } else if (type === 'IDAT') idat.push(data)
    pos += 12 + len
  }
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const out = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    for (let x = 0; x < stride; x++) {
      const cur = raw[y * (stride + 1) + 1 + x]
      const left = x >= channels ? out[y * stride + x - channels] : 0
      const up = y > 0 ? out[(y - 1) * stride + x] : 0
      const upLeft = x >= channels && y > 0 ? out[(y - 1) * stride + x - channels] : 0
      let add = 0
      if (filter === 1) add = left
      else if (filter === 2) add = up
      else if (filter === 3) add = (left + up) >> 1
      else if (filter === 4) {
        const p = left + up - upLeft
        const pa = Math.abs(p - left)
        const pb = Math.abs(p - up)
        const pc = Math.abs(p - upLeft)
        add = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft
      }
      out[y * stride + x] = (cur + add) & 255
    }
  }
  return { width, height, channels, data: out }
}

function chunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

export function encodePng({ width, height, channels, data }) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = channels === 4 ? 6 : 2
  const stride = width * channels
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

// ---- measure the PWA icon ---------------------------------------------------------------------------------------

/** Ring geometry of the PWA icon as fractions of its width, and its two colours. */
export function measureSource(root = FRONTEND) {
  const img = decodePng(readFileSync(join(root, SOURCE)))
  const px = (x, y) => [0, 1, 2].map((c) => img.data[(y * img.width + x) * img.channels + c])
  const bg = px(0, 0)
  const row = Math.floor(img.height / 2)
  const differs = (x) => px(x, row).some((v, i) => Math.abs(v - bg[i]) > 60)
  let outerLeft = 0
  while (!differs(outerLeft)) outerLeft++
  let innerLeft = outerLeft
  while (differs(innerLeft)) innerLeft++
  const ring = px(outerLeft + 1, row)
  const half = img.width / 2
  return { bg, ring, outer: (half - outerLeft) / img.width, inner: (half - innerLeft) / img.width }
}

// ---- drawing ------------------------------------------------------------------------------------------------------

const SS = 4

/**
 * Draws the ring centred on a size x size canvas. `diameter` is the outer ring diameter as a fraction of the canvas.
 * `bg` null gives a transparent canvas (RGBA); `shape` 'circle' cuts the canvas to a circle (round launcher icon).
 */
function draw(geo, size, { bg, ring, diameter, shape = 'square' }) {
  const channels = bg && shape === 'square' ? 3 : 4
  const data = Buffer.alloc(size * size * channels)
  const outer = (diameter * size) / 2
  const inner = outer * (geo.inner / geo.outer)
  const c = size / 2
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let ringCov = 0
      let inShape = 0
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const dx = x + (sx + 0.5) / SS - c
          const dy = y + (sy + 0.5) / SS - c
          const d = Math.hypot(dx, dy)
          if (d <= outer && d >= inner) ringCov++
          if (shape === 'circle' ? d <= c : true) inShape++
        }
      }
      const r = ringCov / (SS * SS)
      const s = inShape / (SS * SS)
      const o = (y * size + x) * channels
      if (!bg) {
        data[o] = ring[0]
        data[o + 1] = ring[1]
        data[o + 2] = ring[2]
        data[o + 3] = Math.round(r * 255)
      } else {
        for (let i = 0; i < 3; i++) data[o + i] = Math.round(bg[i] * (1 - r) + ring[i] * r)
        if (channels === 4) data[o + 3] = Math.round(s * 255)
      }
    }
  }
  return { width: size, height: size, channels, data }
}

// ---- outputs ------------------------------------------------------------------------------------------------------

const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 }
// Adaptive icons are 108 dp with the visible mask inside the central 66 dp circle: the ring (outer diameter) takes 52/108.
const ADAPTIVE_RING = 52 / 108
// Android 12 splash icon: 288 dp canvas, masked to a 192 dp circle: the ring takes 150/288.
const SPLASH_RING = 150 / 288

/** Returns Map<relative path, Buffer> of every generated file. */
export function generate(root = FRONTEND, only = () => true) {
  const geo = measureSource(root)
  const out = new Map()
  // `image` is a function so a file that `only` rejects is never drawn (the test renders a subset).
  const png = (path, image) => {
    if (only(path)) out.set(path, encodePng(image()))
  }

  for (const [name, scale] of Object.entries(DENSITIES)) {
    const launcher = Math.round(48 * scale)
    const adaptive = Math.round(108 * scale)
    // Legacy and the pre-26 icon: the PWA icon itself (ring on the accent square), full bleed and as a circle.
    png(`${ANDROID}/mipmap-${name}/ic_launcher.png`, () => draw(geo, launcher, { bg: geo.bg, ring: geo.ring, diameter: geo.outer * 2 }))
    png(`${ANDROID}/mipmap-${name}/ic_launcher_round.png`, () => draw(geo, launcher, { bg: geo.bg, ring: geo.ring, diameter: geo.outer * 2, shape: 'circle' }))
    // Adaptive foreground and monochrome layer: white ring on transparent inside the safe zone.
    png(`${ANDROID}/mipmap-${name}/ic_launcher_foreground.png`, () => draw(geo, adaptive, { bg: null, ring: geo.ring, diameter: ADAPTIVE_RING }))
    const splash = Math.round(288 * scale)
    png(`${ANDROID}/drawable-${name}/splash_icon.png`, () => draw(geo, splash, { bg: null, ring: LIGHT.ring, diameter: SPLASH_RING }))
    png(`${ANDROID}/drawable-night-${name}/splash_icon.png`, () => draw(geo, splash, { bg: null, ring: DARK.ring, diameter: SPLASH_RING }))
  }

  // iOS: AppIcon 1024 px without alpha (RGB); launch icon 160 pt at 1x/2x/3x, light and dark, on a named colour.
  png(`${IOS}/AppIcon.appiconset/AppIcon-512@2x.png`, () => draw(geo, 1024, { bg: geo.bg, ring: geo.ring, diameter: geo.outer * 2 }))
  for (const scale of [1, 2, 3]) {
    png(`${IOS}/SplashIcon.imageset/splash-icon-${scale}x.png`, () => draw(geo, 160 * scale, { bg: null, ring: LIGHT.ring, diameter: 0.75 }))
    png(`${IOS}/SplashIcon.imageset/splash-icon-dark-${scale}x.png`, () => draw(geo, 160 * scale, { bg: null, ring: DARK.ring, diameter: 0.75 }))
  }
  return out
}

export function write(root = FRONTEND) {
  const files = generate(root)
  for (const [path, body] of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), body)
  }
  return [...files.keys()]
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const written = write(process.argv[2] ? resolve(process.argv[2]) : FRONTEND)
  console.log(`wrote ${written.length} images`)
}
