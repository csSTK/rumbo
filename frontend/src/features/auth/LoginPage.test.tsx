import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../../shared/i18n'
import { ApiError } from '../../shared/api/apiFetch'
import * as api from './api'
import { authConfigQuery } from './api'
import { LoginPage } from './LoginPage'

afterEach(() => {
  vi.restoreAllMocks()
  sessionStorage.clear()
})

function setup(invalidLink = false, devLogin = false, onSignedIn?: () => void) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  // The page reads the shared auth config entry; seed it instead of spying on the fetch.
  client.setQueryData(authConfigQuery.queryKey, { dev_login: devLogin, transit_plans: false, transit_sources_url: '' })
  render(
    <QueryClientProvider client={client}>
      <LoginPage invalidLink={invalidLink} onSignedIn={onSignedIn} />
    </QueryClientProvider>,
  )
}

describe('LoginPage', () => {
  it('asks for an email address', () => {
    setup()
    expect(screen.getByRole('heading', { level: 1, name: 'Sign in to Rumbo' })).toBeInTheDocument()
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send sign-in link' })).toBeInTheDocument()
  })

  it('requests a link and shows the check-your-mail screen', async () => {
    const spy = vi.spyOn(api, 'requestLink').mockResolvedValue(undefined)
    setup()
    await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Send sign-in link' }))
    expect(await screen.findByRole('heading', { name: 'Check your mail' })).toBeInTheDocument()
    expect(screen.getByText(/ada@example\.com/)).toBeInTheDocument()
    expect(spy).toHaveBeenCalledWith('ada@example.com', 'en')
  })

  it('sends the current UI language with the link request', async () => {
    await i18n.changeLanguage('fr')
    const spy = vi.spyOn(api, 'requestLink').mockResolvedValue(undefined)
    setup()
    await userEvent.type(screen.getByLabelText('E-mail'), 'ada@example.com')
    await userEvent.click(screen.getByRole('button', { name: /^Envoyer le lien/ }))
    await waitFor(() => expect(spy).toHaveBeenCalledWith('ada@example.com', 'fr'))
  })

  it('lets the user go back from the check-your-mail screen to use another address', async () => {
    vi.spyOn(api, 'requestLink').mockResolvedValue(undefined)
    setup()
    await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Send sign-in link' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Use a different email' }))
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
  })

  it('shows an error when the request fails', async () => {
    vi.spyOn(api, 'requestLink').mockRejectedValue(
      new ApiError(422, { code: 'validation_error', message: 'Invalid email' }),
    )
    setup()
    await userEvent.type(screen.getByLabelText('Email'), 'nope@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Send sign-in link' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/could not send/i))
  })

  it('shows the expired or invalid link state with the form to request a new one', () => {
    setup(true)
    expect(screen.getByRole('alert')).toHaveTextContent(/expired or invalid/i)
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send a new link' })).toBeInTheDocument()
  })

  it('shows no dev sign-in button when the backend has dev login off', async () => {
    setup(false, false)
    await screen.findByLabelText('Email')
    expect(screen.queryByRole('button', { name: /^sign in instantly \(dev\)$/i })).not.toBeInTheDocument()
  })

  it('shows the dev button when enabled; clicking it logs in and continues', async () => {
    const spy = vi.spyOn(api, 'devLogin').mockResolvedValue(undefined)
    const onSignedIn = vi.fn()
    setup(false, true, onSignedIn)
    await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com')
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in instantly (dev)' }))
    await waitFor(() => expect(onSignedIn).toHaveBeenCalled())
    expect(spy).toHaveBeenCalledWith('ada@example.com')
  })

  it('shows an error when dev sign-in fails', async () => {
    vi.spyOn(api, 'devLogin').mockRejectedValue(
      new ApiError(422, { code: 'validation_error', message: 'Invalid email' }),
    )
    setup(false, true)
    await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com')
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in instantly (dev)' }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/could not sign in/i))
  })

  async function requestAndShowCode(onSignedIn?: () => void) {
    vi.spyOn(api, 'requestLink').mockResolvedValue(undefined)
    setup(false, false, onSignedIn)
    await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Send sign-in link' }))
    return screen.findByLabelText('Sign-in code')
  }

  it('shows a one-time-code field after requesting a link', async () => {
    const input = await requestAndShowCode()
    expect(input).toHaveFocus()
    expect(input).toHaveAttribute('autocomplete', 'one-time-code')
    expect(input).toHaveAttribute('inputmode', 'numeric')
    expect(screen.getByRole('button', { name: 'Sign in with code' })).toBeDisabled()
  })

  it('posts the 6 digits and continues on success', async () => {
    const replace = vi.fn()
    vi.stubGlobal('location', { ...window.location, replace })
    const spy = vi.spyOn(api, 'submitCode').mockResolvedValue(undefined)
    const input = await requestAndShowCode()
    await userEvent.click(input)
    await userEvent.paste('123 456')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with code' }))
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'))
    expect(spy).toHaveBeenCalledWith('123456')
    vi.unstubAllGlobals()
  })

  it('shows a friendly text for a wrong code', async () => {
    vi.spyOn(api, 'submitCode').mockRejectedValue(new ApiError(400, { code: 'invalid_code', message: 'x' }))
    const input = await requestAndShowCode()
    await userEvent.type(input, '000000')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with code' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/wrong or expired/i)
  })

  it('offers a new link after a wrong code and keeps the code form', async () => {
    vi.spyOn(api, 'submitCode').mockRejectedValue(new ApiError(400, { code: 'invalid_code', message: 'x' }))
    const input = await requestAndShowCode()
    const resend = vi.spyOn(api, 'requestLink').mockResolvedValue(undefined)
    await userEvent.type(input, '000000')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with code' }))
    expect(await screen.findByText(/already have been used on another device/i)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Send a new link' }))
    await waitFor(() => expect(resend).toHaveBeenLastCalledWith('ada@example.com', 'en'))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.getByLabelText('Sign-in code')).toHaveValue('')
  })

  it('shows a wait text on 429', async () => {
    vi.spyOn(api, 'submitCode').mockRejectedValue(new ApiError(429, { code: 'rate_limited', message: 'x' }))
    const input = await requestAndShowCode()
    await userEvent.type(input, '000000')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with code' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/too many attempts/i)
  })

  it('resets to the email form with Use a different email', async () => {
    await requestAndShowCode()
    await userEvent.click(screen.getByRole('button', { name: 'Use a different email' }))
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
  })

  it('shows the code field again after a reload while a code is pending', async () => {
    vi.spyOn(api, 'requestLink').mockResolvedValue(undefined)
    setup()
    await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Send sign-in link' }))
    await screen.findByLabelText('Sign-in code')
    // Only a non-secret flag is kept: no email, no code.
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('ada@example.com')
    cleanup()
    setup()
    expect(await screen.findByLabelText('Sign-in code')).toBeInTheDocument()
    expect(screen.queryByLabelText('Email')).not.toBeInTheDocument()
  })

  it('does not store the typed code and clears the flag with a different email', async () => {
    vi.spyOn(api, 'requestLink').mockResolvedValue(undefined)
    setup()
    await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Send sign-in link' }))
    await userEvent.type(await screen.findByLabelText('Sign-in code'), '123456')
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('123456')
    expect(JSON.stringify({ ...localStorage })).not.toContain('123456')
    await userEvent.click(screen.getByRole('button', { name: 'Use a different email' }))
    cleanup()
    setup()
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
  })

  it('starts at the email form when the pending flag is stale', () => {
    sessionStorage.setItem('rumbo.login.codePending', String(Date.now() - 16 * 60 * 1000))
    setup()
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
  })

  it('points to the action that exists after a reload when the code is wrong', async () => {
    sessionStorage.setItem('rumbo.login.codePending', String(Date.now()))
    vi.spyOn(api, 'submitCode').mockRejectedValue(
      new ApiError(400, { code: 'invalid_code', message: 'Invalid code' }),
    )
    setup()
    await userEvent.type(await screen.findByLabelText('Sign-in code'), '123456')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in with code' }))
    expect(await screen.findByText(/enter your address again/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Send a new link' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Use a different email' })).toBeInTheDocument()
  })

  it('shows the invalid-link notice and the email form even when a code was pending', () => {
    sessionStorage.setItem('rumbo.login.codePending', String(Date.now()))
    setup(true)
    expect(screen.getByRole('alert')).toHaveTextContent(/expired or invalid/i)
    expect(screen.getByLabelText('Email')).toBeInTheDocument()
    expect(screen.queryByLabelText('Sign-in code')).not.toBeInTheDocument()
    expect(sessionStorage.getItem('rumbo.login.codePending')).toBeNull()
  })

  it('drops the error param after a new link was requested so a reload keeps the code field', async () => {
    window.history.replaceState(null, '', '/login?error=invalid_link&x=1')
    vi.spyOn(api, 'requestLink').mockResolvedValue(undefined)
    setup(true)
    await userEvent.type(screen.getByLabelText('Email'), 'ada@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Send a new link' }))
    await screen.findByLabelText('Sign-in code')
    expect(window.location.search).toBe('?x=1')
    cleanup()
    // After the reload the URL no longer says invalid_link.
    setup(new URLSearchParams(window.location.search).get('error') === 'invalid_link')
    expect(await screen.findByLabelText('Sign-in code')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    window.history.replaceState(null, '', '/')
  })
})
