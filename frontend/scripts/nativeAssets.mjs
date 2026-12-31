// Renders every Rumbo icon from one vector mark (the logo, decided 2026-12-31): the favicon (SVG and ICO), the PWA icons,
// the push badge and the launcher icons and splash images of the Android and iOS apps. It has no dependency beyond Node:
// the mark is a few shapes (rounded square, a stroked route curve, a start dot and the coral destination pin) drawn with
// signed-distance anti-aliasing, so every size is crisp and the output is the same on every machine.
// Usage (from frontend/): node scripts/nativeAssets.mjs [outRoot]   (default: frontend/, files are overwritten)
// Colours are the Glass Coast tokens (docs/DESIGN.md, src/shared/styles/tokens.css): bg #f3f7f8 / #0c161b,
// accent #0b6e8f / #4fb3d4, pop #ff6b4a / #ff8466.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, deflateSync, inflateSync } from 'node:zlib'

const FRONTEND = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PUBLIC = 'public'
const ANDROID = 'android/app/src/main/res'
const IOS = 'ios/App/App/Assets.xcassets'

const WHITE = [0xff, 0xff, 0xff]
const ACCENT = [0x0b, 0x6e, 0x8f]
const LIGHT = { route: ACCENT, pin: [0xff, 0x6b, 0x4a] }
const DARK = { route: [0x4f, 0xb3, 0xd4], pin: [0xff, 0x84, 0x66] }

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

// ---- the mark ---------------------------------------------------------------------------------------------------

/** The logo in a 64 x 64 box, the same numbers as public/favicon.svg (which this script writes). */
export const MARK = {
  box: 64,
  radius: 14,
  // Route: two cubic curves from the start dot to the pin (the second is the smooth `S` continuation of the first).
  route: [
    [[17, 49], [17, 36], [34, 40], [34, 30]],
    [[34, 30], [34, 20], [40, 20], [45, 19]],
  ],
  routeWidth: 6,
  start: { c: [17, 49], r: 5.5 },
  pin: { c: [45, 19], r: 9 },
  hole: { c: [45, 19], r: 3.5 },
}
const hex = (rgb) => `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`
const POP = LIGHT.pin

