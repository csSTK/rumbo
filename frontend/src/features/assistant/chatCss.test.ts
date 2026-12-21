import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync('src/features/assistant/chat.css', 'utf8')

it('turns the working indicator animation off for reduced motion', () => {
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))
  expect(reduced).toContain('.chat__dot')
  expect(reduced).toMatch(/animation:\s*none/)
})

it('uses no hardcoded durations or colors in the working indicator', () => {
  const block = css.slice(css.indexOf('.chat__working'))
  expect(block).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|\b\d+m?s\b/i)
})

it('keeps the composer a normal row below a scrolling message area instead of an overlay', () => {
  const composer = css.slice(css.indexOf('.chat__composer {'), css.indexOf('}', css.indexOf('.chat__composer {')))
  expect(composer).not.toMatch(/position:\s*sticky/)
  const scroll = css.slice(css.indexOf('.chat__scroll {'), css.indexOf('}', css.indexOf('.chat__scroll {')))
  expect(scroll).toMatch(/overflow-y:\s*auto/)
})

it('shows no list marker on the proposal op rows', () => {
  const ops = css.slice(css.indexOf('.proposal__ops {'), css.indexOf('}', css.indexOf('.proposal__ops {')))
  expect(ops).toMatch(/list-style:\s*none/)
})
