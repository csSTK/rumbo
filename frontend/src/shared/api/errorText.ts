import { i18n } from '../i18n'
import { ApiError } from './apiFetch'

/**
 * The user-facing text of an API error: the catalog entry `errors:codes.<code>` in the active
 * language, else the server's `message`. The calling component must use `useTranslation` so it
 * re-renders on language change. A catalog value may use `{{message}}` to pass the server text through (generic codes: English stays as is, German gets a short sentence). Codes whose message carries per-case detail (validation_error,
 * conflicts) are deliberately not in the catalog.
 */
export function apiErrorText(error: ApiError): string {
  return codeText(error.code, error.message)
}

/** Same for a bare code + message (e.g. an error event of the assistant stream). */
export function codeText(code: string, message: string): string {
  const key = `errors:codes.${code}`
  return i18n.exists(key) ? i18n.t(key, { message }) : message
}

/** The text for a failed planner run's `error_code`, else the server's `error` text. */
export function runErrorText(code: string | null, message: string | null): string | null {
  const key = `errors:run.${code}`
  return code !== null && i18n.exists(key) ? i18n.t(key, { message }) : message
}

/** Text for any error shown to a user: ApiError via its code, anything else (network failure, bug) a generic catalog sentence. */
export function anyErrorText(error: unknown): string {
  return error instanceof ApiError ? apiErrorText(error) : i18n.t('errors:codes.network')
}

/** True when a request failed because an upstream provider (routing) failed: code `routing_unavailable` or a 502/503. */
export function isRoutingUnavailable(error: unknown): boolean {
  return error instanceof ApiError && (error.code === 'routing_unavailable' || error.status === 502 || error.status === 503)
}
