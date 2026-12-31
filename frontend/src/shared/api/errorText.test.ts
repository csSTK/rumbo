import { describe, expect, it } from 'vitest'
import { i18n } from '../i18n'
import { ApiError } from './apiFetch'
import { anyErrorText, apiErrorText, isRoutingUnavailable, runErrorText } from './errorText'

const err = (code: string, message = 'Server English.', status = 400) => new ApiError(status, { code, message })

describe('apiErrorText', () => {
  it('maps a known code to the catalog in the active language', () => {
    void i18n.changeLanguage('de')
    expect(apiErrorText(err('AI_KEY_REQUIRED'))).toBe('Hinterlege deinen API-Schlüssel in den KI-Einstellungen, um diese Funktion zu nutzen.')
    void i18n.changeLanguage('en')
    expect(apiErrorText(err('AI_DAILY_LIMIT'))).toBe('Daily limit for this AI feature reached. Try again tomorrow.')
  })

  it('maps the client-side fallback codes', () => {
    void i18n.changeLanguage('de')
    expect(apiErrorText(err('unknown_error', 'Request failed', 500))).toBe('Die Anfrage ist fehlgeschlagen.')
    expect(apiErrorText(err('degraded', 'Service degraded (database: unavailable)', 503))).toBe(
      'Der Dienst ist gerade eingeschränkt. Versuch es später noch einmal.',
    )
  })

  it('generic codes: server text in English, a short sentence in German', () => {
    void i18n.changeLanguage('en')
    expect(apiErrorText(err('validation_error', 'name: too short', 422))).toBe('name: too short')
    expect(apiErrorText(err('forbidden', 'Nope.', 403))).toBe('Nope.')
    void i18n.changeLanguage('de')
    expect(apiErrorText(err('validation_error', 'name: too short', 422))).toBe('Bitte prüfe deine Eingaben.')
    expect(apiErrorText(err('not_found', 'Trip not found', 404))).toBe('Das gibt es nicht mehr.')
    expect(apiErrorText(err('conflict', 'x', 409))).toContain('geändert')
    expect(apiErrorText(err('unauthorized', 'x', 401))).toContain('angemeldet')
    expect(apiErrorText(err('forbidden', 'x', 403))).toContain('Berechtigung')
    expect(apiErrorText(err('rate_limited', 'x', 429))).toBe('Zu viele Anfragen. Versuch es gleich noch einmal.')
  })

  it('en passes the server or client text through for codes whose wording varies', () => {
    void i18n.changeLanguage('en')
    for (const [code, message] of [
      ['storage_unavailable', 'File storage is unavailable, try again later'],
      ['UNKNOWN_CURRENCY', 'Unsupported currency: XYZ'],
      ['INBOX_NOT_CONFIGURED', 'IMAP_ADDRESS is not set'],
    ]) expect(apiErrorText(err(code, message))).toBe(message)
  })

  it('en has its own sentences for rate_limited and internal_error, not the server message', () => {
    void i18n.changeLanguage('en')
    expect(apiErrorText(err('rate_limited', 'Too many sign-in attempts.', 429))).toBe('Too many requests. Try again in a moment.')
    expect(apiErrorText(err('internal_error', 'Internal server error', 500))).toBe('Something went wrong on the server. Try again.')
  })

  it('en shows a catalog sentence for the client-side fallback codes, not the diagnostic message', () => {
    void i18n.changeLanguage('en')
    expect(apiErrorText(err('unknown_error', 'Request failed', 500))).toBe('The request failed.')
    expect(apiErrorText(err('degraded', 'Service degraded (database: unavailable)', 503))).toBe(
      'The service is limited right now. Try again later.',
    )
  })

  it('falls back to the server message for an unknown code', () => {
    void i18n.changeLanguage('de')
    expect(apiErrorText(err('something_new', 'Server English.'))).toBe('Server English.')
  })

  it('has an en and de errors:run entry for every run failure code the backend can store', () => {
    // Keep in sync with backend/tests/planner/test_issue_params.py RUN_ERROR_CODES.
    const codes = ['draft_failed', 'ai_key_removed', 'ai_key_rejected', 'ai_quota', 'ai_rate_limited', 'ai_refusal', 'ai_truncated', 'ai_invalid_output', 'ai_unavailable', 'timeout', 'unexpected', 'interrupted']
    for (const lng of ['en', 'de']) for (const c of codes) expect(i18n.exists(`errors:run.${c}`, { lng }), `${lng} ${c}`).toBe(true)
    void i18n.changeLanguage('en')
    expect(runErrorText('timeout', 'The draft took too long. Try again.')).toBe('The draft took too long. Try again.')
    void i18n.changeLanguage('de')
    expect(runErrorText('timeout', 'The draft took too long. Try again.')).toBe('Das hat zu lange gedauert. Versuch es noch einmal.')
  })

  it('anyErrorText: a non-ApiError gets the network sentence in the active language', () => {
    void i18n.changeLanguage('en')
    expect(anyErrorText(new TypeError('Failed to fetch'))).toBe('Could not reach the server. Check your connection and try again.')
    void i18n.changeLanguage('de')
    expect(anyErrorText(new TypeError('Failed to fetch'))).toContain('nicht erreichbar')
  })
})

describe('isRoutingUnavailable', () => {
  it('is true for the routing_unavailable code and for 502/503, false otherwise', () => {
    expect(isRoutingUnavailable(err('routing_unavailable', 'x', 502))).toBe(true)
    expect(isRoutingUnavailable(err('error', 'x', 502))).toBe(true)
    expect(isRoutingUnavailable(err('error', 'x', 503))).toBe(true)
    expect(isRoutingUnavailable(err('rate_limited', 'x', 429))).toBe(false)
    expect(isRoutingUnavailable(new Error('network'))).toBe(false)
    expect(isRoutingUnavailable(null)).toBe(false)
  })
})

describe('template error codes', () => {
  it.each([
    ['template_limit_reached', 409],
    ['template_too_large', 413],
    ['template_unsupported', 422],
  ])('%s has its own en and de text, not the server message', (code, status) => {
    for (const lng of ['en', 'de']) {
      void i18n.changeLanguage(lng)
      const text = apiErrorText(err(code, 'Server English.', status))
      expect(text, `${lng} ${code}`).not.toBe('Server English.')
      expect(text).not.toBe(`errors:codes.${code}`)
    }
  })
})
