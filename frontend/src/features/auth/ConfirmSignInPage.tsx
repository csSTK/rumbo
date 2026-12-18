import { useMutation } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { useFormatters } from '../../shared/i18n'
import { confirmLink, type CodeAnswer } from './api'
import { forgetShownCode, readShownCode, rememberShownCode } from './confirmToken'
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
 * attacker links to cannot sign anyone in without a click on this origin. When the link was opened
 * on another device than the one that asked, the answer is a code to type on that device instead.
 */
export function ConfirmSignInPage({ token, onSignedIn, onNewLink }: ConfirmSignInPageProps) {
  const { t } = useTranslation('auth')
  const { formatDateTime } = useFormatters()
  const [answer, setAnswer] = useState<CodeAnswer | null>(() => {
    // A reload of the code screen: the token is gone from the address, the code is in this history entry.
    const kept = readShownCode()
    return kept === null ? null : { status: 'code', ...kept }
  })
  const [copied, setCopied] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const confirm = useMutation({
    mutationFn: ({ value, force }: { value: string; force: boolean }) => confirmLink(value, force),
    onSuccess: (result) => {
      if (result !== undefined && result.status === 'code') {
        rememberShownCode(result)
        setAnswer(result)
      }
      else {
        forgetShownCode()
        onSignedIn()
      }
    },
  })
  const showingCode = answer !== null
  useEffect(() => {
    if (showingCode) heading.current?.focus()
  }, [showingCode])
  const invalid = (token === null && answer === null) || (confirm.error instanceof ApiError && confirm.error.code === 'invalid_link')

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

  if (answer !== null) {
    return (
      <section className="login">
        <div className="login__card">
          <h1 ref={heading} tabIndex={-1} id="confirm-code-title" className="login__title">
            {t('confirm.codeTitle')}
          </h1>
          <p className="login__text">{t('confirm.codeIntro')}</p>
          <output className="login__code" aria-labelledby="confirm-code-title">
            {answer.code}
          </output>
          <button
            type="button"
            className="login__button login__button--quiet"
            onClick={() => {
              navigator.clipboard?.writeText(answer.code).then(() => setCopied(true)).catch(() => {})
            }}
          >
            {t('confirm.codeCopy')}
          </button>
          <p className="login__hint" aria-live="polite">
            {copied ? t('confirm.codeCopied') : ''}
          </p>
          <p className="login__hint">
            {answer.device_hint !== null && <>{t('confirm.codeDevice', { device: answer.device_hint })}<br /></>}
            {t('confirm.codeRequested', { time: formatDateTime(answer.requested_at) })}
          </p>
          <p role="note" className="login__notice login__notice--caution">
            {t('confirm.codeWarning')}
          </p>
          {confirm.isError && (
            <p role="alert" className="login__notice">
              {t('confirm.error')}
            </p>
          )}
          {token === null ? (
            <p className="login__hint">{t('confirm.reloadedHint')}</p>
          ) : (
            <button
              type="button"
              className="login__button login__button--quiet"
              disabled={confirm.isPending}
              onClick={() => confirm.mutate({ value: token, force: true })}
            >
              {t('confirm.anyway')}
            </button>
          )}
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
        <button
          type="button"
          className="login__button"
          disabled={confirm.isPending}
          onClick={() => token !== null && confirm.mutate({ value: token, force: false })}
        >
          {confirm.isPending ? t('confirm.busy') : t('confirm.button')}
        </button>
      </div>
    </section>
  )
}
