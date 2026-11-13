import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  useRouterState,
} from '@tanstack/react-router'
import { render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { i18n, type Language } from '../../shared/i18n'

function Location() {
  const path = useRouterState({ select: (s) => s.location.pathname })
  return <output data-testid="location">{path}</output>
}

/** Renders `ui` at "/" inside a query client and a memory router that also knows /trips/$id and /settings. */
export function renderInApp(ui: ReactNode, { language = 'en' }: { language?: Language } = {}) {
  if (i18n.language !== language) void i18n.changeLanguage(language)
  const root = createRootRoute()
  const home = createRoute({
    getParentRoute: () => root,
    path: '/',
    component: () => (
      <>
        {ui}
        <Location />
      </>
    ),
  })
  const rest = createRoute({ getParentRoute: () => root, path: '$', component: Location })
  const router = createRouter({
    routeTree: root.addChildren([home, rest]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}
