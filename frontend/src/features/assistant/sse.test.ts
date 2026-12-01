import { describe, expect, it } from 'vitest'
import { readSse } from './sse'

function stream(chunks: string[]) {
  const enc = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const chunk of chunks) c.enqueue(enc.encode(chunk))
      c.close()
    },
  })
}

async function collect(chunks: string[]) {
  const out = []
  for await (const e of readSse(stream(chunks))) out.push(e)
  return out
}

describe('readSse', () => {
  it('parses events split across chunks', async () => {
    const events = await collect(['event: text\ndata: {"delta":"Hel', 'lo"}\n\nevent: done\ndata: {"message_id":"m1"}\n\n'])
    expect(events).toEqual([
      { event: 'text', data: { delta: 'Hello' } },
      { event: 'done', data: { message_id: 'm1' } },
    ])
  })

  it('ignores comment heartbeat lines between and inside events', async () => {
    const events = await collect([': ping\n\nevent: text\ndata: {"delta":"a"}\n\n: ping\n\n', 'event: done\n: ping\ndata: {"message_id":"m1"}\n\n'])
    expect(events).toEqual([
      { event: 'text', data: { delta: 'a' } },
      { event: 'done', data: { message_id: 'm1' } },
    ])
  })

  it('drops events with malformed JSON', async () => {
    const events = await collect(['event: text\ndata: {nope\n\nevent: text\ndata: {"delta":"ok"}\n\n'])
    expect(events).toEqual([{ event: 'text', data: { delta: 'ok' } }])
  })

  it('keeps unicode that is split inside a chunk boundary', async () => {
    const bytes = new TextEncoder().encode('event: text\ndata: {"delta":"é"}\n\n')
    const cut = bytes.indexOf(0xc3) + 1
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice(0, cut))
        c.enqueue(bytes.slice(cut))
        c.close()
      },
    })
    const out = []
    for await (const e of readSse(body)) out.push(e)
    expect(out).toEqual([{ event: 'text', data: { delta: 'é' } }])
  })

  it('handles CRLF separators', async () => {
    const events = await collect(['event: text\r\ndata: {"delta":"a"}\r\n\r\nevent: done\r\ndata: {"message_id":"m"}\r\n\r\n'])
    expect(events.map((e) => e.event)).toEqual(['text', 'done'])
  })

  it('joins multiple data lines with a newline', async () => {
    const events = await collect(['event: text\ndata: {"delta":\ndata: "a"}\n\n'])
    expect(events).toEqual([{ event: 'text', data: { delta: 'a' } }])
  })

  it('ignores comment lines such as keep-alives', async () => {
    const events = await collect([': keep-alive\n\nevent: text\n: note\ndata: {"delta":"a"}\n\n'])
    expect(events).toEqual([{ event: 'text', data: { delta: 'a' } }])
  })

  it('delivers a final event without a trailing blank line', async () => {
    const events = await collect(['event: done\ndata: {"message_id":"m"}\n'])
    expect(events).toEqual([{ event: 'done', data: { message_id: 'm' } }])
  })
})
