/**
 * Returns the normalized URL only when it is an http(s) link; anything else (javascript:, data:,
 * ftp:, malformed or empty input) is null. Server data and LLM output are untrusted, so every
 * link that is rendered from them goes through this check.
 */
export function safeUrl(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null
  } catch {
    return null
  }
}
