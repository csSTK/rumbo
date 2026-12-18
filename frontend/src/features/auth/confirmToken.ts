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

const SHOWN_CODE_KEY = 'rumboLoginCode'

/** What the phone shows when the link opened on another device than the one that asked. */
export interface ShownCode {
  code: string
  device_hint: string | null
  requested_at: string
}

/**
 * Keep the shown code in this history entry only (never the URL, localStorage or sessionStorage), so
 * a reload of the phone's code screen can show it again. It lives as long as the history entry: a
 * closed tab can come back with it (reopen closed tab, session restore), so it is not a guarantee
 * of deletion.
 */
export function rememberShownCode(answer: ShownCode): void {
  const { code, device_hint, requested_at } = answer
  window.history.replaceState(
    { ...(window.history.state ?? {}), [SHOWN_CODE_KEY]: { code, device_hint, requested_at } },
    '',
  )
}

/** Drop the shown code from this history entry (after a successful sign-in), keeping other state keys. */
export function forgetShownCode(): void {
  const state: unknown = window.history.state
  if (typeof state !== 'object' || state === null || !(SHOWN_CODE_KEY in state)) return
  const { [SHOWN_CODE_KEY]: _dropped, ...rest } = state as Record<string, unknown>
  window.history.replaceState(rest, '')
}

export function readShownCode(): ShownCode | null {
  const value: unknown = window.history.state?.[SHOWN_CODE_KEY]
  if (typeof value !== 'object' || value === null) return null
  const { code, device_hint, requested_at } = value as Record<string, unknown>
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) || typeof requested_at !== 'string') return null
  return { code, device_hint: typeof device_hint === 'string' ? device_hint : null, requested_at }
}

const PENDING_KEY = 'rumbo.login.codePending'
/** The nonce cookie of the requesting browser lives 15 minutes; a flag older than that is stale. */
const PENDING_MAX_MS = 15 * 60 * 1000

/**
 * The PC remembers only that a code is awaited (a timestamp, no email, token or code), so a reload of
 * /login shows the code field again. Per tab, gone when the tab closes.
 */
export function markCodePending(): void {
  try {
    window.sessionStorage.setItem(PENDING_KEY, String(Date.now()))
  } catch {
    // storage blocked: the reload then starts at the email form
  }
}

export function clearCodePending(): void {
  try {
    window.sessionStorage.removeItem(PENDING_KEY)
  } catch {
    // nothing stored
  }
}

export function isCodePending(): boolean {
  try {
    const since = Number(window.sessionStorage.getItem(PENDING_KEY))
    return Number.isFinite(since) && since > 0 && Date.now() - since < PENDING_MAX_MS
  } catch {
    return false
  }
}
