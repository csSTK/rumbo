import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAppRouter } from '../../app/router'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { LOCAL_WRITE_TIMEOUT } from '../../test/waits'
import { readTrip } from '../trips/local'
import { readChecklist } from './local'

// Per-test budget for the suggest tests that wait on a Dexie write: the default 5 s test cap would
// otherwise end the test before its own LOCAL_WRITE_TIMEOUT wait (5 s) can finish under load.
const SUGGEST_WRITE_BUDGET = LOCAL_WRITE_TIMEOUT * 2

const TRIP = '11111111-1111-4111-8111-111111111111'
const ME = { id: 'u1', email: 'ada@example.com', display_name: 'Ada' }
const MEMBERS = [
  { user_id: 'u1', email: 'ada@example.com', display_name: 'Ada', role: 'owner' },
  { user_id: 'u2', email: 'bo@example.com', display_name: 'Bo', role: 'editor' },
]
type Role = 'owner' | 'editor' | 'viewer'

function item(id: string, position: number, over: Record<string, unknown> = {}) {
  return {
    id, version: 1, deleted_at: null, trip_id: TRIP, title: id, category: null, assignee_user_id: null,
    checked_at: null, checked_by_user_id: null, position, created_at: '2026-11-09T10:00:00Z', ...over,
  }
}

async function setup(role: Role, rows: Record<string, unknown>[] = []) {
  await db.clearAll()
  await db.setMeta('cursor', 'c0')
  await db.trips.put({
    id: TRIP, version: 1, deleted_at: null, title: 'Lofoten', start_date: '2026-11-10', end_date: '2026-11-12',
    travel_style: 'road_trip', created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
  })
  await db.memberships.put({ trip_id: TRIP, role })
  await db.checklist_items.bulkPut(rows as never)
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
    if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
    return Promise.reject(new Error(`unexpected ${url}`))
  }))
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [`/trips/${TRIP}/checklist`] }))
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

