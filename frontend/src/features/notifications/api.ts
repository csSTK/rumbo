import { infiniteQueryOptions, queryOptions } from '@tanstack/react-query'
import { ApiError, apiFetch } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'

export interface AppNotification {
  id: string
  kind: string
  trip_id: string | null
  payload: Record<string, unknown>
  read_at: string | null
  created_at: string
}

export interface NotificationList {
  items: AppNotification[]
  unread_count: number
  has_more: boolean
}

export interface PushConfig {
  configured: boolean
  public_key: string | null
  /** Which native push platforms this server has credentials for (absent on older servers). */
  native?: { android: boolean; ios: boolean }
}

export type NativePlatform = 'android' | 'ios'

export interface PushSubscriptionBody {
  endpoint: string
  keys: { p256dh: string; auth: string }
}

export const PAGE_SIZE = 30
const REFRESH_MS = 60_000
const META_KEY = 'notifications'

export const notificationsKey = ['notifications'] as const

/** One page of `limit` notifications starting at `offset` (newest first). `limit` never exceeds the API maximum of 100. */
async function fetchPage(limit: number, offset: number): Promise<NotificationList> {
  try {
    const list = await apiFetch<NotificationList>(`/notifications?limit=${limit}&offset=${offset}`)
    if (offset === 0) {
      try {
        await db.setMeta(META_KEY, list)
      } catch {
        // storage unavailable: the fresh answer still counts
      }
    }
    return list
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 401 || error.status === 403) await db.meta.delete(META_KEY).catch(() => undefined)
      throw error
    }
    // Offline: only the first page has a stored copy.
    if (offset === 0) {
      const stored = await db.getMeta<NotificationList>(META_KEY).catch(() => undefined)
      if (stored) return stored
    }
    throw error
  }
}

/**
 * The newest `limit` notifications. Each successful load is kept in the Dexie `meta` table; a
 * failure without a server answer (offline) is answered by that copy, so the list stays readable
 * read-only. A 401/403 drops the copy.
 */
export const notificationsQuery = (limit: number = PAGE_SIZE) =>
  queryOptions({
    queryKey: [...notificationsKey, limit],
    queryFn: () => fetchPage(limit, 0),
    networkMode: 'always',
    refetchInterval: () => (navigator.onLine ? REFRESH_MS : false),
  })

/** The full list in pages of PAGE_SIZE (offset paging), for the notification sheet's 'Show more'. */
export const notificationsPagesQuery = infiniteQueryOptions({
  queryKey: [...notificationsKey, 'pages'],
  queryFn: ({ pageParam }) => fetchPage(PAGE_SIZE, pageParam),
  initialPageParam: 0,
  getNextPageParam: (last, pages) => (last.has_more ? pages.length * PAGE_SIZE : undefined),
  networkMode: 'always',
  refetchInterval: () => (navigator.onLine ? REFRESH_MS : false),
})

export const markRead = (id: string) => apiFetch<AppNotification>(`/notifications/${id}/read`, { method: 'POST' })

export const markAllRead = () => apiFetch<void>('/notifications/read-all', { method: 'POST' })

export const pushConfigQuery = queryOptions({
  queryKey: ['push', 'public-key'],
  queryFn: () => apiFetch<PushConfig>('/push/public-key'),
  staleTime: Infinity,
})

export const registerSubscription = (body: PushSubscriptionBody) =>
  apiFetch<unknown>('/push/subscriptions', { method: 'POST', body: JSON.stringify(body) })

/** Whether the server still has this browser's subscription for the signed-in session. */
export const checkSubscription = (endpoint: string) =>
  apiFetch<{ subscribed: boolean }>('/push/subscriptions/check', {
    method: 'POST',
    body: JSON.stringify({ endpoint }),
  })

export const removeSubscription = (endpoint: string) =>
  apiFetch<void>('/push/subscriptions', { method: 'DELETE', body: JSON.stringify({ endpoint }) })

export const registerNativeSubscription = (body: { platform: NativePlatform; token: string }) =>
  apiFetch<unknown>('/push/native-subscriptions', { method: 'POST', body: JSON.stringify(body) })

export const removeNativeSubscription = (token: string) =>
  apiFetch<void>('/push/native-subscriptions', { method: 'DELETE', body: JSON.stringify({ token }) })

export const PUSH_GROUPS = ['train_status', 'booking_import', 'settle_up', 'document_expiry', 'poll_closed', 'trip_invite', 'reminders'] as const
export type PushGroup = (typeof PUSH_GROUPS)[number]

export interface PushPreference {
  group: PushGroup
  enabled: boolean
}

export interface PushPreferences {
  items: PushPreference[]
}

export const pushPreferencesKey = ['notifications', 'preferences'] as const

const PREFS_META_KEY = 'push-preferences'

/**
 * Which kind groups may send a push to this user (the in-app list is unaffected). Each successful
 * load is kept in the Dexie `meta` table; a failure without a server answer (offline) is answered by
 * that copy. A 401/403 drops the copy.
 */
export const pushPreferencesQuery = queryOptions({
  queryKey: pushPreferencesKey,
  queryFn: async (): Promise<PushPreferences> => {
    try {
      const prefs = await apiFetch<PushPreferences>('/notifications/preferences')
      await db.setMeta(PREFS_META_KEY, prefs).catch(() => undefined)
      return prefs
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401 || error.status === 403) await db.meta.delete(PREFS_META_KEY).catch(() => undefined)
        throw error
      }
      const stored = await db.getMeta<PushPreferences>(PREFS_META_KEY).catch(() => undefined)
      if (stored) return stored
      throw error
    }
  },
  networkMode: 'always',
})

/**
 * Changes only the listed groups; the answer is the full list. A successful save also replaces the
 * Dexie copy, so the offline fallback shows the saved choices.
 */
export const savePushPreferences = async (items: PushPreference[]): Promise<PushPreferences> => {
  const prefs = await apiFetch<PushPreferences>('/notifications/preferences', {
    method: 'PUT',
    body: JSON.stringify({ items }),
  })
  await db.setMeta(PREFS_META_KEY, prefs).catch(() => undefined)
  return prefs
}
