import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'
import { dropNativePushLocal } from '../../shared/native/pushNotifications'
import { syncEngine } from '../../shared/offline/instance'
import { useDialogFocus } from '../../shared/ui/useDialogFocus'
import { logout } from './api'
import { clearCodePending } from './confirmToken'
import './sign-out.css'

/**
 * Signing out wipes the local data, so unsynced edits would be lost. Try to sync first; if changes
 * remain (offline, or held by a conflict) ask before going on.
 */
export function SignOutButton({ onSignedOut }: { onSignedOut: () => void }) {
  const { t } = useTranslation('auth')
  const client = useQueryClient()
  const [checking, setChecking] = useState(false)
  const [pending, setPending] = useState<number | null>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const signOut = useMutation({
    // A 401 means the session is already gone: that is a sign-out too.
    // The server row of this device's push token is bound to the login session, so ending the session removes it
    // (cascade). Nothing is deleted before logout: a failed logout keeps the user signed in with push still on.
    mutationFn: async () => {
      await logout().catch((error: unknown) => {
        if (!(error instanceof ApiError && error.status === 401)) throw error
      })
      await dropNativePushLocal() // session gone: unregister with the OS and clear the switch flag, no request
    },
    onSuccess: () => {
      client.clear()
      clearCodePending()
      onSignedOut()
    },
  })

  const dialogRef = useRef<HTMLDivElement>(null)
  useDialogFocus(dialogRef, {
    onClose: () => setPending(null),
    initialFocus: cancelRef,
    active: pending !== null,
  })

  async function start() {
    setChecking(true)
    try {
      if (navigator.onLine) await syncEngine.syncNow().catch(() => undefined)
      const count = await db.outbox.count()
      if (count > 0) setPending(count)
      else signOut.mutate()
    } finally {
      setChecking(false)
    }
  }

  return (
    <>
      {signOut.isError && (
        <p role="alert" className="sign-out__error">
          {t('signOut.error')}
        </p>
      )}
      <button
        type="button"
        className="sign-out"
        disabled={signOut.isPending || checking}
        onClick={() => {
          signOut.reset()
          void start()
        }}
      >
        {t('signOut.button')}
      </button>
      {pending !== null && (
        <div className="sign-out-confirm__backdrop">
          <div
            ref={dialogRef}
            className="sign-out-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="sign-out-confirm-title"
            aria-describedby="sign-out-confirm-text"
          >
            <h2 id="sign-out-confirm-title" className="sign-out-confirm__title">
              {t('signOut.confirmTitle')}
            </h2>
            <p id="sign-out-confirm-text" className="sign-out-confirm__text">
              {t('signOut.confirmText', { count: pending })}
            </p>
            <div className="sign-out-confirm__actions">
              <button
                ref={cancelRef}
                type="button"
                className="sign-out-confirm__button sign-out-confirm__button--primary"
                onClick={() => setPending(null)}
              >
                {t('signOut.cancel')}
              </button>
              <button
                type="button"
                className="sign-out-confirm__button sign-out-confirm__button--danger"
                onClick={() => {
                  setPending(null)
                  signOut.mutate()
                }}
              >
                {t('signOut.anyway')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
