import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../../shared/i18n'
import { ShareDialog } from './ShareDialog'

afterEach(() => vi.unstubAllGlobals())

interface State {
  active: boolean
  token?: string
  failCreate?: boolean
  includeOrigin?: boolean
  failPatch?: boolean
}

function stubApi(state: State) {
  const fn = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (url !== '/api/trips/t1/share-link') return Promise.reject(new Error(`unexpected ${url}`))
    if (method === 'GET') {
      return Promise.resolve(
        Response.json({ active: state.active, created_at: state.active ? '2026-11-09T10:00:00Z' : null, include_origin: state.includeOrigin ?? false }),
      )
    }
    if (method === 'POST') {
      if (state.failCreate) {
        return Promise.resolve(Response.json({ code: 'forbidden', message: 'Only owners' }, { status: 403 }))
      }
      state.active = true
      state.includeOrigin = init?.body ? JSON.parse(init.body as string).include_origin : false
      return Promise.resolve(Response.json({ token: state.token ?? 'tok_abc', created_at: '2026-11-09T11:00:00Z' }, { status: 201 }))
    }
    if (method === 'PATCH') {
      if (state.failPatch) return Promise.resolve(Response.json({ code: 'forbidden', message: 'Only owners' }, { status: 403 }))
      state.includeOrigin = JSON.parse(init?.body as string).include_origin
      return Promise.resolve(Response.json({ active: true, created_at: '2026-11-09T10:00:00Z', include_origin: state.includeOrigin }))
    }
    if (method === 'DELETE') {
      state.active = false
      return Promise.resolve(new Response(null, { status: 204 }))
    }
    return Promise.reject(new Error(`unexpected ${method}`))
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

function renderDialog(onClose = vi.fn(), hasOrigin = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <ShareDialog tripId="t1" hasOrigin={hasOrigin} onClose={onClose} />
    </QueryClientProvider>,
  )
  return onClose
}

const calls = (fn: ReturnType<typeof stubApi>, method: string) =>
  fn.mock.calls.filter(([, init]) => ((init as RequestInit | undefined)?.method ?? 'GET') === method)

