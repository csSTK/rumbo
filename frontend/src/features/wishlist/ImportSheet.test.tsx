import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { i18n } from '../../shared/i18n'
import { ImportButton } from './ImportSheet'

const TRIP = '11111111-1111-4111-8111-111111111111'

const ROWS = [
  { index: 0, name: 'Cafe A Brasileira', note: 'Coffee', status: 'matched',
    candidate: { place_id: 'p-cafe', name: 'A Brasileira', longitude: -9.14, latitude: 38.71, address: 'Rua Garrett, Lisbon' } },
  { index: 1, name: 'Castelo', note: null, status: 'duplicate',
    candidate: { place_id: 'p-castle', name: 'Castelo de Sao Jorge', longitude: -9.13, latitude: 38.71, address: null } },
  { index: 2, name: 'Secret beach', note: 'Ask locals', status: 'unmatched', candidate: null },
  { index: 3, name: 'Viewpoint', note: null, status: 'matched',
    candidate: { place_id: null, name: 'Viewpoint', longitude: -9.1, latitude: 38.7, address: null } },
]
const HIT = {
  id: 'p-beach', name: 'Praia do Guincho', longitude: -9.47, latitude: 38.73, address: 'Cascais', country_code: 'PT',
  timezone: 'Europe/Lisbon', category: null,
}

interface Call { url: string; method: string; body: BodyInit | null | undefined }
let calls: Call[]
let previewResult: () => Response
let commitResult: () => Response

beforeEach(async () => {
  await i18n.changeLanguage('en')
  calls = []
  previewResult = () => Response.json({ rows: ROWS, place_quota_remaining: 200 })
  commitResult = () => Response.json([])
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body })
    if (url.endsWith('/wishlist/import/preview')) return Promise.resolve(previewResult())
    if (url.endsWith('/wishlist/import')) return Promise.resolve(commitResult())
    if (url.startsWith('/api/places/search')) return Promise.resolve(Response.json([HIT]))
    return Promise.reject(new Error(`unexpected ${url}`))
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function setOnline(online: boolean) {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(online)
  act(() => void window.dispatchEvent(new Event(online ? 'online' : 'offline')))
}

function renderButton() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ImportButton tripId={TRIP} near={[-9.14, 38.72]} bbox={null} />
    </QueryClientProvider>,
  )
}

async function upload(user: ReturnType<typeof userEvent.setup>, file = new File(['x'], 'Saved.csv', { type: 'text/csv' })) {
  await user.click(screen.getByRole('button', { name: 'Import from Google Maps' }))
  await user.upload(screen.getByTestId('wishlist-import-file'), file)
}

const commits = () => calls.filter((c) => c.method === 'POST' && c.url === `/api/trips/${TRIP}/wishlist/import`)
const row = (name: string) => screen.getByRole('listitem', { name })

const FLAGGED = [
  { index: 0, name: 'Cafe A Brasileira', note: null, status: 'matched', distance_km: 2, flag: null,
    candidate: { place_id: 'p-cafe', name: 'A Brasileira', longitude: -9.14, latitude: 38.71, address: 'Rua Garrett, Lisbon' } },
  { index: 1, name: 'Eiffel Tower', note: null, status: 'matched', distance_km: 640, flag: 'far',
    candidate: { place_id: 'p-eiffel', name: 'Eiffel Tower', longitude: 2.29, latitude: 48.85, address: 'Paris' } },
  { index: 2, name: 'Bar', note: null, status: 'matched', distance_km: 3, flag: 'unsure',
    candidate: { place_id: 'p-bar', name: 'Bar Central', longitude: -9.1, latitude: 38.7, address: null } },
]

