import { useEffect } from 'react'
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import './routeStatus.css'

function StatusPage({ title, text, children }: { title: string; text: string; children?: React.ReactNode }) {
  const { t } = useTranslation('ui')
  return (
    <section className="route-status" role="alert">
      <h1 className="route-status__title">{title}</h1>
      <p className="route-status__text">{text}</p>
      <div className="route-status__actions">
        {children}
        <Link to="/" className="route-status__link">
          {t('backToTrips')}
        </Link>
      </div>
    </section>
  )
}

/** Shown for any path no route matches. */
export function NotFound() {
  const { t } = useTranslation('ui')
  return <StatusPage title={t('notFound.title')} text={t('notFound.text')} />
}

/** Shown when a route throws while rendering or loading. The details only go to the console. */
export function RouteError({ error, reset }: { error: unknown; reset: () => void }) {
  const { t } = useTranslation('ui')
  useEffect(() => {
    console.error(error)
  }, [error])
  return (
    <StatusPage title={t('routeError.title')} text={t('routeError.text')}>
      <button type="button" className="route-status__button" onClick={reset}>
        {t('routeError.retry')}
      </button>
    </StatusPage>
  )
}
