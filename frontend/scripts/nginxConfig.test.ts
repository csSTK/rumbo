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

describe('nginx token-route error log', () => {
  const proxy = readFileSync(resolve(__dirname, '../nginx/api-proxy.conf'), 'utf8')
  const dockerfile = readFileSync(resolve(__dirname, '../Dockerfile'), 'utf8')
  const include = 'include /etc/nginx/rumbo-api-proxy.conf;'

  function locationBlock(header: RegExp): { index: number; body: string } {
    const m = header.exec(conf)
    expect(m).not.toBeNull()
    const start = m!.index
    const body = conf.slice(start, conf.indexOf('\n    }', start))
    return { index: start, body }
  }

  const tokenPattern = /location ~ (\^\/api\/\([^)]*\)\S*) \{/.exec(conf)?.[1] ?? ''
  const token = locationBlock(/location ~ \^\/api\/\([^)]*\)\S* \{/)
  const generic = locationBlock(/location ~ \^\/api\(\/\|\$\) \{/)

  it('matches the token routes before the generic /api location', () => {
    expect(token.index).toBeLessThan(generic.index)
    const re = new RegExp(tokenPattern)
    for (const path of ['/api/shared/abc/copy', '/api/calendar/abc.ics', '/api/auth/verify']) {
      expect(re.test(path)).toBe(true)
    }
    for (const path of ['/api/auth/me', '/api/auth/login', '/api/trips', '/api/sharedx']) {
      expect(re.test(path)).toBe(false)
    }
  })

  it('logs only crit errors on the token routes', () => {
    expect(token.body).toMatch(/error_log\s+\/var\/log\/nginx\/error\.log\s+crit;/)
  })

  it('leaves the generic /api location on the default error log', () => {
    expect(generic.body).not.toContain('error_log')
  })

  it('shares one proxy include between both locations', () => {
    expect(token.body).toContain(include)
    expect(generic.body).toContain(include)
    expect(conf).not.toMatch(/^\s*proxy_pass/m)
    expect(proxy).toMatch(/proxy_pass \$api_upstream;/)
    expect(proxy).toContain('set $api_upstream http://api:8000;')
    expect(dockerfile).toContain('COPY nginx/api-proxy.conf /etc/nginx/rumbo-api-proxy.conf')
  })
})
