import { useMutation } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { confirmLink } from './api'
import './login.css'

interface ConfirmSignInPageProps {
  /** The token from the mailed link; null when the link had none. */
  token: string | null
  /** Called after the session cookie is set. */
  onSignedIn: () => void
  /** Go to the sign-in form to request a new link. */
  onNewLink: () => void
}

/**
 * What the mailed link opens. The token is only used by the button's POST, never by loading the
 * page, so a mail scanner or link preview that opens the link cannot use it up, and a page an
 * attacker links to cannot sign anyone in without a click on this origin.
 */
export function ConfirmSignInPage({ token, onSignedIn, onNewLink }: ConfirmSignInPageProps) {
  const { t } = useTranslation('auth')
  const confirm = useMutation({
    mutationFn: (value: string) => confirmLink(value),
    onSuccess: onSignedIn,
  })
  const invalid = token === null || (confirm.error instanceof ApiError && confirm.error.code === 'invalid_link')

  if (invalid) {
    return (
      <section className="login">
        <div className="login__card">
          <h1 className="login__title">{t('confirm.title')}</h1>
          <p role="alert" className="login__notice">
            {t('login.invalidLink')}
          </p>
          <button type="button" className="login__button" onClick={onNewLink}>
            {t('confirm.newLink')}
          </button>
        </div>
      </section>
    )
  }

  return (
    <section className="login">
      <div className="login__card">
        <h1 className="login__title">{t('confirm.title')}</h1>
        <p className="login__text">{t('confirm.text')}</p>
        {confirm.isError && (
          <p role="alert" className="login__notice">
            {t('confirm.error')}
          </p>
        )}
        <button type="button" className="login__button" disabled={confirm.isPending} onClick={() => confirm.mutate(token)}>
          {confirm.isPending ? t('confirm.busy') : t('confirm.button')}
        </button>
      </div>
    </section>
  )
}
