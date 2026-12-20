import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'

// The mock wraps what it returns; a plain delegate keeps a rejection from counting as unhandled.
const calls = vi.hoisted(() => ({ run: (): Promise<void> => Promise.resolve() }))
const restartShell = vi.hoisted(() => vi.fn())

vi.mock('../../shared/native/serverUrl', () => ({
  restartShell: () => {
    restartShell()
    return calls.run()
  },
}))
vi.mock('./ServerSetupPage', () => ({
  ServerSetupPage: ({ onCancel }: { onCancel?: () => void }) => (
    <div>
      <p>server setup</p>
      <button onClick={onCancel}>Back</button>
    </div>
  ),
}))

import { ServerUnreachablePage } from './ServerUnreachablePage'

beforeEach(() => {
  restartShell.mockReset()
  calls.run = () => Promise.resolve()
})

describe('ServerUnreachablePage', () => {
  it('names the stored server host and says the app needs it once for offline use', async () => {
    await renderWithI18n(<ServerUnreachablePage host="rumbo.example.org" />)
    expect(screen.getByRole('heading', { name: "Can't reach your server" })).toBeInTheDocument()
    expect(screen.getByText('Rumbo could not load from rumbo.example.org.')).toBeInTheDocument()
    expect(screen.getByText(/needs to reach this server once before it works offline/)).toBeInTheDocument()
  })

  it('still renders without a host', async () => {
    await renderWithI18n(<ServerUnreachablePage host={null} />)
    expect(screen.getByText('Rumbo could not load from your server.')).toBeInTheDocument()
  })

  it('calls restartShell once on Retry and shows a busy state while it runs', async () => {
    let finish: () => void = () => undefined
    calls.run = () => new Promise<void>((resolve) => (finish = resolve))
    await renderWithI18n(<ServerUnreachablePage host="rumbo.example.org" />)
    expect(screen.getByRole('status')).toBeEmptyDOMElement() // the live region exists before it changes
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    const busy = await screen.findByRole('button', { name: 'Connecting…' })
    expect(busy).toHaveAttribute('aria-disabled', 'true')
    expect(busy).toHaveFocus() // stays focusable, so a screen reader user is not thrown out of the button
    expect(screen.getByRole('status')).toHaveTextContent('Connecting…')
    await userEvent.click(busy)
    expect(restartShell).toHaveBeenCalledTimes(1)
    finish()
  })

  it('becomes usable again when the restart fails', async () => {
    let fail: (error: Error) => void = () => undefined
    calls.run = () => new Promise<void>((_, reject) => (fail = reject))
    await renderWithI18n(<ServerUnreachablePage host="rumbo.example.org" />)
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await screen.findByRole('button', { name: 'Connecting…' })
    fail(new Error('no shell'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled())
  })

  it('switches to the first-run server screen on Change server without restarting', async () => {
    await renderWithI18n(<ServerUnreachablePage host="rumbo.example.org" />)
    await userEvent.click(screen.getByRole('button', { name: 'Change server' }))
    expect(screen.getByText('server setup')).toBeInTheDocument()
    expect(restartShell).not.toHaveBeenCalled()
  })

  it('returns from Change server to the unreachable screen with Retry', async () => {
    await renderWithI18n(<ServerUnreachablePage host="rumbo.example.org" />)
    await userEvent.click(screen.getByRole('button', { name: 'Change server' }))
    await userEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(screen.queryByText('server setup')).not.toBeInTheDocument()
  })
})
