import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { isLanguage } from '../../shared/i18n/languages'
import { devLogin, fetchAuthConfig, meQuery, requestLink, submitCode } from './api'
import { clearCodePending, isCodePending, markCodePending } from './confirmToken'
import './login.css'

interface LoginPageProps {
  /** The mailed link was unknown, used or expired (backend redirected with ?error=invalid_link). */
  invalidLink?: boolean
  /** Called after a dev sign-in succeeded (the session cookie is set). */
  onSignedIn?: () => void
}

export function LoginPage({ invalidLink = false, onSignedIn }: LoginPageProps) {
  const { t, i18n } = useTranslation('auth')
  const [email, setEmail] = useState('')
  const [sentTo, setSentTo] = useState<string | null>(() => {
    // A dead link in this tab ends the wait for a code: show the notice and the email form.
    if (invalidLink) {
      clearCodePending()
      return null
    }
    return isCodePending() ? '' : null
  })
  const client = useQueryClient()
  const [code, setCode] = useState('')
  const codeInput = useRef<HTMLInputElement>(null)
  const send = useMutation({ mutationFn: (address: string) => requestLink(address, isLanguage(i18n.language) ? i18n.language : 'en') })
  const codeSignIn = useMutation({
    mutationFn: (value: string) => submitCode(value),
    // A full load, like the confirm page: fresh session, nothing stale in memory.
    onSuccess: () => {
      clearCodePending()
      window.location.replace('/')
    },
  })

  const config = useQuery({
    queryKey: ['auth', 'config'],
    queryFn: fetchAuthConfig,
    retry: false,
    staleTime: Infinity,
  })
  const instant = useMutation({
    mutationFn: (address: string) => devLogin(address),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: meQuery.queryKey })
      onSignedIn?.()
    },
  })

  useEffect(() => {
    if (sentTo !== null) codeInput.current?.focus()
  }, [sentTo])

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const address = email.trim()
    send.mutate(address, {
      onSuccess: () => {
        markCodePending()
        // A reload must not replay the dead-link landing over the fresh code screen.
        const params = new URLSearchParams(window.location.search)
        if (params.get('error') === 'invalid_link') {
          params.delete('error')
          const query = params.toString()
          window.history.replaceState(window.history.state, '', window.location.pathname + (query ? `?${query}` : '') + window.location.hash)
        }
        setSentTo(address)
      },
    })
  }

  if (sentTo !== null) {
    const codeError = codeSignIn.error
    const invalidCode = codeError instanceof ApiError && codeError.code === 'invalid_code'
    const codeErrorText =
      codeError === null
        ? null
        : codeError instanceof ApiError && codeError.status === 429
          ? t('login.rateLimited')
          : codeError instanceof ApiError && codeError.code === 'invalid_code'
            ? t('login.invalidCode')
            : t('login.codeError')
    return (
      <section className="login">
        <form
          className="login__card"
          onSubmit={(event) => {
            event.preventDefault()
            if (/^\d{6}$/.test(code)) codeSignIn.mutate(code)
          }}
        >
          <h1 className="login__title">{t('login.sentTitle')}</h1>
          <p className="login__text">
            {sentTo === '' ? t('login.sentTextReloaded') : t('login.sentText', { email: sentTo })}
          </p>
          <label className="login__label" htmlFor="login-code">
            {t('login.codeLabel')}
          </label>
          <input
            id="login-code"
            ref={codeInput}
            className="login__input login__input--code"
            type="text"
            name="code"
            autoComplete="one-time-code"
            inputMode="numeric"
            pattern="[0-9]{6}"
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
          />
          <p className="login__hint">{t('login.codeHint')}</p>
          {codeErrorText !== null && (
            <p role="alert" className="login__notice">
              {codeErrorText}
            </p>
          )}
          {invalidCode && (
            <>
              <p className="login__hint">
                {sentTo === '' ? t('login.codeUsedHintReloaded') : t('login.codeUsedHint')}
              </p>
              {sentTo !== '' && (
                <button
                  type="button"
                  className="login__button login__button--quiet"
                  disabled={send.isPending}
                  onClick={() =>
                    send.mutate(sentTo, {
                      onSuccess: () => {
                        codeSignIn.reset()
                        setCode('')
                        codeInput.current?.focus()
                      },
                    })
                  }
                >
                  {send.isPending ? t('login.sending') : t('login.sendNew')}
                </button>
              )}
              {send.isError && (
                <p role="alert" className="login__notice">
                  {t('login.sendError')}
                </p>
              )}
            </>
          )}
          <button type="submit" className="login__button" disabled={codeSignIn.isPending || code.length !== 6}>
            {codeSignIn.isPending ? t('login.codeBusy') : t('login.codeSubmit')}
          </button>
          <button
            type="button"
            className="login__button login__button--quiet"
            onClick={() => {
              clearCodePending()
              send.reset()
              codeSignIn.reset()
              setCode('')
              setSentTo(null)
            }}
          >
            {t('login.differentEmail')}
          </button>
        </form>
      </section>
    )
  }

  return (
    <section className="login">
      <form className="login__card" onSubmit={onSubmit}>
        <h1 className="login__title">{t('login.title')}</h1>
        <p className="login__text">{t('login.intro')}</p>
        {invalidLink && (
          <p role="alert" className="login__notice">
            {t('login.invalidLink')}
          </p>
        )}
        <label className="login__label" htmlFor="login-email">
          {t('login.email')}
        </label>
        <input
          id="login-email"
          className="login__input"
          type="email"
          name="email"
          autoComplete="email"
          inputMode="email"
          required
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        {send.isError && (
          <p role="alert" className="login__notice">
            {t('login.sendError')}
          </p>
        )}
        <button type="submit" className="login__button" disabled={send.isPending}>
          {send.isPending ? t('login.sending') : invalidLink ? t('login.sendNew') : t('login.send')}
        </button>
        {config.data?.dev_login && (
          <>
            {instant.isError && (
              <p role="alert" className="login__notice">
                {t('login.devError')}
              </p>
            )}
            <button
              type="button"
              className="login__button login__button--quiet"
              disabled={instant.isPending || email.trim() === ''}
              onClick={() => instant.mutate(email.trim())}
            >
              {t('login.devSignIn')}
            </button>
          </>
        )}
      </form>
    </section>
  )
}
