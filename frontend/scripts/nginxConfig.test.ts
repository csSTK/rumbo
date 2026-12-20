import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const conf = readFileSync(resolve(__dirname, '../nginx/default.conf'), 'utf8')

const mapBlock = /map \$uri \$log_uri \{([\s\S]*?)\n\}/.exec(conf)?.[1] ?? ''
const logFormat = /log_format\s+(\w+)\s+([\s\S]*?);\n/.exec(conf)

// Applies the map like nginx: first matching regex wins, else default.
function redact(uri: string): string {
  for (const line of mapBlock.split('\n')) {
    const m = /^\s*~(\*?)(\S+)\s+(\S+);/.exec(line)
    if (m && new RegExp(m[2]!, m[1] ? 'i' : '').test(uri)) return m[3]!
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

  it('redacts page tokens case-insensitively like the router', () => {
    expect(redact('/Shared/abc123')).toBe('/shared/[redacted]')
    expect(redact('/JOIN/abc123')).toBe('/join/[redacted]')
  })

  it('redacts group invite (join) tokens', () => {
    expect(redact('/join/abc123')).toBe('/join/[redacted]')
    expect(redact('/api/join/abc123')).toBe('/api/join/[redacted]')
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
    for (const path of ['/api/shared/abc/copy', '/api/calendar/abc.ics', '/api/auth/verify', '/api/join/abc', '/api/me/calendar-account/google/callback']) {
      expect(re.test(path)).toBe(true)
    }
    for (const path of ['/api/auth/me', '/api/auth/login', '/api/trips', '/api/sharedx', '/api/me/calendar-account', '/api/me/calendar-account/google/start']) {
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

describe('nginx security headers', () => {
  const headers = readFileSync(resolve(__dirname, '../nginx/security-headers.conf'), 'utf8')
  const mapStyle = readFileSync(resolve(__dirname, '../src/features/map/mapStyle.ts'), 'utf8')

  const header = (name: string) => new RegExp(`add_header\\s+${name}\\s+"([^"]*)"\\s+always;`).exec(headers)?.[1]
  const csp = header('Content-Security-Policy') ?? ''
  const directive = (name: string) => new RegExp(`(?:^|;\\s*)${name}\\s+([^;]*)`).exec(csp)?.[1]?.split(/\s+/) ?? []

  it('sends nosniff, a referrer policy and denies framing', () => {
    expect(header('X-Content-Type-Options')).toBe('nosniff')
    expect(header('X-Frame-Options')).toBe('DENY')
  })

  it('sends one Referrer-Policy per response, no-referrer on the share page', () => {
    expect(headers.match(/add_header\s+Referrer-Policy\b/g)).toHaveLength(1)
    expect(headers).toMatch(/add_header\s+Referrer-Policy\s+\$referrer_policy\s+always;/)
    expect(conf).not.toMatch(/add_header\s+Referrer-Policy/)
    const rules = [...(/map \$request_uri \$referrer_policy \{([\s\S]*?)\n\}/.exec(conf)?.[1] ?? '').matchAll(/^\s*(~\*?\S+|default)\s+(\S+);/gm)]
    const policy = (uri: string) => {
      for (const [, key, value] of rules) {
        if (key === 'default' || new RegExp(key!.replace(/^~\*?/, ''), key!.startsWith('~*') ? 'i' : '').test(uri)) return value
      }
    }
    expect(policy('/shared/abc123')).toBe('no-referrer')
    expect(policy('/shared/abc123?x=1')).toBe('no-referrer')
    expect(policy('/join/abc123')).toBe('no-referrer')
    expect(policy('/join/abc123?x=1')).toBe('no-referrer')
    expect(policy('/Shared/abc123')).toBe('no-referrer')
    expect(policy('/JOIN/abc123')).toBe('no-referrer')
    expect(policy('//shared/abc123')).toBe('no-referrer')
    expect(policy('///JOIN/abc123?x=1')).toBe('no-referrer')
    expect(policy('/trips/1')).toBe('strict-origin-when-cross-origin')
    expect(policy('/api/shared/abc123')).toBe('strict-origin-when-cross-origin')
    expect(policy('/api/join/abc123')).toBe('strict-origin-when-cross-origin')
    expect(policy('/joined')).toBe('strict-origin-when-cross-origin')
  })

  it('includes the headers snippet exactly once per location and sets no Referrer-Policy elsewhere', () => {
    const proxy = readFileSync(resolve(__dirname, '../nginx/api-proxy.conf'), 'utf8')
    const include = 'include /etc/nginx/rumbo-security-headers.conf;'
    const count = (text: string) => text.split(include).length - 1
    const starts = [...conf.matchAll(/^\s{4}location\s[^{]*\{/gm)]
    for (const [i, m] of starts.entries()) {
      const body = conf.slice(m.index, starts[i + 1]?.index ?? conf.length)
      const viaProxy = body.includes('rumbo-api-proxy.conf') ? count(proxy) : 0
      expect(count(body) + viaProxy, m[0]).toBe(1)
    }
    const own = /add_header\s+Referrer-Policy/g
    expect(conf.match(own)).toBeNull()
    expect(proxy.match(own)).toBeNull()
  })

  it('has a Content-Security-Policy that blocks framing, plugins and base-tag injection', () => {
    expect(directive('frame-ancestors')).toEqual(["'none'"])
    expect(directive('object-src')).toEqual(["'none'"])
    expect(directive('base-uri')).toEqual(["'self'"])
    expect(directive('default-src')).toEqual(["'self'"])
    expect(directive('form-action')).toEqual(["'self'"])
  })

  it('allows no inline or eval script', () => {
    expect(directive('script-src')).toEqual(["'self'"])
    expect(csp).not.toContain('unsafe-eval')
  })

  it('lets MapLibre run: blob workers and the tile host in connect-src', () => {
    expect(directive('worker-src')).toEqual(expect.arrayContaining(["'self'", 'blob:']))
    const tileConstants = readFileSync(resolve(__dirname, '../src/features/map/tileConstants.ts'), 'utf8')
    const tileHost = new URL(/TILEJSON_URL = '([^']+)'/.exec(tileConstants)![1]!).origin
    expect(directive('connect-src')).toEqual(expect.arrayContaining(["'self'", tileHost]))
    expect(new URL(/GLYPHS_URL = '([^']+)'/.exec(mapStyle)![1]!).origin).toBe(tileHost)
  })

  it('lets the app show its own photos, tickets and PDFs', () => {
    expect(directive('img-src')).toEqual(expect.arrayContaining(["'self'", 'data:', 'blob:']))
    expect(directive('frame-src')).toEqual(expect.arrayContaining(["'self'", 'blob:']))
    expect(directive('font-src')).toEqual(expect.arrayContaining(["'self'", 'data:']))
    expect(directive('manifest-src')).toEqual(["'self'"])
  })

  it('is one line (an nginx header value must not contain a newline)', () => {
    expect(csp).not.toContain('\n')
    expect(csp.length).toBeGreaterThan(100)
  })

  it('is included in every location, also the ones with their own add_header', () => {
    const proxy = readFileSync(resolve(__dirname, '../nginx/api-proxy.conf'), 'utf8')
    const include = 'include /etc/nginx/rumbo-security-headers.conf;'
    const starts = [...conf.matchAll(/^\s{4}location\s[^{]*\{/gm)]
    expect(starts.length).toBeGreaterThanOrEqual(4)
    for (const [i, m] of starts.entries()) {
      const body = conf.slice(m.index, starts[i + 1]?.index ?? conf.length)
      const viaProxy = body.includes('rumbo-api-proxy.conf') && proxy.includes(include)
      expect(body.includes(include) || viaProxy, m[0]).toBe(true)
    }
  })

  it('leaves HSTS to the TLS proxy (the web container only speaks http)', () => {
    expect(headers).not.toMatch(/Strict-Transport-Security/i)
    const readme = readFileSync(resolve(__dirname, '../../README.md'), 'utf8')
    expect(readme).toMatch(/Strict-Transport-Security/)
  })
})
