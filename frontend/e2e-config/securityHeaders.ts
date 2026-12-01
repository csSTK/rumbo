import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/** The `add_header NAME "VALUE" always;` lines of an nginx snippet (comments are skipped). */
export function parseAddHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const match = /^\s*add_header\s+(\S+)\s+"([^"]*)"/.exec(line)
    if (match) headers[match[1]!] = match[2]!
  }
  return headers
}

/** The headers the web image sends (frontend/nginx/security-headers.conf), for `vite preview`. `root` is frontend/. */
export function securityHeaders(root: string): Record<string, string> {
  return parseAddHeaders(readFileSync(resolve(root, 'nginx/security-headers.conf'), 'utf8'))
}
