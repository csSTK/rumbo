export interface SseEvent {
  event: string
  data: unknown
}

/** Parses one SSE block (lines up to a blank line); null when it carries no data. */
function parseBlock(block: string): SseEvent | null {
  let event = 'message'
  const data: string[] = []
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
  }
  if (data.length === 0) return null
  try {
    return { event, data: JSON.parse(data.join('\n')) }
  } catch {
    return null // a malformed event is dropped, never trusted
  }
}

/** Yields the events of a text/event-stream body as they arrive (chunks may split anywhere). */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      const blocks = buffer.split(/\r?\n\r?\n/)
      buffer = done ? '' : (blocks.pop() ?? '')
      for (const block of done ? blocks.filter(Boolean) : blocks) {
        const parsed = parseBlock(block)
        if (parsed) yield parsed
      }
      if (done) return
    }
  } finally {
    reader.cancel().catch(() => {})
  }
}
