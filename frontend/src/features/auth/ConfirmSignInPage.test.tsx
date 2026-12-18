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
    expect(spy).toHaveBeenCalledWith('tok-1', false)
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

describe('ConfirmSignInPage on another device', () => {
  const answer = { status: 'code' as const, code: '482913', device_hint: 'Firefox on Windows', requested_at: '2026-12-06T10:00:00Z' }

  it('shows the code, device and warning and does not sign in', async () => {
    vi.spyOn(api, 'confirmLink').mockResolvedValue(answer)
    const onSignedIn = vi.fn()
    setup('tok-1', { onSignedIn })
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByText('482913')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('482913')
    expect(screen.getByRole('heading', { name: 'Your sign-in code' })).toHaveFocus()
    expect(screen.getByText(/Firefox on Windows/)).toBeInTheDocument()
    expect(screen.getByText(/only enter this code on the device where you asked/i)).toBeInTheDocument()
    expect(onSignedIn).not.toHaveBeenCalled()
  })

  it('omits the device line when the hint is null', async () => {
    vi.spyOn(api, 'confirmLink').mockResolvedValue({ ...answer, device_hint: null })
    setup('tok-1')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await screen.findByText('482913')
    expect(screen.queryByText(/Requested from/)).not.toBeInTheDocument()
  })

  it('signs in anyway with force=true', async () => {
    const spy = vi.spyOn(api, 'confirmLink').mockResolvedValueOnce(answer).mockResolvedValueOnce(undefined)
    const onSignedIn = vi.fn()
    setup('tok-1', { onSignedIn })
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in on this device anyway' }))
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1))
    expect(spy).toHaveBeenLastCalledWith('tok-1', true)
  })
})

describe('ConfirmSignInPage code cleanup', () => {
  const answer = { status: 'code' as const, code: '482913', device_hint: null, requested_at: '2026-12-06T10:00:00Z' }

  it('removes the shown code from history.state after signing in anyway, keeping other keys', async () => {
    window.history.replaceState({ __TSR_index: 3, key: 'abc' }, '', '/login/confirm')
    vi.spyOn(api, 'confirmLink').mockResolvedValueOnce(answer).mockResolvedValueOnce(undefined)
    let stateAtNavigation: unknown = null
    const onSignedIn = vi.fn(() => {
      stateAtNavigation = window.history.state
    })
    setup('tok-1', { onSignedIn })
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await screen.findByText('482913')
    expect(window.history.state.rumboLoginCode.code).toBe('482913')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in on this device anyway' }))
    await waitFor(() => expect(onSignedIn).toHaveBeenCalledTimes(1))
    expect(stateAtNavigation).toEqual({ __TSR_index: 3, key: 'abc' })
    expect(window.history.state).toEqual({ __TSR_index: 3, key: 'abc' })
    expect(window.location.pathname).toBe('/login/confirm')
  })

  it('keeps the code when signing in anyway fails', async () => {
    vi.spyOn(api, 'confirmLink').mockResolvedValueOnce(answer).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    setup('tok-1')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Sign in on this device anyway' }))
    await screen.findByRole('alert')
    expect(window.history.state.rumboLoginCode.code).toBe('482913')
  })
})

describe('ConfirmSignInPage after a reload of the code screen', () => {
  const answer = { status: 'code' as const, code: '482913', device_hint: 'Firefox on Windows', requested_at: '2026-12-06T10:00:00Z' }

  it('keeps the code only in the history entry, not in the address or storage', async () => {
    vi.spyOn(api, 'confirmLink').mockResolvedValue(answer)
    setup('tok-1')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await screen.findByText('482913')
    expect(window.history.state.rumboLoginCode.code).toBe('482913')
    expect(window.location.href).not.toContain('482913')
    expect(window.location.href).not.toContain('tok-1')
    expect(JSON.stringify({ ...localStorage })).not.toContain('482913')
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('482913')
  })

  it('shows the code again without a token and offers to re-open the link instead of a sign-in button', async () => {
    const spy = vi.spyOn(api, 'confirmLink')
    window.history.replaceState({ rumboLoginCode: answer }, '', '/login/confirm')
    setup(null)
    expect(await screen.findByText('482913')).toBeInTheDocument()
    expect(screen.getByText(/open the link from the email again/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign in on this device anyway' })).not.toBeInTheDocument()
    expect(screen.queryByText(/expired or invalid/i)).not.toBeInTheDocument()
    expect(spy).not.toHaveBeenCalled()
  })

  it('ignores a malformed code in the history entry', () => {
    window.history.replaceState({ rumboLoginCode: { code: '<b>x</b>', requested_at: 'now' } }, '', '/login/confirm')
    setup(null)
    expect(screen.getByText(/expired or invalid/i)).toBeInTheDocument()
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
