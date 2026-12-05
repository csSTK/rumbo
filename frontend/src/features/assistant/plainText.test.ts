import { expect, it } from 'vitest'
import { markdownToPlain } from './plainText'

it('drops markdown markers and keeps link text', () => {
  expect(markdownToPlain('## Plan\n\n**Day 1**: see [Porto](https://x.y) and `code`\n- one\n- two')).toBe(
    'Plan\n\nDay 1: see Porto and code\n- one\n- two',
  )
})

it('leaves plain text alone', () => {
  expect(markdownToPlain('Just text, 3 * 4.')).toBe('Just text, 3 * 4.')
})
