import { lazy, Suspense, useEffect, useState } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import {
  createRootRoute,
  createRoute,
  createRouter,
  isRedirect,
  Outlet,
  redirect,
  useNavigate,
  type RouterHistory,
} from '@tanstack/react-router'
import { applyNoReferrer, clearNoReferrer, setNoReferrerPathSource } from '../shared/referrer/noReferrer'
import { takeReturnTo } from '../features/sharing/returnTo'
import { redirectIfSignedIn, requireSession } from '../features/auth/guard'
import { BookingDetailPage } from '../features/bookings/BookingDetailPage'
import { BookingsPage } from '../features/bookings/BookingsPage'
import { BudgetPage } from '../features/budget/BudgetPage'
import { ChecklistPage } from '../features/checklist/ChecklistPage'
import { WishlistPage } from '../features/wishlist/WishlistPage'
import { EssentialsPage } from '../features/essentials/EssentialsPage'
import { StoryPage } from '../features/journal/StoryPage'
import { ImportInboxPage } from '../features/bookings/import/ImportInboxPage'
import { NewBookingPage } from '../features/bookings/NewBookingPage'
import { clearCodePending, clearConfirmToken, readConfirmToken } from '../features/auth/confirmToken'
import { ConfirmSignInPage } from '../features/auth/ConfirmSignInPage'
import { LoginPage } from '../features/auth/LoginPage'
import { SignOutButton } from '../features/auth/SignOutButton'
import { CalendarAccountPage } from '../features/calendarSync/CalendarAccountPage'
import { DocumentsPage } from '../features/documents/DocumentsPage'
import { AiSettingsPage } from '../features/settings/ai/AiSettingsPage'
import { NotificationBell } from '../features/notifications/NotificationBell'
import { TemplatesPage } from '../features/templates/TemplatesPage'
import { SettingsPage } from '../features/settings/SettingsPage'
import { TripListPage } from '../features/trips/TripListPage'
import { MembersPage } from '../features/trips/members/MembersPage'
import { TodayPage } from '../features/trips/TodayPage'
import { TripPage } from '../features/trips/TripPage'
import { TripShell } from '../features/trips/TripShell'
import { SettingsLink } from './RouteLinks'
import { NotFound, RouteError } from '../shared/ui/RouteStatus'
import { queryClient as appQueryClient } from '../shared/api/queryClient'

// Own chunk: the page and its map code load when the route opens, not with the entry.
const VisitedPage = lazy(() => import('../features/visited/VisitedPage').then((m) => ({ default: m.VisitedPage })))

// Own chunks for the public token pages. Their route sets the no-referrer meta in beforeLoad, before these
// imports start, so the chunk requests do not send /shared/<token> or /join/<token> as Referer.
const SharedTripPage = lazy(() => import('../features/sharing/SharedTripPage').then((m) => ({ default: m.SharedTripPage })))
const JoinPage = lazy(() => import('../features/sharing/JoinPage').then((m) => ({ default: m.JoinPage })))

