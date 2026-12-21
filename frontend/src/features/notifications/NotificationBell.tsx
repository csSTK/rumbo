import { useQuery } from '@tanstack/react-query'
import { Bell } from 'lucide-react'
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
        <Bell className="notification-bell__icon" strokeWidth={1.75} />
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
