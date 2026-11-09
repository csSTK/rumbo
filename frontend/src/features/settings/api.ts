import { queryOptions } from '@tanstack/react-query'
import { apiFetch } from '../../shared/api/apiFetch'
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

export const settingsQuery = queryOptions({
  queryKey: ['me'],
  queryFn: () => apiFetch<UserSettings>('/me'),
})

export function updateSettings(patch: SettingsPatch): Promise<UserSettings> {
  return apiFetch<UserSettings>('/me', { method: 'PATCH', body: JSON.stringify(patch) })
}
