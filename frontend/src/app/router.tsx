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
import { DocumentsPage } from '../features/documents/DocumentsPage'
import { AiSettingsPage } from '../features/settings/ai/AiSettingsPage'
import { SettingsPage } from '../features/settings/SettingsPage'
import { TripListPage } from '../features/trips/TripListPage'
import { MembersPage } from '../features/trips/members/MembersPage'
import { TripPage } from '../features/trips/TripPage'
import { queryClient as appQueryClient } from '../shared/api/queryClient'

function TripListRoute() {
  const navigate = useNavigate()
  return (
    <>
      <TripListPage />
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

  const homeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/',
    beforeLoad: () => requireSession(queryClient),
    component: TripListRoute,
  })

  const tripRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/trips/$tripId',
    beforeLoad: () => requireSession(queryClient),
    component: function Trip() {
      const { tripId } = tripRoute.useParams()
      return <TripPage tripId={tripId} />
    },
  })

  const membersRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/trips/$tripId/members',
    beforeLoad: () => requireSession(queryClient),
    component: function Members() {
      const { tripId } = membersRoute.useParams()
      return <MembersPage tripId={tripId} />
    },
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

  const aiSettingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings/ai',
    beforeLoad: () => requireSession(queryClient),
    component: () => (
      <>
        <AiSettingsPage />
        <Link to="/settings" className="settings__back">
          Back
        </Link>
      </>
    ),
  })

  const documentsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/documents',
    beforeLoad: () => requireSession(queryClient),
    component: () => (
      <>
        <DocumentsPage />
        <Link to="/settings" className="settings__back">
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
      const navigate = useNavigate()
      return (
        <LoginPage
          invalidLink={error === 'invalid_link'}
          onSignedIn={() => void navigate({ to: '/' })}
        />
      )
    },
  })

  return createRouter({
    routeTree: rootRoute.addChildren([homeRoute, tripRoute, membersRoute, settingsRoute, aiSettingsRoute, documentsRoute, loginRoute]),
    history,
  })
}

export const router = createAppRouter(appQueryClient)

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
