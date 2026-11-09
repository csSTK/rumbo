import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { OfflineBanner } from '../shared/offline/OfflineBanner'
import { UpdatePrompt } from '../shared/pwa/UpdatePrompt'
import { SyncConflictWarning } from '../shared/offline/SyncConflictWarning'
import { SyncRunner } from '../shared/offline/SyncRunner'
import { queryClient } from '../shared/api/queryClient'
import { router } from './router'

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <OfflineBanner />
      <RouterProvider router={router} />
      <SyncRunner />
      <SyncConflictWarning />
      <UpdatePrompt />
    </QueryClientProvider>
  )
}
