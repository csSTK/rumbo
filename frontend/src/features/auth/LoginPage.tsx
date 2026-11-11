import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { devLogin, fetchAuthConfig, meQuery, requestLink } from './api'
import './login.css'

interface LoginPageProps {
  /** The mailed link was unknown, used or expired (backend redirected with ?error=invalid_link). */
  invalidLink?: boolean
  /** Called after a dev sign-in succeeded (the session cookie is set). */
  onSignedIn?: () => void
}

export function LoginPage({ invalidLink = false, onSignedIn }: LoginPageProps) {
  const { t } = useTranslation('auth')
  const [email, setEmail] = useState('')
  const [sentTo, setSentTo] = useState<string | null>(null)
  const send = useMutation({ mutationFn: (address: string) => requestLink(address) })

  const client = useQueryClient()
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

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const address = email.trim()
    send.mutate(address, { onSuccess: () => setSentTo(address) })
  }

  if (sentTo !== null) {
    return (
      <section className="login">
        <div className="login__card">
          <h1 className="login__title">{t('login.sentTitle')}</h1>
          <p className="login__text">
            {t('login.sentText', { email: sentTo })}
          </p>
          <button
            type="button"
            className="login__button login__button--quiet"
            onClick={() => {
              send.reset()
              setSentTo(null)
            }}
          >
            {t('login.differentEmail')}
          </button>
        </div>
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