vi.mock('../map/LazyTripMap', () => ({ default: () => null }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// The polite live region that announces keyboard moves (the page's own role=status lines are other results).
function liveRegion() {
  const region = document.querySelector<HTMLElement>('.visually-hidden[aria-live="polite"]')
  if (!region) throw new Error('no reorder live region')
  return region
}

describe('checklist page', () => {
  it('groups items by category and shows an empty state', async () => {
    await setup('owner', [
      item('Tent', 0, { category: 'Gear' }),
      item('Passport', 1, { category: 'Documents' }),
      item('Snacks', 2),
      item('Stove', 3, { category: 'Gear' }),
    ])
    renderPage()
    const gear = await screen.findByRole('region', { name: 'Gear' })
    expect(within(gear).getAllByRole('checkbox')).toHaveLength(2)
    expect(within(screen.getByRole('region', { name: 'Documents' })).getByText('Passport')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Other' })).getByText('Snacks')).toBeInTheDocument()
  })

  it('names a group with a multi-word category', async () => {
    await setup('owner', [item('Poncho', 0, { category: 'Rain gear' }), item('Tent', 1, { category: 'Gear' })])
    renderPage()
    expect(within(await screen.findByRole('region', { name: 'Rain gear' })).getByText('Poncho')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Gear' })).getByText('Tent')).toBeInTheDocument()
  })

  it('shows an empty state', async () => {
    await setup('owner')
    renderPage()
    expect(await screen.findByText('Nothing on the list yet.')).toBeInTheDocument()
  })

  it('adds an item with a category through the quick add', async () => {
    await setup('editor')
    renderPage()
    await userEvent.type(await screen.findByLabelText('New item'), 'Torch')
    await userEvent.click(screen.getByRole('radio', { name: 'Custom…' }))
    await userEvent.type(screen.getByLabelText('Custom category'), 'Gear')
    await userEvent.click(screen.getByRole('button', { name: 'Add item' }))
    expect(await screen.findByRole('checkbox', { name: 'Torch' })).toBeInTheDocument()
    expect(screen.getByLabelText('New item')).toHaveValue('')
    await waitFor(async () => {
      const queued = (await db.outbox.toArray()).find((e) => e.table === 'checklist_items')
      expect(queued?.data).toMatchObject({ title: 'Torch', category: 'Gear' })
    })
  })

  it('groups a typed preset label under its preset immediately', async () => {
    await setup('editor', [item('Tent', 0, { category: 'Gear' })])
    renderPage()
    await userEvent.type(await screen.findByLabelText('New item'), 'Jacket')
    await userEvent.click(screen.getByRole('radio', { name: 'Custom…' }))
    await userEvent.type(screen.getByLabelText('Custom category'), 'Kleidung')
    await userEvent.click(screen.getByRole('button', { name: 'Add item' }))
    const clothes = await screen.findByRole('region', { name: 'Clothes' })
    expect(within(clothes).getByRole('checkbox', { name: 'Jacket' })).toBeInTheDocument()
    expect(screen.queryByRole('radio', { name: 'Kleidung' })).not.toBeInTheDocument()
    await waitFor(async () => {
      const queued = (await db.outbox.toArray()).find((e) => e.table === 'checklist_items')
      expect(queued?.data).toMatchObject({ title: 'Jacket', category: 'clothes' })
    })
  })

  it('stores the key of a picked preset category and groups under its label', async () => {
    await setup('editor')
    renderPage()
    await userEvent.type(await screen.findByLabelText('New item'), 'Jacket')
    await userEvent.click(screen.getByRole('radio', { name: 'Clothes' }))
    await userEvent.click(screen.getByRole('button', { name: 'Add item' }))
    expect(await screen.findByRole('heading', { name: 'Clothes' })).toBeInTheDocument()
    await waitFor(async () => {
      const queued = (await db.outbox.toArray()).find((e) => e.table === 'checklist_items')
      expect(queued?.data).toMatchObject({ title: 'Jacket', category: 'clothes' })
    })
  })

  it('shows the German label for a stored preset key and picks it in German', async () => {
    await setup('editor', [item('Jacke', 0, { category: 'clothes' })])
    await i18n.changeLanguage('de')
    renderPage()
    expect(await screen.findByRole('heading', { name: 'Kleidung' })).toBeInTheDocument()
    await userEvent.type(await screen.findByLabelText('Neuer Eintrag'), 'Zahnbürste')
    await userEvent.click(screen.getByRole('radio', { name: 'Kulturbeutel' }))
    await userEvent.click(screen.getByRole('button', { name: 'Eintrag hinzufügen' }))
    await waitFor(async () => {
      const queued = (await db.outbox.toArray()).find((e) => e.table === 'checklist_items')
      expect(queued?.data).toMatchObject({ title: 'Zahnbürste', category: 'toiletries' })
    })
    await i18n.changeLanguage('en')
  })

  it('offers the trip custom categories and preselects the last used one', async () => {
    await setup('editor', [item('Tent', 0, { category: 'Gear' })])
    renderPage()
    await userEvent.type(await screen.findByLabelText('New item'), 'Torch')
    await userEvent.click(screen.getByRole('radio', { name: 'Gear' }))
    await userEvent.click(screen.getByRole('button', { name: 'Add item' }))
    await userEvent.type(screen.getByLabelText('New item'), 'Rope')
    expect(screen.getByRole('radio', { name: 'Gear' })).toBeChecked()
    await userEvent.click(screen.getByRole('button', { name: 'Add item' }))
    await waitFor(async () => {
      const queued = (await db.outbox.toArray()).filter((e) => e.table === 'checklist_items')
      expect(queued.map((e) => [e.data.title, e.data.category]).sort()).toEqual([
        ['Rope', 'Gear'],
        ['Torch', 'Gear'],
      ])
    })
  })

  it('does not add a chip per keystroke while typing a custom category', async () => {
    await setup('editor')
    renderPage()
    await screen.findByLabelText('New item')
    await userEvent.click(screen.getByRole('radio', { name: 'Custom…' }))
    const before = screen.getAllByRole('radio').length
    await userEvent.type(screen.getByLabelText('Custom category'), 'Gear')
    expect(screen.getAllByRole('radio')).toHaveLength(before)
  })

  it('limits the custom category to 50 characters', async () => {
    await setup('editor')
    renderPage()
    await screen.findByLabelText('New item')
    await userEvent.click(screen.getByRole('radio', { name: 'Custom…' }))
    expect(screen.getByLabelText('Custom category')).toHaveAttribute('maxLength', '50')
    await userEvent.type(screen.getByLabelText('Custom category'), 'x'.repeat(60))
    expect((screen.getByLabelText('Custom category') as HTMLInputElement).value).toHaveLength(50)
  })

  it('adds without a category when none is picked', async () => {
    await setup('editor')
    renderPage()
    await userEvent.type(await screen.findByLabelText('New item'), 'Torch')
    expect(screen.getByRole('radio', { name: 'No category' })).toBeChecked()
    await userEvent.click(screen.getByRole('button', { name: 'Add item' }))
    await waitFor(async () => {
      const queued = (await db.outbox.toArray()).find((e) => e.table === 'checklist_items')
      expect(queued?.data).toMatchObject({ title: 'Torch', category: null })
    })
  })

  it('orders groups presets, then custom alphabetically, then no category', async () => {
    await setup('owner', [
      item('a', 0), item('b', 1, { category: 'Zeta' }), item('c', 2, { category: 'misc' }),
      item('d', 3, { category: 'Alpha' }), item('e', 4, { category: 'clothes' }),
    ])
    renderPage()
    await screen.findByRole('heading', { name: 'Clothes' })
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    expect(headings).toEqual(['Clothes', 'Misc', 'Alpha', 'Zeta', 'Other'])
  })

  it('checks an item and shows who checked it', async () => {
    await setup('editor', [item('Tent', 0)])
    renderPage()
    const tent = await screen.findByRole('checkbox', { name: 'Tent' })
    // Enabled once the trip (and with it the editor role) has loaded.
    await waitFor(() => expect(tent).toBeEnabled())
    await userEvent.click(tent)
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Tent' })).toBeChecked())
    expect(await screen.findByText('Checked by You')).toBeInTheDocument()
    await waitFor(async () => expect((await db.outbox.get('checklist_items:Tent'))?.data.checked_at).toBeTruthy())
  })

  it('shows a checked item without a name when its checker left', async () => {
    await setup('editor', [item('Tent', 0, { checked_at: '2026-11-09T11:00:00Z', checked_by_user_id: null })])
    renderPage()
    expect(await screen.findByRole('checkbox', { name: 'Tent' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeChecked()
    expect(screen.queryByText(/Checked by/)).not.toBeInTheDocument()
  })

  it('assigns an item to a member', async () => {
    await setup('owner', [item('Tent', 0)])
    renderPage()
    await userEvent.selectOptions(await screen.findByLabelText('Assigned to, Tent'), 'u2')
    await waitFor(async () => expect((await db.outbox.get('checklist_items:Tent'))?.data.assignee_user_id).toBe('u2'))
  })

  it('filters to my items', async () => {
    await setup('owner', [item('Tent', 0, { assignee_user_id: 'u1' }), item('Stove', 1, { assignee_user_id: 'u2' })])
    renderPage()
    await screen.findByRole('checkbox', { name: 'Stove' })
    await userEvent.click(screen.getByRole('button', { name: 'Mine' }))
    expect(screen.queryByRole('checkbox', { name: 'Stove' })).not.toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'Tent' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mine' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('offers Undo after deleting an item and restores it with its details at its place', async () => {
    await setup('owner', [item('Tent', 0), item('Stove', 1, { category: 'camping', quantity: 2, checked_at: '2026-11-01T10:00:00Z', checked_by_user_id: 'u1' }), item('Rope', 2)])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Stove' }))
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'Stove' })).not.toBeInTheDocument())
    expect(await screen.findByText('Removed Stove')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(await screen.findByRole('checkbox', { name: /Stove/ })).toBeChecked()
    expect(screen.queryByText('Removed Stove')).not.toBeInTheDocument()
    const back = (await db.checklist_items.toArray()).filter((r) => r.title === 'Stove' && !r.deleted_at)
    expect(back).toHaveLength(1)
    expect(back[0]).toMatchObject({ category: 'camping', quantity: 2 })
    const order = (await readChecklist(db, TRIP)).map((i) => i.title)
    expect(order).toEqual(['Tent', 'Stove', 'Rope'])
  })

  it('restores a deleted item offline through the outbox', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await setup('owner', [item('Tent', 0)])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Tent' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    expect(await screen.findByRole('checkbox', { name: 'Tent' })).toBeInTheDocument()
    const created = (await db.outbox.toArray()).filter((e) => e.table === 'checklist_items' && !e.deleted)
    expect(created).toHaveLength(1)
    expect(created[0].data).toMatchObject({ title: 'Tent' })
  })

  it('deletes an item', async () => {
    await setup('owner', [item('Tent', 0)])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Tent' }))
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'Tent' })).not.toBeInTheDocument())
    await waitFor(async () => expect((await db.outbox.get('checklist_items:Tent'))?.deleted).toBe(true))
  })

  describe('rename', () => {
    it('lets an editor rename a shared item, keeping it checked', async () => {
      await setup('editor', [item('Tnt', 0, { checked_at: '2026-11-10T08:00:00Z' })])
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Rename Tnt' }))
      const input = screen.getByRole('textbox', { name: 'Item name' })
      await userEvent.clear(input)
      await userEvent.type(input, ' Tent {Enter}')
      await waitFor(async () => expect((await db.outbox.get('checklist_items:Tnt'))?.data).toEqual({ title: 'Tent' }))
      expect(screen.queryByRole('textbox', { name: 'Item name' })).not.toBeInTheDocument()
      expect(await screen.findByRole('checkbox', { name: 'Tent' }, { timeout: LOCAL_WRITE_TIMEOUT })).toBeChecked()
      await waitFor(() => expect(screen.getByRole('button', { name: 'Rename Tent' })).toHaveFocus())
    })

    it('queues nothing when the title is unchanged and returns focus on save, cancel and Escape', async () => {
      await setup('owner', [item('Tent', 0)])
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Rename Tent' }))
      await userEvent.type(screen.getByRole('textbox', { name: 'Item name' }), '{Enter}')
      await waitFor(() => expect(screen.getByRole('button', { name: 'Rename Tent' })).toHaveFocus())
      expect(await db.outbox.get('checklist_items:Tent')).toBeUndefined()
      await userEvent.click(screen.getByRole('button', { name: 'Rename Tent' }))
      await userEvent.click(screen.getByRole('button', { name: 'Cancel renaming' }))
      await waitFor(() => expect(screen.getByRole('button', { name: 'Rename Tent' })).toHaveFocus())
      await userEvent.click(screen.getByRole('button', { name: 'Rename Tent' }))
      await userEvent.keyboard('{Escape}')
      await waitFor(() => expect(screen.getByRole('button', { name: 'Rename Tent' })).toHaveFocus())
    })

    it('lets a viewer rename their own private item but not a shared one', async () => {
      await setup('viewer', [
        item('Bok', 0, { assignee_user_id: 'u1', private_user_id: 'u1' }),
        item('Tent', 1),
      ])
      renderPage()
      expect(screen.queryByRole('button', { name: 'Rename Tent' })).not.toBeInTheDocument()
      await userEvent.click(await screen.findByRole('button', { name: 'Rename Bok' }))
      const input = screen.getByRole('textbox', { name: 'Item name' })
      await userEvent.clear(input)
      await userEvent.type(input, 'Book')
      await userEvent.click(screen.getByRole('button', { name: 'Save name' }))
      await waitFor(async () => expect((await db.outbox.get('checklist_items:Bok'))?.data).toEqual({ title: 'Book' }))
      expect(screen.queryByRole('button', { name: 'Rename Tent' })).not.toBeInTheDocument()
    })

    it('refuses a blank name and cancels with Escape', async () => {
      await setup('owner', [item('Tent', 0)])
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Rename Tent' }))
      const input = screen.getByRole('textbox', { name: 'Item name' })
      await userEvent.clear(input)
      await userEvent.type(input, '   ')
      expect(screen.getByRole('button', { name: 'Save name' })).toBeDisabled()
      await userEvent.type(input, '{Enter}')
      expect(await db.outbox.get('checklist_items:Tent')).toBeUndefined()
      await userEvent.keyboard('{Escape}')
      expect(screen.queryByRole('textbox', { name: 'Item name' })).not.toBeInTheDocument()
      expect(screen.getByRole('checkbox', { name: 'Tent' })).toBeInTheDocument()
      expect(await db.outbox.get('checklist_items:Tent')).toBeUndefined()
    })
  })

  it('reorders with the arrow keys on the handle', async () => {
    await setup('owner', [item('A', 0), item('B', 1)])
    renderPage()
    ;(await screen.findByRole('button', { name: 'Reorder B' })).focus()
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(() => {
      const names = screen.getAllByRole('checkbox').map((c) => c.closest('li')?.textContent)
      expect(names?.map((n) => n?.[0])).toEqual(['B', 'A'])
    })
    await waitFor(async () => expect((await db.outbox.get('checklist_items:B'))?.data).toEqual({ position: 0 }))
  })

  it('describes the handle with the hidden arrow-key hint', async () => {
    await setup('owner', [item('A', 0), item('B', 1)])
    renderPage()
    const handle = await screen.findByRole('button', { name: 'Reorder B' })
    const hint = document.getElementById(handle.getAttribute('aria-describedby') ?? '')
    expect(hint).toHaveTextContent('Drag, or use the arrow keys')
    expect(hint).toHaveClass('visually-hidden')
  })

  it('mounts an empty polite live region before any move', async () => {
    await setup('owner', [item('A', 0), item('B', 1)])
    renderPage()
    await screen.findByRole('button', { name: 'Reorder B' })
    const live = liveRegion()
    expect(live).toHaveAttribute('aria-live', 'polite')
    expect(live).toBeEmptyDOMElement()
  })

  it('announces the item name, its position in its category and the category', async () => {
    await setup('owner', [item('A', 0), item('B', 1)])
    renderPage()
    ;(await screen.findByRole('button', { name: 'Reorder B' })).focus()
    await userEvent.keyboard('{ArrowUp}')
    expect(liveRegion()).toHaveTextContent(/^B, position 1 of 2 in Other$/)
  })

  it('counts the position within its own category, not the whole list', async () => {
    await setup('owner', [item('Tent', 0, { category: 'Gear' }), item('Passport', 1, { category: 'Documents' }), item('Stove', 2, { category: 'Gear' })])
    renderPage()
    ;(await screen.findByRole('button', { name: 'Reorder Stove' })).focus()
    await userEvent.keyboard('{ArrowUp}')
    expect(liveRegion()).toHaveTextContent(/^Stove, position 1 of 2 in Gear$/)
  })

  it('announces a move that stops at the top edge of its category', async () => {
    await setup('owner', [item('A', 0, { category: 'Gear' }), item('B', 1, { category: 'Gear' }), item('C', 2, { category: 'Gear' })])
    renderPage()
    ;(await screen.findByRole('button', { name: 'Reorder A' })).focus()
    await userEvent.keyboard('{ArrowUp}')
    expect(liveRegion()).toHaveTextContent(/^A, position 1 of 3 in Gear\. Already at the top of its category\.$/)
  })

  it('announces a move that stops at the bottom edge of its category', async () => {
    await setup('owner', [item('A', 0, { category: 'Gear' }), item('B', 1, { category: 'Gear' }), item('C', 2, { category: 'Gear' })])
    renderPage()
    ;(await screen.findByRole('button', { name: 'Reorder C' })).focus()
    await userEvent.keyboard('{ArrowDown}')
    expect(liveRegion()).toHaveTextContent(/^C, position 3 of 3 in Gear\. Already at the bottom of its category\.$/)
  })

  it('changes the announced DOM on every edge press, so a repeated edge is read again', async () => {
    await setup('owner', [item('A', 0, { category: 'Gear' }), item('B', 1, { category: 'Gear' })])
    renderPage()
    ;(await screen.findByRole('button', { name: 'Reorder A' })).focus()
    await userEvent.keyboard('{ArrowUp}')
    const first = liveRegion().querySelector('span')
    expect(first).toHaveTextContent(/^A, position 1 of 2 in Gear\. Already at the top of its category\.$/)
    await userEvent.keyboard('{ArrowUp}')
    const second = liveRegion().querySelector('span')
    expect(second).not.toBe(first)
    expect(second).toHaveTextContent(/^A, position 1 of 2 in Gear\. Already at the top of its category\.$/)
  })

  it('announces the German position, category and hint', async () => {
    await setup('owner', [item('A', 0, { category: 'Ausrüstung' }), item('B', 1, { category: 'Ausrüstung' })])
    await i18n.changeLanguage('de')
    renderPage()
    const handle = await screen.findByRole('button', { name: 'B verschieben' })
    const hint = document.getElementById(handle.getAttribute('aria-describedby') ?? '')
    expect(hint).toHaveTextContent('Ziehen oder Pfeiltasten benutzen')
    handle.focus()
    await userEvent.keyboard('{ArrowUp}')
    expect(liveRegion()).toHaveTextContent(/^B, Position 1 von 2 in Ausrüstung$/)
    await i18n.changeLanguage('en')
  })

  it('does not write when an arrow key would leave the category', async () => {
    await setup('owner', [item('Tent', 0, { category: 'Gear' }), item('Passport', 1, { category: 'Documents' })])
    renderPage()
    ;(await screen.findByRole('button', { name: 'Reorder Passport' })).focus()
    await userEvent.keyboard('{ArrowUp}')
    await new Promise((r) => setTimeout(r, 50))
    expect(await db.outbox.get('checklist_items:Passport')).toBeUndefined()
    expect(screen.getAllByRole('checkbox').map((c) => c.closest('li')?.textContent?.[0])).toEqual(['P', 'T'])
  })

  it('swaps with the next row of its own category across another category', async () => {
    await setup('owner', [
      item('Tent', 0, { category: 'Gear' }),
      item('Passport', 1, { category: 'Documents' }),
      item('Stove', 2, { category: 'Gear' }),
    ])
    renderPage()
    ;(await screen.findByRole('button', { name: 'Reorder Stove' })).focus()
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(async () => expect((await db.outbox.get('checklist_items:Stove'))?.data).toEqual({ position: 0 }))
  })

  it('keeps moves within the shared or my private rows of a category', async () => {
    await setup('owner', [
      item('S1', 0, { category: 'Gear' }),
      item('S2', 1, { category: 'Gear' }),
      item('P1', 0, { category: 'Gear', private_user_id: ME.id, assignee_user_id: ME.id }),
    ])
    renderPage()
    ;(await screen.findByRole('button', { name: 'Reorder P1' })).focus()
    await userEvent.keyboard('{ArrowUp}')
    ;(await screen.findByRole('button', { name: 'Reorder S2' })).focus()
    await userEvent.keyboard('{ArrowDown}')
    await new Promise((r) => setTimeout(r, 50))
    expect(await db.outbox.get('checklist_items:P1')).toBeUndefined()
    expect(await db.outbox.get('checklist_items:S2')).toBeUndefined()
    await userEvent.keyboard('{ArrowUp}')
    await waitFor(async () => expect((await db.outbox.get('checklist_items:S2'))?.data).toEqual({ position: 0 }))
  })

  it('ignores a drop on a row of another category', async () => {
    await setup('owner', [item('Tent', 0, { category: 'Gear' }), item('Passport', 1, { category: 'Documents' })])
    renderPage()
    const handle = await screen.findByRole('button', { name: 'Reorder Tent' })
    const target = screen.getByRole('checkbox', { name: 'Passport' }).closest('li') as HTMLElement
    handle.setPointerCapture = vi.fn()
    document.elementFromPoint = vi.fn(() => target)
    fireEvent.pointerDown(handle, { pointerId: 1 })
    fireEvent.pointerMove(handle, { pointerId: 1 })
    expect(target).not.toHaveAttribute('data-over')
    fireEvent.pointerUp(handle, { pointerId: 1 })
    await new Promise((r) => setTimeout(r, 50))
    expect(await db.outbox.get('checklist_items:Tent')).toBeUndefined()
  })

  it('reorders by pointer drag within the same category', async () => {
    await setup('owner', [item('A', 0, { category: 'Gear' }), item('B', 1, { category: 'Gear' })])
    renderPage()
    const handle = await screen.findByRole('button', { name: 'Reorder A' })
    const target = screen.getByRole('checkbox', { name: 'B' }).closest('li') as HTMLElement
    handle.setPointerCapture = vi.fn()
    document.elementFromPoint = vi.fn(() => target)
    fireEvent.pointerDown(handle, { pointerId: 1 })
    fireEvent.pointerMove(handle, { pointerId: 1 })
    fireEvent.pointerUp(handle, { pointerId: 1 })
    await waitFor(async () => expect((await db.outbox.get('checklist_items:A'))?.data).toEqual({ position: 1 }))
  })

  it('is read-only for viewers', async () => {
    await setup('viewer', [item('Tent', 0, { assignee_user_id: 'u2' })])
    renderPage()
    expect(await screen.findByRole('checkbox', { name: 'Tent' })).toBeDisabled()
    expect(await screen.findByText('Bo')).toBeInTheDocument()
    expect(screen.queryByLabelText('New item')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Delete/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Reorder/ })).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Assigned to, Tent')).not.toBeInTheDocument()
  })

  describe('private and personal items', () => {
    const lastQueued = async () => (await db.outbox.toArray()).find((e) => e.table === 'checklist_items')

    it('adds a private item assigned to me by default in the Mine view', async () => {
      await setup('editor', [item('Tent', 0, { assignee_user_id: 'u2' })])
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Mine' }))
      expect(await screen.findByRole('switch', { name: 'Private' })).toBeChecked()
      expect(screen.getByRole('switch', { name: 'Private' })).toHaveAccessibleDescription('Only you can see this')
      expect(screen.getByText('Only you can see this')).toBeInTheDocument()
      await userEvent.type(screen.getByLabelText('New item'), 'Sunscreen')
      await userEvent.click(screen.getByRole('button', { name: 'Add item' }))
      expect(await screen.findByRole('checkbox', { name: 'Sunscreen' })).toBeInTheDocument()
      await waitFor(async () => expect((await lastQueued())?.data).toMatchObject({ title: 'Sunscreen', private: true }))
      expect(screen.getByLabelText('Private item: Sunscreen')).toBeInTheDocument()
    })

    it('adds a shared item assigned to me when the switch is off in Mine', async () => {
      await setup('editor')
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Mine' }))
      await userEvent.click(await screen.findByRole('switch', { name: 'Private' }))
      await userEvent.type(screen.getByLabelText('New item'), 'Camera')
      await userEvent.click(screen.getByRole('button', { name: 'Add item' }))
      await waitFor(async () => expect((await lastQueued())?.data).toMatchObject({ title: 'Camera', assignee_user_id: 'u1' }))
      expect((await lastQueued())?.data.private).toBeUndefined()
    })

    it('resets the switch to the view default after each add', async () => {
      await setup('editor')
      renderPage()
      const toggle = await screen.findByRole('switch', { name: 'Private' })
      await userEvent.click(toggle)
      expect(toggle).toBeChecked()
      await userEvent.type(screen.getByLabelText('New item'), 'Diary')
      await userEvent.click(screen.getByRole('button', { name: 'Add item' }))
      await waitFor(async () => expect((await lastQueued())?.data).toMatchObject({ title: 'Diary', private: true }))
      await waitFor(() => expect(screen.getByRole('switch', { name: 'Private' })).not.toBeChecked())
      await userEvent.click(screen.getByRole('button', { name: 'Mine' }))
      await userEvent.click(await screen.findByRole('switch', { name: 'Private' }))
      expect(screen.getByRole('switch', { name: 'Private' })).not.toBeChecked()
      await userEvent.type(screen.getByLabelText('New item'), 'Towel')
      await userEvent.click(screen.getByRole('button', { name: 'Add item' }))
      await waitFor(() => expect(screen.getByRole('switch', { name: 'Private' })).toBeChecked())
    })

    it('defaults the switch to off in the Everyone view', async () => {
      await setup('editor')
      renderPage()
      expect(await screen.findByRole('switch', { name: 'Private' })).not.toBeChecked()
      await userEvent.type(screen.getByLabelText('New item'), 'Rope')
      await userEvent.click(screen.getByRole('button', { name: 'Add item' }))
      await waitFor(async () => expect((await lastQueued())?.data).toMatchObject({ title: 'Rope' }))
      expect((await lastQueued())?.data.private).toBeUndefined()
    })

    it('lets a viewer add only private items, in the Mine view', async () => {
      await setup('viewer')
      renderPage()
      expect(screen.queryByLabelText('New item')).not.toBeInTheDocument()
      await userEvent.click(await screen.findByRole('button', { name: 'Mine' }))
      expect(screen.queryByRole('switch', { name: 'Private' })).not.toBeInTheDocument()
      expect(screen.getByText('Only you can see this')).toBeInTheDocument()
      await userEvent.type(screen.getByLabelText('New item'), 'Book')
      await userEvent.click(screen.getByRole('button', { name: 'Add item' }))
      await waitFor(async () => expect((await lastQueued())?.data).toMatchObject({ title: 'Book', private: true }))
    })

    it('lets a viewer check, change quantity and delete their own private item but not a shared one', async () => {
      await setup('viewer', [
        item('Book', 0, { assignee_user_id: 'u1', private_user_id: 'u1' }),
        item('Tent', 1, { assignee_user_id: 'u1' }),
      ])
      renderPage()
      expect(await screen.findByRole('checkbox', { name: 'Book' })).toBeEnabled()
      expect(screen.getByRole('checkbox', { name: 'Tent' })).toBeDisabled()
      expect(screen.getByRole('button', { name: 'Increase quantity, Book' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Increase quantity, Tent' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Delete Tent' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Make .* private|Share/ })).not.toBeInTheDocument()
      await userEvent.click(screen.getByRole('checkbox', { name: 'Book' }))
      await waitFor(async () => expect((await db.outbox.get('checklist_items:Book'))?.data.checked_at).toBeTruthy())
      await userEvent.click(screen.getByRole('button', { name: 'Delete Book' }))
      await waitFor(async () => expect((await db.outbox.get('checklist_items:Book'))?.deleted).toBe(true))
    })

    it('does not offer reassigning a private item', async () => {
      await setup('editor', [item('Book', 0, { assignee_user_id: 'u1', private_user_id: 'u1' }), item('Tent', 1)])
      renderPage()
      await screen.findByRole('checkbox', { name: 'Book' })
      expect(await screen.findByLabelText('Assigned to, Tent')).toBeInTheDocument()
      expect(screen.queryByLabelText('Assigned to, Book')).not.toBeInTheDocument()
    })

    it('shares a private item and makes a shared one private', async () => {
      await setup('owner', [item('Book', 0, { assignee_user_id: 'u1', private_user_id: 'u1' }), item('Tent', 1)])
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Share with the trip, Book' }))
      await waitFor(async () => expect((await db.outbox.get('checklist_items:Book'))?.data).toEqual({ private: false }))
      await waitFor(() => expect(screen.queryByLabelText('Private item: Book')).not.toBeInTheDocument())
      await userEvent.click(screen.getByRole('button', { name: 'Make private, Tent' }))
      await waitFor(async () => expect((await db.outbox.get('checklist_items:Tent'))?.data).toEqual({ private: true }))
    })

    it('offers Make private only on unassigned items and items assigned to me', async () => {
      await setup('owner', [
        item('Tent', 0, { assignee_user_id: 'u2' }),
        item('Stove', 1, { assignee_user_id: 'u1' }),
        item('Map', 2),
      ])
      renderPage()
      expect(await screen.findByRole('button', { name: 'Make private, Stove' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Make private, Map' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Make private, Tent' })).not.toBeInTheDocument()
    })

    it('explains how to add items for yourself in an empty Mine view', async () => {
      await setup('editor', [item('Tent', 0, { assignee_user_id: 'u2' })])
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Mine' }))
      expect(screen.getByText('Nothing assigned to you. Add items for yourself above.')).toBeInTheDocument()
    })

    it('keeps reordering off in the Mine view', async () => {
      await setup('owner', [item('A', 0, { assignee_user_id: 'u1' })])
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Mine' }))
      expect(screen.queryByRole('button', { name: /^Reorder/ })).not.toBeInTheDocument()
    })
  })

  it('does not scroll the window when selecting the chip', async () => {
    await setup('editor')
    const spy = vi.fn()
    Element.prototype.scrollIntoView = spy
    renderPage()
    await screen.findByLabelText('New item')
    expect(spy).not.toHaveBeenCalled()
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })

  it('speaks German', async () => {
    await setup('owner', [item('Zelt', 0, { category: 'Ausrüstung' })])
    await i18n.changeLanguage('de')
    renderPage()
    expect(await screen.findByRole('button', { name: 'Nur meine' })).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Zelt löschen' })).toBeInTheDocument()
  })

  it('shows the quantity before the title', async () => {
    await setup('editor', [item('Tent', 0, { quantity: 2 }), item('Stove', 1)])
    renderPage()
    expect(await screen.findByText('2×')).toBeInTheDocument()
    expect(screen.queryByText('1×')).not.toBeInTheDocument()
  })

  it('sets, changes and clears the quantity with the stepper, queued offline', async () => {
    await setup('editor', [item('Tent', 0)])
    renderPage()
    await userEvent.click(await screen.findByRole('button', { name: 'Increase quantity, Tent' }))
    expect(await screen.findByText('1×')).toBeInTheDocument()
    await waitFor(async () => expect((await db.outbox.get('checklist_items:Tent'))?.data.quantity).toBe(1))
    await userEvent.click(screen.getByRole('button', { name: 'Increase quantity, Tent' }))
    expect(await screen.findByText('2×')).toBeInTheDocument()
    await waitFor(async () => expect((await db.outbox.get('checklist_items:Tent'))?.data.quantity).toBe(2))
    await userEvent.click(screen.getByRole('button', { name: 'Decrease quantity, Tent' }))
    expect(await screen.findByText('1×')).toBeInTheDocument()
    await waitFor(async () => expect((await db.outbox.get('checklist_items:Tent'))?.data.quantity).toBe(1))
    await userEvent.click(screen.getByRole('button', { name: 'Decrease quantity, Tent' }))
    await waitFor(() => expect(screen.queryByText('1×')).not.toBeInTheDocument())
    await waitFor(async () => expect((await db.outbox.get('checklist_items:Tent'))?.data).toHaveProperty('quantity', null))
  })

  it('shows quantities read only to viewers', async () => {
    await setup('viewer', [item('Tent', 0, { quantity: 3 })])
    renderPage()
    expect(await screen.findByText('3×')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /quantity/ })).not.toBeInTheDocument()
  })

  it('marks the row checked so the quantity and the title are both muted', async () => {
    await setup('editor', [item('Tent', 0, { quantity: 2, checked_at: '2026-11-09T11:00:00Z', checked_by_user_id: 'u1' })])
    renderPage()
    const box = await screen.findByRole('checkbox', { name: /Tent/ })
    const row = box.closest('label')
    expect(row).toHaveAttribute('data-checked', 'true')
    expect(row?.querySelector('.checklist__quantity')).toHaveTextContent('2×')
    expect(row?.querySelector('.checklist__name')).toHaveTextContent('Tent')
  })

  it('shows the current value between minus and plus, a dash when unset', async () => {
    await setup('editor', [item('Tent', 0), item('Stove', 1, { quantity: 4 })])
    renderPage()
    const tent = (await screen.findByRole('group', { name: 'Quantity, Tent' })) as HTMLElement
    expect(tent).toHaveTextContent('–')
    expect(within(screen.getByRole('group', { name: 'Quantity, Stove' })).getByText('4')).toBeInTheDocument()
  })

  describe('copy from another trip', () => {
    const OTHER = '22222222-2222-4222-8222-222222222222'
    async function withOther(role: Role, own: Record<string, unknown>[] = []) {
      await setup(role, own)
      await db.trips.put({
        id: OTHER, version: 1, deleted_at: null, title: 'Alps', start_date: null, end_date: null,
        travel_style: 'road_trip', created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z',
      } as never)
      await db.checklist_items.bulkPut([
        item('Tent', 0, { trip_id: OTHER, category: 'Gear', quantity: 2 }),
        item('Stove', 1, { trip_id: OTHER }),
      ] as never)
    }

    it('copies the chosen trip items, reports the count and queues them offline', async () => {
      await withOther('editor', [item('own-stove', 0, { title: 'stove' })])
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Copy items from…' }))
      const dialog = await screen.findByRole('dialog', { name: 'Copy items from…' })
      await userEvent.click(within(dialog).getByRole('button', { name: /Alps/ }))
      expect(await screen.findByRole('status')).toHaveTextContent('1 item added')
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(await screen.findByRole('checkbox', { name: /Tent/ })).not.toBeChecked()
      expect(await screen.findByText('2×')).toBeInTheDocument()
      await waitFor(async () => {
        const queued = (await db.outbox.toArray()).filter((e) => e.table === 'checklist_items')
        expect(queued.map((e) => e.data.title)).toEqual(['Tent'])
      })
    })

    it('shows the counts per trip and says when nothing new was added', async () => {
      await withOther('owner', [item('a', 0, { title: 'Tent' }), item('b', 1, { title: 'Stove' })])
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Copy items from…' }))
      const choice = await screen.findByRole('button', { name: /Alps/ })
      expect(choice).toHaveTextContent('2 items')
      await userEvent.click(choice)
      expect(await screen.findByRole('status')).toHaveTextContent('Nothing new to add')
    })

    it('hides the action from viewers and when no other trip has items', async () => {
      await withOther('viewer')
      renderPage()
      await screen.findByText('Nothing on the list yet.')
      expect(screen.queryByRole('button', { name: 'Copy items from…' })).not.toBeInTheDocument()
    })

    it('hides the action for editors without a source trip', async () => {
      await setup('editor')
      renderPage()
      await screen.findByText('Nothing on the list yet.')
      expect(screen.queryByRole('button', { name: 'Copy items from…' })).not.toBeInTheDocument()
    })
  })

  describe('suggest items with AI', () => {
    const SUGGESTIONS = {
      items: [
        { title: 'Rain jacket', category: 'Clothing', quantity: 1 },
        { title: 'Sunscreen', category: 'Health', quantity: null },
        { title: 'Socks', category: 'Clothing', quantity: 3 },
        { title: 'Power bank', category: null, quantity: null },
      ],
    }
    const KEY_OK = { active_provider: 'anthropic', providers: [{ provider: 'anthropic', status: 'valid' }] }
    const NO_KEY = { active_provider: null, providers: [] }

    function stubAi(ai: unknown, suggestions: () => Response = () => Response.json(SUGGESTIONS)) {
      const calls: string[] = []
      vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
        if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
        if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
        if (url === '/api/ai-settings') return Promise.resolve(Response.json(ai))
        if (url === `/api/trips/${TRIP}/checklist/suggestions` && init?.method === 'POST') {
          calls.push(url)
          return Promise.resolve(suggestions())
        }
        return Promise.reject(new Error(`unexpected ${url}`))
      }))
      return calls
    }

    async function openSuggestions() {
      // The button is disabled until the AI settings load (React Query, so not instant under load); a click before that does nothing.
      const button = await screen.findByRole('button', { name: 'Suggest items' })
      await waitFor(() => expect(button).toBeEnabled(), { timeout: LOCAL_WRITE_TIMEOUT })
      await userEvent.click(button)
      const dialog = await screen.findByRole('dialog', { name: 'Suggest items' })
      await userEvent.click(within(dialog).getByRole('button', { name: 'Get suggestions' }))
      return dialog
    }

    const outboxTitles = async () => (await db.outbox.toArray()).filter((e) => e.table === 'checklist_items').map((e) => e.data.title)

    it('shows the suggestions grouped by category, ticked, and adds only the ticked ones on confirm', async () => {
      await setup('editor')
      stubAi(KEY_OK)
      renderPage()
      const dialog = await openSuggestions()
      expect(await within(dialog).findByRole('heading', { name: 'Clothing' })).toBeInTheDocument()
      expect(within(dialog).getByRole('heading', { name: 'Other' })).toBeInTheDocument()
      for (const box of within(dialog).getAllByRole('checkbox')) expect(box).toBeChecked()
      // Nothing is written before the user confirms.
      expect(await outboxTitles()).toEqual([])
      await userEvent.click(within(dialog).getByRole('checkbox', { name: /Socks/ }))
      await userEvent.click(within(dialog).getByRole('button', { name: 'Add selected (3)' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      // The status is set after the Dexie write of writeAddItems, which can outrun the default 1 s under load.
      expect(await screen.findByRole('status', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent('3 items added')
      await waitFor(async () => expect((await outboxTitles()).sort()).toEqual(['Power bank', 'Rain jacket', 'Sunscreen']))
    }, SUGGEST_WRITE_BUDGET)

    it('names a suggestion group with a multi-word category', async () => {
      await setup('owner')
      stubAi(KEY_OK, () => Response.json({ items: [{ title: 'Poncho', category: 'Rain gear', quantity: null }] }))
      renderPage()
      const dialog = await openSuggestions()
      expect(await within(dialog).findByRole('region', { name: 'Rain gear' })).toBeInTheDocument()
    })

    it('shows the translated label for a preset key and orders presets before custom groups', async () => {
      await setup('owner')
      stubAi(KEY_OK, () => Response.json({
        items: [
          { title: 'Poncho', category: 'Rain gear', quantity: null },
          { title: 'Plasters', category: 'health', quantity: null },
          { title: 'Shirt', category: 'clothes', quantity: 2 },
        ],
      }))
      renderPage()
      const dialog = await openSuggestions()
      await within(dialog).findByRole('heading', { name: 'Clothes' })
      expect(within(dialog).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Clothes', 'Health', 'Rain gear'])
    })

    it('adds nothing when closed without confirming', async () => {
      await setup('owner')
      stubAi(KEY_OK)
      renderPage()
      const dialog = await openSuggestions()
      await within(dialog).findByRole('heading', { name: 'Clothing' })
      await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(await outboxTitles()).toEqual([])
    })

    it('disables confirm when nothing is ticked', async () => {
      await setup('owner')
      stubAi(KEY_OK)
      renderPage()
      const dialog = await openSuggestions()
      await within(dialog).findByRole('heading', { name: 'Clothing' })
      for (const box of within(dialog).getAllByRole('checkbox')) await userEvent.click(box)
      expect(within(dialog).getByRole('button', { name: 'Add selected (0)' })).toBeDisabled()
    })

    it('says so when the AI has nothing to add', async () => {
      await setup('owner')
      stubAi(KEY_OK, () => Response.json({ items: [] }))
      renderPage()
      await openSuggestions()
      expect(await screen.findByText('No new suggestions.')).toBeInTheDocument()
    })

    it('maps a server error to text and allows a retry', async () => {
      await setup('owner')
      stubAi(KEY_OK, () => Response.json({ code: 'AI_DAILY_LIMIT', message: 'limit' }, { status: 429 }))
      renderPage()
      await openSuggestions()
      expect(await screen.findByRole('alert')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    })

    it('disables the button with a reason and sends no request without a valid key', async () => {
      await setup('owner')
      const calls = stubAi(NO_KEY)
      renderPage()
      const button = await screen.findByRole('button', { name: 'Suggest items' })
      expect(button).toBeDisabled()
      expect(await screen.findByText(/Add your API key in the AI settings/)).toBeInTheDocument()
      expect(calls).toEqual([])
    })

    it('shows why the button is disabled when the AI settings fail to load online', async () => {
      await setup('owner')
      vi.stubGlobal('fetch', vi.fn((url: string) => {
        if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
        if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
        if (url === '/api/ai-settings') {
          return Promise.resolve(Response.json({ code: 'internal_error', message: 'Settings are down' }, { status: 500 }))
        }
        return Promise.reject(new Error(`unexpected ${url}`))
      }))
      renderPage()
      const button = await screen.findByRole('button', { name: 'Suggest items' })
      expect(button).toBeDisabled()
      expect(await screen.findByText('Settings are down')).toBeInTheDocument()
    })

    it('disables the button with a reason while offline', async () => {
      await setup('owner')
      stubAi(KEY_OK)
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
      renderPage()
      const button = await screen.findByRole('button', { name: 'Suggest items' })
      expect(button).toBeDisabled()
      expect(screen.getByText('Needs a connection.')).toBeInTheDocument()
    })

    it('asks for party and occasion first, fetches only on Get suggestions and sends them in the body', async () => {
      await setup('owner')
      const bodies: unknown[] = []
      vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
        if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
        if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
        if (url === '/api/ai-settings') return Promise.resolve(Response.json(KEY_OK))
        if (url === `/api/trips/${TRIP}/checklist/suggestions`) {
          bodies.push(JSON.parse(String(init?.body ?? 'null')))
          return Promise.resolve(Response.json(SUGGESTIONS))
        }
        return Promise.reject(new Error(`unexpected ${url}`))
      }))
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Suggest items' }))
      const dialog = await screen.findByRole('dialog', { name: 'Suggest items' })
      expect(bodies).toEqual([])
      await userEvent.click(within(dialog).getByRole('button', { name: 'Family with kids' }))
      await userEvent.type(within(dialog).getByLabelText('Occasion or plans'), "  New Year's Eve party ")
      await userEvent.click(within(dialog).getByRole('button', { name: 'Get suggestions' }))
      await within(dialog).findByRole('heading', { name: 'Clothing' })
      expect(bodies).toEqual([{ party: 'family', occasion: "New Year's Eve party", for_me: false }])
    })

    it('sends no party or occasion when left empty, and keeps the inputs on Try again', async () => {
      await setup('owner')
      const bodies: Record<string, unknown>[] = []
      let fail = true
      vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
        if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
        if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
        if (url === '/api/ai-settings') return Promise.resolve(Response.json(KEY_OK))
        if (url === `/api/trips/${TRIP}/checklist/suggestions`) {
          bodies.push(JSON.parse(String(init?.body ?? 'null')))
          if (fail) {
            fail = false
            return Promise.resolve(Response.json({ code: 'AI_DAILY_LIMIT', message: 'limit' }, { status: 429 }))
          }
          return Promise.resolve(Response.json(SUGGESTIONS))
        }
        return Promise.reject(new Error(`unexpected ${url}`))
      }))
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Suggest items' }))
      const dialog = await screen.findByRole('dialog', { name: 'Suggest items' })
      await userEvent.type(within(dialog).getByLabelText('Occasion or plans'), 'Wedding')
      await userEvent.click(within(dialog).getByRole('button', { name: 'Get suggestions' }))
      await within(dialog).findByRole('alert')
      await userEvent.click(within(dialog).getByRole('button', { name: 'Try again' }))
      await within(dialog).findByRole('heading', { name: 'Clothing' })
      expect(bodies).toEqual([
        { occasion: 'Wedding', for_me: false },
        { occasion: 'Wedding', for_me: false },
      ])
    })

    it('limits the occasion to 300 characters', async () => {
      await setup('owner')
      stubAi(KEY_OK)
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Suggest items' }))
      const dialog = await screen.findByRole('dialog', { name: 'Suggest items' })
      const field = within(dialog).getByLabelText('Occasion or plans')
      expect(field).toHaveAttribute('maxlength', '300')
      await userEvent.click(field)
      await userEvent.paste('x'.repeat(305))
      expect((field as HTMLInputElement).value).toHaveLength(300)
    })

    it('from Mine sends for_me and adds the ticked items private and assigned to me', async () => {
      await setup('owner')
      const bodies: Record<string, unknown>[] = []
      vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
        if (url === '/api/auth/me') return Promise.resolve(Response.json(ME))
        if (url === `/api/trips/${TRIP}/members`) return Promise.resolve(Response.json(MEMBERS))
        if (url === '/api/ai-settings') return Promise.resolve(Response.json(KEY_OK))
        if (url === `/api/trips/${TRIP}/checklist/suggestions`) {
          bodies.push(JSON.parse(String(init?.body ?? 'null')))
          return Promise.resolve(Response.json(SUGGESTIONS))
        }
        return Promise.reject(new Error(`unexpected ${url}`))
      }))
      renderPage()
      await userEvent.click(await screen.findByRole('button', { name: 'Mine' }))
      const dialog = await openSuggestions()
      await within(dialog).findByRole('heading', { name: 'Clothing' })
      expect(bodies).toEqual([{ for_me: true }])
      await userEvent.click(within(dialog).getByRole('button', { name: 'Add selected (4)' }))
      // The status is set after writeAddItems resolved, so no write is still in flight when the test ends.
      // That write is a Dexie write, which can outrun the default 1 s under load.
      expect(await screen.findByRole('status', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent('4 items added')
      await waitFor(async () => {
        const rows = (await db.outbox.toArray()).filter((e) => e.table === 'checklist_items')
        expect(rows).toHaveLength(4)
        for (const r of rows) expect(r.data.private).toBe(true)
      })
    }, SUGGEST_WRITE_BUDGET)

    it('from Everyone adds the ticked items shared', async () => {
      await setup('owner')
      stubAi(KEY_OK)
      renderPage()
      const dialog = await openSuggestions()
      await within(dialog).findByRole('heading', { name: 'Clothing' })
      await userEvent.click(within(dialog).getByRole('button', { name: 'Add selected (4)' }))
      // The status is set after writeAddItems resolved, so no write is still in flight when the test ends.
      // That write is a Dexie write, which can outrun the default 1 s under load.
      expect(await screen.findByRole('status', {}, { timeout: LOCAL_WRITE_TIMEOUT })).toHaveTextContent('4 items added')
      await waitFor(async () => {
        const rows = (await db.outbox.toArray()).filter((e) => e.table === 'checklist_items')
        expect(rows).toHaveLength(4)
        for (const r of rows) {
          expect(r.data.private).toBeUndefined()
          expect(r.data.assignee_user_id).toBeUndefined()
        }
      })
    }, SUGGEST_WRITE_BUDGET)

    it('hides the button from viewers', async () => {
      await setup('viewer')
      stubAi(KEY_OK)
      renderPage()
      // The list is loaded from Dexie (setup writes it). The button also needs the trip and its role, which
      // useTrip reads with the same readTrip query; wait for that before the absence means anything.
      await screen.findByText('Nothing on the list yet.', {}, { timeout: LOCAL_WRITE_TIMEOUT })
      await waitFor(async () => expect((await readTrip(db, TRIP)).trip?.role).toBeDefined(), { timeout: LOCAL_WRITE_TIMEOUT })
      expect(screen.queryByRole('button', { name: 'Suggest items' })).not.toBeInTheDocument()
    }, SUGGEST_WRITE_BUDGET)
  })
})

describe('checklist page on desktop', () => {
  it('shows no back link in the panel and marks the desktop layout', async () => {
    await setup('owner', [item('Tent', 0)])
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }))
    renderPage()
    await screen.findByText('Tent')
    expect(document.querySelector('.checklist')).toHaveAttribute('data-layout', 'desktop')
    expect(document.querySelector('.checklist__back')).toBeNull()
    expect(document.querySelector('.trip-shell__panel .checklist')).not.toBeNull()
  })

  it('keeps the back link on phones', async () => {
    await setup('owner', [item('Tent', 0)])
    renderPage()
    await screen.findByText('Tent')
    expect(document.querySelector('.checklist')).toHaveAttribute('data-layout', 'phone')
    expect(document.querySelector('.checklist__back')).not.toBeNull()
  })
})
