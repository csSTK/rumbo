import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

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
    <Link to={to} className="settings__back">
      {t('back')}
    </Link>
  )
}
