/**
 * Names of the readable CSRF cookie the backend sets next to the session cookie: the `__Host-`
 * prefixed one with secure cookies (a sibling subdomain cannot plant it), the plain one in dev.
 * The prefixed name wins when both are present.
 */
const CSRF_COOKIES = ['__Host-rumbo_csrf', 'rumbo_csrf']

/** The CSRF token from the CSRF cookie (decoded), or null when the cookie is absent. */
export function readCsrfToken(): string | null {
  const parts = document.cookie.split('; ')
  for (const name of CSRF_COOKIES) {
    const prefix = `${name}=`
    const part = parts.find((p) => p.startsWith(prefix))
    if (part !== undefined) return decodeURIComponent(part.slice(prefix.length))
  }
  return null
}
