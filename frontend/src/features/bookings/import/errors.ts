import { ApiError } from '../../../shared/api/apiFetch'

export type ImportErrorKey =
  | 'unsupported_file_type'
  | 'too_large'
  | 'pdf_too_large'
  | 'storage_quota_exceeded'
  | 'ai_key_required'
  | 'rate_limited'
  | 'ai_daily_limit'
  | 'trip_gone'
  | 'default'

/** The `bookings:importFile.error.*` key for a failed file upload (never the raw server text). */
export function importErrorKey(error: unknown): ImportErrorKey {
  if (!(error instanceof ApiError)) return 'default'
  switch (error.code) {
    case 'unsupported_file_type':
    case 'pdf_too_large':
    case 'storage_quota_exceeded':
    case 'ai_daily_limit':
      return error.code
    case 'AI_KEY_REQUIRED':
      return 'ai_key_required'
    case 'AI_DAILY_LIMIT':
      return 'ai_daily_limit'
    case 'rate_limited':
      return 'rate_limited'
  }
  if (error.status === 413) return 'too_large'
  if (error.status === 404) return 'trip_gone'
  if (error.status === 415) return 'unsupported_file_type'
  if (error.status === 429) return 'rate_limited'
  return 'default'
}
