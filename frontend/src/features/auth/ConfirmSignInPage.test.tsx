import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../shared/api/apiFetch'
import * as api from './api'
import { ConfirmSignInPage } from './ConfirmSignInPage'
import { clearConfirmToken, readConfirmToken } from './confirmToken'

afterEach(() => {
  vi.restoreAllMocks()
  window.history.replaceState(null, '', '/')
})

function setup(token: string | null, handlers: { onSignedIn?: () => void; onNewLink?: () => void } = {}) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <ConfirmSignInPage token={token} onSignedIn={handlers.onSignedIn ?? (() => {})} onNewLink={handlers.onNewLink ?? (() => {})} />
    </QueryClientProvider>,
  )
}

describe('ConfirmSignInPage', () => {
  it('asks for a confirmation and does not use the token by itself', () => {
    const spy = vi.spyOn(api, 'confirmLink').mockResolvedValue(undefined)
    setup('tok-1')
    expect(screen.getByRole('heading', { level: 1, name: 'Confirm sign-in' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    expect(spy).not.toHaveBeenCalled()
  })

  it('signs in with the token when the button is pressed', async () => {
    const spy = vi.spyOn(api, 'confirmLink').mockResolvedValue(undefined)
    const onSignedIn = vi.fn()
    setup('tok-1', { onSignedIn })
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1))
    expect(spy).toHaveBeenCalledWith('tok-1')
  })

  it('shows the invalid-link state with a way to request a new link', async () => {
    vi.spyOn(api, 'confirmLink').mockRejectedValue(
      new ApiError(400, { code: 'invalid_link', message: 'This sign-in link is invalid or expired' }),
    )
    const onNewLink = vi.fn()
    setup('tok-1', { onNewLink })
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/expired or invalid/i)
    expect(screen.queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Request a new link' }))
    expect(onNewLink).toHaveBeenCalled()
  })

  it('shows the invalid-link state straight away when there is no token', () => {
    const spy = vi.spyOn(api, 'confirmLink')
    setup(null)
    expect(screen.getByRole('alert')).toHaveTextContent(/expired or invalid/i)
    expect(screen.queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument()
    expect(spy).not.toHaveBeenCalled()
  })

  it('keeps the button after a network error so the person can try again', async () => {
    vi.spyOn(api, 'confirmLink').mockRejectedValue(new TypeError('Failed to fetch'))
    setup('tok-1')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not sign you in/i)
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled()
  })
})

describe('confirm token in the address', () => {
  it('reads the token from the fragment without changing the address', () => {
    window.history.replaceState(null, '', '/login/confirm#token=abc-DEF_123')
    expect(readConfirmToken()).toBe('abc-DEF_123')
    expect(window.location.hash).toBe('#token=abc-DEF_123')
  })

  it('is null without a token', () => {
    window.history.replaceState(null, '', '/login/confirm')
    expect(readConfirmToken()).toBeNull()
    window.history.replaceState(null, '', '/login/confirm#other=1')
    expect(readConfirmToken()).toBeNull()
  })

  it('removes the fragment from the address bar and history entry', () => {
    window.history.replaceState(null, '', '/login/confirm?x=1#token=abc')
    clearConfirmToken()
    expect(window.location.hash).toBe('')
    expect(window.location.pathname + window.location.search).toBe('/login/confirm?x=1')
  })
})
