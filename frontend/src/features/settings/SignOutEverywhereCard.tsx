import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { db } from '../../shared/offline/db'
import { syncEngine } from '../../shared/offline/instance'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { useDialogFocus } from '../../shared/ui/useDialogFocus'
import { logoutAll } from '../auth/api'
import '../auth/sign-out.css'

/**
 * Ends every session of the account, on this device and on all others. Like a normal sign-out it
 * forgets the cached data here (the next 401 wipes the local store), so it syncs first and says how
 * many changes would still be lost. It always asks: the other devices cannot be asked.
 */
export function SignOutEverywhereCard({ onSignedOut }: { onSignedOut: () => void }) {
  const { t } = useTranslation('settings')
  const client = useQueryClient()
  const online = useOnlineStatus()
  const [checking, setChecking] = useState(false)
  const [pending, setPending] = useState<number | null>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const signOut = useMutation({
    mutationFn: () => logoutAll(),
    onSuccess: () => {
      client.clear()
      onSignedOut()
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
      <h2 className="settings__heading">{t('signOutAll.heading')}</h2>
      <p className="settings__text">{t('signOutAll.text')}</p>
      {signOut.isError && (
        <p role="alert" className="settings__notice">
          {t('signOutAll.error')}
        </p>
      )}
      <button
        type="button"
        className="settings__button settings__button--danger"
        disabled={!online || checking || signOut.isPending}
        onClick={() => {
          signOut.reset()
          void ask()
        }}
      >
        {t('signOutAll.button')}
      </button>
      {pending !== null && (
        <div className="sign-out-confirm__backdrop">
          <div
            ref={dialogRef}
            className="sign-out-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="sign-out-all-title"
            aria-describedby="sign-out-all-text"
          >
            <h2 id="sign-out-all-title" className="sign-out-confirm__title">
              {t('signOutAll.confirmTitle')}
            </h2>
            <p id="sign-out-all-text" className="sign-out-confirm__text">
              {t('signOutAll.confirmText')}
              {pending > 0 && ` ${t('signOutAll.unsynced', { count: pending })}`}
            </p>
            <div className="sign-out-confirm__actions">
              <button
                ref={cancelRef}
                type="button"
                className="sign-out-confirm__button sign-out-confirm__button--primary"
                onClick={() => setPending(null)}
              >
                {t('signOutAll.cancel')}
              </button>
              <button
                type="button"
                className="sign-out-confirm__button sign-out-confirm__button--danger"
                onClick={() => {
                  setPending(null)
                  signOut.mutate()
                }}
              >
                {t('signOutAll.confirm')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
