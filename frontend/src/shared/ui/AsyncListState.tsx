import { useTranslation } from 'react-i18next'
import './asyncListState.css'

interface Props {
  /** True while the list request is in flight and has no data yet. */
  loading: boolean
  /** The error text to show; null when the request did not fail. */
  error: string | null
  /** Refetches the list. */
  onRetry: () => void
}

/** Shared loading and error presentation for lists that come from a slow online lookup (Overpass): a spinner while loading, an error with Retry on failure. */
export function AsyncListState({ loading, error, onRetry }: Props) {
  const { t } = useTranslation('ui')
  if (error !== null) {
    return (
      <div role="alert" className="async-list-state async-list-state--error">
        <p className="async-list-state__text">{error}</p>
        <button type="button" className="async-list-state__retry" onClick={onRetry}>
          {t('retry')}
        </button>
      </div>
    )
  }
  if (!loading) return null
  return (
    <div role="status" className="async-list-state">
      <span className="async-list-state__spinner" aria-hidden="true" />
      <span className="async-list-state__text">{t('loading')}</span>
    </div>
  )
}
