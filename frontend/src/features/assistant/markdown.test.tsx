import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Markdown } from './markdown'

const html = (text: string) => render(<Markdown text={text} />).container

describe('Markdown', () => {
  it('renders bold, italic and inline code', () => {
    const c = html('a **b** and *c* and `d`')
    expect(c.querySelector('strong')?.textContent).toBe('b')
    expect(c.querySelector('em')?.textContent).toBe('c')
    expect(c.querySelector('code')?.textContent).toBe('d')
  })
  it('renders bullet and numbered lists', () => {
    const c = html('- one\n- two\n\n1. first\n2. second')
    expect(c.querySelectorAll('ul > li')).toHaveLength(2)
    expect(c.querySelectorAll('ol > li')).toHaveLength(2)
  })
  it('keeps line breaks and splits paragraphs', () => {
    const c = html('l1\nl2\n\np2')
    expect(c.querySelectorAll('p')).toHaveLength(2)
    expect(c.querySelectorAll('br')).toHaveLength(1)
  })
  it('shows script, img and raw html as inert text', () => {
    const c = html('<script>alert(1)</script> <img src=x onerror=alert(1)> <b>hi</b>')
    expect(c.querySelector('script, img, b')).toBeNull()
    expect(c.textContent).toContain('<script>alert(1)</script>')
    expect(c.textContent).toContain('<img src=x onerror=alert(1)>')
  })
  it('does not make links clickable', () => {
    const c = html('[x](javascript:alert(1)) and https://example.com')
    expect(c.querySelector('a')).toBeNull()
    expect(c.textContent).toContain('[x](javascript:alert(1))')
  })
  it('leaves unclosed markers as text while streaming', () => {
    const c = html('so **bold start and *it and `code')
    expect(c.querySelector('strong, em, code')).toBeNull()
    expect(c.textContent).toBe('so **bold start and *it and `code')
  })
  it('renders text through the text renderer', () => {
    const c = render(<Markdown text="**Day 1** ok" renderText={(t) => t.toUpperCase()} />).container
    expect(c.textContent).toBe('DAY 1 OK')
  })
})