describe('ShareDialog', () => {
  it('offers to create a link when none exists', async () => {
    stubApi({ active: false })
    renderDialog()
    expect(await screen.findByRole('button', { name: 'Create link' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Revoke link' })).not.toBeInTheDocument()
  })

  it('shows the full link once after creating, with a Copy button', async () => {
    const state: State = { active: false, token: 'tok_abc' }
    stubApi(state)
    const user = userEvent.setup()
    const writeText = vi.spyOn(navigator.clipboard, 'writeText')
    renderDialog()
    await user.click(await screen.findByRole('button', { name: 'Create link' }))
    const field = await screen.findByLabelText('Share link')
    expect(field).toHaveValue(`${window.location.origin}/shared/tok_abc`)
    await user.click(screen.getByRole('button', { name: 'Copy' }))
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/shared/tok_abc`)
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument()
  })

  it('does not show the token for an existing link, only its status', async () => {
    stubApi({ active: true })
    renderDialog()
    expect(await screen.findByText(/link is active/i)).toBeInTheDocument()
    expect(screen.queryByLabelText('Share link')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create new link' })).toBeInTheDocument()
  })

  it('revokes the link', async () => {
    const state: State = { active: true }
    const fn = stubApi(state)
    const user = userEvent.setup()
    renderDialog()
    await user.click(await screen.findByRole('button', { name: 'Revoke link' }))
    expect(await screen.findByRole('button', { name: 'Create link' })).toBeInTheDocument()
    expect(calls(fn, 'DELETE')).toHaveLength(1)
  })

  it('creates a new link over an active one', async () => {
    const fn = stubApi({ active: true, token: 'tok_new' })
    const user = userEvent.setup()
    renderDialog()
    await user.click(await screen.findByRole('button', { name: 'Create new link' }))
    expect(await screen.findByLabelText('Share link')).toHaveValue(`${window.location.origin}/shared/tok_new`)
    expect(calls(fn, 'POST')).toHaveLength(1)
  })

  it('shows an error when creating fails', async () => {
    stubApi({ active: false, failCreate: true })
    const user = userEvent.setup()
    renderDialog()
    await user.click(await screen.findByRole('button', { name: 'Create link' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Only owners')
  })

  it('closes with Escape and the Done button', async () => {
    stubApi({ active: false })
    const user = userEvent.setup()
    const onClose = renderDialog()
    await screen.findByRole('button', { name: 'Create link' })
    await user.keyboard('{Escape}')
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: 'Done' }))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('traps Tab inside the dialog and returns focus to the opener on Escape', async () => {
    stubApi({ active: false })
    const user = userEvent.setup()
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const onClose = vi.fn()
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <ShareDialog tripId="t1" onClose={onClose} />
      </QueryClientProvider>,
    )
    const create = await screen.findByRole('button', { name: 'Create link' })
    const done = screen.getByRole('button', { name: 'Done' })
    done.focus()
    await user.tab()
    expect(create).toHaveFocus()
    await user.tab({ shift: true })
    expect(done).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalled()
    unmount()
    expect(opener).toHaveFocus()
    opener.remove()
  })
  it('shows a German sentence for a known API error code', async () => {
    await i18n.changeLanguage('de')
    stubApi({ active: false, failCreate: true })
    const user = userEvent.setup()
    renderDialog()
    await user.click(await screen.findByRole('button', { name: 'Link erstellen' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Dafür fehlt dir die Berechtigung.')
  })
});

describe('ShareDialog start and end switch', () => {
  it('is hidden for a trip without an origin', async () => {
    stubApi({ active: false })
    renderDialog()
    await screen.findByRole('button', { name: 'Create link' })
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it('is off by default and its value goes with the create call', async () => {
    const fn = stubApi({ active: false })
    const user = userEvent.setup()
    renderDialog(vi.fn(), true)
    const sw = await screen.findByRole('switch', { name: 'Show start and end' })
    expect(sw).not.toBeChecked()
    expect(screen.getByText(/sees this place/i)).toBeInTheDocument()
    await user.click(sw)
    await user.click(screen.getByRole('button', { name: 'Create link' }))
    await screen.findByLabelText('Share link')
    expect(JSON.parse(calls(fn, 'POST')[0][1]!.body as string)).toEqual({ include_origin: true })
  })

  it('sends PATCH with an active link and keeps the shown link', async () => {
    const fn = stubApi({ active: false, token: 'tok_abc' })
    const user = userEvent.setup()
    renderDialog(vi.fn(), true)
    await user.click(await screen.findByRole('button', { name: 'Create link' }))
    await screen.findByLabelText('Share link')
    await user.click(screen.getByRole('switch', { name: 'Show start and end' }))
    await waitFor(() => expect(calls(fn, 'PATCH')).toHaveLength(1))
    expect(JSON.parse(calls(fn, 'PATCH')[0][1]!.body as string)).toEqual({ include_origin: true })
    expect(screen.getByLabelText('Share link')).toHaveValue(`${window.location.origin}/shared/tok_abc`)
    await waitFor(() => expect(screen.getByRole('switch')).toBeChecked())
  })

  it('reflects the stored value of an active link', async () => {
    stubApi({ active: true, includeOrigin: true })
    renderDialog(vi.fn(), true)
    expect(await screen.findByRole('switch')).toBeChecked()
  })

  it('reverts and shows the error when PATCH fails', async () => {
    stubApi({ active: true, failPatch: true })
    const user = userEvent.setup()
    renderDialog(vi.fn(), true)
    await user.click(await screen.findByRole('switch'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Only owners')
    expect(screen.getByRole('switch')).not.toBeChecked()
  })
})
