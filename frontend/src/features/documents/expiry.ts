import { currentFormatters, i18n } from '../../shared/i18n'

export type ExpiryTone = 'expired' | 'soon' | 'later'

export interface Expiry {
  label: string
  tone: ExpiryTone
}

const SOON_DAYS = 30

function localDay(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
}

/** Badge for an ISO `expires_on` date (YYYY-MM-DD), relative to the local calendar day of `now`. */
export function expiryBadge(expiresOn: string | null, now: Date = new Date()): Expiry | null {
  if (!expiresOn) return null
  const [y, m, d] = expiresOn.split('-').map(Number)
  const days = Math.round((Date.UTC(y, m - 1, d) - localDay(now)) / 86_400_000)
  if (days < 0) return { label: i18n.t('documents:expiry.expired'), tone: 'expired' }
  if (days === 0) return { label: i18n.t('documents:expiry.today'), tone: 'soon' }
  if (days <= SOON_DAYS) return { label: i18n.t('documents:expiry.inDays', { count: days }), tone: 'soon' }
  return { label: i18n.t('documents:expiry.on', { date: currentFormatters().formatDateRange(expiresOn, null) }), tone: 'later' }
}
