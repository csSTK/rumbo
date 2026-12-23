import { QueryClientProvider } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { RouterProvider } from '@tanstack/react-router'
import { OfflineBanner } from '../shared/offline/OfflineBanner'
import { UpdatePrompt } from '../shared/pwa/UpdatePrompt'
import { SyncConflictWarning } from '../shared/offline/SyncConflictWarning'
import { SyncRunner } from '../shared/offline/SyncRunner'
import { LanguageSync } from '../shared/i18n/LanguageSync'
import { queryClient } from '../shared/api/queryClient'
import { installSessionExpiry } from './sessionExpiry'
import { router } from './router'
import { NativePushResume } from '../features/notifications/NativePushResume'
import { PruneDocumentCopies } from '../features/documents/PruneDocumentCopies'
import { ServerSetupPage } from '../features/native/ServerSetupPage'
import { ServerUnreachablePage } from '../features/native/ServerUnreachablePage'
import { isShellOrigin } from '../shared/native/platform'
import { getShellInfo, type ShellInfo } from '../shared/native/shellInfo'

/** On the bundled origin of the native app there is no server yet: only the first-run or unreachable screen runs. */
export function App() {
  return isShellOrigin() ? <ShellScreen /> : <WebApp />
}

/** Unreachable screen when the shell fell back from a stored server that failed to load, else the first-run screen. */
function ShellScreen() {
  const [info, setInfo] = useState<ShellInfo | null>(null)
  useEffect(() => {
    let alive = true
    void getShellInfo().then((result) => alive && setInfo(result))
    return () => {
      alive = false
    }
  }, [])
  if (!info) return null
  return info.unreachable ? <ServerUnreachablePage host={info.host} /> : <ServerSetupPage />
}

function WebApp() {
  useEffect(() => installSessionExpiry(queryClient, (opts) => void router.navigate(opts)), [])
  return (
    <QueryClientProvider client={queryClient}>
      <LanguageSync />
      <OfflineBanner />
      {/* In the layout flow above the routes, so it never covers the trip header or list. */}
      <SyncConflictWarning navigate={(target) => void router.navigate(target)} />
      <RouterProvider router={router} />
      <SyncRunner />
      <NativePushResume />
      <PruneDocumentCopies />
      <UpdatePrompt />
    </QueryClientProvider>
  )
}