export function faviconSvg() {
  const [a, b] = MARK.route
  const pt = (p) => p.join(' ')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="${MARK.radius}" fill="${hex(ACCENT)}"/>
  <path d="M${pt(a[0])} C${pt(a[1])}, ${pt(a[2])}, ${pt(a[3])} C${pt(b[1])}, ${pt(b[2])}, ${pt(b[3])}" fill="none" stroke="#FFFFFF" stroke-width="${MARK.routeWidth}" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="${MARK.start.c[0]}" cy="${MARK.start.c[1]}" r="${MARK.start.r}" fill="#FFFFFF"/>
  <circle cx="${MARK.pin.c[0]}" cy="${MARK.pin.c[1]}" r="${MARK.pin.r}" fill="${hex(POP)}"/>
  <circle cx="${MARK.hole.c[0]}" cy="${MARK.hole.c[1]}" r="${MARK.hole.r}" fill="#FFFFFF"/>
</svg>
`
}

// Route flattened once into line segments (mark units).
const SEGMENTS = MARK.route.flatMap(([p0, p1, p2, p3]) => {
  const pts = []
  for (let i = 0; i <= 48; i++) {
    const t = i / 48
    const u = 1 - t
    pts.push([0, 1].map((k) => u * u * u * p0[k] + 3 * u * u * t * p1[k] + 3 * u * t * t * p2[k] + t * t * t * p3[k]))
  }
  return pts.slice(1).map((p, i) => [pts[i], p])
})
const segDist = (x, y, [[ax, ay], [bx, by]]) => {
  const dx = bx - ax
  const dy = by - ay
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)))
  return Math.hypot(x - ax - t * dx, y - ay - t * dy)
}
const circleDist = (x, y, { c, r }) => Math.hypot(x - c[0], y - c[1]) - r
// Segments in chunks of 8 with a bounding circle, so most chunks are skipped for a pixel.
const CHUNKS = []
for (let i = 0; i < SEGMENTS.length; i += 8) {
  const segs = SEGMENTS.slice(i, i + 8)
  const pts = segs.flat()
  const cx = pts.reduce((v, p) => v + p[0], 0) / pts.length
  const cy = pts.reduce((v, p) => v + p[1], 0) / pts.length
  CHUNKS.push({ cx, cy, r: Math.max(...pts.map((p) => Math.hypot(p[0] - cx, p[1] - cy))), segs })
}
/** Signed distance to the route stroke; anything beyond `cutoff` (mark units outside the stroke) is reported as cutoff. */
const routeDist = (x, y, cutoff) => {
  let best = MARK.routeWidth / 2 + cutoff
  for (const ch of CHUNKS) {
    if (Math.hypot(x - ch.cx, y - ch.cy) - ch.r >= best) continue
    for (const s of ch.segs) {
      const d = segDist(x, y, s)
      if (d < best) best = d
    }
  }
  return best - MARK.routeWidth / 2
}
// Farthest point of the mark (route, start dot, pin) from the box centre, in mark units, for safe-zone fitting.
const MARK_RADIUS = Math.max(
  ...SEGMENTS.map(([p]) => Math.hypot(p[0] - 32, p[1] - 32) + MARK.routeWidth / 2),
  Math.hypot(MARK.start.c[0] - 32, MARK.start.c[1] - 32) + MARK.start.r,
  Math.hypot(MARK.pin.c[0] - 32, MARK.pin.c[1] - 32) + MARK.pin.r,
)

// ---- drawing ------------------------------------------------------------------------------------------------------

/**
 * Draws the mark on a size x size canvas.
 * - `bg`: background colour, or null for a transparent canvas; `shape` cuts the background: 'square' (full bleed),
 *   'rounded' (the favicon's rounded square) or 'circle' (round launcher icon).
 * - `fit`: the mark's outer radius as a fraction of the canvas (default: the mark at its favicon size).
 * - `route`, `pin`, `hole`: colours; `hole` null cuts the pin's centre out (the background or transparency shows).
 * A square background without cut-out gives RGB, everything else RGBA.
 */
function draw(size, { bg = null, shape = 'square', fit = null, route = WHITE, pin = POP, hole = WHITE }) {
  const channels = bg && shape === 'square' ? 3 : 4
  const data = Buffer.alloc(size * size * channels)
  const unit = fit ? (fit * size) / MARK_RADIUS : size / MARK.box // pixels per mark unit
  const c = size / 2
  const cover = (dPx) => Math.max(0, Math.min(1, 0.5 - dPx))
  const pad = MARK.routeWidth / 2 + 1 / unit
  const rx0 = Math.min(...SEGMENTS.flat().map((p) => p[0])) - pad
  const rx1 = Math.max(...SEGMENTS.flat().map((p) => p[0])) + pad
  const ry0 = Math.min(...SEGMENTS.flat().map((p) => p[1])) - pad
  const ry1 = Math.max(...SEGMENTS.flat().map((p) => p[1])) + pad
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5
      const py = y + 0.5
      // Background shape coverage, in pixels.
      let bgCov = 1
      if (shape === 'circle') bgCov = cover(Math.hypot(px - c, py - c) - c)
      else if (shape === 'rounded') {
        const r = (MARK.radius / MARK.box) * size
        const qx = Math.abs(px - c) - (c - r)
        const qy = Math.abs(py - c) - (c - r)
        bgCov = cover(Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r)
      }
      // Mark coordinates.
      const mx = (px - c) / unit + 32
      const my = (py - c) / unit + 32
      const inRoute = mx >= rx0 && mx <= rx1 && my >= ry0 && my <= ry1
      const routeCov = inRoute ? cover(routeDist(mx, my, 1 / unit) * unit) : 0
      const startCov = cover(circleDist(mx, my, MARK.start) * unit)
      const pinCov = cover(circleDist(mx, my, MARK.pin) * unit)
      const holeCov = cover(circleDist(mx, my, MARK.hole) * unit)
      // Composite (premultiplied, scalar for speed) from the back: background, route + start dot, pin, hole.
      let r0 = 0
      let g0 = 0
      let b0 = 0
      let a = 0
      const over = (rgb, cov) => {
        if (cov <= 0) return
        const k = 1 - cov
        r0 = rgb[0] * cov + r0 * k
        g0 = rgb[1] * cov + g0 * k
        b0 = rgb[2] * cov + b0 * k
        a = cov + a * k
      }
      if (bg) over(bg, bgCov)
      over(route, routeCov > startCov ? routeCov : startCov)
      over(pin, pinCov)
      if (hole) over(hole, holeCov)
      else if (bg) over(bg, holeCov * bgCov)
      else if (holeCov > 0) {
        const k = 1 - holeCov
        r0 *= k
        g0 *= k
        b0 *= k
        a *= k
      }
      if (bg && shape !== 'square' && bgCov < 1) {
        // Keep the mark inside the background shape (rounded corners, round icon).
        r0 *= bgCov
        g0 *= bgCov
        b0 *= bgCov
        a = Math.min(a, bgCov)
      }
      const o = (y * size + x) * channels
      const div = channels === 3 ? 1 : a
      data[o] = a > 0 ? Math.round(Math.min(255, r0 / div)) : 0
      data[o + 1] = a > 0 ? Math.round(Math.min(255, g0 / div)) : 0
      data[o + 2] = a > 0 ? Math.round(Math.min(255, b0 / div)) : 0
      if (channels === 4) data[o + 3] = Math.round(a * 255)
    }
  }
  return { width: size, height: size, channels, data }
}

/** ICO with embedded PNGs (supported by every current browser). */
function encodeIco(images) {
  const head = Buffer.alloc(6 + 16 * images.length)
  head.writeUInt16LE(0, 0)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(images.length, 4)
  let offset = head.length
  const bodies = images.map(({ size, png }, i) => {
    const e = 6 + 16 * i
    head[e] = size >= 256 ? 0 : size
    head[e + 1] = size >= 256 ? 0 : size
    head.writeUInt16LE(1, e + 4)
    head.writeUInt16LE(32, e + 6)
    head.writeUInt32LE(png.length, e + 8)
    head.writeUInt32LE(offset, e + 12)
    offset += png.length
    return png
  })
  return Buffer.concat([head, ...bodies])
}

// ---- outputs ------------------------------------------------------------------------------------------------------

const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 }
// Adaptive icons are 108 dp with the visible mask inside the central 66 dp circle: the mark stays inside 90 % of it.
const ADAPTIVE_FIT = (33 / 108) * 0.9
// Maskable PWA icon: safe zone is the central circle of 40 % radius.
const MASKABLE_FIT = 0.4 * 0.92
// Android 12 splash icon: 288 dp canvas, masked to a 192 dp circle (radius 96/288).
const SPLASH_FIT = (96 / 288) * 0.78
// Splash on the launch background: route in the accent, pin in the pop colour, the pin's centre shows the background.
const splashLight = { route: LIGHT.route, pin: LIGHT.pin, hole: null }
const splashDark = { route: DARK.route, pin: DARK.pin, hole: null }

/** Returns Map<relative path, Buffer> of every generated file. */
export function generate(root = FRONTEND, only = () => true) {
  void root
  const out = new Map()
  // `image` is a function so a file that `only` rejects is never drawn (the test renders a subset).
  const png = (path, image) => {
    if (only(path)) out.set(path, encodePng(image()))
  }

  // Web: favicon (SVG and ICO 16/32/48), PWA icons, iOS home screen icon, push badge.
  if (only(`${PUBLIC}/favicon.svg`)) out.set(`${PUBLIC}/favicon.svg`, Buffer.from(faviconSvg()))
  if (only(`${PUBLIC}/favicon.ico`)) {
    out.set(`${PUBLIC}/favicon.ico`, encodeIco([16, 32, 48].map((size) => ({ size, png: encodePng(draw(size, { bg: ACCENT, shape: 'rounded' })) }))))
  }
  png(`${PUBLIC}/icon-192.png`, () => draw(192, { bg: ACCENT, shape: 'rounded' }))
  png(`${PUBLIC}/icon-512.png`, () => draw(512, { bg: ACCENT, shape: 'rounded' }))
  png(`${PUBLIC}/icon-maskable-512.png`, () => draw(512, { bg: ACCENT, fit: MASKABLE_FIT }))
  // iOS fills transparency with black, so the touch icon is full bleed (iOS rounds it).
  png(`${PUBLIC}/apple-touch-icon.png`, () => draw(180, { bg: ACCENT }))
  // Android draws the badge as a mask: white silhouette on transparent, the pin's centre cut out.
  png(`${PUBLIC}/badge-96.png`, () => draw(96, { fit: 0.46, route: WHITE, pin: WHITE, hole: null }))

  for (const [name, scale] of Object.entries(DENSITIES)) {
    const launcher = Math.round(48 * scale)
    const adaptive = Math.round(108 * scale)
    // Legacy and the pre-26 icon: the mark on the accent square, full bleed and as a circle.
    png(`${ANDROID}/mipmap-${name}/ic_launcher.png`, () => draw(launcher, { bg: ACCENT }))
    png(`${ANDROID}/mipmap-${name}/ic_launcher_round.png`, () => draw(launcher, { bg: ACCENT, shape: 'circle' }))
    // Adaptive foreground (also the monochrome layer): the mark on transparent inside the safe zone; the accent
    // background comes from @color/ic_launcher_background.
    png(`${ANDROID}/mipmap-${name}/ic_launcher_foreground.png`, () => draw(adaptive, { fit: ADAPTIVE_FIT }))
    const splash = Math.round(288 * scale)
    png(`${ANDROID}/drawable-${name}/splash_icon.png`, () => draw(splash, { fit: SPLASH_FIT, ...splashLight }))
    png(`${ANDROID}/drawable-night-${name}/splash_icon.png`, () => draw(splash, { fit: SPLASH_FIT, ...splashDark }))
  }

  // iOS: AppIcon 1024 px without alpha (RGB); launch icon 160 pt at 1x/2x/3x, light and dark, on a named colour.
  png(`${IOS}/AppIcon.appiconset/AppIcon-512@2x.png`, () => draw(1024, { bg: ACCENT }))
  for (const scale of [1, 2, 3]) {
    png(`${IOS}/SplashIcon.imageset/splash-icon-${scale}x.png`, () => draw(160 * scale, { fit: 0.38, ...splashLight }))
    png(`${IOS}/SplashIcon.imageset/splash-icon-dark-${scale}x.png`, () => draw(160 * scale, { fit: 0.38, ...splashDark }))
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
