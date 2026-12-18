import { QueryClientProvider } from '@tanstack/react-query'
import { useEffect } from 'react'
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
import { ServerSetupPage } from '../features/native/ServerSetupPage'
import { isShellOrigin } from '../shared/native/platform'

/** On the bundled origin of the native app there is no server yet: only the first-run screen runs. */
export function App() {
  return isShellOrigin() ? <ServerSetupPage /> : <WebApp />
}

function WebApp() {
  useEffect(() => installSessionExpiry(queryClient, (opts) => void router.navigate(opts)), [])
  return (
    <QueryClientProvider client={queryClient}>
      <LanguageSync />
      <OfflineBanner />
      {/* In the layout flow above the routes, so it never covers the trip header or list. */}
      <SyncConflictWarning />
      <RouterProvider router={router} />
      <SyncRunner />
      <NativePushResume />
      <UpdatePrompt />
    </QueryClientProvider>
  )
}
