import { useTranslation } from 'react-i18next'
import { SegmentedToggle } from '../../shared/ui/SegmentedToggle'

/** Everyone / Mine switch for booking lists (bookings page and Today). */
export function ScopeToggle({ mine, onChange }: { mine: boolean; onChange: (mine: boolean) => void }) {
  const { t } = useTranslation('bookings')
  return (
    <SegmentedToggle
      label={t('scope.label')}
      value={mine ? 'mine' : 'everyone'}
      options={[
        { value: 'everyone', label: t('scope.everyone') },
        { value: 'mine', label: t('scope.mine') },
      ]}
      onChange={(v) => onChange(v === 'mine')}
    />
  )
}
