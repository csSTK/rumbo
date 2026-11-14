import { useTranslation } from 'react-i18next'
import './scope.css'

/** Everyone / Mine switch for booking lists (bookings page and Today). */
export function ScopeToggle({ mine, onChange }: { mine: boolean; onChange: (mine: boolean) => void }) {
  const { t } = useTranslation('bookings')
  return (
    <div role="group" aria-label={t('scope.label')} className="scope-toggle">
      <button type="button" className="scope-toggle__option" aria-pressed={!mine} onClick={() => onChange(false)}>
        {t('scope.everyone')}
      </button>
      <button type="button" className="scope-toggle__option" aria-pressed={mine} onClick={() => onChange(true)}>
        {t('scope.mine')}
      </button>
    </div>
  )
}
