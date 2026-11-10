import { queryOptions } from '@tanstack/react-query'
import { ApiError, apiFetch } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'
import { USER_KEY } from '../../shared/offline/SyncRunner'
import type { Theme } from './theme'

export interface UserSettings {
  id: string
  email: string
  display_name: string | null
  home_currency: string
  locale: 'de' | 'en'
  theme: Theme
}

export type SettingsPatch = Partial<Pick<UserSettings, 'display_name' | 'home_currency' | 'locale' | 'theme'>>

const META_KEY = 'settings'

interface StoredSettings {
  userId: string
  settings: UserSettings
}

/**
 * The user's settings. Every successful fetch is kept in the Dexie `meta` table together with the
 * user id. Only a network failure (offline) falls back to that copy, and only for the signed-in
 * user; any server answer (401, 5xx, ...) is an error and a 401/403 drops the copy.
 */
export const settingsQuery = queryOptions({
  queryKey: ['me'],
  queryFn: async ({ client }): Promise<UserSettings> => {
    try {
      const settings = await apiFetch<UserSettings>('/me')
      await db.setMeta(META_KEY, { userId: settings.id, settings } satisfies StoredSettings)
      return settings
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401 || error.status === 403) await db.meta.delete(META_KEY)
        throw error
      }
      // After an offline reload the session query is empty; the user id SyncRunner persisted stands in.
      const userId = client.getQueryData<{ id: string }>(['auth', 'me'])?.id ?? (await db.getMeta<string>(USER_KEY))
      const stored = await db.getMeta<StoredSettings>(META_KEY)
      if (stored && userId && stored.userId === userId) return stored.settings
      throw error
    }
  },
  networkMode: 'always',
})

/** Keep the offline copy in step with a saved change. */
export function rememberSettings(settings: UserSettings): Promise<void> {
  return db.setMeta(META_KEY, { userId: settings.id, settings } satisfies StoredSettings)
}

export function updateSettings(patch: SettingsPatch): Promise<UserSettings> {
  return apiFetch<UserSettings>('/me', { method: 'PATCH', body: JSON.stringify(patch) })
}
