import type { QueryClient } from '@tanstack/react-query'
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  useNavigate,
  type RouterHistory,
} from '@tanstack/react-router'
import { redirectIfSignedIn, requireSession } from '../features/auth/guard'
import { LoginPage } from '../features/auth/LoginPage'
import { SignOutButton } from '../features/auth/SignOutButton'
import { HomePage } from '../features/home/HomePage'
import { queryClient as appQueryClient } from '../shared/api/queryClient'

function TripListPlaceholder() {
  const navigate = useNavigate()
  return (
    <>
      <HomePage />
      <SignOutButton onSignedOut={() => void navigate({ to: '/login' })} />
    </>
  )
}

export function createAppRouter(queryClient: QueryClient, history?: RouterHistory) {
  const rootRoute = createRootRoute({
    component: () => (
      <main>
        <Outlet />
      </main>
    ),
  })

  // No trip list yet: the home page stands in for it.
  const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    beforeLoad: () => requireSession(queryClient),
    component: TripListPlaceholder,
  })

  const loginRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/login',
    validateSearch: (search: Record<string, unknown>): { error?: string } =>
      typeof search.error === 'string' ? { error: search.error } : {},
    beforeLoad: () => redirectIfSignedIn(queryClient),
    component: function Login() {
      const { error } = loginRoute.useSearch()
      return <LoginPage invalidLink={error === 'invalid_link'} />
    },
  })

  return createRouter({
    routeTree: rootRoute.addChildren([homeRoute, loginRoute]),
    history,
  })
}

export const router = createAppRouter(appQueryClient)

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
