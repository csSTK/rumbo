import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Plugin } from 'vite'

/** The `add_header NAME "VALUE" always;` lines of an nginx snippet (comments are skipped). */
export function parseAddHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const match = /^\s*add_header\s+(\S+)\s+"([^"]*)"/.exec(line)
    if (match) headers[match[1]!] = match[2]!
  }
  return headers
}

/** The `map $request_uri $referrer_policy { ~*REGEX VALUE; default VALUE; }` block of default.conf. */
export function parseReferrerPolicyMap(conf: string): { rules: { pattern: RegExp; value: string }[]; fallback: string } {
  const block = /map\s+\$request_uri\s+\$referrer_policy\s*\{([^}]*)\}/.exec(conf)?.[1]
  if (block === undefined) throw new Error('nginx/default.conf has no `map $request_uri $referrer_policy` block')
  const rules: { pattern: RegExp; value: string }[] = []
  let fallback = ''
  for (const line of block.split('\n')) {
    const entry = /^\s*(\S+)\s+([^\s;]+)\s*;/.exec(line)
    if (!entry) continue
    if (entry[1] === 'default') fallback = entry[2]!
    else if (entry[1]!.startsWith('~*')) rules.push({ pattern: new RegExp(entry[1]!.slice(2), 'i'), value: entry[2]! })
    else if (entry[1]!.startsWith('~')) rules.push({ pattern: new RegExp(entry[1]!.slice(1)), value: entry[2]! })
  }
  if (!fallback) throw new Error('the $referrer_policy map in nginx/default.conf has no default entry')
  return { rules, fallback }
}

/** What nginx sends as Referrer-Policy for a request URI (path and query), first matching rule wins. */
export function referrerPolicyFor(map: ReturnType<typeof parseReferrerPolicyMap>, requestUri: string): string {
  return map.rules.find((rule) => rule.pattern.test(requestUri))?.value ?? map.fallback
}

function readReferrerPolicyMap(root: string) {
  return parseReferrerPolicyMap(readFileSync(resolve(root, 'nginx/default.conf'), 'utf8'))
}

/**
 * The headers the web image sends (frontend/nginx/security-headers.conf), for `vite preview`. `root` is frontend/.
 * `$referrer_policy` resolves to the default of the map in default.conf; the per-path values come from
 * `previewReferrerPolicy`.
 */
export function securityHeaders(root: string): Record<string, string> {
  const headers = parseAddHeaders(readFileSync(resolve(root, 'nginx/security-headers.conf'), 'utf8'))
  const fallback = readReferrerPolicyMap(root).fallback
  const text = readFileSync(resolve(root, 'nginx/security-headers.conf'), 'utf8')
  if (/^\s*add_header\s+Referrer-Policy\s+\$referrer_policy\b/m.test(text)) headers['Referrer-Policy'] = fallback
  return headers
}

/** Vite preview plugin: the per-path Referrer-Policy of the nginx map (no-referrer on /shared/ and /join/). */
export function previewReferrerPolicy(root: string): Plugin {
  const map = readReferrerPolicyMap(root)
  return {
    name: 'rumbo-preview-referrer-policy',
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        const policy = referrerPolicyFor(map, req.url ?? '/')
        // The static preview headers are applied after this middleware; set ours when the head is written.
        const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => unknown
        res.writeHead = ((...args: unknown[]) => {
          res.setHeader('Referrer-Policy', policy)
          return writeHead(...args)
        }) as typeof res.writeHead
        next()
      })
    },
  }
}
