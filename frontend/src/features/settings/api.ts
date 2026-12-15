import { apiFetch } from '../../shared/api/apiFetch'
import type { CurrentUser } from '../auth/api'

export type SettingsPatch = Partial<
  Pick<CurrentUser, 'display_name' | 'home_currency' | 'home_country' | 'locale' | 'locale_auto' | 'theme'>
>

/** Saves settings; the response is the updated current user, to be written into `meQuery`'s cache. */
export function updateSettings(patch: SettingsPatch): Promise<CurrentUser> {
  return apiFetch<CurrentUser>('/me', { method: 'PATCH', body: JSON.stringify(patch) })
}
