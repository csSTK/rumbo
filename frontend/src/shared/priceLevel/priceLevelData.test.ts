import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

// The frontend and backend read the same price data file; a refresh must write both copies (byte-identical).
describe('price level data', () => {
  it('is byte-identical to the backend copy the planner reads', () => {
    const frontend = readFileSync(resolve(process.cwd(), 'src/shared/priceLevel/priceLevels.json'))
    const backend = readFileSync(resolve(process.cwd(), '../backend/src/rumbo/planner/price_levels.json'))
    expect(frontend.equals(backend)).toBe(true)
  })
})
