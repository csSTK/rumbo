/** Name of the readable CSRF cookie the backend sets next to the session cookie. */
const CSRF_COOKIE = 'rumbo_csrf'

/** The CSRF token from the rumbo_csrf cookie (decoded), or null when the cookie is absent. */
export function readCsrfToken(): string | null {
  const prefix = `${CSRF_COOKIE}=`
  for (const part of document.cookie.split('; ')) {
    if (part.startsWith(prefix)) return decodeURIComponent(part.slice(prefix.length))
  }
  return null
}
