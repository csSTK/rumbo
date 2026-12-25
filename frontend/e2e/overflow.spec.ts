/**
 * The sheet clipping helper (fixtures/overflow.ts) on hand-made markup: no /api, no app.
 * A sheet's inner scroll container cuts a wide child with overflow-x hidden while the document and
 * the sheet itself do not overflow, so only the descendant check can see it.
 */
import { expect, test } from '@playwright/test'
import { expectNoSheetClipping, sheetClipping } from './fixtures/overflow'

const STYLE = `
  body { margin: 0; width: 400px }
  .glass-sheet { width: 360px; height: 300px; overflow: hidden }
  .scroller { height: 280px; overflow-y: auto; overflow-x: hidden }
  .wide { width: 2000px; height: 20px }
  .fits { width: 100%; height: 20px }
  .product-body { height: 280px; overflow-y: auto }
`

async function render(page: import('@playwright/test').Page, inner: string) {
  await page.setContent(`<style>${STYLE}</style><div class="glass-sheet"><div class="scroller">${inner}</div></div>`)
}

test('flags content clipped by a scroll container inside the sheet', async ({ page }) => {
  await render(page, '<div class="wide">wide</div>')
  const docOverflows = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
  expect(docOverflows).toBe(false)
  expect(await sheetClipping(page)).not.toEqual([])
  await expect(expectNoSheetClipping(page)).rejects.toThrow()
})

test('passes a sheet whose content fits', async ({ page }) => {
  await render(page, '<div class="fits">fits</div>')
  await expectNoSheetClipping(page)
})

test('ignores vertical scrolling, sideways scrollers and ellipsis truncation', async ({ page }) => {
  await render(
    page,
    `<div style="height:2000px">tall</div>
     <div class="checklist__chips" style="overflow-x:auto;width:100px"><div class="wide">scrolls sideways</div></div>
     <div style="width:80px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">a very long single line title</div>`,
  )
  await expectNoSheetClipping(page)
})

test('flags a wide child in a scroller that only sets overflow-y: auto, like .glass-sheet__body', async ({ page }) => {
  await page.setContent(
    `<style>${STYLE}</style><div class="glass-sheet"><div class="product-body"><div class="wide">wide</div></div></div>`,
  )
  await expect(expectNoSheetClipping(page)).rejects.toThrow()
})

test('flags a long unbroken title that pushes a count out of its button, passes once the title wraps', async ({ page }) => {
  const word = 'Weihnachtsmarktrundreise'.repeat(2)
  const button = (titleStyle: string) =>
    `<button style="display:flex;justify-content:space-between;width:100%;font:inherit"><span style="${titleStyle}">${word}</span><span style="flex:none">12 items</span></button>`
  await render(page, button(''))
  await expect(expectNoSheetClipping(page)).rejects.toThrow()
  await render(page, button('flex:1 1 auto;min-width:0;overflow-wrap:anywhere'))
  await expectNoSheetClipping(page)
})
