import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState, type FormEvent } from 'react'
import { devLogin, fetchAuthConfig, meQuery, requestLink } from './api'
import './login.css'

interface LoginPageProps {
  /** The mailed link was unknown, used or expired (backend redirected with ?error=invalid_link). */
  invalidLink?: boolean
  /** Called after a dev sign-in succeeded (the session cookie is set). */
  onSignedIn?: () => void
}

export function LoginPage({ invalidLink = false, onSignedIn }: LoginPageProps) {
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
          <h1 className="login__title">Check your mail</h1>
          <p className="login__text">
            If {sentTo} can sign in, a link is on its way. It works once and expires soon.
          </p>
          <button
            type="button"
            className="login__button login__button--quiet"
            onClick={() => {
              send.reset()
              setSentTo(null)
            }}
          >
            Use a different email
          </button>
        </div>
      </section>
    )
  }

  return (
    <section className="login">
      <form className="login__card" onSubmit={onSubmit}>
        <h1 className="login__title">Sign in to Rumbo</h1>
        <p className="login__text">We email you a link, no password needed.</p>
        {invalidLink && (
          <p role="alert" className="login__notice">
            This sign-in link is expired or invalid. Request a new one below.
          </p>
        )}
        <label className="login__label" htmlFor="login-email">
          Email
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
            We could not send the link. Check the address and try again.
          </p>
        )}
        <button type="submit" className="login__button" disabled={send.isPending}>
          {send.isPending ? 'Sending…' : invalidLink ? 'Send a new link' : 'Send sign-in link'}
        </button>
        {config.data?.dev_login && (
          <>
            {instant.isError && (
              <p role="alert" className="login__notice">
                Could not sign in. Check the address and try again.
              </p>
            )}
            <button
              type="button"
              className="login__button login__button--quiet"
              disabled={instant.isPending || email.trim() === ''}
              onClick={() => instant.mutate(email.trim())}
            >
              Sign in instantly (dev)
            </button>
          </>
        )}
      </form>
    </section>
  )
}
