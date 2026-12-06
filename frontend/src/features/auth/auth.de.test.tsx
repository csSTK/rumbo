import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import * as api from './api'
import { ConfirmSignInPage } from './ConfirmSignInPage'
import { LoginPage } from './LoginPage'
import { SignOutButton } from './SignOutButton'

async function wrap(ui: React.ReactElement) {
  vi.spyOn(api, 'fetchAuthConfig').mockResolvedValue({ dev_login: false, transit_plans: false, transit_sources_url: '' })
  return renderWithI18n(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>, {
    language: 'de',
  })
}

describe('auth (de)', () => {
  it('translates the login page', async () => {
    await wrap(<LoginPage invalidLink />)
    expect(screen.getByRole('heading', { level: 1, name: 'Bei Rumbo anmelden' })).toBeInTheDocument()
    expect(screen.getByLabelText('E-Mail')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Neuen Link senden' })).toBeInTheDocument()
  })

  it('translates the confirm page', async () => {
    await wrap(<ConfirmSignInPage token="t" onSignedIn={() => {}} onNewLink={() => {}} />)
    expect(screen.getByRole('heading', { level: 1, name: 'Anmeldung bestätigen' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Anmelden' })).toBeInTheDocument()
  })

  it('translates the code field after requesting a link', async () => {
    vi.spyOn(api, 'requestLink').mockResolvedValue(undefined)
    await wrap(<LoginPage />)
    await userEvent.type(screen.getByLabelText('E-Mail'), 'ada@example.com')
    await userEvent.click(screen.getByRole('button', { name: 'Anmeldelink senden' }))
    expect(await screen.findByLabelText('Anmeldecode')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mit Code anmelden' })).toBeInTheDocument()
  })

  it('translates the code screen', async () => {
    vi.spyOn(api, 'confirmLink').mockResolvedValue({ status: 'code', code: '123456', device_hint: null, requested_at: '2026-12-06T10:00:00Z' })
    await wrap(<ConfirmSignInPage token="t" onSignedIn={() => {}} onNewLink={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Anmelden' }))
    expect(await screen.findByRole('heading', { name: 'Dein Anmeldecode' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Trotzdem auf diesem Gerät anmelden' })).toBeInTheDocument()
  })

  it('translates the sign-out button', async () => {
    await wrap(<SignOutButton onSignedOut={() => {}} />)
    expect(screen.getByRole('button', { name: 'Abmelden' })).toBeInTheDocument()
  })
})
