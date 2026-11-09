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
  if (days < 0) return { label: 'Expired', tone: 'expired' }
  if (days === 0) return { label: 'Expires today', tone: 'soon' }
  if (days <= SOON_DAYS) return { label: `Expires in ${days} ${days === 1 ? 'day' : 'days'}`, tone: 'soon' }
  const date = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    dateStyle: 'medium',
    timeZone: 'UTC',
  })
  return { label: `Expires ${date}`, tone: 'later' }
}
