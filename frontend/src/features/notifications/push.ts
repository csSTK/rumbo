import { useCallback, useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { isNative, nativePlatform } from '../../shared/native/platform'
import {
  disableNativePush,
  enableNativePush,
  nativePushState,
  type NativePermission,
} from '../../shared/native/pushNotifications'
import { checkSubscription, pushConfigQuery, registerSubscription, removeSubscription, type PushSubscriptionBody } from './api'

/** Decodes a url-safe base64 VAPID public key into the bytes `pushManager.subscribe` expects. */
export function urlBase64ToUint8Array(value: string): Uint8Array {
  const base64 = (value + '='.repeat((4 - (value.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  return Uint8Array.from(raw, (char) => char.charCodeAt(0))
}

export type PushStatus =
  | 'checking'
  | 'unsupported'
  | 'ios-install'
  | 'not-configured'
  | 'denied'
  | 'off'
  | 'on'

function isIos(): boolean {
  const ua = navigator.userAgent
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
}

function isStandalone(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean }
  return nav.standalone === true || (window.matchMedia?.('(display-mode: standalone)').matches ?? false)
}

function isSupported(): boolean {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.ready
  return registration.pushManager.getSubscription()
}

/**
 * Push state of this device. The permission prompt only happens in `enable` (on a tap). In the browser "on" is
 * the browser's own subscription (`pushManager.getSubscription`) that the server still knows for this login
 * (it is bound to the session, so it is gone after a sign-out); in the native
 * app it is the local switch flag plus the OS permission, and the token goes to the native subscription API.
 * `native` tells which of the two is in use (the hints differ).
 */
export function usePushSubscription() {
  const native = isNative()
  const web = useWebPushSubscription(!native)
  const app = useNativePushSubscription(native)
  return native ? { ...app, native } : { ...web, native }
}

function useWebPushSubscription(active: boolean) {
  const blocked = !active ? 'unsupported' : isIos() && !isStandalone() ? 'ios-install' : !isSupported() ? 'unsupported' : null
  const config = useQuery({ ...pushConfigQuery, enabled: blocked === null })
  const [subscribed, setSubscribed] = useState<boolean | null>(null)
  const [denied, setDenied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<'enable' | 'disable' | null>(null)
  // True when this visit's check found the browser subscription ended (login changed or removed server-side).
  // Memory only: nothing about the earlier session is kept.
  const [ended, setEnded] = useState(false)

  const configured = config.data?.configured
  useEffect(() => {
    if (blocked !== null || configured !== true) return
    let live = true
    void (async () => {
      const sub = await currentSubscription()
      if (sub === null || Notification.permission !== 'granted') return false
      // The server binds a subscription to the login session. After signing out and in again it no longer
      // knows this browser: show off and drop the browser's subscription instead of re-subscribing silently
      // (a different user may be signed in now). If the server can't be asked, trust the browser.
      const known = await checkSubscription(sub.endpoint).then((r) => r.subscribed, () => true)
      if (!known) {
        await sub.unsubscribe().catch(() => undefined)
        if (live) setEnded(true)
      }
      return known
    })()
      .then((on) => live && setSubscribed(on))
      .catch(() => live && setSubscribed(false))
    return () => {
      live = false
    }
  }, [blocked, configured])

  let status: PushStatus
  if (blocked) status = blocked
  else if (config.isPending && !config.isError) status = 'checking'
  else if (configured === false) status = 'not-configured'
  else if (denied || (Notification.permission === 'denied' && subscribed !== true)) status = 'denied'
  else if (subscribed === null && !config.isError) status = 'checking'
  else status = subscribed ? 'on' : 'off'

  const enable = useCallback(async () => {
    const key = config.data?.public_key
    if (!key) return
    setBusy(true)
    setFailed(null)
    let sub: PushSubscription | null = null
    try {
      const permission = await Notification.requestPermission()
      if (permission === 'denied') {
        setDenied(true)
        return
      }
      if (permission !== 'granted') return
      const registration = await navigator.serviceWorker.ready
      sub = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(key) as BufferSource,
      })
      await registerSubscription(sub.toJSON() as PushSubscriptionBody)
      setSubscribed(true)
      setEnded(false)
    } catch {
      // Don't keep a browser subscription the server doesn't know about.
      await sub?.unsubscribe().catch(() => undefined)
      setFailed('enable')
    } finally {
      setBusy(false)
    }
  }, [config.data?.public_key])

  const disable = useCallback(async () => {
    setBusy(true)
    setFailed(null)
    try {
      const sub = await currentSubscription()
      if (sub) {
        await sub.unsubscribe()
        setSubscribed(false)
        await removeSubscription(sub.endpoint)
      } else setSubscribed(false)
    } catch {
      setFailed('disable')
    } finally {
      setBusy(false)
    }
  }, [])

  return { status, busy, failed, enable, disable, ended: ended && status === 'off' }
}

type NativeState = { permission: NativePermission; enabled: boolean }

function useNativePushSubscription(active: boolean) {
  const platform = nativePlatform()
  const config = useQuery({ ...pushConfigQuery, enabled: active })
  const [state, setState] = useState<NativeState | null>(null)
  const [denied, setDenied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<'enable' | 'disable' | null>(null)

  useEffect(() => {
    if (!active) return
    let live = true
    void nativePushState()
      .then((next) => live && setState(next))
      .catch(() => live && setState({ permission: 'prompt', enabled: false }))
    return () => {
      live = false
    }
  }, [active])

  const configured = platform ? config.data?.native?.[platform] : false
  const on = state?.enabled === true && state.permission === 'granted'
  let status: PushStatus
  if (!platform) status = 'unsupported'
  else if (config.isPending && !config.isError) status = 'checking'
  else if (config.data && configured !== true) status = 'not-configured'
  else if (state === null) status = 'checking'
  else if (!on && (denied || state.permission === 'denied')) status = 'denied'
  else status = on ? 'on' : 'off'

  const enable = useCallback(async () => {
    if (!platform) return
    setBusy(true)
    setFailed(null)
    try {
      if ((await enableNativePush(platform)) === 'denied') {
        setDenied(true)
        return
      }
      setDenied(false)
      setState({ permission: 'granted', enabled: true })
    } catch {
      setFailed('enable')
    } finally {
      setBusy(false)
    }
  }, [platform])

  const disable = useCallback(async () => {
    setBusy(true)
    setFailed(null)
    try {
      await disableNativePush()
      setState((old) => ({ permission: old?.permission ?? 'granted', enabled: false }))
    } catch {
      setFailed('disable')
    } finally {
      setBusy(false)
    }
  }, [])

  return { status, busy, failed, enable, disable, ended: false }
}
