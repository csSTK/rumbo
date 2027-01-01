import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { BackLink } from '../../app/RouteLinks'
import { anyErrorText } from '../../shared/api/errorText'
import { isNative } from '../../shared/native/platform'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { useDialogFocus } from '../../shared/ui/useDialogFocus'
import { calendarAccountQuery, connectCaldav, disconnectCalendar, startGoogle, type CalendarAccount } from './api'
import '../settings/settings.css'
import '../auth/sign-out.css'
import './calendarSync.css'

const RESULTS = ['connected', 'denied', 'scope_missing', 'already_connected', 'failed'] as const
const POLL_MS = 4000
type Result = (typeof RESULTS)[number]

function asResult(value: unknown): Result | null {
  if (typeof value !== 'string' || value === '') return null
  // Any code this page does not know shows the generic failure.
  return RESULTS.find((r) => r === value) ?? 'failed'
}

/** Settings → Calendar sync: connect Google or CalDAV, see the hint and status, disconnect. Online only. */
export function CalendarAccountPage() {
  const { t } = useTranslation('calendarSync')
  const online = useOnlineStatus()
  const navigate = useNavigate()
  const search = useSearch({ strict: false }) as { result?: unknown }
  // The OAuth return lands here with ?result=; show it once and clear it from the URL.
  const [result] = useState(() => asResult(search.result))
  useEffect(() => {
    if (search.result !== undefined) void navigate({ to: '/settings/calendar', search: {}, replace: true })
  }, [search.result, navigate])

  const { data, isPending, isError, refetch } = useQuery({
    ...calendarAccountQuery,
    // A disconnect finishes in the worker: look again until the account is gone.
    refetchInterval: (q) => (online && q.state.data?.status === 'disconnecting' ? POLL_MS : false),
  })

  return (
    <section className="settings" aria-busy={isPending && online}>
      <BackLink to="/settings" />
      <h1 className="settings__title">{t('title')}</h1>
      <p className="settings__text">{t('intro')}</p>
      {!online && (
        <p role="status" className="settings__text">
          {t('offline')}
        </p>
      )}
      {result && (
        <p role={result === 'connected' ? 'status' : 'alert'} className="calendar-sync__banner">
          {t(`result.${result}`)}
        </p>
      )}
      {data ? (
        <AccountView account={data} online={online} />
      ) : isError ? (
        <div className="settings__card">
          <p role="alert" className="settings__notice">
            {t('loadError')}
          </p>
          <button type="button" className="settings__button" onClick={() => void refetch()}>
            {t('retry')}
          </button>
        </div>
      ) : (
        online && isPending && <p className="settings__text">{t('loading')}</p>
      )}
    </section>
  )
}

function AccountView({ account, online }: { account: CalendarAccount; online: boolean }) {
  const connected = account.provider !== null && account.status !== null
  const needsReconnect = account.status === 'reconnect_needed'
  const [reconnectCaldav, setReconnectCaldav] = useState(false)
  return (
    <>
      {connected && <ConnectedCard account={account} online={online} onReconnectCaldav={() => setReconnectCaldav(true)} />}
      {(!connected || (needsReconnect && account.provider === 'caldav' && reconnectCaldav)) && (
        <>
          {!connected && account.providers_available.includes('google') && <GoogleCard online={online} />}
          <CaldavCard online={online} />
        </>
      )}
    </>
  )
}

function useGoogleStart() {
  return useMutation({
    mutationFn: startGoogle,
    onSuccess: (url) => window.location.assign(url),
  })
}

function GoogleCard({ online }: { online: boolean }) {
  if (isNative()) return <GoogleInBrowserCard />
  return <GoogleConnectCard online={online} />
}

/** The apps have no return path for Google's OAuth: it is connected from Rumbo in a browser. */
function GoogleInBrowserCard() {
  const { t } = useTranslation('calendarSync')
  return (
    <div className="settings__card">
      <h2 className="settings__heading">{t('googleHeading')}</h2>
      <p className="settings__text">{t('googleInBrowser')}</p>
    </div>
  )
}

function GoogleConnectCard({ online }: { online: boolean }) {
  const { t } = useTranslation('calendarSync')
  const start = useGoogleStart()
  return (
    <div className="settings__card">
      <h2 className="settings__heading">{t('googleHeading')}</h2>
      <p className="settings__text">{t('googleText')}</p>
      {start.isError && (
        <p role="alert" className="settings__notice">
          {anyErrorText(start.error)}
        </p>
      )}
      <button
        type="button"
        className="settings__button"
        disabled={!online || start.isPending || start.isSuccess}
        onClick={() => start.mutate()}
      >
        {t('connectGoogle')}
      </button>
    </div>
  )
}

