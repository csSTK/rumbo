import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useFormatters } from '../../shared/i18n'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { Sheet } from '../../shared/ui/Sheet'
import { markAllRead, markRead, notificationsKey, notificationsPagesQuery, type NotificationList, type AppNotification } from './api'
import { notificationText, safeNotificationPath } from './text'
import './notifications.css'

export function NotificationsSheet({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('notifications')
  const { formatDate } = useFormatters()
  const client = useQueryClient()
  const router = useRouter()
  const online = useOnlineStatus()
  const list = useInfiniteQuery(notificationsPagesQuery)
  const refresh = () => client.invalidateQueries({ queryKey: notificationsKey })
  const read = useMutation({ mutationFn: markRead, onSettled: refresh })
  const readAll = useMutation({ mutationFn: markAllRead, onSettled: refresh })

  function open(n: AppNotification) {
    // Reading needs a connection; the link works either way.
    if (online && n.read_at === null) read.mutate(n.id)
    const path = safeNotificationPath(n.payload)
    if (path) {
      onClose()
      router.history.push(path)
    }
  }

  // Pages are offset-based, so an entry that arrived meanwhile can show up twice: keep the first.
  const data = useMemo<NotificationList | undefined>(() => {
    const pages = list.data?.pages
    if (!pages || pages.length === 0) return undefined
    const seen = new Set<string>()
    const items = pages.flatMap((p) => p.items).filter((n) => !seen.has(n.id) && !!seen.add(n.id))
    return { items, unread_count: pages[0].unread_count, has_more: pages[pages.length - 1].has_more }
  }, [list.data])
  return (
    <Sheet label={t('title')} onClose={onClose}>
      <div className="notifications">
        <div className="notifications__head">
          <h2 className="notifications__title">{t('title')}</h2>
          {online && data !== undefined && data.unread_count > 0 && (
            <button type="button" className="notifications__action" onClick={() => readAll.mutate()}>
              {t('markAllRead')}
            </button>
          )}
        </div>
        {!online && data !== undefined && (
          <p role="status" className="notifications__text">
            {t('offline')}
          </p>
        )}
        {list.isError && data === undefined && (
          <p role="alert" className="notifications__notice">
            {t('loadError')}
          </p>
        )}
        {list.isPending && <p className="notifications__text">{t('loading')}</p>}
        {data !== undefined && data.items.length === 0 && <p className="notifications__text">{t('empty')}</p>}
        {data !== undefined && data.items.length > 0 && (
          <ul className="notifications__list">
            {data.items.map((n) => {
              const { title, body } = notificationText(t, n, formatDate)
              const unread = n.read_at === null
              return (
                <li key={n.id}>
                  <button
                    type="button"
                    className={unread ? 'notifications__item notifications__item--unread' : 'notifications__item'}
                    onClick={() => open(n)}
                  >
                    <span className="notifications__dot" aria-hidden="true" />
                    <span className="notifications__copy">
                      <span className="notifications__item-title">{title}</span>
                      <span className="notifications__item-body">{body}</span>
                    </span>
                    {unread && <span className="visually-hidden">{t('unread')}</span>}
                  </button>
                </li>
              )
            })}
          </ul>
        )}
        {online && data?.has_more && (
          <>
            {list.isFetchNextPageError && (
              <p role="alert" className="notifications__notice">
                {t('moreError')}
              </p>
            )}
            <button
              type="button"
              className="notifications__action"
              disabled={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            >
              {list.isFetchingNextPage ? t('showMoreLoading') : t('showMore')}
            </button>
          </>
        )}
      </div>
    </Sheet>
  )
}
