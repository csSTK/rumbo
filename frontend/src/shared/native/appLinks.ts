import { getServerUrl } from './serverUrl'
import { isNative, isShellOrigin } from './platform'

/** The only path a link may open: the magic-link confirm page (backend auth/service.py builds `/login/confirm#token=...`). */
export const CONFIRM_PATH = '/login/confirm'

export interface AppLinkDeps {
  /** Loads the URL in the WebView. Default: `window.location` (a hash-only change reloads so the page reads the token). */
  navigate?: (url: string) => void
  /** The WebView's current URL. Default: `window.location.href`. */
  currentUrl?: () => string
}

/** sessionStorage key of the SHA-256 of the launch link already handled (the token itself is never stored). */
export const HANDLED_LAUNCH_KEY = 'rumbo.appLink.launchHandled'

async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
}

function defaultNavigate(url: string) {
  const target = new URL(url)
  const here = window.location
  const samePage = here.origin === target.origin && here.pathname === target.pathname && here.search === target.search
  window.location.assign(url)
  if (samePage) window.location.reload() // only the fragment differs: assign() alone would not load the page again
}

/** The URL when it is a Rumbo magic link of this server (https, same origin, confirm path), else null. */
export function acceptableAppLink(raw: string, serverOrigin: string): string | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null
  if (url.origin !== serverOrigin || url.pathname !== CONFIRM_PATH) return null // origin compared exactly: no other host, port or trailing dot
  return `${url.origin}${url.pathname}${url.hash}` // rebuilt: no credentials, the #token fragment as it was
}

/**
 * Opens universal/app links (the magic link in a mail) inside the app: forwards https://<stored server>/login/confirm
 * to the WebView with the fragment unchanged, ignores everything else. Native app only, never on the bundled shell
 * origin (no stored server, so every link is ignored). Also handles the link that cold-started the app.
 * Resolves after the launch link is handled; returns a function that stops listening.
 */
export async function startAppLinks({
  navigate = defaultNavigate,
  currentUrl = () => window.location.href,
}: AppLinkDeps = {}): Promise<() => Promise<void>> {
  if (!isNative() || isShellOrigin()) return async () => undefined
  const { App } = await import('@capacitor/app')
  let last: string | null = null // Android can report the launch link twice (launch URL and appUrlOpen)
  // getLaunchUrl() is not one-shot (Android: the intent URI, iOS: the last opened URL): it returns the same link after
  // every reload. A launch link is therefore handled once per WebView session, remembered as a hash in sessionStorage,
  // and skipped when the WebView is already on it. appUrlOpen events are new links and always navigate.
  const handle = async (raw: string | undefined, launch: boolean) => {
    if (!raw) return
    const server = await getServerUrl().catch(() => null)
    if (!server) return
    const target = acceptableAppLink(raw, server)
    if (!target || target === last) return
    last = target
    if (launch) {
      const key = await digest(target).catch(() => null)
      try {
        if (key && sessionStorage.getItem(HANDLED_LAUNCH_KEY) === key) return
        if (key) sessionStorage.setItem(HANDLED_LAUNCH_KEY, key)
      } catch {
        // blocked storage: the link still opens once (the reload guard below still applies)
      }
      if (currentUrl() === target) return
    }
    navigate(target)
  }
  const listener = await App.addListener('appUrlOpen', (event) => handle(event.url, false)) // the promise is returned so tests can await it
  // Resolves once the launch link is handled (navigated or skipped), so callers and tests can await it.
  await App.getLaunchUrl()
    .then((launch) => handle(launch?.url, true))
    .catch(() => undefined)
  return async () => {
    await listener.remove()
  }
}
