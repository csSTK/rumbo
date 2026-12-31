import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { waitFor } from '@testing-library/react'
import type { Language } from '../../shared/i18n/languages'
import { renderWithI18n } from '../../test/renderWithI18n'
import { VisitedPage } from './VisitedPage'

/** The page at /visited with a Home and a trip route to land on (the trip route keeps `?day=`). */
export async function renderVisitedPage(language: Language = 'en') {
  const root = createRootRoute()
  const page = createRoute({ getParentRoute: () => root, path: '/visited', component: VisitedPage })
  const home = createRoute({ getParentRoute: () => root, path: '/', component: () => null })
  const trip = createRoute({
    getParentRoute: () => root,
    path: '/trips/$tripId',
    validateSearch: (s: Record<string, unknown>) => ({ ...(typeof s.day === 'string' ? { day: s.day } : {}) }),
    component: () => null,
  })
  const router = createRouter({
    routeTree: root.addChildren([page, home, trip]),
    history: createMemoryHistory({ initialEntries: ['/visited'] }),
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  await renderWithI18n(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
    { language },
  )
  // A navigation started before the router's first load has settled can be lost under load (CI).
  await waitFor(() => {
    if (router.state.status !== 'idle') throw new Error('router still loading')
  })
  return router
}
