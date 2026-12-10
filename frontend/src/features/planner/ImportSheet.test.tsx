import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../../shared/i18n'
import { stubApi } from '../assistant/testUtil'
import { ImportSheet } from './ImportSheet'
import { run, TRIP } from './testUtil'

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await i18n.changeLanguage('en')
})

const settings = (status: string, active: string | null = 'anthropic') => () =>
  Response.json({ active_provider: active, providers: [{ provider: 'anthropic', status, hint: null, base_url: null, model: null }] })
const RUNS = `GET /api/trips/${TRIP}/planner-runs`
const IMPORT = `POST /api/trips/${TRIP}/planner-runs/import`
const importRun = (over = {}) => run({ id: 'i1', kind: 'import', prompt: '', ...over })

async function setup(handlers: Parameters<typeof stubApi>[0], opts: { canEdit?: boolean; preview?: (m: unknown) => void; form?: boolean } = {}) {
  const calls = stubApi({ 'GET /api/ai-settings': settings('valid'), [RUNS]: () => Response.json([]), ...handlers })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={client}>
        <ImportSheet tripId={TRIP} canEdit={opts.canEdit ?? true} onClose={() => {}} onPreview={opts.preview ?? (() => {})} />
      </QueryClientProvider>
    ),
  })
  const router = createRouter({
    routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: '/settings/ai' })]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  render(<RouterProvider router={router} />)
  await screen.findByRole('region')
  if (opts.form ?? true) await screen.findByRole('button', { name: /^(Import|Importieren)$/ })
  return calls
}

const box = () => screen.findByRole('textbox', { name: 'Your plan' })

