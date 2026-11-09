import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import * as api from './api'
import { LoginPage } from './LoginPage'

afterEach(() => vi.restoreAllMocks())

function setup(invalidLink = false) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <LoginPage invalidLink={invalidLink} />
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
})