function CaldavCard({ online }: { online: boolean }) {
  const { t } = useTranslation('calendarSync')
  const client = useQueryClient()
  const [url, setUrl] = useState('')
  const [username, setUsername] = useState('')
  // Write-only: never read back from the server and emptied after every attempt.
  const [password, setPassword] = useState('')
  const connect = useMutation({
    mutationFn: connectCaldav,
    onSuccess: (account) => client.setQueryData(calendarAccountQuery.queryKey, account),
    onSettled: () => setPassword(''),
  })

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!online) return
    connect.mutate({ url: url.trim(), username: username.trim(), password })
  }

  return (
    <form className="settings__card" onSubmit={onSubmit}>
      <h2 className="settings__heading">{t('caldavHeading')}</h2>
      <p className="settings__text">{t('caldavText')}</p>
      <label className="settings__label" htmlFor="calendar-url">
        {t('url')}
      </label>
      <input
        id="calendar-url"
        className="settings__input"
        type="url"
        inputMode="url"
        autoCapitalize="none"
        autoComplete="off"
        maxLength={2048}
        placeholder={t('urlPlaceholder')}
        required
        value={url}
        onChange={(e) => setUrl(e.target.value)}
      />
      <label className="settings__label" htmlFor="calendar-username">
        {t('username')}
      </label>
      <input
        id="calendar-username"
        className="settings__input"
        type="text"
        autoCapitalize="none"
        autoComplete="off"
        maxLength={255}
        required
        value={username}
        onChange={(e) => setUsername(e.target.value)}
      />
      <label className="settings__label" htmlFor="calendar-password">
        {t('password')}
      </label>
      <input
        id="calendar-password"
        className="settings__input"
        type="password"
        autoComplete="new-password"
        maxLength={512}
        required
        value={password}
        onChange={(e) => setPassword(e.target.value)}
      />
      <h3 className="calendar-sync__help-title">{t('help.heading')}</h3>
      <ul className="calendar-sync__help">
        <li>{t('help.icloud')}</li>
        <li>{t('help.nextcloud')}</li>
        <li>{t('help.fastmail')}</li>
      </ul>
      {connect.isError && (
        <p role="alert" className="settings__notice">
          {anyErrorText(connect.error)}
        </p>
      )}
      <button type="submit" className="settings__button" disabled={!online || connect.isPending}>
        {connect.isPending ? t('connecting') : t('connectCaldav')}
      </button>
    </form>
  )
}

function ConnectedCard({
  account,
  online,
  onReconnectCaldav,
}: {
  account: CalendarAccount
  online: boolean
  onReconnectCaldav: () => void
}) {
  const { t } = useTranslation('calendarSync')
  const client = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const focusHeadingRef = useRef(false)
  const start = useGoogleStart()
  const disconnect = useMutation({
    mutationFn: disconnectCalendar,
    // The server decides: with synced trips the account stays 'disconnecting' until the worker removes it.
    onSuccess: () => client.invalidateQueries({ queryKey: calendarAccountQuery.queryKey }),
  })
  useDialogFocus(dialogRef, { onClose: () => setConfirming(false), initialFocus: cancelRef, active: confirming })
  // After confirming, the dialog's focus return would land on the now disabled Disconnect button: keep the place on the heading.
  useEffect(() => {
    if (!confirming && focusHeadingRef.current) {
      focusHeadingRef.current = false
      headingRef.current?.focus()
    }
  }, [confirming])

  const provider = account.provider ?? 'caldav'
  const status = account.status ?? 'active'
  const needsReconnect = status === 'reconnect_needed'
  const native = isNative()
  const busy = disconnect.isPending || start.isPending || status === 'disconnecting'

  return (
    <div className="settings__card">
      <h2 ref={headingRef} tabIndex={-1} className="settings__heading">
        {t('connectedHeading')}
      </h2>
      <dl className="calendar-sync__facts">
        <dt>{t(`provider.${provider}`)}</dt>
        <dd>{account.hint}</dd>
        <dt>{t('statusLabel')}</dt>
        <dd>{t(`status.${status}`)}</dd>
      </dl>
      {needsReconnect && <p className="settings__text">{t('reconnectText')}</p>}
      {(disconnect.isError || start.isError) && (
        <p role="alert" className="settings__notice">
          {disconnect.isError ? t('disconnectError') : anyErrorText(start.error)}
        </p>
      )}
      {needsReconnect && provider === 'google' && native && <p className="settings__text">{t('googleInBrowser')}</p>}
      {needsReconnect && provider === 'google' && !native && (
        <button type="button" className="settings__button" disabled={!online || busy} onClick={() => start.mutate()}>
          {t('reconnect')}
        </button>
      )}
      {needsReconnect && provider === 'caldav' && (
        <button type="button" className="settings__button" disabled={!online || busy} onClick={onReconnectCaldav}>
          {t('reconnectCaldav')}
        </button>
      )}
      <button
        type="button"
        className="settings__button settings__button--danger"
        disabled={!online || busy}
        onClick={() => {
          disconnect.reset()
          setConfirming(true)
        }}
      >
        {t('disconnect')}
      </button>
      {confirming && (
        <div className="sign-out-confirm__backdrop">
          <div
            ref={dialogRef}
            className="sign-out-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="calendar-disconnect-title"
            aria-describedby="calendar-disconnect-text"
          >
            <h2 id="calendar-disconnect-title" className="sign-out-confirm__title">
              {t('disconnectTitle')}
            </h2>
            <p id="calendar-disconnect-text" className="sign-out-confirm__text">
              {t('disconnectText')}
            </p>
            <div className="sign-out-confirm__actions">
              <button
                ref={cancelRef}
                type="button"
                className="sign-out-confirm__button sign-out-confirm__button--primary"
                onClick={() => setConfirming(false)}
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className="sign-out-confirm__button sign-out-confirm__button--danger"
                onClick={() => {
                  focusHeadingRef.current = true
                  setConfirming(false)
                  disconnect.mutate()
                }}
              >
                {t('disconnectConfirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
