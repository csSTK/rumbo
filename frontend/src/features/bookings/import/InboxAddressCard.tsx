import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { ApiError } from '../../../shared/api/apiFetch'
import { inboxAddressQuery, rotateInboxAddress } from './api'
import './import.css'

/** The user's forwarding address (settings). Hidden when the server has no inbox. */
export function InboxAddressCard() {
  const { data, error } = useQuery(inboxAddressQuery)
  const [copied, setCopied] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const queryClient = useQueryClient()
  const rotate = useMutation({
    mutationFn: rotateInboxAddress,
    onSuccess: (next) => {
      queryClient.setQueryData(inboxAddressQuery.queryKey, next)
      setConfirming(false)
      setCopied(false)
    },
  })

  const needsKey = error instanceof ApiError && error.status === 403
  if (!data && !needsKey) return null // loading, not configured, or any other failure

  async function copy(address: string) {
    try {
      await navigator.clipboard.writeText(address)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="settings__card">
      <h2 className="settings__heading">Booking import</h2>
      {data ? (
        <>
          <p className="settings__text">Forward booking confirmations to this address and Rumbo reads them for you.</p>
          <p className="settings__text settings__mono">{data.address}</p>
          <button type="button" className="settings__button" onClick={() => void copy(data.address)}>
            Copy
          </button>
          {confirming ? (
            <div className="import__confirm" role="group" aria-label="Replace forwarding address">
              <p className="settings__text">
                The old address stops working right away. Update any forwarding rules that use it.
              </p>
              {rotate.isError && (
                <p role="alert" className="settings__text">
                  Could not change the address. Try again later.
                </p>
              )}
              <div className="import__confirm-actions">
                <button
                  type="button"
                  className="settings__button import__button--quiet"
                  onClick={() => setConfirming(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="settings__button"
                  disabled={rotate.isPending}
                  onClick={() => rotate.mutate()}
                >
                  Replace address
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="settings__button import__button--quiet"
              onClick={() => {
                rotate.reset()
                setConfirming(true)
              }}
            >
              New address
            </button>
          )}
          {copied && (
            <p role="status" className="settings__text">
              Copied
            </p>
          )}
          <Link to="/inbox" className="settings__row">
            <span>Review imported bookings</span>
          </Link>
        </>
      ) : (
        <>
          <p className="settings__text">Add an AI key to get a forwarding address for booking emails.</p>
          <Link to="/settings/ai" className="settings__row">
            <span>AI settings</span>
          </Link>
        </>
      )}
    </div>
  )
}
