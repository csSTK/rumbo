import { Link } from '@tanstack/react-router'
import { ChevronLeft } from 'lucide-react'
import { useTranslation } from 'react-i18next'

export function SettingsLink() {
  const { t } = useTranslation('ui')
  return (
    <Link to="/settings" className="settings-link">
      {t('settings')}
    </Link>
  )
}

export function BackLink({ to, placement = 'bottom' }: { to: '/' | '/settings'; placement?: 'top' | 'bottom' }) {
  const { t } = useTranslation('ui')
  return (
    <Link to={to} className={`settings__back settings__back--${placement}`}>
      <ChevronLeft size={22} strokeWidth={2} aria-hidden="true" />
      <span>{t('back')}</span>
    </Link>
  )
}
