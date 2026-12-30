import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'
import { syncEngine } from '../../shared/offline/instance'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { wipeLocalData } from '../../shared/offline/wipe'
import { isNative } from '../../shared/native/platform'
import { clearServerUrl, getServerUrl } from '../../shared/native/serverUrl'
import { useDialogFocus } from '../../shared/ui/useDialogFocus'
import { dropNativePushLocal } from '../../shared/native/pushNotifications'
import { logout } from '../auth/api'
import { clearCodePending } from '../auth/confirmToken'
import '../auth/sign-out.css'

/**
 * Native app only: shows the Rumbo server the app talks to and lets the user switch. Changing signs out (syncing
 * first, then the usual wipe of the local data), forgets the server and returns to the first-run screen.
 */
export function ServerCard() {
  if (!isNative()) return null
  return <ServerCardBody />
}

function ServerCardBody() {
  const { t } = useTranslation('native')
  const client = useQueryClient()
  const online = useOnlineStatus()
  const [checking, setChecking] = useState(false)
  const [pending, setPending] = useState<number | null>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const change = useMutation({
    mutationFn: async () => {
      // The web bundle comes from the server, so the installed shell can be older and unable to forget the server:
      // ask it first, so nothing is signed out or wiped when it cannot (it rejects with code UNIMPLEMENTED).
      await getServerUrl()
      // A 401 means the session is already gone: that is a sign-out too.
      await logout().catch((error: unknown) => {
        if (!(error instanceof ApiError && error.status === 401)) throw error
      })
      // The session cascade removed the server row. Clear this device's flag and OS registration and wait for it (bounded):
      // clearServerUrl restarts the WebView, which could cut it off and leave push switched on for the next server.
      await dropNativePushLocal()
      await wipeLocalData()
      client.clear()
      clearCodePending()
      await clearServerUrl() // restarts the WebView on the first-run screen
    },
  })
  useDialogFocus(dialogRef, { onClose: () => setPending(null), initialFocus: cancelRef, active: pending !== null })

  async function ask() {
    setChecking(true)
    try {
      if (navigator.onLine) await syncEngine.syncNow().catch(() => undefined)
      setPending(await db.outbox.count())
    } finally {
      setChecking(false)
    }
  }

  return (
    <div className="settings__card">
      <h2 className="settings__heading">{t('server.heading')}</h2>
      <p className="settings__text">{t('server.current', { host: window.location.host })}</p>
      {change.isError && (
        <p role="alert" className="settings__notice">
          {(change.error as { code?: string }).code === 'UNIMPLEMENTED' ? t('server.outdated') : t('server.error')}
        </p>
      )}
      <button
        type="button"
        className="settings__button"
        disabled={!online || checking || change.isPending}
        aria-describedby={online ? undefined : 'change-server-offline'}
        onClick={() => {
          change.reset()
          void ask()
        }}
      >
        {t('server.change')}
      </button>
      {!online && (
        <p id="change-server-offline" className="settings__hint">
          {t('server.offline')}
        </p>
      )}
      {pending !== null && (
        <div className="sign-out-confirm__backdrop">
          <div
            ref={dialogRef}
            className="sign-out-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="change-server-title"
            aria-describedby="change-server-text"
          >
            <h2 id="change-server-title" className="sign-out-confirm__title">
              {t('server.confirmTitle')}
            </h2>
            <p id="change-server-text" className="sign-out-confirm__text">
              {t('server.confirmText')}
              {pending > 0 && ` ${t('server.unsynced', { count: pending })}`}
            </p>
            <div className="sign-out-confirm__actions">
              <button
                ref={cancelRef}
                type="button"
                className="sign-out-confirm__button sign-out-confirm__button--primary"
                onClick={() => setPending(null)}
              >
                {t('server.cancel')}
              </button>
              <button
                type="button"
                className="sign-out-confirm__button sign-out-confirm__button--danger"
                onClick={() => {
                  setPending(null)
                  change.mutate()
                }}
              >
                {t('server.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
