import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stubApi } from '../../assistant/testUtil'
import type { Issue } from '../api'
import { i18n } from '../../../shared/i18n'
import { Warnings } from './Warnings'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const TRIP = 't1'
const EXPLAIN = `POST /api/trips/${TRIP}/feasibility/explain`
const issue: Issue = {
  severity: 'warning', day_id: 'd1', stop_id: null, code: 'weather',
  message: 'Heavy rain expected in Porto.',
}
const keys = (status: string) => () =>
  Response.json({ active_provider: 'anthropic', providers: [{ provider: 'anthropic', status, hint: null, base_url: null, model: null }] })
const explained = () =>
  Response.json({
    ai: true, fallback_reason: null,
    issues: [{ ...issue, ai_message: 'Rain is likely, <b>bring</b> a coat.', suggestion: 'Swap the beach for a museum.' }],
  })

function setup(handlers: Parameters<typeof stubApi>[0], tripId: string | undefined = TRIP) {
  const calls = stubApi(handlers)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <Warnings issues={[issue]} tripId={tripId} />
    </QueryClientProvider>,
  )
  return calls
}
const openChip = () => userEvent.click(screen.getByRole('button', { name: 'Warning: Heavy rain expected in Porto.' }))
const details = () => screen.getByRole('region', { name: 'Warning details' })