describe('ImportSheet', () => {
  it('starts an import with the pasted text as JSON', async () => {
    const started = importRun({ status: 'running', proposal: null })
    let list: unknown[] = []
    const calls = await setup({
      [RUNS]: () => Response.json(list),
      [IMPORT]: () => {
        list = [started]
        return Response.json(started, { status: 201 })
      },
    })
    await userEvent.type(await box(), 'Day 1 Lisbon')
    await userEvent.click(screen.getByRole('button', { name: 'Import' }))
    await waitFor(() => expect(calls.some((c) => c.key === IMPORT)).toBe(true))
    const call = calls.find((c) => c.key === IMPORT)!
    expect(JSON.parse(String(call.init?.body))).toEqual({ text: 'Day 1 Lisbon' })
    expect(await screen.findByRole('status', { name: 'Reading your plan' })).toBeInTheDocument()
  })

  it('uploads a chosen file as multipart instead of text', async () => {
    const started = importRun({ status: 'running', proposal: null, prompt: 'plan.pdf' })
    let list: unknown[] = []
    const calls = await setup({
      [RUNS]: () => Response.json(list),
      [IMPORT]: () => {
        list = [started]
        return Response.json(started, { status: 201 })
      },
    })
    const file = new File(['%PDF-1.4'], 'plan.pdf', { type: 'application/pdf' })
    await userEvent.upload(screen.getByLabelText('Or choose a file'), file)
    expect(screen.queryByRole('textbox', { name: 'Your plan' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Import' }))
    await waitFor(() => expect(calls.some((c) => c.key === IMPORT)).toBe(true))
    const body = calls.find((c) => c.key === IMPORT)!.init?.body as FormData
    expect(body).toBeInstanceOf(FormData)
    expect((body.get('file') as File).name).toBe('plan.pdf')
  })

  it('sends nothing and asks for input when text and file are empty', async () => {
    const calls = await setup({})
    await userEvent.click(screen.getByRole('button', { name: 'Import' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Paste some text or choose a file first.')
    expect(calls.some((c) => c.key === IMPORT)).toBe(false)
  })

  it('shows the too-long error instead of truncating a long paste', async () => {
    const calls = await setup({})
    const box = await screen.findByRole('textbox', { name: 'Your plan' })
    await userEvent.click(box)
    await userEvent.paste('x'.repeat(60_001))
    expect(box).toHaveValue('x'.repeat(60_001))
    await userEvent.click(screen.getByRole('button', { name: 'Import' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This text is too long. Shorten it or split it into parts.')
    expect(calls.some((c) => c.key === IMPORT)).toBe(false)
  })

  it('shows a catalogued fallback when the start request fails without an API error', async () => {
    await setup({ [IMPORT]: () => Promise.reject(new TypeError('Failed to fetch')) })
    await userEvent.type(await box(), 'x')
    await userEvent.click(screen.getByRole('button', { name: 'Import' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not start the import.')
  })

  it('labels the file control, links its hint and names the file on Remove', async () => {
    await setup({})
    const input = screen.getByLabelText('Or choose a file')
    expect(input).toHaveAccessibleDescription(/selectable text, up to 4 MB/)
    await userEvent.upload(input, new File(['x'], 'plan.md', { type: 'text/markdown' }))
    expect(screen.getByRole('button', { name: 'Remove file plan.md' })).toBeInTheDocument()
  })

  it('does not upload a file over the size limit', async () => {
    const calls = await setup({})
    const big = new File(['x'], 'big.txt', { type: 'text/plain' })
    Object.defineProperty(big, 'size', { value: 5 * 1024 * 1024 })
    await userEvent.upload(screen.getByLabelText('Or choose a file'), big)
    await userEvent.click(screen.getByRole('button', { name: 'Import' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This file is too large. The limit is 4 MB.')
    expect(calls.some((c) => c.key === IMPORT)).toBe(false)
  })

  it.each([
    [415, 'import_file_unsupported', 'Only .txt, .md and PDF files can be imported.'],
    [413, 'import_file_too_large', 'This file is too large. The limit is 4 MB.'],
    [413, 'import_text_too_long', 'This text is too long. Shorten it or split it into parts.'],
    [422, 'import_pdf_encrypted', 'This PDF is password protected and cannot be read.'],
    [422, 'import_pdf_invalid', 'This PDF could not be read.'],
    [422, 'import_pdf_no_text', 'This PDF has no text to read (a scan?). Rumbo does not read scanned pages.'],
    [422, 'import_pdf_too_many_pages', 'This PDF has too many pages. Import a shorter part of it.'],
    [429, 'AI_DAILY_LIMIT', 'Daily limit for this AI feature reached. Try again tomorrow.'],
    [409, 'conflict', 'Two imports are already running.'],
  ])('shows the text for %s %s', async (status, code, text) => {
    await setup({ [IMPORT]: () => Response.json({ code, message: 'Two imports are already running.' }, { status }) })
    await userEvent.type(await box(), 'x')
    await userEvent.click(screen.getByRole('button', { name: 'Import' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(text)
  })

  it('shows the German error text', async () => {
    await i18n.changeLanguage('de')
    await setup({ [IMPORT]: () => Response.json({ code: 'import_pdf_no_text', message: 'x' }, { status: 422 }) })
    await userEvent.type(await screen.findByRole('textbox', { name: 'Dein Plan' }), 'x')
    await userEvent.click(screen.getByRole('button', { name: 'Importieren' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Dieses PDF enthält keinen lesbaren Text')
  })

  it('reviews a proposed import in the draft view and previews it on the map', async () => {
    const preview = vi.fn()
    await setup({ [RUNS]: () => Response.json([importRun()]) }, { preview, form: false })
    expect(await screen.findByText('Lisbon to Sintra')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Apply all' })).toBeInTheDocument()
    await waitFor(() => expect(preview).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ proposed: true })])))
  })

  it('shows a failed import with its error and keeps drafts out of the list', async () => {
    await setup({
      [RUNS]: () =>
        Response.json([
          importRun({ status: 'failed', proposal: null, error: 'The import took too long. Try again.', error_code: 'timeout' }),
          run({ id: 'd1', kind: 'draft', prompt: 'a draft prompt' }),
        ]),
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('The import took too long. Try again.')
    expect(screen.queryByText('a draft prompt')).toBeNull()
  })

  it('explains the missing AI key instead of showing the form', async () => {
    await setup({ 'GET /api/ai-settings': settings('not_set', null) }, { form: false })
    expect(await screen.findByText(/Importing needs your own AI key/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open AI settings' })).toHaveAttribute('href', '/settings/ai')
    expect(screen.queryByRole('textbox', { name: 'Your plan' })).toBeNull()
  })

  it('shows no form to a viewer', async () => {
    await setup({}, { canEdit: false, form: false })
    expect(screen.queryByRole('textbox', { name: 'Your plan' })).toBeNull()
  })

  it('needs a connection', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await setup({}, { form: false })
    expect(screen.getByText('Importing a plan needs a connection.')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Your plan' })).toBeNull()
  })
})
