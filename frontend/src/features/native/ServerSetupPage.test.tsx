import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'

const validate = vi.hoisted(() => vi.fn())
const setServerUrl = vi.hoisted(() => vi.fn(async () => undefined))
const shell = vi.hoisted(() => ({ domains: [] as string[] }))

vi.mock('./validateServer', () => ({ validateServer: validate }))
vi.mock('../../shared/native/serverUrl', () => ({ setServerUrl }))
vi.mock('../../shared/native/shellInfo', () => ({
  getShellInfo: async () => ({ platform: 'ios', debuggable: false, allowedDomains: shell.domains }),
}))

import { ServerSetupPage } from './ServerSetupPage'

beforeEach(() => {
  validate.mockReset()
  setServerUrl.mockClear()
  shell.domains = []
})

describe('ServerSetupPage', () => {
  it('stores the server and restarts only after a successful check', async () => {
    validate.mockResolvedValue({ ok: true, origin: 'https://rumbo.example.org' })
    await renderWithI18n(<ServerSetupPage />)
    await userEvent.type(screen.getByLabelText('Server address'), 'rumbo.example.org')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(setServerUrl).toHaveBeenCalledWith('https://rumbo.example.org'))
    expect(validate).toHaveBeenCalledWith('rumbo.example.org')
  })

  it('shows the error inline, keeps the input and stores nothing when the check fails', async () => {
    validate.mockResolvedValue({ ok: false, error: 'not_rumbo' })
    await renderWithI18n(<ServerSetupPage />)
    await userEvent.type(screen.getByLabelText('Server address'), 'example.org')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect((await screen.findByRole('alert')).textContent).toBe('That address does not belong to a Rumbo server.')
    expect(screen.getByLabelText('Server address')).toHaveValue('example.org')
    expect(setServerUrl).not.toHaveBeenCalled()
  })

  it('shows a save error when storing the server fails', async () => {
    validate.mockResolvedValue({ ok: true, origin: 'https://rumbo.example.org' })
    setServerUrl.mockRejectedValueOnce(new Error('boom'))
    await renderWithI18n(<ServerSetupPage />)
    await userEvent.type(screen.getByLabelText('Server address'), 'rumbo.example.org')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be saved')
  })

  it('announces the check through a status region that exists before it changes and keeps the button focusable', async () => {
    let finish: (value: { ok: false; error: 'not_rumbo' }) => void = () => undefined
    validate.mockReturnValue(new Promise((resolve) => (finish = resolve)))
    await renderWithI18n(<ServerSetupPage />)
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    await userEvent.type(screen.getByLabelText('Server address'), 'example.org')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    const busy = await screen.findByRole('button', { name: 'Checking…' })
    expect(busy).toHaveAttribute('aria-disabled', 'true')
    expect(busy).toHaveFocus()
    expect(screen.getByRole('status')).toHaveTextContent('Checking…')
    await userEvent.click(busy)
    expect(validate).toHaveBeenCalledTimes(1)
    finish({ ok: false, error: 'not_rumbo' })
    await screen.findByRole('alert')
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('names the allowed domains of an iOS build', async () => {
    shell.domains = ['rumbo.example.org']
    await renderWithI18n(<ServerSetupPage />)
    expect(await screen.findByText('This app connects only to: rumbo.example.org')).toBeInTheDocument()
  })

  it('says an iOS build without server domains cannot connect', async () => {
    validate.mockResolvedValue({ ok: false, error: 'no_server_domains' })
    await renderWithI18n(<ServerSetupPage />)
    await userEvent.type(screen.getByLabelText('Server address'), 'rumbo.example.org')
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This app build has no server domains configured.')
    expect(setServerUrl).not.toHaveBeenCalled()
  })

  it('is in German for a German user', async () => {
    await renderWithI18n(<ServerSetupPage />, { language: 'de' })
    expect(screen.getByRole('button', { name: 'Verbinden' })).toBeInTheDocument()
  })

  it('has no Back button without onCancel and a working one with it', async () => {
    const { unmount } = await renderWithI18n(<ServerSetupPage />)
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument()
    unmount()
    const onCancel = vi.fn()
    await renderWithI18n(<ServerSetupPage onCancel={onCancel} />)
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })
})
