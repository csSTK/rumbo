import { useQuery } from '@tanstack/react-query'
import { useEffect } from 'react'
import { nativePlatform } from '../../shared/native/platform'
import { resumeNativePush } from '../../shared/native/pushNotifications'
import { meQuery } from '../auth/api'

/**
 * Native app: once a user is signed in, registers the push token again while the device switch is on, so a token
 * the OS rotated reaches the server. Renders nothing; reads the session from the cache without fetching.
 */
export function NativePushResume() {
  const { data } = useQuery({ ...meQuery, enabled: false })
  const userId = data?.id
  useEffect(() => {
    const platform = nativePlatform()
    if (userId && platform) void resumeNativePush(platform)
  }, [userId])
  return null
}
