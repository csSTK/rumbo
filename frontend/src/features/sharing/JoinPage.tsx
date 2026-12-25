import { useMutation, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useLayoutEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { anyErrorText } from '../../shared/api/errorText'
import { syncEngine } from '../../shared/offline/instance'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { meQuery } from '../auth/api'
import { formatDateRange } from '../trips/api'
import { joinPreviewQuery, joinTrip } from './joinApi'
import { rememberReturnTo } from './returnTo'
import { applyNoReferrer, clearNoReferrer } from '../../shared/referrer/noReferrer'
import '../trips/create-trip-sheet.css'
import './join.css'

function useNoReferrer() {
  // The token is in the URL: never send this page's address to anyone else. The route already set it
  // before loading this code (app/router.tsx); applying is idempotent.
  useLayoutEffect(() => {
    applyNoReferrer()
    return clearNoReferrer
  }, [])
}

/** Public invite page /join/<token>: preview of the trip, then an explicit Join (never on load). */
export function JoinPage({
  token,
  onJoined,
  onNeedSignIn,
}: {
  token: string
  onJoined: (tripId: string) => void
  onNeedSignIn: () => void
}) {
  useNoReferrer()
  const { t } = useTranslation('sharing')
  const online = useOnlineStatus()
  const preview = useQuery(joinPreviewQuery(token))
  const me = useQuery(meQuery)

  const signInFirst = () => {
    rememberReturnTo(`/join/${token}`)
    onNeedSignIn()
  }

  const join = useMutation({
    mutationFn: () => joinTrip(token),
    onSuccess: async ({ trip_id }) => {
      // The trip reaches the local store through a pull; navigate once it is there.
      await syncEngine.syncNow().catch(() => undefined)
      onJoined(trip_id)
    },
    onError: (error) => {
      if (error instanceof ApiError && error.status === 401) signInFirst()
    },
  })

  const previewGone = preview.error instanceof ApiError && (preview.error.status === 404 || preview.error.code === 'invite_link_invalid')
  // A failed refetch keeps the invite on screen; only a definitive invalid answer replaces it.
  if (preview.isError && (!preview.data || previewGone)) {
    const error = preview.error
    // One page for every invalid case: expired, revoked, never existed. It never says which.
    if (previewGone) {
      return (
        <section className="join">
          <div className="join__card">
            <h1 className="join__title">{t('join.invalid.title')}</h1>
            <p className="join__text">{t('join.invalid.text')}</p>
            <Link to="/" className="sheet__button join__link">
              {t('join.invalid.home')}
            </Link>
          </div>
        </section>
      )
    }
    return (
      <section className="join">
        <div className="join__card">
          <h1 className="join__title">{t('join.title')}</h1>
          <p role="alert" className="sheet__notice">
            {error instanceof ApiError && error.status === 429 ? anyErrorText(error) : t('join.loadFailed')}
          </p>
          <button type="button" className="sheet__button" onClick={() => void preview.refetch()}>
            {t('join.retry')}
          </button>
          <Link to="/" className="sheet__button sheet__button--quiet join__link">
            {t('join.invalid.home')}
          </Link>
        </div>
      </section>
    )
  }
  if (!preview.data) {
    return (
      <section className="join" aria-busy="true">
        <p role="status" className="join__text">
          {t('join.loading')}
        </p>
      </section>
    )
  }

  const { trip_title, owner_name, role, start_date, end_date, already_member } = preview.data
  const signedOut = me.error instanceof ApiError && me.error.status === 401
  const dates = formatDateRange(start_date, end_date)
  const isMember = already_member === true
  const blocked = !online || join.isPending

  return (
    <section className="join">
      <div className="join__card">
        <p className="join__text">{owner_name ? t('join.invitedBy', { name: owner_name }) : t('join.invitedNoName')}</p>
        <h1 className="join__title">{trip_title}</h1>
        {dates && <p className="join__meta">{dates}</p>}
        {isMember ? (
          <p className="join__text">{t('join.alreadyMember')}</p>
        ) : (
          <p className="join__text">{t('join.role', { role: t(`members:roleLower.${role}`) })}</p>
        )}
        {join.isError && !(join.error instanceof ApiError && join.error.status === 401) && (
          <p role="alert" className="sheet__notice">
            {anyErrorText(join.error)}
          </p>
        )}
        {!online && !signedOut && (
          <p id="join-offline" role="status" aria-live="polite" className="join__text">
            {t('join.offline')}
          </p>
        )}
        {signedOut ? (
          <>
            <button type="button" className="sheet__button" onClick={signInFirst}>
              {t('join.signIn')}
            </button>
            <p className="join__text">{t('join.signInHint')}</p>
          </>
        ) : (
          <button
            type="button"
            className="sheet__button"
            disabled={blocked || me.isPending}
            aria-describedby={!online ? 'join-offline' : undefined}
            onClick={() => join.mutate()}
          >
            {join.isPending ? t('join.joining') : isMember ? t('join.open') : t('join.join')}
          </button>
        )}
      </div>
    </section>
  )
}
