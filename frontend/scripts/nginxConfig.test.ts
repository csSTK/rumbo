import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const conf = readFileSync(resolve(__dirname, '../nginx/default.conf'), 'utf8')

const mapBlock = /map \$uri \$log_uri \{([\s\S]*?)\n\}/.exec(conf)?.[1] ?? ''
const logFormat = /log_format\s+(\w+)\s+([\s\S]*?);\n/.exec(conf)

// Applies the map like nginx: first matching regex wins, else default.
function redact(uri: string): string {
  for (const line of mapBlock.split('\n')) {
    const m = /^\s*~(\S+)\s+(\S+);/.exec(line)
    if (m && new RegExp(m[1]).test(uri)) return m[2]
  }
  return uri
}

describe('nginx access log redaction', () => {
  it('redacts share and calendar tokens', () => {
    expect(redact('/shared/abc123')).toBe('/shared/[redacted]')
    expect(redact('/api/shared/abc123')).toBe('/api/shared/[redacted]')
    expect(redact('/api/shared/abc123/copy')).toBe('/api/shared/[redacted]/copy')
    expect(redact('/api/calendar/abc123.ics')).toBe('/api/calendar/[redacted].ics')
  })

  it('keeps other paths as they are', () => {
    expect(redact('/trips/1')).toBe('/trips/1')
    expect(redact('/api/trips')).toBe('/api/trips')
  })

  it('uses the redacted value in the log format, without raw request or referer', () => {
    expect(logFormat).not.toBeNull()
    const [, name, format] = logFormat!
    expect(format).toContain('$log_uri')
    expect(format).not.toMatch(/\$request\b|\$request_uri|\$args|\$query_string|\$http_referer/)
    expect(conf).toMatch(new RegExp(`access_log\\s+\\S+\\s+${name};`))
  })
})
