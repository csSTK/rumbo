import type { QueryClient } from '@tanstack/react-query'
import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  useNavigate,
  type RouterHistory,
} from '@tanstack/react-router'
import { redirectIfSignedIn, requireSession } from '../features/auth/guard'
import { LoginPage } from '../features/auth/LoginPage'
import { SignOutButton } from '../features/auth/SignOutButton'
import { SettingsPage } from '../features/settings/SettingsPage'
import { HomePage } from '../features/home/HomePage'
import { queryClient as appQueryClient } from '../shared/api/queryClient'

function TripListPlaceholder() {
  const navigate = useNavigate()
  return (
    <>
      <HomePage />
      <SignOutButton onSignedOut={() => void navigate({ to: '/login' })} />
      <Link to="/settings" className="settings-link">
        Settings
      </Link>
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

  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings',
    beforeLoad: () => requireSession(queryClient),
    component: () => (
      <>
        <SettingsPage />
        <Link to="/" className="settings__back">
          Back
        </Link>
      </>
    ),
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
    routeTree: rootRoute.addChildren([homeRoute, settingsRoute, loginRoute]),
    history,
  })
}

export const router = createAppRouter(appQueryClient)

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