describe('ImportButton', () => {
  it('drops the flag once Find replaces the candidate, and shows far without a distance', async () => {
    previewResult = () => Response.json({ rows: [{ ...FLAGGED[1], status: 'unmatched', candidate: null }, { ...FLAGGED[2], flag: 'far', distance_km: null }], place_quota_remaining: 200 })
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Bar' })
    expect(within(row('Bar')).getByText('Far from your trip')).toBeInTheDocument()
    await user.click(within(row('Eiffel Tower')).getByRole('button', { name: 'Find' }))
    await user.click(await screen.findByRole('button', { name: 'Use Praia do Guincho' }))
    expect(within(row('Eiffel Tower')).queryByText(/Far from your trip|Check this match/)).toBeNull()
    expect(within(row('Eiffel Tower')).getByRole('checkbox')).toBeChecked()
  })

  it('starts far and unsure matches unticked with a flag, and lets the user tick them', async () => {
    previewResult = () => Response.json({ rows: FLAGGED, place_quota_remaining: 200 })
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Eiffel Tower' })
    expect(within(row('Cafe A Brasileira')).getByRole('checkbox')).toBeChecked()
    expect(within(row('Cafe A Brasileira')).queryByText(/Far from your trip|Check this match/)).toBeNull()
    expect(within(row('Eiffel Tower')).getByRole('checkbox')).not.toBeChecked()
    expect(within(row('Eiffel Tower')).getByText('Far from your trip, 640 km')).toBeInTheDocument()
    expect(within(row('Bar')).getByRole('checkbox')).not.toBeChecked()
    expect(within(row('Bar')).getByText('Check this match')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add 1 place' })).toBeEnabled()
    await user.click(within(row('Eiffel Tower')).getByRole('checkbox'))
    expect(screen.getByRole('button', { name: 'Add 2 places' })).toBeEnabled()
  })

  it('is disabled with a hint offline', () => {
    setOnline(false)
    renderButton()
    expect(screen.getByRole('button', { name: 'Import from Google Maps' })).toBeDisabled()
    expect(screen.getByText('Importing needs a connection.')).toBeInTheDocument()
  })

  it('explains how to get the export and accepts csv and kml', async () => {
    const user = userEvent.setup()
    renderButton()
    await user.click(screen.getByRole('button', { name: 'Import from Google Maps' }))
    expect(screen.getByText(/Google Takeout/)).toBeInTheDocument()
    expect(screen.getByTestId('wishlist-import-file')).toHaveAttribute('accept', '.csv,.kml')
  })

  it('shows matched, duplicate and unmatched rows with the right default selection', async () => {
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Cafe A Brasileira' })
    expect(within(row('Cafe A Brasileira')).getByRole('checkbox')).toBeChecked()
    expect(within(row('Cafe A Brasileira')).getByText('Rua Garrett, Lisbon')).toBeInTheDocument()
    expect(within(row('Castelo')).getByRole('checkbox')).not.toBeChecked()
    expect(within(row('Castelo')).getByText('Already saved')).toBeInTheDocument()
    expect(within(row('Secret beach')).getByRole('checkbox')).toBeDisabled()
    expect(within(row('Secret beach')).getByText('Not found')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add 2 places' })).toBeEnabled()
    expect(calls.filter((c) => c.url.endsWith('/import/preview'))).toHaveLength(1)
    expect(commits()).toHaveLength(0)
  })

  it('makes an unmatched row selectable only after Find replaces its candidate', async () => {
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Secret beach' })
    await user.click(within(row('Secret beach')).getByRole('button', { name: 'Find' }))
    expect(screen.getByRole('searchbox')).toHaveValue('Secret beach')
    await user.click(await screen.findByRole('button', { name: 'Use Praia do Guincho' }))
    const fixed = within(row('Secret beach'))
    expect(fixed.getByRole('checkbox')).toBeChecked()
    expect(fixed.getByText('Praia do Guincho')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add 3 places' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Add 3 places' }))
    await waitFor(() => expect(commits()).toHaveLength(1))
    expect(JSON.parse(commits()[0]!.body as string).items).toEqual([
      { place_id: 'p-cafe', note: 'Coffee' },
      { place_id: 'p-beach', note: 'Ask locals' },
      { name: 'Viewpoint', latitude: 38.7, longitude: -9.1 },
    ])
  })

  it('removes a skipped row and never sends it', async () => {
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Secret beach' })
    await user.click(within(row('Secret beach')).getByRole('button', { name: 'Skip' }))
    expect(screen.queryByRole('listitem', { name: 'Secret beach' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Add 2 places' }))
    await waitFor(() => expect(commits()).toHaveLength(1))
    expect(JSON.parse(commits()[0]!.body as string).items).toHaveLength(2)
  })

  it('lets the user skip a duplicate row', async () => {
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Castelo' })
    await user.click(within(row('Castelo')).getByRole('button', { name: 'Skip' }))
    expect(screen.queryByRole('listitem', { name: 'Castelo' })).not.toBeInTheDocument()
  })

  it('confirms how many places were added after the commit and clears it when a new import opens', async () => {
    commitResult = () => Response.json([{ id: 'w1' }, { id: 'w2' }])
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Castelo' })
    await user.click(screen.getByRole('button', { name: 'Add 2 places' }))
    expect(await screen.findByText('2 places added to the wishlist.')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Import from Google Maps' })).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('2 places added')
    await user.click(screen.getByRole('button', { name: 'Import from Google Maps' }))
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('sends only the selected located items after select none and a single pick', async () => {
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Castelo' })
    await user.click(screen.getByRole('button', { name: 'Select none' }))
    expect(screen.getByRole('button', { name: 'Add 0 places' })).toBeDisabled()
    await user.click(within(row('Castelo')).getByRole('checkbox'))
    await user.click(screen.getByRole('button', { name: 'Add 1 place' }))
    await waitFor(() => expect(commits()).toHaveLength(1))
    expect(JSON.parse(commits()[0]!.body as string).items).toEqual([{ place_id: 'p-castle' }])
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('select all leaves unmatched rows out', async () => {
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Castelo' })
    await user.click(screen.getByRole('button', { name: 'Select all' }))
    expect(screen.getByRole('button', { name: 'Add 3 places' })).toBeInTheDocument()
  })

  it('sends nothing to the commit endpoint when the user cancels', async () => {
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Castelo' })
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(commits()).toHaveLength(0)
  })

  it('rejects a file over 2 MB without uploading it', async () => {
    const user = userEvent.setup()
    renderButton()
    await upload(user, new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'Saved.csv', { type: 'text/csv' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('This file is too large. The limit is 2 MB.')
    expect(calls).toHaveLength(0)
  })
})

const PREVIEW_ERRORS: [string, number, string, string][] = [
  ['wishlist_import_unsupported_format', 400, 'This file type is not supported. Use the CSV or KML file from Google Takeout.', 'Dieser Dateityp wird nicht unterstützt. Nimm die CSV- oder KML-Datei aus Google Takeout.'],
  ['wishlist_import_malformed', 400, 'Could not read this file. Is it the export from Google Takeout?', 'Die Datei konnte nicht gelesen werden. Ist es der Export aus Google Takeout?'],
  ['wishlist_import_too_large', 413, 'This file is too large. The limit is 2 MB.', 'Die Datei ist zu groß. Das Limit liegt bei 2 MB.'],
  ['wishlist_import_too_many_rows', 400, 'This list has too many places. The limit is 300 per import.', 'Die Liste hat zu viele Orte. Das Limit liegt bei 300 pro Import.'],
  ['wishlist_import_empty', 400, 'No places found in this file.', 'In dieser Datei wurden keine Orte gefunden.'],
  ['rate_limited', 429, 'Too many imports. Try again in a while.', 'Zu viele Importe. Versuch es in einer Weile noch einmal.'],
]

describe('ImportButton accessibility and busy state', () => {
  it('shows a status for every row and ties it to the row', async () => {
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Castelo' })
    expect(within(row('Cafe A Brasileira')).getByText('Found')).toBeInTheDocument()
    expect(row('Cafe A Brasileira')).toHaveAccessibleDescription('Found')
    expect(row('Castelo')).toHaveAccessibleDescription('Already saved')
    expect(row('Secret beach')).toHaveAccessibleDescription('Not found')
  })

  it('moves focus to the search after Find, back to Find on close and to the next row after Skip', async () => {
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Secret beach' })
    await user.click(within(row('Secret beach')).getByRole('button', { name: 'Find' }))
    expect(screen.getByRole('searchbox')).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Close search' }))
    expect(within(row('Secret beach')).getByRole('button', { name: 'Find' })).toHaveFocus()
    await user.click(within(row('Secret beach')).getByRole('button', { name: 'Skip' }))
    expect(within(row('Viewpoint')).getByRole('checkbox')).toHaveFocus()
  })

  it('moves focus to the heading when the last row is skipped', async () => {
    previewResult = () => Response.json({ rows: [ROWS[2]], place_quota_remaining: 200 })
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await user.click(await screen.findByRole('button', { name: 'Skip' }))
    expect(screen.getByRole('heading', { name: 'Import from Google Maps' })).toHaveFocus()
  })

  it('disables Find, Skip and select all/none while the commit runs', async () => {
    let release: (r: Response) => void = () => undefined
    commitResult = () => new Promise<Response>((resolve) => { release = resolve }) as never
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Secret beach' })
    await user.click(screen.getByRole('button', { name: 'Add 2 places' }))
    for (const name of ['Select all', 'Select none']) expect(screen.getByRole('button', { name })).toBeDisabled()
    expect(within(row('Secret beach')).getByRole('button', { name: 'Find' })).toBeDisabled()
    expect(within(row('Secret beach')).getByRole('button', { name: 'Skip' })).toBeDisabled()
    expect(within(row('Castelo')).getByRole('checkbox')).toBeDisabled()
    release(Response.json([]))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('keeps the sheet open and ignores picks in an open Find panel while the commit runs', async () => {
    let release: (r: Response) => void = () => undefined
    commitResult = () => new Promise<Response>((resolve) => { release = resolve }) as never
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Secret beach' })
    await user.click(within(row('Secret beach')).getByRole('button', { name: 'Find' }))
    const hit = await screen.findByRole('button', { name: 'Use Praia do Guincho' })
    await user.click(screen.getByRole('button', { name: 'Add 2 places' }))
    expect(screen.getByRole('button', { name: 'Close search' })).toBeDisabled()
    fireEvent.click(hit)
    expect(within(row('Secret beach')).getByRole('checkbox')).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Adding…' })).toBeDisabled()
    // Every way of closing is ignored until the result.
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await user.keyboard('{Escape}')
    fireEvent.click(document.querySelector('.sheet-backdrop')!)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    release(Response.json([]))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('shows the failure and lets the user close after a failed commit', async () => {
    commitResult = () => Response.json({ code: 'boom' }, { status: 500 })
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Castelo' })
    await user.click(screen.getByRole('button', { name: 'Add 2 places' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The import failed. Try again.')
    expect(screen.getByRole('heading', { name: 'Import from Google Maps' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('announces the commit politely and keeps focus on that status instead of the disabled Add button', async () => {
    commitResult = () => new Promise<Response>(() => undefined) as never
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Castelo' })
    await user.click(screen.getByRole('button', { name: 'Add 2 places' }))
    const status = within(screen.getByRole('dialog')).getByRole('status')
    expect(status).toHaveTextContent('Adding…')
    expect(status).toHaveFocus()
  })

  describe('when the commit has no answer', () => {
    async function slowCommit() {
      let answer: (r: Response) => void = () => undefined
      commitResult = () => new Promise<Response>((resolve) => { answer = resolve }) as never
      vi.useFakeTimers({ shouldAdvanceTime: true })
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      renderButton()
      await upload(user)
      await screen.findByRole('listitem', { name: 'Castelo' })
      await user.click(screen.getByRole('button', { name: 'Add 2 places' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(31_000) })
      return { user, answer: (r: Response) => answer(r) }
    }
    afterEach(() => vi.useRealTimers())

    it('says the outcome is unknown, keeps adding off and lets the user close', async () => {
      const { user } = await slowCommit()
      expect(within(screen.getByRole('dialog')).getByRole('status')).toHaveTextContent('Your places may still be added')
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Adding…' })).toBeDisabled()
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(commits()).toHaveLength(1)
    })

    it('closes as usual when the late answer is a success', async () => {
      const { answer } = await slowCommit()
      answer(Response.json([]))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    })

    it('never closes or changes a newer sheet when the late success of a closed one arrives', async () => {
      const { user, answer } = await slowCommit()
      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      commitResult = () => Response.json([])
      await upload(user)
      await screen.findByRole('listitem', { name: 'Castelo' })
      answer(Response.json([{}, {}]))
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
      expect(screen.getByRole('dialog')).toBeInTheDocument()
      expect(screen.getByRole('listitem', { name: 'Castelo' })).toBeInTheDocument()
      expect(screen.getByText('2 places added to the wishlist.')).toBeInTheDocument()
    })

    it('moves focus to the heading when the late answer is an error', async () => {
      const { answer } = await slowCommit()
      answer(Response.json({ code: 'boom' }, { status: 500 }))
      await screen.findByRole('alert')
      // The focus moves in an effect after the alert is painted.
      await waitFor(() => expect(screen.getByRole('heading', { name: 'Import from Google Maps' })).toHaveFocus())
    })

    it('shows the failure and enables Add again when the late answer is an error', async () => {
      const { answer } = await slowCommit()
      answer(Response.json({ code: 'boom' }, { status: 500 }))
      expect(await screen.findByRole('alert')).toHaveTextContent('The import failed. Try again.')
      expect(screen.getByRole('button', { name: 'Add 2 places' })).toBeEnabled()
    })
  })
})

describe('place quota', () => {
  const coordRows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      index: i, name: `Spot ${i}`, note: null, status: 'matched',
      candidate: { place_id: null, name: `Spot ${i}`, longitude: -9 + i / 100, latitude: 38.7, address: null },
    }))

  it('preselects at most the remaining quota of coordinate rows, notes the limit and confirms within it', async () => {
    previewResult = () => Response.json({ rows: coordRows(5), place_quota_remaining: 3 })
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Spot 4' })
    expect(screen.getAllByRole('checkbox').filter((c) => (c as HTMLInputElement).checked)).toHaveLength(3)
    expect(row('Spot 3')).toBeInTheDocument()
    expect(within(row('Spot 3')).getByRole('checkbox')).not.toBeChecked()
    expect(screen.getByText(/Today's limit allows/)).toHaveTextContent('3 more new places')
    await user.click(screen.getByRole('button', { name: 'Add 3 places' }))
    await waitFor(() => expect(commits()).toHaveLength(1))
    expect(JSON.parse(commits()[0].body as string).items).toHaveLength(3)
  })

  it('shows no note and keeps every row ticked when the quota covers them', async () => {
    previewResult = () => Response.json({ rows: coordRows(2), place_quota_remaining: 2 })
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Spot 1' })
    expect(screen.queryByText(/Today's limit/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Add 2 places' })).toBeInTheDocument()
  })

  it('does not count rows with a cached place against the quota', async () => {
    previewResult = () => Response.json({ rows: [ROWS[0]], place_quota_remaining: 0 })
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    await screen.findByRole('listitem', { name: 'Cafe A Brasileira' })
    expect(within(row('Cafe A Brasileira')).getByRole('checkbox')).toBeChecked()
    expect(screen.queryByText(/Today's limit/)).toBeNull()
  })
})

describe('import errors', () => {
  for (const lang of ['en', 'de'] as const) {
    it.each(PREVIEW_ERRORS)(`shows the preview error %s in ${lang}`, async (code, status, en, de) => {
      await i18n.changeLanguage(lang)
      previewResult = () => Response.json({ code, message: 'server text' }, { status })
      const user = userEvent.setup()
      renderButton()
      await user.click(screen.getByRole('button', { name: lang === 'en' ? 'Import from Google Maps' : 'Aus Google Maps importieren' }))
      await user.upload(screen.getByTestId('wishlist-import-file'), new File(['x'], 'Saved.csv'))
      expect(await screen.findByRole('alert')).toHaveTextContent(lang === 'en' ? en : de)
    })
  }

  it('shows a network message when the preview request fails', async () => {
    previewResult = () => { throw new TypeError('failed') }
    const user = userEvent.setup()
    renderButton()
    await upload(user)
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the server.')
  })

  for (const lang of ['en', 'de'] as const) {
    it(`shows the place quota error of the commit in ${lang} and keeps the review`, async () => {
      await i18n.changeLanguage(lang)
      commitResult = () => Response.json({ code: 'place_quota', message: 'x' }, { status: 429 })
      const user = userEvent.setup()
      renderButton()
      await user.click(screen.getByRole('button', { name: lang === 'en' ? 'Import from Google Maps' : 'Aus Google Maps importieren' }))
      await user.upload(screen.getByTestId('wishlist-import-file'), new File(['x'], 'Saved.csv'))
      await screen.findByRole('listitem', { name: 'Castelo' })
      await user.click(screen.getByRole('button', { name: lang === 'en' ? 'Add 2 places' : '2 Orte hinzufügen' }))
      expect(await screen.findByRole('alert')).toHaveTextContent(
        lang === 'en' ? 'The daily limit of new places is reached.' : 'Das Tageslimit für neue Orte ist erreicht.',
      )
      expect(screen.getByRole('listitem', { name: 'Castelo' })).toBeInTheDocument()
    })
  }
})