function TripListRoute() {
  const navigate = useNavigate()
  return (
    <>
      <TripListPage />
      <SignOutButton onSignedOut={() => void navigate({ to: '/login' })} />
      <SettingsLink />
      <NotificationBell />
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
    // `new` keeps the 'Where to?' sheet in the address, so Back closes it and a reload or shared link reopens it.
    validateSearch: (search: Record<string, unknown>): { new?: boolean } =>
      search.new === true || search.new === 'true' ? { new: true } : {},
    beforeLoad: async () => {
      await requireSession(queryClient)
      // Back from the sign-in detour that started on a guarded or shared page.
      const back = takeReturnTo()
      if (back) throw redirect({ to: back.path, search: back.search })
    },
    component: TripListRoute,
  })

  // Layout of every trip screen: on desktop the one map, the icon rail and the panel slot (TripShell).
  const tripRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/trips/$tripId',
    beforeLoad: ({ location }) => requireSession(queryClient, location),
    component: function TripLayout() {
      const { tripId } = tripRoute.useParams()
      return <TripShell tripId={tripId} />
    },
  })

  const tripIndexRoute = createRoute({
    getParentRoute: () => tripRoute,
    path: '/',
    validateSearch: (search: Record<string, unknown>): { overview?: boolean; view?: 'map'; setup?: boolean; importPlan?: boolean; day?: string } => ({
      ...(typeof search.day === 'string' && search.day ? { day: search.day } : {}),
      ...(search.overview === true || search.overview === 'true' ? { overview: true } : {}),
      ...(search.setup === true || search.setup === 'true' ? { setup: true } : {}),
      ...(search.importPlan === true || search.importPlan === 'true' ? { importPlan: true } : {}),
      ...(search.view === 'map' ? { view: 'map' as const } : {}),
    }),
    component: function Trip() {
      const { tripId } = tripIndexRoute.useParams()
      const { overview, view, setup, importPlan, day } = tripIndexRoute.useSearch()
      const navigate = useNavigate()
      return (
        <TripPage
          tripId={tripId}
          overview={overview === true}
          view={view}
          setup={setup === true}
          importPlan={importPlan === true}
          openDayId={day}
          // Replace, so the request does not reopen Quick setup on a reload or Back.
          onSetupSeen={() => void navigate({ to: '/trips/$tripId', params: { tripId }, search: { ...(overview ? { overview: true } : {}), ...(day ? { day } : {}) }, replace: true })}
          // Replace, so Back from Today leaves the trip instead of bouncing into Today again.
          onOpenToday={() => void navigate({ to: '/trips/$tripId/today', params: { tripId }, replace: true })}
        />
      )
    },
  })

  const todayRoute = createRoute({
    getParentRoute: () => tripRoute,
    path: 'today',
    component: function Today() {
      const { tripId } = todayRoute.useParams()
      return <TodayPage tripId={tripId} />
    },
  })

  const membersRoute = createRoute({
    getParentRoute: () => tripRoute,
    path: 'members',
    component: function Members() {
      const { tripId } = membersRoute.useParams()
      return <MembersPage tripId={tripId} />
    },
  })

  const bookingsRoute = createRoute({
    getParentRoute: () => tripRoute,
    path: 'bookings',
    component: function Bookings() {
      const { tripId } = bookingsRoute.useParams()
      return <BookingsPage tripId={tripId} />
    },
  })

  const inboxRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/inbox',
    beforeLoad: ({ location }) => requireSession(queryClient, location),
    component: ImportInboxPage,
  })

  const budgetRoute = createRoute({
    getParentRoute: () => tripRoute,
    path: 'budget',
    component: function Budget() {
      const { tripId } = budgetRoute.useParams()
      return <BudgetPage tripId={tripId} />
    },
  })

  const checklistRoute = createRoute({
    getParentRoute: () => tripRoute,
    path: 'checklist',
    component: function Checklist() {
      const { tripId } = checklistRoute.useParams()
      return <ChecklistPage tripId={tripId} />
    },
  })

  const wishlistRoute = createRoute({
    getParentRoute: () => tripRoute,
    path: 'wishlist',
    component: function Wishlist() {
      const { tripId } = wishlistRoute.useParams()
      return <WishlistPage tripId={tripId} />
    },
  })

  const essentialsRoute = createRoute({
    getParentRoute: () => tripRoute,
    path: 'essentials',
    component: function Essentials() {
      const { tripId } = essentialsRoute.useParams()
      return <EssentialsPage tripId={tripId} />
    },
  })

  const storyRoute = createRoute({
    getParentRoute: () => tripRoute,
    path: 'story',
    component: function Story() {
      const { tripId } = storyRoute.useParams()
      return <StoryPage tripId={tripId} />
    },
  })

  const newBookingRoute = createRoute({
    getParentRoute: () => tripRoute,
    path: 'bookings/new',
    component: function NewBooking() {
      const { tripId } = newBookingRoute.useParams()
      return <NewBookingPage tripId={tripId} />
    },
  })

  const bookingRoute = createRoute({
    getParentRoute: () => tripRoute,
    path: 'bookings/$bookingId',
    component: function BookingDetail() {
      const { tripId, bookingId } = bookingRoute.useParams()
      return <BookingDetailPage tripId={tripId} bookingId={bookingId} />
    },
  })

  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings',
    beforeLoad: ({ location }) => requireSession(queryClient, location),
    component: () => <SettingsPage />,
  })

  const aiSettingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings/ai',
    beforeLoad: ({ location }) => requireSession(queryClient, location),
    component: () => <AiSettingsPage />,
  })

  const calendarSyncRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/settings/calendar',
    validateSearch: (s: Record<string, unknown>) => ({ ...(typeof s.result === 'string' ? { result: s.result } : {}) }),
    beforeLoad: ({ location }) => requireSession(queryClient, location),
    component: () => <CalendarAccountPage />,
  })

  const documentsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/documents',
    beforeLoad: ({ location }) => requireSession(queryClient, location),
    component: () => <DocumentsPage />,
  })

  const visitedRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/visited',
    beforeLoad: ({ location }) => requireSession(queryClient, location),
    component: () => (
      <Suspense fallback={<div aria-busy="true" />}>
        <VisitedPage />
      </Suspense>
    ),
  })

  const templatesRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/templates',
    beforeLoad: ({ location }) => requireSession(queryClient, location),
    component: () => <TemplatesPage />,
  })

  // Public: no session guard, and nothing here touches the sync engine or the local store.
  const sharedRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/shared/$token',
    beforeLoad: applyNoReferrer,
    onLeave: clearNoReferrer,
    component: function Shared() {
      const { token } = sharedRoute.useParams()
      const navigate = useNavigate()
      return (
        <Suspense fallback={<div aria-busy="true" />}>
          <SharedTripPage
            token={token}
            onCopied={(tripId) => void navigate({ to: '/trips/$tripId', params: { tripId } })}
            onNeedSignIn={() => void navigate({ to: '/login' })}
          />
        </Suspense>
      )
    },
  })

  // Public like /shared: the preview needs no session; joining is an explicit click on the page.
  const joinRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/join/$token',
    beforeLoad: applyNoReferrer,
    onLeave: clearNoReferrer,
    component: function Join() {
      const { token } = joinRoute.useParams()
      const navigate = useNavigate()
      return (
        <Suspense fallback={<div aria-busy="true" />}>
          <JoinPage
            token={token}
            onJoined={(tripId) => void navigate({ to: '/trips/$tripId', params: { tripId } })}
            onNeedSignIn={() => void navigate({ to: '/login' })}
          />
        </Suspense>
      )
    },
  })

  const loginRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/login',
    validateSearch: (search: Record<string, unknown>): { error?: string } =>
      typeof search.error === 'string' ? { error: search.error } : {},
    beforeLoad: async () => {
      try {
        await redirectIfSignedIn(queryClient)
      } catch (redirected) {
        // Only a redirect away from /login (a session exists) ends the wait for a code;
        // any other failure leaves the pending flag in place.
        if (isRedirect(redirected)) clearCodePending()
        throw redirected
      }
    },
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

  // The page the mailed link opens: public, no guard (a signed-in person may also use a link).
  const confirmRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/login/confirm',
    component: function ConfirmSignIn() {
      const navigate = useNavigate()
      // The token lives in the fragment; hold it in state, then take it out of the address bar.
      const [token] = useState(readConfirmToken)
      useEffect(clearConfirmToken, [])
      return (
        <ConfirmSignInPage
          token={token}
          // A full load, like the former redirect from the API: fresh session, nothing stale in memory.
          onSignedIn={() => window.location.replace('/')}
          onNewLink={() => void navigate({ to: '/login' })}
        />
      )
    },
  })

  const appRouter = createRouter({
    routeTree: rootRoute.addChildren([homeRoute, tripRoute.addChildren([tripIndexRoute, todayRoute, membersRoute, bookingsRoute, budgetRoute, checklistRoute, wishlistRoute, essentialsRoute, storyRoute, newBookingRoute, bookingRoute]), inboxRoute, settingsRoute, aiSettingsRoute, calendarSyncRoute, documentsRoute, templatesRoute, visitedRoute, sharedRoute, joinRoute, loginRoute, confirmRoute]),
    history,
    defaultNotFoundComponent: NotFound,
    defaultErrorComponent: RouteError,
  })
  setNoReferrerPathSource(() => appRouter.latestLocation.pathname)
  return appRouter
}

export const router = createAppRouter(appQueryClient)

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
