import { Fragment, type ReactNode } from 'react'

/** Renders a plain-text part of the reply; the chat uses it to turn day and stop names into buttons. */
export type TextRenderer = (text: string) => ReactNode

const plain: TextRenderer = (text) => text

/** Index of the `)` closing the `(` at `open`, honouring nested parentheses in the URL; -1 when unclosed. */
function matchingParen(src: string, open: number): number {
  let depth = 0
  for (let k = open; k < src.length; k++) {
    if (src[k] === '(') depth++
    else if (src[k] === ')' && --depth === 0) return k
  }
  return -1
}

/** A `[label](url)` starting at `i`: its label and the index after it; null when the link is not closed. */
function linkAt(src: string, i: number): { label: string; next: number } | null {
  const close = src.indexOf(']', i + 1)
  if (!(i + 1 < close) || src[close + 1] !== '(') return null
  const end = matchingParen(src, close + 1)
  if (!(close + 1 < end)) return null
  return { label: src.slice(i + 1, close), next: end + 1 }
}

/**
 * Inline markers: `code`, **bold**, *italic*, and [label](url) which shows only the label (links are not
 * clickable and the URL is never shown). A marker without its closing partner (a reply that is still
 * streaming) stays literal text. Output is React elements only, no HTML is ever parsed.
 */
function inline(src: string, render: TextRenderer, key = ''): ReactNode[] {
  const out: ReactNode[] = []
  let buf = ''
  let n = 0
  const flush = () => {
    if (buf) out.push(<Fragment key={`${key}t${n++}`}>{render(buf)}</Fragment>)
    buf = ''
  }
  let i = 0
  while (i < src.length) {
    const rest = src.slice(i)
    if (rest.startsWith('`')) {
      const end = src.indexOf('`', i + 1)
      if (end > i + 1) {
        flush()
        out.push(<code key={`${key}c${n++}`}>{src.slice(i + 1, end)}</code>)
        i = end + 1
        continue
      }
    } else if (rest.startsWith('[')) {
      // Links are not clickable: only the label is shown, the URL never appears. Unclosed syntax stays literal.
      const link = linkAt(src, i)
      if (link) {
        flush()
        out.push(<Fragment key={`${key}l${n++}`}>{inline(link.label, render, `${key}l${n}-`)}</Fragment>)
        i = link.next
        continue
      }
    } else if (rest.startsWith('**')) {
      const end = src.indexOf('**', i + 2)
      if (end > i + 2) {
        flush()
        out.push(<strong key={`${key}b${n++}`}>{inline(src.slice(i + 2, end), render, `${key}b${n}-`)}</strong>)
        i = end + 2
        continue
      }
    } else if (rest.startsWith('*') && !/^\*\s/.test(rest)) {
      const end = src.indexOf('*', i + 1)
      if (end > i + 1 && src[end - 1] !== ' ' && src[end + 1] !== '*') {
        flush()
        out.push(<em key={`${key}i${n++}`}>{inline(src.slice(i + 1, end), render, `${key}i${n}-`)}</em>)
        i = end + 1
        continue
      }
    }
    buf += src[i]
    i++
  }
  flush()
  return out
}

type Block = { type: 'p'; lines: string[] } | { type: 'ul' | 'ol'; items: string[] }

const BULLET = /^\s{0,3}[-*]\s+(.*)$/
const ORDERED = /^\s{0,3}\d{1,3}[.)]\s+(.*)$/

function blocks(text: string): Block[] {
  const result: Block[] = []
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (!line.trim()) {
      result.push({ type: 'p', lines: [] }) // paragraph break marker
      continue
    }
    const bullet = BULLET.exec(line)
    const ordered = bullet ? null : ORDERED.exec(line)
    const last = result[result.length - 1]
    if (bullet || ordered) {
      const type = bullet ? 'ul' : 'ol'
      const text = (bullet ?? ordered)![1]
      if (last && last.type === type) last.items.push(text)
      else result.push({ type, items: [text] })
    } else if (last && last.type === 'p' && last.lines.length > 0) {
      last.lines.push(line)
    } else {
      result.push({ type: 'p', lines: [line] })
    }
  }
  return result.filter((b) => b.type !== 'p' || b.lines.length > 0)
}

/** A small, safe markdown subset: paragraphs, line breaks, bold, italic, inline code, link labels and lists. Everything else is text. */
export function Markdown({ text, renderText = plain }: { text: string; renderText?: TextRenderer }) {
  return (
    <>
      {blocks(text).map((block, i) => {
        if (block.type === 'p') {
          return (
            <p key={i} className="chat__md-p">
              {block.lines.map((line, j) => (
                <Fragment key={j}>
                  {j > 0 && <br />}
                  {inline(line, renderText, `${j}-`)}
                </Fragment>
              ))}
            </p>
          )
        }
        const List = block.type
        return (
          <List key={i} className="chat__md-list">
            {block.items.map((item, j) => (
              <li key={j}>{inline(item, renderText, `${j}-`)}</li>
            ))}
          </List>
        )
      })}
    </>
  )
}

/** Same marker rules as `inline`, but as a string: link labels only, no markers, no URLs. */
function inlinePlain(src: string): string {
  let out = ''
  let i = 0
  while (i < src.length) {
    const rest = src.slice(i)
    if (rest.startsWith('`')) {
      const end = src.indexOf('`', i + 1)
      if (end > i + 1) {
        out += src.slice(i + 1, end)
        i = end + 1
        continue
      }
    } else if (rest.startsWith('[')) {
      const link = linkAt(src, i)
      if (link) {
        out += inlinePlain(link.label)
        i = link.next
        continue
      }
    } else if (rest.startsWith('**')) {
      const end = src.indexOf('**', i + 2)
      if (end > i + 2) {
        out += inlinePlain(src.slice(i + 2, end))
        i = end + 2
        continue
      }
    } else if (rest.startsWith('*') && !/^\*\s/.test(rest)) {
      const end = src.indexOf('*', i + 1)
      if (end > i + 1 && src[end - 1] !== ' ' && src[end + 1] !== '*') {
        out += inlinePlain(src.slice(i + 1, end))
        i = end + 1
        continue
      }
    }
    out += src[i]
    i++
  }
  return out
}

/** What `Markdown` shows as text, for screen reader announcements: no markers, no URLs, one line per paragraph line or list item. */
export function markdownToSpeech(text: string): string {
  return blocks(text)
    .flatMap((block) => (block.type === 'p' ? block.lines : block.items).map(inlinePlain))
    .join('\n')
}
