import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import { meQuery } from '../../features/auth/api'
import { isLanguage } from './languages'
import { setLanguage } from '.'

/** Follows the signed-in user's locale (also after a settings change and from the offline copy).
 * Observes the cached me query only and never fetches, so anonymous pages (shared trip) make no /auth/me call. */
export function LanguageSync() {
  const { data } = useQuery({ ...meQuery, enabled: false })
  const locale = data?.locale
  useEffect(() => {
    if (isLanguage(locale)) void setLanguage(locale)
  }, [locale])
  return null
}
