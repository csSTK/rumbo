/** The sign-in token of a mailed link: it travels in the fragment (`/login/confirm#token=...`),
 *  which the browser never sends to a server, so it stays out of access logs and proxies. */
export function readConfirmToken(): string | null {
  const token = new URLSearchParams(window.location.hash.slice(1)).get('token')
  return token !== null && token !== '' ? token : null
}

/** Take the token out of the address bar and history entry once the page holds it. */
export function clearConfirmToken(): void {
  if (window.location.hash === '') return
  window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
}