describe('Warnings', () => {
  it.each([
    ['en', 'closed', 'Check with the place'],
    ['en', 'closes_during_visit', 'Check with the place'],
    ['en', 'closed_all_day', 'Check with the place'],
    ['de', 'closed', 'Frag direkt dort nach'],
    ['de', 'closes_during_visit', 'Frag direkt dort nach'],
    ['de', 'closed_all_day', 'Frag direkt dort nach'],
    ['es', 'closed', 'Confírmalo con el lugar'],
    ['es', 'closes_during_visit', 'Confírmalo con el lugar'],
    ['es', 'closed_all_day', 'Confírmalo con el lugar'],
    ['fr', 'closed', 'Vérifie auprès du lieu'],
    ['fr', 'closes_during_visit', 'Vérifie auprès du lieu'],
    ['fr', 'closed_all_day', 'Vérifie auprès du lieu'],
  ] as const)('suggests checking with the place (%s, %s)', async (lang, code, expected) => {
    await i18n.changeLanguage(lang)
    try {
      const client = new QueryClient()
      render(
        <QueryClientProvider client={client}>
          <Warnings issues={[{ severity: 'warning', day_id: 'd1', stop_id: null, code, message: 'Museum.' }]} />
        </QueryClientProvider>,
      )
      await userEvent.click(document.querySelector<HTMLElement>('.warnings__chip')!)
      expect(document.querySelector('.warnings__fix')).toHaveTextContent(expected)
    } finally {
      await i18n.changeLanguage('en')
    }
  })

  it('renders a weather warning with its own suggested fix', async () => {
    setup({}, undefined)
    await openChip()
    expect(details()).toHaveTextContent(/forecast/i)
    expect(screen.getByText(/Suggested fix: (?!Review this part)/)).toBeInTheDocument()
  })

  it('shows the AI wording and suggestion next to the plain message, as text only', async () => {
    setup({ 'GET /api/ai-settings': keys('valid'), [EXPLAIN]: explained })
    await openChip()
    await waitFor(() => expect(details()).toHaveTextContent('Swap the beach for a museum.'))
    expect(details()).toHaveTextContent('Heavy rain expected in Porto.')
    expect(details()).toHaveTextContent('Rain is likely, <b>bring</b> a coat.')
    expect(details().querySelector('b')).toBeNull()
  })

  it.each([
    ['an invalid key', 'invalid'],
    ['no key', 'not_set'],
  ])('does not call explain with %s and keeps the plain message', async (_n, status) => {
    const calls = setup({ 'GET /api/ai-settings': keys(status), [EXPLAIN]: explained })
    await new Promise((r) => setTimeout(r, 30))
    await openChip()
    expect(calls.some((c) => c.key === EXPLAIN)).toBe(false)
    expect(details()).toHaveTextContent('Heavy rain expected in Porto.')
    expect(screen.queryByText('AI wording')).toBeNull()
  })

  it('does not call explain while offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const calls = setup({ 'GET /api/ai-settings': keys('valid'), [EXPLAIN]: explained })
    await new Promise((r) => setTimeout(r, 30))
    expect(calls.some((c) => c.key === EXPLAIN)).toBe(false)
  })

  it.each([
    ['an ai:false fallback', () => Response.json({ ai: false, fallback_reason: 'llm_error', issues: [{ ...issue, ai_message: null, suggestion: null }] })],
    ['a failing request', () => Response.json({ code: 'x', message: 'x' }, { status: 500 })],
  ])('shows the plain warning on %s', async (_n, reply) => {
    const calls = setup({ 'GET /api/ai-settings': keys('valid'), [EXPLAIN]: reply })
    await waitFor(() => expect(calls.some((c) => c.key === EXPLAIN)).toBe(true))
    await new Promise((r) => setTimeout(r, 30))
    await openChip()
    expect(details()).toHaveTextContent('Heavy rain expected in Porto.')
    expect(screen.queryByText('AI wording')).toBeNull()
  })
  it('does not re-post explain when remounted after a failure', async () => {
    const calls = stubApi({
      'GET /api/ai-settings': keys('valid'),
      [EXPLAIN]: () => Response.json({ code: 'x', message: 'x' }, { status: 500 }),
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const ui = (
      <QueryClientProvider client={client}>
        <Warnings issues={[issue]} tripId={TRIP} />
      </QueryClientProvider>
    )
    const first = render(ui)
    await waitFor(() => expect(calls.filter((c) => c.key === EXPLAIN)).toHaveLength(1))
    await new Promise((r) => setTimeout(r, 30))
    first.unmount()
    render(ui)
    await new Promise((r) => setTimeout(r, 50))
    expect(calls.filter((c) => c.key === EXPLAIN)).toHaveLength(1)
  })

  it('renders the chip text from code and params in German', async () => {
    void i18n.changeLanguage('de')
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <Warnings issues={[{ ...issue, code: 'no_overnight', message: 'Day 2 has no place to sleep.', params: { day: 2 } }]} />
      </QueryClientProvider>,
    )
    expect(screen.getByRole('button', { name: 'Warnung: Tag 2 hat keine Übernachtung.' })).toBeInTheDocument()
  })

  describe('grouping', () => {
    const many = (): Issue[] => [
      ...Array.from({ length: 19 }, (_, n): Issue => ({
        severity: 'warning', day_id: `d${n}`, stop_id: null, code: 'no_overnight',
        message: `Day ${n + 1} has no place to sleep.`, params: { day: n + 1 },
      })),
      ...(['closed', 'budget', 'ev_range', 'weather', 'day_overfull', 'drive_time_exceeded', 'unpaved_road', 'ferry_on_leg'] as const).map(
        (code, n): Issue => ({ severity: 'warning', day_id: `x${n}`, stop_id: null, code, message: `Other ${code}.` }),
      ),
    ]
    function render27() {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={client}>
          <Warnings issues={many()} />
        </QueryClientProvider>,
      )
    }

    it('shows 19 repeated warnings as one counted line and keeps the list short', () => {
      render27()
      expect(screen.getByRole('button', { name: '19 warnings: no place to sleep' })).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByRole('button', { name: /^Warning: Day 1 has no place/ })).toBeNull()
      expect(document.querySelectorAll('.warnings__chip').length).toBeLessThanOrEqual(4)
      expect(screen.getByRole('button', { name: 'Show 6 more' })).toBeInTheDocument()
    })

    it('expands a group to the single warnings with their details and fixes', async () => {
      render27()
      await userEvent.click(screen.getByRole('button', { name: '19 warnings: no place to sleep' }))
      await userEvent.click(screen.getByRole('button', { name: 'Warning: Day 3 has no place to sleep.' }))
      expect(details()).toHaveTextContent('Day 3 has no place to sleep.')
      expect(details()).toHaveTextContent('Suggested fix: Add a place to sleep')
      await userEvent.click(screen.getByRole('button', { name: 'Show 6 more' }))
      expect(screen.getByRole('button', { name: 'Warning: Other closed.' })).toBeInTheDocument()
    })

    it('shows an error line without expanding even when it comes last', () => {
      const issues: Issue[] = [
        ...(['closed', 'budget', 'ev_range', 'weather', 'day_overfull'] as const).map(
          (code, n): Issue => ({ severity: 'warning', day_id: `w${n}`, stop_id: null, code, message: `Other ${code}.` }),
        ),
        { severity: 'error', day_id: 'e1', stop_id: null, code: 'drive_time_exceeded', message: 'Day 9 drives too long.' },
      ]
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      render(
        <QueryClientProvider client={client}>
          <Warnings issues={issues} />
        </QueryClientProvider>,
      )
      expect(screen.getByRole('button', { name: 'Error: Day 9 drives too long.' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Show 3 more' })).toBeInTheDocument()
    })

    it('links the group chip to its list only while the list is rendered', async () => {
      render27()
      const group = screen.getByRole('button', { name: '19 warnings: no place to sleep' })
      expect(group).not.toHaveAttribute('aria-controls')
      await userEvent.click(group)
      const listId = group.getAttribute('aria-controls')
      expect(listId).toBeTruthy()
      expect(document.getElementById(listId!)).toHaveClass('warnings__members')
      await userEvent.click(group)
      expect(group).not.toHaveAttribute('aria-controls')
    })

    it('points Show more and Show fewer at the chips container', async () => {
      render27()
      const more = screen.getByRole('button', { name: 'Show 6 more' })
      const chipsId = more.getAttribute('aria-controls')
      expect(chipsId).toBeTruthy()
      expect(document.getElementById(chipsId!)).toHaveClass('warnings__chips')
      await userEvent.click(more)
      const fewer = screen.getByRole('button', { name: 'Show fewer' })
      expect(fewer).toHaveAttribute('aria-controls', chipsId)
      expect(document.getElementById(chipsId!)).toHaveClass('warnings__chips')
    })

    it('renders a lone warning of a kind as before', () => {
      setup({}, undefined)
      expect(screen.getByRole('button', { name: 'Warning: Heavy rain expected in Porto.' })).toBeInTheDocument()
    })

    it('counts with the plural of the language', () => {
      void i18n.changeLanguage('de')
      render27()
      expect(screen.getByRole('button', { name: '19 Warnungen: keine Übernachtung' })).toBeInTheDocument()
    })
  })
})
