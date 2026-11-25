import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import * as api from './api'
import { LoginPage } from './LoginPage'

afterEach(() => vi.restoreAllMocks())

function setup(invalidLink = false, devLogin = false, onSignedIn?: () => void) {
  vi.spyOn(api, 'fetchAuthConfig').mockResolvedValue({ dev_login: devLogin, transit_plans: false, transit_sources_url: '' })
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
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
    expect(spy).toHaveBeenCalledWith('ada@example.com')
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
    await waitFor(() => expect(api.fetchAuthConfig).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /sign in instantly/i })).not.toBeInTheDocument()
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
})
