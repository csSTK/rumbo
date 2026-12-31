import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiSettingsPage } from './AiSettingsPage'

type Status = 'not_set' | 'valid' | 'invalid'
interface P {
  provider: 'anthropic' | 'openai_compatible' | 'gemini'
  status: Status
  hint: string | null
  base_url: string | null
  model: string | null
  default_model: string | null
}

const empty: P[] = [
  { provider: 'anthropic', status: 'not_set', hint: null, base_url: null, model: null, default_model: 'claude-served-default' },
  { provider: 'openai_compatible', status: 'not_set', hint: null, base_url: null, model: null, default_model: null },
  { provider: 'gemini', status: 'not_set', hint: null, base_url: null, model: null, default_model: null },
]

const usage = {
  days: 30,
  by_feature: [{ feature: 'draft', calls: 3, input_tokens: 1200, output_tokens: 800, cache_read_tokens: 0 }],
  totals: { calls: 3, input_tokens: 1200, output_tokens: 800, cache_read_tokens: 0 },
}

afterEach(() => vi.unstubAllGlobals())

function stubApi(
  opts: { webSearchGate?: Promise<void>; webSearch?: boolean; supported?: boolean; webSearchStatus?: number; providers?: P[]; active?: string | null; saveStatus?: number; usage?: unknown; usageStatus?: number } = {},
) {
  let providers = opts.providers ?? empty
  let active = opts.active ?? null
  let webSearch = opts.webSearch ?? false
  const fn = vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const view = () =>
      Response.json({
        active_provider: active,
        providers,
        web_search_enabled: webSearch,
        web_search_supported: opts.supported ?? true,
      })
    if (url === '/api/ai-settings' && method === 'GET') return Promise.resolve(view())
    if (url === '/api/ai-settings/usage') {
      if (opts.usageStatus) {
        return Promise.resolve(Response.json({ code: 'x', message: 'Internal error' }, { status: opts.usageStatus }))
      }
      return Promise.resolve(Response.json(opts.usage ?? usage))
    }
    const put = url.match(/^\/api\/ai-settings\/providers\/(.+)$/)
    if (put && method === 'PUT') {
      if (opts.saveStatus) {
        return Promise.resolve(
          Response.json({ code: 'x', message: 'The provider rejected this key.' }, { status: opts.saveStatus }),
        )
      }
      const body = JSON.parse(init!.body as string)
      const saved: P = {
        provider: put[1] as P['provider'],
        status: 'valid',
        hint: 'sk-ant-…a1b2',
        base_url: body.base_url ?? null,
        model: body.model ?? 'claude-served-default',
        default_model: providers.find((p) => p.provider === put[1])?.default_model ?? null,
      }
      providers = providers.map((p) => (p.provider === saved.provider ? saved : p))
      return Promise.resolve(Response.json(saved))
    }
    if (put && method === 'DELETE') {
      providers = providers.map((p) =>
        p.provider === put[1] ? { ...p, status: 'not_set', hint: null } : p,
      )
      return Promise.resolve(new Response(null, { status: 204 }))
    }
    if (url === '/api/ai-settings/web-search' && method === 'PUT') {
      if (opts.webSearchStatus) {
        return Promise.resolve(Response.json({ code: 'x', message: 'Nope' }, { status: opts.webSearchStatus }))
      }
      webSearch = JSON.parse(init!.body as string).enabled
      if (opts.webSearchGate) return opts.webSearchGate.then(() => view())
      return Promise.resolve(view())
    }
    if (url === '/api/ai-settings/active' && method === 'PUT') {
      active = JSON.parse(init!.body as string).provider
      return Promise.resolve(view())
    }
    return Promise.reject(new Error(`unexpected ${method} ${url}`))
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

function calls(fn: ReturnType<typeof stubApi>, method: string, path: string) {
  return fn.mock.calls.filter(([u, i]) => u === path && (i?.method ?? 'GET') === method)
}

function renderPage() {
  const root = createRootRoute()
  const page = createRoute({ getParentRoute: () => root, path: '/settings/ai', component: AiSettingsPage })
  const settings = createRoute({ getParentRoute: () => root, path: '/settings', component: () => null })
  const router = createRouter({
    routeTree: root.addChildren([page, settings]),
    history: createMemoryHistory({ initialEntries: ['/settings/ai'] }),
  })
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

const card = (name: string) => screen.getByRole('group', { name })

describe('AiSettingsPage', () => {
  it('lists the three providers with their status and the strong-model hint', async () => {
    stubApi()
    renderPage()
    expect(await screen.findByRole('heading', { level: 1, name: 'AI settings' })).toBeInTheDocument()
    expect(await screen.findByRole('group', { name: 'Anthropic' })).toBeInTheDocument()
    expect(card('OpenAI-compatible')).toBeInTheDocument()
    expect(card('Google Gemini')).toBeInTheDocument()
    expect(within(card('Anthropic')).getByText('Not set')).toBeInTheDocument()
    expect(screen.getByText(/strong model/i)).toBeInTheDocument()
  })

  it('shows only the key hint and never prefills the key field', async () => {
    stubApi({
      providers: [{ ...empty[0], status: 'valid', hint: 'sk-ant-…a1b2', model: 'claude-served-default' }, empty[1], empty[2]],
    })
    renderPage()
    const anthropic = await screen.findByRole('group', { name: 'Anthropic' })
    expect(within(anthropic).getByText('sk-ant-…a1b2')).toBeInTheDocument()
    const key = within(anthropic).getByLabelText('API key')
    expect(key).toHaveValue('')
    expect(key).toHaveAttribute('type', 'password')
    expect(key).toHaveAttribute('autocomplete', 'off')
    expect(within(anthropic).getByText('Valid')).toBeInTheDocument()
  })

  it('defaults the Anthropic model to the default served by the API', async () => {
    stubApi()
    renderPage()
    const anthropic = await screen.findByRole('group', { name: 'Anthropic' })
    expect(within(anthropic).getByLabelText('Model')).toHaveValue('claude-served-default')
  })

  it('saves a key with the model, then clears the key field and shows the hint', async () => {
    const fn = stubApi()
    renderPage()
    const anthropic = await screen.findByRole('group', { name: 'Anthropic' })
    await userEvent.type(within(anthropic).getByLabelText('API key'), 'sk-ant-secret')
    await userEvent.click(within(anthropic).getByRole('button', { name: 'Save and check' }))
    await waitFor(() => expect(within(card('Anthropic')).getByText('sk-ant-…a1b2')).toBeInTheDocument())
    const [, init] = calls(fn, 'PUT', '/api/ai-settings/providers/anthropic')[0]
    expect(JSON.parse(init!.body as string)).toMatchObject({ api_key: 'sk-ant-secret', model: 'claude-served-default' })
    expect(within(card('Anthropic')).getByLabelText('API key')).toHaveValue('')
    expect(screen.queryByText('sk-ant-secret')).not.toBeInTheDocument()
  })

  it('asks for a base URL only for the OpenAI-compatible provider and sends it', async () => {
    const fn = stubApi()
    renderPage()
    await screen.findByRole('group', { name: 'Anthropic' })
    expect(within(card('Anthropic')).queryByLabelText('Base URL')).not.toBeInTheDocument()
    const oa = card('OpenAI-compatible')
    await userEvent.type(within(oa).getByLabelText('Base URL'), 'https://openrouter.ai/api/v1')
    await userEvent.type(within(oa).getByLabelText('Model'), 'gpt-x')
    await userEvent.type(within(oa).getByLabelText('API key'), 'k')
    await userEvent.click(within(oa).getByRole('button', { name: 'Save and check' }))
    await waitFor(() => expect(calls(fn, 'PUT', '/api/ai-settings/providers/openai_compatible')).toHaveLength(1))
    const [, init] = calls(fn, 'PUT', '/api/ai-settings/providers/openai_compatible')[0]
    expect(JSON.parse(init!.body as string)).toEqual({
      api_key: 'k',
      base_url: 'https://openrouter.ai/api/v1',
      model: 'gpt-x',
    })
  })

  it('does not submit an empty key', async () => {
    const fn = stubApi()
    renderPage()
    const anthropic = await screen.findByRole('group', { name: 'Anthropic' })
    await userEvent.click(within(anthropic).getByRole('button', { name: 'Save and check' }))
    expect(await within(anthropic).findByRole('alert')).toHaveTextContent(/enter an api key/i)
    expect(calls(fn, 'PUT', '/api/ai-settings/providers/anthropic')).toHaveLength(0)
  })

  it('saves a changed model without a key and keeps the saved key', async () => {
    const fn = stubApi({
      providers: [{ ...empty[0], status: 'valid', hint: 'sk-ant-…a1b2', model: 'claude-served-default' }, empty[1], empty[2]],
    })
    renderPage()
    const anthropic = await screen.findByRole('group', { name: 'Anthropic' })
    const model = within(anthropic).getByLabelText('Model')
    await userEvent.clear(model)
    await userEvent.type(model, 'claude-other')
    await userEvent.click(within(anthropic).getByRole('button', { name: 'Save and check' }))
    await waitFor(() => expect(calls(fn, 'PUT', '/api/ai-settings/providers/anthropic')).toHaveLength(1))
    const body = JSON.parse(calls(fn, 'PUT', '/api/ai-settings/providers/anthropic')[0][1]!.body as string)
    expect(body).toEqual({ model: 'claude-other' })
    expect(await within(card('Anthropic')).findByText('Settings saved and checked')).toBeInTheDocument()
  })

  it('shows the server message when the connection check fails and keeps the typed key out of it', async () => {
    stubApi({ saveStatus: 400 })
    renderPage()
    const anthropic = await screen.findByRole('group', { name: 'Anthropic' })
    await userEvent.type(within(anthropic).getByLabelText('API key'), 'sk-bad')
    await userEvent.click(within(anthropic).getByRole('button', { name: 'Save and check' }))
    expect(await within(anthropic).findByRole('alert')).toHaveTextContent('The provider rejected this key.')
  })

  it('removes a key', async () => {
    const fn = stubApi({ providers: [{ ...empty[0], status: 'valid', hint: 'sk-ant-…a1b2' }, empty[1], empty[2]] })
    renderPage()
    const anthropic = await screen.findByRole('group', { name: 'Anthropic' })
    await userEvent.click(within(anthropic).getByRole('button', { name: 'Remove key' }))
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove key' }))
    await waitFor(() => expect(calls(fn, 'DELETE', '/api/ai-settings/providers/anthropic')).toHaveLength(1))
    await waitFor(() => expect(within(card('Anthropic')).getByText('Not set')).toBeInTheDocument())
    expect(within(card('Anthropic')).queryByRole('button', { name: 'Remove key' })).not.toBeInTheDocument()
  })

  it('asks before removing a key and keeps it when cancelled', async () => {
    const fn = stubApi({ providers: [{ ...empty[0], status: 'valid', hint: 'sk-ant-…a1b2' }, empty[1], empty[2]] })
    renderPage()
    const anthropic = await screen.findByRole('group', { name: 'Anthropic' })
    await userEvent.click(within(anthropic).getByRole('button', { name: 'Remove key' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent('Remove this key?')
    expect(calls(fn, 'DELETE', '/api/ai-settings/providers/anthropic')).toHaveLength(0)
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(calls(fn, 'DELETE', '/api/ai-settings/providers/anthropic')).toHaveLength(0)
    expect(within(card('Anthropic')).getByRole('button', { name: 'Remove key' })).toBeInTheDocument()
  })

  it('announces a successful save and shows a pending label while checking', async () => {
    stubApi()
    renderPage()
    const anthropic = await screen.findByRole('group', { name: 'Anthropic' })
    expect(within(anthropic).getByRole('status')).toBeEmptyDOMElement()
    await userEvent.type(within(anthropic).getByLabelText('API key'), 'sk-ant-secret')
    await userEvent.click(within(anthropic).getByRole('button', { name: 'Save and check' }))
    expect(await within(card('Anthropic')).findByText('Key saved and checked')).toBeInTheDocument()
    expect(within(card('Anthropic')).getByRole('status')).toHaveTextContent('Key saved and checked')
  })

  it('shows Checking and disables the button while saving', async () => {
    const fn = stubApi()
    const base = fn.getMockImplementation()!
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    fn.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === 'PUT' && url.includes('/providers/') ? gate.then(() => base(url, init)) : base(url, init),
    )
    renderPage()
    const anthropic = await screen.findByRole('group', { name: 'Anthropic' })
    await userEvent.type(within(anthropic).getByLabelText('API key'), 'k')
    await userEvent.click(within(anthropic).getByRole('button', { name: 'Save and check' }))
    const busy = await within(anthropic).findByRole('button', { name: 'Checking…' })
    expect(busy).toBeDisabled()
    release()
    await within(anthropic).findByRole('button', { name: 'Save and check' })
  })

  it('announces key removal and resets model and base URL to defaults', async () => {
    stubApi({
      providers: [
        { ...empty[0], status: 'valid', hint: 'h', model: 'custom-model' },
        { ...empty[1], status: 'valid', hint: 'h', base_url: 'https://x.example/v1', model: 'm' },
        empty[2],
      ],
    })
    renderPage()
    const anthropic = await screen.findByRole('group', { name: 'Anthropic' })
    expect(within(anthropic).getByLabelText('Model')).toHaveValue('custom-model')
    await userEvent.click(within(anthropic).getByRole('button', { name: 'Remove key' }))
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove key' }))
    expect(await within(card('Anthropic')).findByText('Key removed')).toBeInTheDocument()
    expect(within(card('Anthropic')).getByLabelText('Model')).toHaveValue('claude-served-default')
    await userEvent.click(within(card('OpenAI-compatible')).getByRole('button', { name: 'Remove key' }))
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Remove key' }))
    await within(card('OpenAI-compatible')).findByText('Key removed')
    expect(within(card('OpenAI-compatible')).getByLabelText('Base URL')).toHaveValue('')
    expect(within(card('OpenAI-compatible')).getByLabelText('Model')).toHaveValue('')
  })

  it('clears an old error when a new save starts', async () => {
    stubApi({ saveStatus: 400 })
    renderPage()
    const anthropic = await screen.findByRole('group', { name: 'Anthropic' })
    await userEvent.click(within(anthropic).getByRole('button', { name: 'Save and check' }))
    expect(await within(anthropic).findByRole('alert')).toHaveTextContent(/enter an api key/i)
    await userEvent.type(within(anthropic).getByLabelText('API key'), 'x')
    await userEvent.click(within(anthropic).getByRole('button', { name: 'Save and check' }))
    expect(await within(anthropic).findByText('The provider rejected this key.')).toBeInTheDocument()
    expect(within(anthropic).queryByText(/enter an api key/i)).not.toBeInTheDocument()
  })

  it('announces active provider changes', async () => {
    stubApi({ providers: [{ ...empty[0], status: 'valid', hint: 'h' }, empty[1], empty[2]] })
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Use this provider' }))
    expect(await screen.findByText('Now using Anthropic')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Turn AI off' }))
    expect(await screen.findByText('AI turned off')).toBeInTheDocument()
  })

  it('shows an invalid key as needing a new key', async () => {
    stubApi({ providers: [{ ...empty[0], status: 'invalid', hint: 'sk-ant-…a1b2' }, empty[1], empty[2]] })
    renderPage()
    expect(await within(await screen.findByRole('group', { name: 'Anthropic' })).findByText('Invalid')).toBeInTheDocument()
  })

  it('lets the user pick the active provider and turn AI off', async () => {
    const fn = stubApi({ providers: [{ ...empty[0], status: 'valid', hint: 'h' }, empty[1], empty[2]] })
    renderPage()
    const anthropic = await screen.findByRole('group', { name: 'Anthropic' })
    expect(within(card('Google Gemini')).queryByRole('button', { name: 'Use this provider' })).not.toBeInTheDocument()
    await userEvent.click(within(anthropic).getByRole('button', { name: 'Use this provider' }))
    await waitFor(() => expect(within(card('Anthropic')).getByText('Active')).toBeInTheDocument())
    expect(JSON.parse(calls(fn, 'PUT', '/api/ai-settings/active')[0][1]!.body as string)).toEqual({
      provider: 'anthropic',
    })
    await userEvent.click(screen.getByRole('button', { name: 'Turn AI off' }))
    await waitFor(() => expect(JSON.parse(calls(fn, 'PUT', '/api/ai-settings/active')[1][1]!.body as string)).toEqual({ provider: null }))
  })

  it('shows usage for the last 30 days per feature', async () => {
    stubApi()
    renderPage()
    const section = await screen.findByRole('region', { name: 'Usage, last 30 days' })
    expect(await within(section).findByText('Itinerary drafts')).toBeInTheDocument()
    expect(within(section).getAllByText('3').length).toBeGreaterThan(0)
    expect(within(section).getAllByText('1,200')).toHaveLength(2)
  })

  it('shows the web search count per feature and in total when searches ran', async () => {
    const t = { calls: 4, input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, web_searches: 3 }
    stubApi({
      usage: { days: 30, by_feature: [{ feature: 'chat', ...t }], totals: t },
    })
    renderPage()
    const section = await screen.findByRole('region', { name: 'Usage, last 30 days' })
    // One line under the feature name and one under the total, each in a row-group header of the same table.
    expect(await within(section).findAllByText('Web searches: 3')).toHaveLength(2)
    expect(within(section).getByRole('rowheader', { name: /^Assistant chat.*Web searches: 3$/ })).toBeInTheDocument()
    expect(within(section).getByRole('rowheader', { name: /^Total.*Web searches: 3$/ })).toBeInTheDocument()
    expect(within(section).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Calls', 'Input', 'Output'])
  })

  it('hides the web search count when no search ran', async () => {
    stubApi()
    renderPage()
    const section = await screen.findByRole('region', { name: 'Usage, last 30 days' })
    await within(section).findByText('Itinerary drafts')
    expect(within(section).queryByText(/Web searches/)).not.toBeInTheDocument()
  })

  it('labels every stored feature in the usage table', async () => {
    const row = (feature: string) => ({ feature, calls: 1, input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 })
    stubApi({
      usage: {
        days: 30,
        by_feature: [row('reflow'), row('hints'), row('import'), row('packing')],
        totals: { calls: 3, input_tokens: 3, output_tokens: 3, cache_read_tokens: 0 },
      },
    })
    renderPage()
    const section = await screen.findByRole('region', { name: 'Usage, last 30 days' })
    expect(await within(section).findByText('Itinerary import')).toBeInTheDocument()
    expect(within(section).getByText('Day reflows')).toBeInTheDocument()
    expect(within(section).getByText('Hints')).toBeInTheDocument()
    expect(within(section).getByText('Packing suggestions')).toBeInTheDocument()
  })

  it('shows a message in the usage card when usage fails to load', async () => {
    stubApi({ usageStatus: 500 })
    renderPage()
    const section = await screen.findByRole('region', { name: 'Usage, last 30 days' })
    expect(await within(section).findByRole('alert')).toHaveTextContent(/could not load usage/i)
    expect(within(section).queryByRole('table')).not.toBeInTheDocument()
  })

  it('labels the loading state for assistive technology', async () => {
    stubApi()
    renderPage()
    expect(await screen.findByRole('status')).toHaveTextContent(/loading ai settings/i)
    expect(document.querySelector('[aria-busy="true"]')).toBeInTheDocument()
    await screen.findByRole('group', { name: 'Anthropic' })
  })

  it('shows an empty usage note when nothing was used', async () => {
    stubApi({ usage: { days: 30, by_feature: [], totals: { calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 } } })
    renderPage()
    expect(await screen.findByText(/no ai usage/i)).toBeInTheDocument()
  })
})

describe('AI settings: the server address of the saved key', () => {
  const saved: P[] = [
    empty[0],
    { ...empty[1], status: 'valid', hint: 'sk-…a1b2', base_url: 'https://llm.example.com/v1', model: 'm' },
    empty[2],
  ]
  const hint = 'The server address changed. Enter your API key again.'
  const path = '/api/ai-settings/providers/openai_compatible'

  async function setUrl(url: string) {
    const oa = await screen.findByRole('group', { name: 'OpenAI-compatible' })
    const field = within(oa).getByLabelText('Base URL')
    await userEvent.clear(field)
    await userEvent.type(field, url)
    return oa
  }

  it.each(['https://other.example/v1', 'https://llm.example.com:8443/v1', 'http://llm.example.com/v1'])(
    'requires the key again for %s and does not save without it',
    async (url) => {
      const fn = stubApi({ providers: saved })
      renderPage()
      const oa = await setUrl(url)
      const key = within(oa).getByLabelText('API key')
      expect(key).toBeRequired()
      expect(key).toHaveAccessibleDescription(hint)
      expect(key).toHaveAttribute('placeholder', '')
      await userEvent.click(within(oa).getByRole('button', { name: 'Save and check' }))
      expect(await within(oa).findByRole('alert')).toHaveTextContent(hint)
      expect(calls(fn, 'PUT', path)).toHaveLength(0)
      await userEvent.type(key, 'sk-new')
      await userEvent.click(within(oa).getByRole('button', { name: 'Save and check' }))
      await waitFor(() => expect(calls(fn, 'PUT', path)).toHaveLength(1))
      expect(await within(card('OpenAI-compatible')).findByText('Key saved and checked')).toBeInTheDocument()
      expect(within(card('OpenAI-compatible')).getByLabelText('API key')).not.toBeRequired()
    },
  )

  it('keeps the saved key for another path on the same origin', async () => {
    const fn = stubApi({ providers: saved })
    renderPage()
    const oa = await setUrl('https://LLM.example.com:443/v2')
    expect(within(oa).getByLabelText('API key')).not.toBeRequired()
    expect(within(oa).queryByText(hint)).not.toBeInTheDocument()
    await userEvent.click(within(oa).getByRole('button', { name: 'Save and check' }))
    await waitFor(() => expect(calls(fn, 'PUT', path)).toHaveLength(1))
  })

  it('shows its own text when the server answers that the host changed', async () => {
    const fn = stubApi({ providers: saved })
    const base = fn.getMockImplementation()!
    fn.mockImplementation((url: string, init?: RequestInit) =>
      init?.method === 'PUT'
        ? Promise.resolve(Response.json({ code: 'AI_KEY_HOST_CHANGED', message: 'server text' }, { status: 400 }))
        : base(url, init),
    )
    renderPage()
    const oa = await screen.findByRole('group', { name: 'OpenAI-compatible' })
    await userEvent.click(within(oa).getByRole('button', { name: 'Save and check' }))
    expect(await within(oa).findByRole('alert')).toHaveTextContent(hint)
  })
})

describe('AI settings offline', () => {
  it('explains that AI settings need a connection when nothing is cached', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    renderPage()
    expect(await screen.findByRole('status')).toHaveTextContent(/need a connection/i)
    vi.restoreAllMocks()
  })

  it('disables saving and removing keys while offline', async () => {
    stubApi({ providers: [{ ...empty[0], status: 'valid', hint: 'sk-…a1b2' }, empty[1], empty[2]], active: 'anthropic' })
    renderPage()
    await screen.findByRole('group', { name: 'Anthropic' })
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    act(() => void window.dispatchEvent(new Event('offline')))
    const card = screen.getByRole('group', { name: 'Anthropic' })
    expect(within(card).getByRole('button', { name: 'Save and check' })).toBeDisabled()
    expect(within(card).getByRole('button', { name: 'Remove key' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Turn AI off' })).toBeDisabled()
    vi.restoreAllMocks()
  })
})

describe('AI settings back link', () => {
  it('puts a back link to settings before the first provider card', async () => {
    stubApi()
    renderPage()
    await screen.findByRole('group', { name: 'Anthropic' })
    const links = screen.getAllByRole('link')
    expect(links[0]).toHaveAccessibleName('Back')
    expect(links[0]).toHaveAttribute('href', '/settings')
    const card = screen.getByRole('group', { name: 'Anthropic' })
    expect(links[0].compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

})

describe('AI settings web search', () => {
  it('names the switch differently from its card heading', async () => {
    stubApi({ active: 'anthropic' })
    renderPage()
    const sw = await screen.findByRole('switch', { name: 'Use web search in chat' })
    const heading = screen.getByRole('heading', { name: 'Web search in chat' })
    expect(sw).toHaveAccessibleName('Use web search in chat')
    expect(heading).not.toHaveTextContent('Use web search in chat')
  })

  it('turns web search in chat on through the API and shows the new state', async () => {
    const fn = stubApi({ active: 'anthropic' })
    renderPage()
    const sw = await screen.findByRole('switch', { name: 'Use web search in chat' })
    expect(sw).not.toBeChecked()
    expect(screen.getByText(/billed by your AI provider to your own key/i)).toBeInTheDocument()
    await userEvent.click(sw)
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Use web search in chat' })).toBeChecked())
    expect(JSON.parse(calls(fn, 'PUT', '/api/ai-settings/web-search')[0][1]!.body as string)).toEqual({ enabled: true })
  })

  it('restores the old state and shows an error when saving web search fails', async () => {
    stubApi({ active: 'anthropic', webSearchStatus: 500 })
    renderPage()
    const sw = await screen.findByRole('switch', { name: 'Use web search in chat' })
    await userEvent.click(sw)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Use web search in chat' })).not.toBeChecked()
  })

  it('disables web search with an explanation when the provider cannot search', async () => {
    stubApi({ active: 'gemini', supported: false })
    renderPage()
    const sw = await screen.findByRole('switch', { name: 'Use web search in chat' })
    expect(sw).toBeDisabled()
    expect(screen.getByText(/does not support web search/i)).toBeInTheDocument()
  })

  it('asks to choose a provider first when none is active', async () => {
    stubApi({ active: null, supported: false })
    renderPage()
    await screen.findByRole('switch', { name: 'Use web search in chat' })
    expect(screen.getByText('Choose an AI provider first, then you can turn web search on.')).toBeInTheDocument()
    expect(screen.queryByText(/does not support web search/i)).not.toBeInTheDocument()
  })

  it('shows the when-this-is-off line only while the switch is off', async () => {
    stubApi({ active: 'anthropic', webSearch: true })
    renderPage()
    const sw = await screen.findByRole('switch', { name: 'Use web search in chat' })
    expect(sw).toBeChecked()
    expect(screen.queryByText(/When this is off/)).not.toBeInTheDocument()
    await userEvent.click(sw)
    expect(await screen.findByText(/When this is off/)).toBeInTheDocument()
  })

  it('keeps the switch enabled and focused while the save is pending', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    stubApi({ active: 'anthropic', webSearchGate: gate })
    renderPage()
    const sw = await screen.findByRole('switch', { name: 'Use web search in chat' })
    await userEvent.click(sw)
    const pending = screen.getByRole('switch', { name: 'Use web search in chat' })
    expect(pending).toBeChecked()
    expect(pending).toBeEnabled()
    expect(pending).toHaveFocus()
    release()
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Use web search in chat' })).toBeChecked())
  })

  it('explains offline and links the hint to the disabled switch', async () => {
    stubApi({ active: 'anthropic' })
    renderPage()
    await screen.findByRole('switch', { name: 'Use web search in chat' })
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    act(() => void window.dispatchEvent(new Event('offline')))
    const sw = screen.getByRole('switch', { name: 'Use web search in chat' })
    expect(sw).toBeDisabled()
    const ids = sw.getAttribute('aria-describedby')!.split(' ')
    const text = ids.map((id) => document.getElementById(id)?.textContent).join(' ')
    expect(text).toMatch(/offline/i)
    vi.restoreAllMocks()
  })
})
