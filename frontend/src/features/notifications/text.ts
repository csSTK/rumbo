import type { TFunction } from 'i18next'
import type { AppNotification } from './api'

const KINDS = new Set([
  'transport_delay',
  'transport_cancelled',
  'platform_change',
  'connection_at_risk',
  'booking_imported',
  'settle_up',
  'document_expiring',
  'poll_closed',
  'trip_invite',
])

/** Title and body of a notification from its kind and params (mirrors the push texts of the server). */
export function notificationText(t: TFunction<'notifications'>, n: AppNotification): { title: string; body: string } {
  const kind = KINDS.has(n.kind) ? n.kind : 'unknown'
  const neutral = t('neutral')
  const param = (key: string) => {
    const value = n.payload[key]
    return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
      ? String(value).slice(0, 80)
      : neutral
  }
  const params = { trip: param('trip'), label: param('label'), minutes: param('minutes'), kind: param('kind'), date: param('date') }
  return { title: t(`kinds.${kind}.title`, params), body: t(`kinds.${kind}.body`, params) }
}

/** The link of a notification, only when it is a same-origin path. */
export function safeNotificationPath(payload: Record<string, unknown>): string | null {
  const url = payload.url
  return typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') && !url.includes('\\') ? url : null
}
