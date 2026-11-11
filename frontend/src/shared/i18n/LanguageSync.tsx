import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import { meQuery } from '../../features/auth/api'
import { isLanguage } from './languages'
import { setLanguage } from '.'

/** Follows the signed-in user's locale (also after a settings change and from the offline copy). */
export function LanguageSync() {
  const { data } = useQuery(meQuery)
  const locale = data?.locale
  useEffect(() => {
    if (isLanguage(locale)) void setLanguage(locale)
  }, [locale])
  return null
}
