import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { meQuery, rememberMe } from '../../features/auth/api'
import { updateSettings } from '../../features/settings/api'
import { useOnlineStatus } from '../offline/useOnlineStatus'
import { isLanguage } from './languages'
import { resolveSystemLanguage, setLanguage } from '.'

function browserLanguages(): readonly string[] {
  return navigator.languages ?? [navigator.language]
}

/**
 * Follows the signed-in user's language (also after a settings change and from the offline copy). A user on
 * "System" (locale_auto) gets the browser language applied right away; the stored locale is brought in step
 * with a PATCH only when it differs and the device is online (once per value, retried when the connection
 * returns after a failure). Observes the cached me query only and never fetches, so anonymous pages (shared
 * trip) make no /auth/me call.
 */
export function LanguageSync() {
  const client = useQueryClient()
  const online = useOnlineStatus()
  const { data } = useQuery({ ...meQuery, enabled: false })
  const stored = data?.locale
  const auto = data?.locale_auto === true
  const system = auto ? resolveSystemLanguage(browserLanguages()) : null
  const target = system ?? stored
  const patched = useRef<string | null>(null)

  useEffect(() => {
    if (isLanguage(target)) void setLanguage(target)
  }, [target])

  useEffect(() => {
    if (!system || !online || system === stored || patched.current === system) return
    patched.current = system
    updateSettings({ locale_auto: true, locale: system })
      .then((updated) => {
        client.setQueryData(meQuery.queryKey, updated)
        void rememberMe(updated)
      })
      .catch(() => {
        patched.current = null
      })
  }, [system, stored, online, client])

  return null
}
