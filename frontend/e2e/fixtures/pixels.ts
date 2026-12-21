import type { Locator, Page } from '@playwright/test'

/**
 * How many pixels of `element` have `cssColor` (each channel within `tolerance`), read from a screenshot
 * so it sees what the GPU really painted. No production hook is involved. `cssColor` is any CSS colour
 * or a custom property such as `var(--color-accent)`, resolved on the page.
 */
export async function countPixels(
  page: Page,
  element: Locator,
  cssColor: string,
  { tolerance = 12, hide = '', only = '' }: { tolerance?: number; hide?: string; only?: string } = {},
): Promise<number> {
  // `only` (a selector) hides everything on the page but that subtree, so overlays on top of the map
  // (sheets, buttons) cannot add pixels of their own; `hide` hides parts of it (DOM markers).
  const css = [
    only ? `html *, body { visibility: hidden !important } ${only}, ${only} * { visibility: visible !important }` : '',
    hide ? `${hide} { visibility: hidden !important }` : '',
  ].join('\n')
  const png = await element.screenshot({ style: css || undefined })
  return page.evaluate(
    async ({ base64, color, tol }) => {
      const probe = document.createElement('div')
      probe.style.color = color
      document.body.append(probe)
      const resolved = getComputedStyle(probe).color
      probe.remove()
      const swatch = document.createElement('canvas').getContext('2d')!
      swatch.fillStyle = resolved
      swatch.fillRect(0, 0, 1, 1)
      const [r, g, b] = swatch.getImageData(0, 0, 1, 1).data
      const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
      const canvas = document.createElement('canvas')
      canvas.width = bitmap.width
      canvas.height = bitmap.height
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!
      ctx.drawImage(bitmap, 0, 0)
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let n = 0
      for (let i = 0; i < data.length; i += 4) {
        if (Math.abs(data[i] - r) <= tol && Math.abs(data[i + 1] - g) <= tol && Math.abs(data[i + 2] - b) <= tol) n++
      }
      return n
    },
    { base64: png.toString('base64'), color: cssColor, tol: tolerance },
  )
}
