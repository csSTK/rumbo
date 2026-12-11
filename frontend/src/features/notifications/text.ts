import type { TFunction } from 'i18next'
import type { Formatters } from '../../shared/i18n'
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
  'poll_started',
  'check_in',
  'time_to_leave',
  'lodging_check_out',
  'member_joined',
])

const DOCUMENT_KINDS = new Set(['passport', 'visa', 'insurance', 'id_card', 'other'])
const TRANSPORT_MODES = new Set(['flight', 'train', 'bus', 'ferry'])

/** Title and body of a notification from its kind and params (mirrors the push texts of the server). */
export function notificationText(t: TFunction<'notifications'>, n: AppNotification, formatDate?: Formatters['formatDate']): { title: string; body: string } {
  const notificationKind = KINDS.has(n.kind) ? n.kind : 'unknown'
  const neutral = t('neutral')
  const param = (key: string) => {
    const value = n.payload[key]
    return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
      ? String(value).slice(0, 80)
      : neutral
  }
  const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
  const rawDate = param('date')
  const date = formatDate && ISO_DATE.test(rawDate) ? formatDate(rawDate) : rawDate
  const rawKind = n.payload.kind
  const kind = typeof rawKind === 'string' && DOCUMENT_KINDS.has(rawKind) ? rawKind : 'other'
  const rawMode = n.payload.mode
  const mode = typeof rawMode === 'string' && TRANSPORT_MODES.has(rawMode) ? t(`modes.${rawMode}`) : t('modes.unknown')
  const params = { trip: param('trip'), label: param('label'), minutes: param('minutes'), kind: t(`documentKind.${kind}`), date, mode, time: param('time'), place: param('place'), name: param('name') }
  return { title: t(`kinds.${notificationKind}.title`, params), body: t(`kinds.${notificationKind}.body`, params) }
}

/** The link of a notification, only when it is a same-origin path. */
export function safeNotificationPath(payload: Record<string, unknown>): string | null {
  const url = payload.url
  return typeof url === 'string' && url.startsWith('/') && !url.startsWith('//') && !url.includes('\\') ? url : null
}
