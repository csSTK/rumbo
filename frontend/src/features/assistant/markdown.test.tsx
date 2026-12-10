import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Markdown, markdownToSpeech } from './markdown'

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
  it('renders a link as its label text only, with no element and no URL', () => {
    const c = html('Book [de.trip.com](https://de.trip.com/?locale=de-de) now')
    expect(c.textContent).toBe('Book de.trip.com now')
    expect(c.querySelector('a')).toBeNull()
    expect(c.textContent).not.toContain('[')
    expect(c.textContent).not.toContain('](')
    expect(c.textContent).not.toContain('https://')
  })
  it('renders a link label with bold inside a list item', () => {
    const c = html('- Book [**Lisbon** hotel](https://h.example) now\n- second')
    const first = c.querySelector('ul > li')
    expect(first?.textContent).toBe('Book Lisbon hotel now')
    expect(first?.querySelector('strong')?.textContent).toBe('Lisbon')
    expect(c.querySelector('a')).toBeNull()
    expect(c.textContent).not.toContain('https://')
  })
  it('shows a javascript link as its label only, with no href', () => {
    const c = html('x [x](javascript:alert(1))')
    expect(c.textContent).toBe('x x')
    expect(c.querySelector('[href]')).toBeNull()
    expect(c.textContent).not.toContain('javascript')
  })
  it('keeps bare URLs as plain text', () => {
    const c = html('see https://example.com today')
    expect(c.querySelector('a')).toBeNull()
    expect(c.textContent).toBe('see https://example.com today')
  })
  it('leaves unclosed markers as text while streaming', () => {
    const c = html('so **bold start and *it and `code')
    expect(c.querySelector('strong, em, code')).toBeNull()
    expect(c.textContent).toBe('so **bold start and *it and `code')
  })
  it('leaves an unclosed link as text while streaming', () => {
    expect(html('see [abc](').textContent).toBe('see [abc](')
    expect(html('see [abc](https://ex').textContent).toBe('see [abc](https://ex')
    expect(html('see [abc] and more').textContent).toBe('see [abc] and more')
  })
  it('renders text through the text renderer', () => {
    const c = render(<Markdown text="**Day 1** ok" renderText={(t) => t.toUpperCase()} />).container
    expect(c.textContent).toBe('DAY 1 OK')
  })
})

describe('markdownToSpeech', () => {
  it('keeps link labels and drops markers, URLs and list markers', () => {
    const out = markdownToSpeech('Try [de.trip.com](https://de.trip.com) for **bold** deals:\n- `one`\n1. *two*')
    expect(out).toBe('Try de.trip.com for bold deals:\none\ntwo')
  })

  it('leaves an unclosed link literal like the renderer', () => {
    expect(markdownToSpeech('see [label](https://x')).toBe('see [label](https://x')
  })
})
