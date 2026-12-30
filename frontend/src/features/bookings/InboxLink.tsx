import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { inboxEmailsQuery, setInboxFocus } from './import/api'

/** Link back to the import review while the user still has items waiting there. It needs a session only, no AI key or inbox address. */
export function InboxLink({ tripId }: { tripId: string }) {
  const { t } = useTranslation('bookings')
  const emails = useQuery(inboxEmailsQuery)
  const waiting = (emails.data ?? []).filter((e) => e.status !== 'ignored').length
  if (waiting === 0) return null
  return (
    <Link
      to="/inbox"
      className="bookings__inbox"
      onClick={() => setInboxFocus(null, tripId)} // "Back to bookings" on the review screen returns to this trip
    >
      {t('list.inbox', { count: waiting })}
    </Link>
  )
}
