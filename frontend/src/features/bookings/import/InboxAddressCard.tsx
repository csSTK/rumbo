import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { ApiError } from '../../../shared/api/apiFetch'
import { inboxAddressQuery } from './api'

/** The user's forwarding address (settings). Hidden when the server has no inbox. */
export function InboxAddressCard() {
  const { data, error } = useQuery(inboxAddressQuery)
  const [copied, setCopied] = useState(false)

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
