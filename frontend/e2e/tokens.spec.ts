import type { Page } from '@playwright/test'
import { expect, test } from './fixtures/api'

// Expected values come from docs/DESIGN.md (Glass Coast), as computed rgb().
const LIGHT = { ink: 'rgb(15, 37, 48)', accent: 'rgb(11, 110, 143)', pop: 'rgb(255, 107, 74)', bg: 'rgb(243, 247, 248)' }
const DARK = { ink: 'rgb(232, 241, 244)', accent: 'rgb(79, 179, 212)', pop: 'rgb(255, 132, 102)', bg: 'rgb(12, 22, 27)' }

// Resolve a color token to its computed rgb() using a throwaway element.
async function tokenColors(page: Page) {
  return page.evaluate(() => {
    const probe = document.createElement('div')
    document.body.append(probe)
    const resolve = (token: string) => {
      probe.style.color = `var(${token})`
      return getComputedStyle(probe).color
    }
    const out = { ink: resolve('--color-ink'), accent: resolve('--color-accent'), pop: resolve('--color-pop') }
    probe.remove()
    return out
  })
}

async function startPage(page: Page, api: { signedIn: () => void }) {
  api.signedIn()
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: 'Find your course.' })).toBeVisible()
}

// Adds elements with a real infinite keyframe animation, a 1s transition and
// an animation driven by --duration-slow, then reads their computed motion.
async function injectMotionProbe(page: Page) {
  return page.evaluate(() => {
    const style = document.createElement('style')
    style.textContent = `
      @keyframes probe-fade { from { opacity: 0 } to { opacity: 1 } }
      .probe-a { animation: probe-fade 1s linear infinite; transition: opacity 1s; }
      .probe-b { animation: probe-fade var(--duration-slow) linear infinite; }`
    document.head.append(style)
    const a = document.createElement('div')
    a.className = 'probe-a'
    const b = document.createElement('div')
    b.className = 'probe-b'
    document.body.append(a, b)
    const ca = getComputedStyle(a)
    const cb = getComputedStyle(b)
    return {
      animationDuration: ca.animationDuration,
      animationIterationCount: ca.animationIterationCount,
      transitionDuration: ca.transitionDuration,
      tokenAnimationDuration: cb.animationDuration,
    }
  })
}

const bodyBg = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor)
const titleColor = (page: Page) =>
  page.getByRole('heading', { level: 1 }).evaluate((el) => getComputedStyle(el).color)

test('light scheme: tokens and start page use the light values', async ({ page, api }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await startPage(page, api)
  expect(await tokenColors(page)).toEqual({ ink: LIGHT.ink, accent: LIGHT.accent, pop: LIGHT.pop })
  expect(await bodyBg(page)).toBe(LIGHT.bg)
  expect(await titleColor(page)).toBe(LIGHT.ink)
})

test('dark scheme: tokens and start page use the dark values', async ({ page, api }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await startPage(page, api)
  expect(await tokenColors(page)).toEqual({ ink: DARK.ink, accent: DARK.accent, pop: DARK.pop })
  expect(await bodyBg(page)).toBe(DARK.bg)
  expect(await titleColor(page)).toBe(DARK.ink)
})

test('data-theme=dark overrides a light system scheme', async ({ page, api }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await startPage(page, api)
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
  expect(await tokenColors(page)).toEqual({ ink: DARK.ink, accent: DARK.accent, pop: DARK.pop })
  expect(await bodyBg(page)).toBe(DARK.bg)
  expect(await titleColor(page)).toBe(DARK.ink)
})

test('data-theme=light overrides a dark system scheme', async ({ page, api }) => {
  await page.emulateMedia({ colorScheme: 'dark' })
  await startPage(page, api)
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
  expect(await tokenColors(page)).toEqual({ ink: LIGHT.ink, accent: LIGHT.accent, pop: LIGHT.pop })
  expect(await bodyBg(page)).toBe(LIGHT.bg)
  expect(await titleColor(page)).toBe(LIGHT.ink)
})

// Scripts such as the MapLibre style (features/map/mapStyle.ts) read tokens with getPropertyValue,
// not through a probe element. Color tokens must come back as a plain resolved color, not light-dark().
const rawColorTokens = (page: Page) =>
  page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement)
    return { land: cs.getPropertyValue('--color-map-land').trim(), accent: cs.getPropertyValue('--color-accent').trim() }
  })

test('getPropertyValue on color tokens returns a resolved color in light and dark', async ({ page, api }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await startPage(page, api)
  expect(await rawColorTokens(page)).toEqual({ land: 'rgb(228, 238, 230)', accent: 'rgb(11, 110, 143)' })
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
  expect(await rawColorTokens(page)).toEqual({ land: 'rgb(15, 27, 32)', accent: 'rgb(79, 179, 212)' })
})

test('reduced motion collapses duration tokens, transitions and animations', async ({ page, api }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await startPage(page, api)
  const root = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement)
    return {
      base: cs.getPropertyValue('--duration-base').trim(),
      slow: cs.getPropertyValue('--duration-slow').trim(),
      press: cs.getPropertyValue('--press-scale').trim(),
    }
  })
  expect(root).toEqual({ base: '0.01ms', slow: '0.01ms', press: '1' })
  const probe = await injectMotionProbe(page)
  expect(probe.animationDuration).toBe('1e-05s')
  expect(probe.animationIterationCount).toBe('1')
  expect(probe.transitionDuration).toBe('1e-05s')
  expect(probe.tokenAnimationDuration).toBe('1e-05s')
})

test('without reduced motion the duration tokens keep their real values', async ({ page, api }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await startPage(page, api)
  const base = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--duration-base').trim())
  expect(base).not.toBe('0.01ms')
  expect(base).not.toBe('')
  const probe = await injectMotionProbe(page)
  expect(probe.animationDuration).toBe('1s')
  expect(probe.animationIterationCount).toBe('infinite')
  expect(probe.transitionDuration).toBe('1s')
  expect(probe.tokenAnimationDuration).not.toBe('1e-05s')
})
