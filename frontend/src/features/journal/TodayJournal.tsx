import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useTrip } from '../trips/hooks'
import { DayJournal } from './DayJournal'
import './journal.css'

/** "Write about today" on the Today screen: a button that opens the day's journal in place. Editors and owners only. */
export function TodayJournal({ tripId, dayId }: { tripId: string; dayId: string | null }) {
  const { t } = useTranslation('journal')
  const role = useTrip(tripId).data?.role
  const [open, setOpen] = useState(false)
  if (!dayId || !role || role === 'viewer') return null
  return (
    <div className="journal-today">
      <button type="button" className="journal__button journal__button--primary" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? t('today.close') : t('today.open')}
      </button>
      {open && <DayJournal key={dayId} tripId={tripId} dayId={dayId} role={role} />}
    </div>
  )
}
