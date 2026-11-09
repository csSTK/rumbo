import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { db } from '../../shared/offline/db'
import { syncEngine } from '../../shared/offline/instance'
import { logout, meQuery } from './api'
import './sign-out.css'

/**
 * Signing out wipes the local data, so unsynced edits would be lost. Try to sync first; if changes
 * remain (offline, or held by a conflict) ask before going on.
 */
export function SignOutButton({ onSignedOut }: { onSignedOut: () => void }) {
  const client = useQueryClient()
  const [checking, setChecking] = useState(false)
  const [pending, setPending] = useState<number | null>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const signOut = useMutation({
    mutationFn: () => logout(),
    onSuccess: () => {
      client.removeQueries({ queryKey: meQuery.queryKey })
      onSignedOut()
    },
  })

  useEffect(() => {
    if (pending === null) return
    cancelRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPending(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pending])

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
      <button
        type="button"
        className="sign-out"
        disabled={signOut.isPending || checking}
        onClick={() => void start()}
      >
        Sign out
      </button>
      {pending !== null && (
        <div className="sign-out-confirm__backdrop">
          <div
            className="sign-out-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="sign-out-confirm-title"
            aria-describedby="sign-out-confirm-text"
          >
            <h2 id="sign-out-confirm-title" className="sign-out-confirm__title">
              Sign out with unsynced changes?
            </h2>
            <p id="sign-out-confirm-text" className="sign-out-confirm__text">
              {pending === 1
                ? '1 change not yet synced will be lost.'
                : `${pending} changes not yet synced will be lost.`}
            </p>
            <div className="sign-out-confirm__actions">
              <button
                ref={cancelRef}
                type="button"
                className="sign-out-confirm__button sign-out-confirm__button--primary"
                onClick={() => setPending(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="sign-out-confirm__button sign-out-confirm__button--danger"
                onClick={() => {
                  setPending(null)
                  signOut.mutate()
                }}
              >
                Sign out anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
