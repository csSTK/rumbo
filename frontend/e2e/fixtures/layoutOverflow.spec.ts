import { expect, test } from '@playwright/test'
import { layoutProblems } from './layoutOverflow'

// The check must be able to fail: each fixture breaks one rule on purpose.
const LONG = 'Ajouter une dépense partagée entre tous les voyageurs du groupe'

test.describe('layout overflow helper', () => {
  test('reports nothing for a button whose label fits', async ({ page }) => {
    await page.setContent('<button style="width:200px">Enregistrer</button>')
    expect(await layoutProblems(page)).toEqual([])
  })

  test('fails on a button whose long label overflows its fixed width', async ({ page }) => {
    await page.setContent(`<button style="width:80px;white-space:nowrap;overflow:visible">${LONG}</button>`)
    const problems = await layoutProblems(page)
    expect(problems.some((p) => p.includes('wider than its box'))).toBe(true)
  })

  test('fails on a label that is clipped vertically', async ({ page }) => {
    await page.setContent(`<button style="width:80px;height:20px;overflow:hidden"><span style="display:block">${LONG}</span></button>`)
    const problems = await layoutProblems(page)
    expect(problems.some((p) => p.includes('taller than its box'))).toBe(true)
  })

  test('fails on two intersecting controls in one row', async ({ page }) => {
    await page.setContent('<div role="toolbar" style="position:relative;height:40px"><button style="position:absolute;left:0;width:100px">Un</button><button style="position:absolute;left:50px;width:100px">Deux</button></div>')
    const problems = await layoutProblems(page)
    expect(problems.some((p) => p.includes('controls overlap'))).toBe(true)
  })

  test('fails when the page scrolls sideways', async ({ page }) => {
    await page.setContent('<div style="width:5000px">wide</div>')
    const problems = await layoutProblems(page)
    expect(problems.some((p) => p.includes('page scrolls sideways'))).toBe(true)
  })


  test('allows a chip strip that scrolls on purpose but checks its chips', async ({ page }) => {
    await page.setContent('<div class="chips" style="width:100px;overflow-x:auto;display:flex;gap:4px"><button class="chip" style="flex:none">Campings</button><button class="chip" style="flex:none">Carburant</button></div>')
    expect(await layoutProblems(page)).toEqual([])
    await page.setContent(`<div class="chips" style="width:100px;overflow-x:auto;display:flex"><button class="chip" style="flex:none;width:60px;white-space:nowrap">${LONG}</button></div>`)
    expect((await layoutProblems(page)).some((p) => p.includes('wider than its box'))).toBe(true)
  })
  test('skips visually hidden screen-reader text but not the visible label beside it', async ({ page }) => {
    const hidden = `<span class="visually-hidden" style="position:absolute;width:4px;height:4px;overflow:hidden;clip-path:inset(50%);white-space:nowrap">${LONG}</span>`
    await page.setContent(`<a href="#">Maps ${hidden}</a>`)
    expect(await layoutProblems(page)).toEqual([])
    await page.setContent(`<button style="width:80px;height:20px;overflow:hidden"><span style="display:block">${LONG}</span>${hidden}</button>`)
    expect(await layoutProblems(page)).not.toEqual([])
  })

  test('skips elements matched by ignore', async ({ page }) => {
    await page.setContent(`<div class="skip"><button style="width:80px;white-space:nowrap">${LONG}</button></div>`)
    expect(await layoutProblems(page, { ignore: '.skip' })).toEqual([])
  })
})
