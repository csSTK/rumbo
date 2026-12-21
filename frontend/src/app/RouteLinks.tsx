import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { BackChevron } from '../shared/ui/BackControl'

export function SettingsLink() {
  const { t } = useTranslation('ui')
  return (
    <Link to="/settings" className="settings-link">
      {t('settings')}
    </Link>
  )
}

export function BackLink({ to }: { to: '/' | '/settings' }) {
  const { t } = useTranslation('ui')
  return (
    <Link to={to} className="back-control back-control--page">
      <BackChevron />
      <span>{t('back')}</span>
    </Link>
  )
}
