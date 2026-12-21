import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { notificationsQuery } from './api'
import { NotificationsSheet } from './NotificationsSheet'
import './notifications.css'

/**
 * Bell with the unread count; opens the notification sheet. `inline` sits in a header row (trip screens) instead of
 * floating centered at the top of the home screen. Every bell shares the one notifications query.
 */
export function NotificationBell({ inline = false }: { inline?: boolean }) {
  const { t } = useTranslation('notifications')
  const { data } = useQuery(notificationsQuery())
  const [open, setOpen] = useState(false)
  const unread = data?.unread_count ?? 0
  return (
    <>
      <button
        type="button"
        className={inline ? 'notification-bell notification-bell--inline' : 'notification-bell'}
        aria-label={unread > 0 ? t('bellUnread', { count: unread }) : t('bell')}
        onClick={() => setOpen(true)}
      >
        <svg className="notification-bell__icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path
            d="M6 9a6 6 0 0 1 12 0c0 5 2 6.5 2 6.5H4S6 14 6 9Zm4 9.5a2 2 0 0 0 4 0"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        {unread > 0 && (
          <span className="notification-bell__badge" aria-hidden="true">
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </button>
      {open && <NotificationsSheet onClose={() => setOpen(false)} />}
    </>
  )
}
