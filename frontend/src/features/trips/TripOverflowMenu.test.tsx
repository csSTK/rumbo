import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { TripOverflowMenu } from './TripOverflowMenu'
import { seedItinerary } from './testSeed'
import { TILEJSON_URL, clearTileIndex, downloadTripTiles, tileDownloadFailed } from '../map/offlineTiles'
import { planCorridor } from '../map/tiles'
import { FakeCache } from '../../test/fakeCaches'

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children: React.ReactNode; to: string }) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}))

afterEach(() => vi.restoreAllMocks())

const TRIP_ID = '11111111-1111-4111-8111-111111111111'
const trip = {
  id: TRIP_ID, title: 'Portugal', start_date: '2027-06-01', end_date: '2027-06-08', travel_style: 'road_trip',
  vehicle_profile: 'car', max_drive_minutes_per_day: null, ev_range_km: null, daily_budget_minor: null,
  daily_budget_currency: null, cover_image_url: null, version: 1,
  created_at: '2026-11-09T10:00:00Z', updated_at: '2026-11-09T10:00:00Z', role: 'owner',
}

async function renderMenu(
  props: {
    isOwner?: boolean
    online?: boolean
    language?: 'en' | 'de'
    onShare?: () => void
    sections?: boolean
    onEdit?: () => void
    onQuickSetup?: () => void
    onImportPlan?: () => void
    onDelete?: () => void
    onDuplicate?: () => void
    onSaveTemplate?: () => void
  } = {},
) {
  await seedItinerary(trip, 'owner', [])
  await renderWithI18n(
    <TripOverflowMenu
      tripId={TRIP_ID}
      selectedDayId={null}
      isOwner={props.isOwner ?? true}
      online={props.online ?? true}
      onShare={props.onShare ?? (() => {})}
      sections={props.sections}
      onEdit={props.onEdit}
      onQuickSetup={props.onQuickSetup}
      onImportPlan={props.onImportPlan}
      onDelete={props.onDelete}
      onDuplicate={props.onDuplicate}
      onSaveTemplate={props.onSaveTemplate}
    >
      <p>offline-map-slot</p>
    </TripOverflowMenu>,
    { language: props.language ?? 'en' },
  )
  return screen.getByRole('button', { name: props.language === 'de' ? /^Mehr/ : /^More/ })
}

describe('TripOverflowMenu essentials entry', () => {
  it('links Essentials on the phone menu for a viewer', async () => {
    await userEvent.click(await renderMenu({ sections: true, isOwner: false }))
    expect(screen.getByRole('menuitem', { name: 'Essentials' })).toHaveAttribute('href', '/trips/$tripId/essentials')
  })

  it('links Essentials on the desktop menu', async () => {
    await userEvent.click(await renderMenu())
    expect(screen.getByRole('menuitem', { name: 'Essentials' })).toBeInTheDocument()
  })

  it('names the entry in German', async () => {
    await userEvent.click(await renderMenu({ sections: true, language: 'de' }))
    expect(screen.getByRole('menuitem', { name: 'Reiseinfos' })).toBeInTheDocument()
  })
})

describe('TripOverflowMenu phone sections', () => {
  it('lists the destinations in order with the offline map before Delete', async () => {
    await userEvent.click(await renderMenu({ sections: true, onEdit: () => {}, onQuickSetup: () => {}, onDelete: () => {} }))
    const items = screen.getAllByRole('menuitem').map((i) => i.textContent)
    expect(items.slice(0, 9)).toEqual(['Today', 'Edit trip', 'Quick setup', 'Share', 'Members', 'Packing list', 'Wishlist', 'Essentials', 'Trip story'])
    expect(items.at(-1)).toBe('Delete trip')
    const slot = screen.getByText('offline-map-slot')
    const del = screen.getByRole('menuitem', { name: 'Delete trip' })
    expect(slot.compareDocumentPosition(del) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('leaves out Edit and Delete without handlers', async () => {
    await userEvent.click(await renderMenu({ sections: true }))
    expect(screen.queryByRole('menuitem', { name: 'Edit trip' })).not.toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Delete trip' })).not.toBeInTheDocument()
  })

  it('does not list section links without sections', async () => {
    await userEvent.click(await renderMenu())
    for (const name of ['Today', 'Packing list', 'Wishlist', 'Trip story'])
      expect(screen.queryByRole('menuitem', { name })).not.toBeInTheDocument()
  })

  it('runs Edit and Delete and closes the menu', async () => {
    const onEdit = vi.fn()
    const onDelete = vi.fn()
    const trigger = await renderMenu({ sections: true, onEdit, onDelete })
    await userEvent.click(trigger)
    await userEvent.click(screen.getByRole('menuitem', { name: 'Edit trip' }))
    expect(onEdit).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    await userEvent.click(trigger)
    await userEvent.click(screen.getByRole('menuitem', { name: 'Delete trip' }))
    expect(onDelete).toHaveBeenCalledOnce()
  })
})

describe('TripOverflowMenu', () => {
  it('is closed at first and announces its menu to assistive technology', async () => {
    const trigger = await renderMenu()
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('offers Members, Share, the export actions and the offline map slot when opened', async () => {
    const trigger = await renderMenu()
    await userEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('menuitem', { name: 'Members' })).toHaveAttribute('href', '/trips/$tripId/members')
    expect(screen.getByRole('menuitem', { name: 'Share' })).toBeEnabled()
    expect(screen.getByRole('menuitem', { name: 'GPX (whole trip)' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Add to calendar (.ics)' })).toBeInTheDocument()
    expect(screen.getByText('offline-map-slot')).toBeInTheDocument()
  })

  it('hides Share from non-owners', async () => {
    await userEvent.click(await renderMenu({ isOwner: false }))
    expect(screen.getByRole('menuitem', { name: 'Members' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Share' })).not.toBeInTheDocument()
  })

  it('disables Share offline and explains why', async () => {
    await userEvent.click(await renderMenu({ online: false }))
    const share = screen.getByRole('menuitem', { name: 'Share' })
    expect(share).toBeDisabled()
    expect(share).toHaveAccessibleDescription('Sharing needs a connection.')
  })

  it('runs Share and closes the menu', async () => {
    const onShare = vi.fn()
    const trigger = await renderMenu({ onShare })
    await userEvent.click(trigger)
    await userEvent.click(screen.getByRole('menuitem', { name: 'Share' }))
    expect(onShare).toHaveBeenCalledOnce()
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('focuses the first item on open and moves through the items with the arrow keys', async () => {
    await userEvent.click(await renderMenu())
    const members = screen.getByRole('menuitem', { name: 'Members' })
    await waitFor(() => expect(members).toHaveFocus())
    await userEvent.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Share' })).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Essentials' })).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'GPX (whole trip)' })).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}') // the disabled calendar item is skipped
    expect(screen.getByRole('menuitem', { name: 'Subscribe to calendar' })).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}')
    expect(screen.getByRole('menuitem', { name: 'Sync to calendar' })).toHaveFocus()
    await userEvent.keyboard('{ArrowDown}')
    expect(members).toHaveFocus()
    await userEvent.keyboard('{ArrowUp}')
    expect(screen.getByRole('menuitem', { name: 'Sync to calendar' })).toHaveFocus()
  })

  it('closes on Escape and returns focus to the trigger', async () => {
    const trigger = await renderMenu()
    await userEvent.click(trigger)
    await userEvent.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
  })

  it('closes on a press outside the menu', async () => {
    await userEvent.click(await renderMenu())
    await userEvent.click(document.body)
    expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  })

  it('keeps the offline map slot mounted, hidden, while the menu is closed', async () => {
    const trigger = await renderMenu()
    const slot = screen.getByText('offline-map-slot')
    expect(slot).not.toBeVisible()
    await userEvent.click(trigger)
    expect(screen.getByText('offline-map-slot')).toBeVisible()
    await userEvent.keyboard('{Escape}')
    expect(screen.getByText('offline-map-slot')).toBe(slot)
    expect(slot).not.toBeVisible()
  })

  it('uses the German labels', async () => {
    await userEvent.click(await (async () => {
      await seedItinerary(trip, 'owner', [])
      await renderWithI18n(
        <TripOverflowMenu tripId={TRIP_ID} selectedDayId={null} isOwner online onShare={() => {}} />,
        { language: 'de' },
      )
      return screen.getByRole('button', { name: 'Mehr' })
    })())
    expect(screen.getByRole('menuitem', { name: 'Mitglieder' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Teilen' })).toBeInTheDocument()
  })
})

describe('TripOverflowMenu Quick setup', () => {
  it('runs Quick setup and closes the menu, on phone and desktop', async () => {
    for (const sections of [true, false]) {
      const onQuickSetup = vi.fn()
      await userEvent.click(await renderMenu({ sections, onQuickSetup }))
      await userEvent.click(screen.getByRole('menuitem', { name: 'Quick setup' }))
      expect(onQuickSetup).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('menuitem', { name: 'Quick setup' })).not.toBeInTheDocument()
      document.body.innerHTML = ''
    }
  })

  it('leaves it out without a handler', async () => {
    await userEvent.click(await renderMenu({ sections: true }))
    expect(screen.queryByRole('menuitem', { name: 'Quick setup' })).not.toBeInTheDocument()
  })

  it('names it Orte & Nächte in German', async () => {
    await userEvent.click(await renderMenu({ onQuickSetup: () => {}, language: 'de' }))
    expect(screen.getByRole('menuitem', { name: 'Orte & Nächte' })).toBeInTheDocument()
  })
})

describe('TripOverflowMenu templates', () => {
  it.each([false, true])('lists Duplicate trip and Save as template before the offline map and Delete (sections %s)', async (sections) => {
    await userEvent.click(await renderMenu({ sections, isOwner: false, onDuplicate: () => {}, onSaveTemplate: () => {}, onDelete: () => {} }))
    const items = screen.getAllByRole('menuitem').map((i) => i.textContent)
    expect(items.slice(-3)).toEqual(['Duplicate trip', 'Save as template', 'Delete trip'])
    const slot = screen.getByText('offline-map-slot')
    const save = screen.getByRole('menuitem', { name: 'Save as template' })
    expect(save.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('runs the handlers and stays enabled offline', async () => {
    const onDuplicate = vi.fn()
    const onSaveTemplate = vi.fn()
    const trigger = await renderMenu({ online: false, onDuplicate, onSaveTemplate })
    await userEvent.click(trigger)
    expect(screen.getByRole('menuitem', { name: 'Duplicate trip' })).toBeEnabled()
    await userEvent.click(screen.getByRole('menuitem', { name: 'Duplicate trip' }))
    expect(onDuplicate).toHaveBeenCalledOnce()
    await userEvent.click(trigger)
    await userEvent.click(screen.getByRole('menuitem', { name: 'Save as template' }))
    expect(onSaveTemplate).toHaveBeenCalledOnce()
  })

  it('shows the German labels', async () => {
    await userEvent.click(await renderMenu({ language: 'de', onDuplicate: () => {}, onSaveTemplate: () => {} }))
    expect(screen.getByRole('menuitem', { name: 'Reise duplizieren' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Als Vorlage speichern' })).toBeInTheDocument()
  })
})

describe('TripOverflowMenu Import a plan', () => {
  it('runs the handler and closes the menu, on phone and desktop', async () => {
    for (const sections of [true, false]) {
      const onImportPlan = vi.fn()
      await userEvent.click(await renderMenu({ sections, onImportPlan }))
      await userEvent.click(screen.getByRole('menuitem', { name: 'Import a plan' }))
      expect(onImportPlan).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('menuitem', { name: 'Import a plan' })).not.toBeInTheDocument()
      document.body.innerHTML = ''
    }
  })

  it('is left out without a handler (viewers)', async () => {
    await userEvent.click(await renderMenu({ sections: true }))
    expect(screen.queryByRole('menuitem', { name: 'Import a plan' })).not.toBeInTheDocument()
  })

  it('is disabled offline with a hint', async () => {
    await userEvent.click(await renderMenu({ online: false, onImportPlan: () => {} }))
    expect(screen.getByRole('menuitem', { name: 'Import a plan' })).toBeDisabled()
    expect(screen.getByText('Importing a plan needs a connection.')).toBeInTheDocument()
  })

  it('is called Plan importieren in German', async () => {
    await userEvent.click(await renderMenu({ onImportPlan: () => {}, language: 'de' }))
    expect(screen.getByRole('menuitem', { name: 'Plan importieren' })).toBeInTheDocument()
  })
})

describe('TripOverflowMenu calendar sync', () => {
  for (const [role, sections] of [['owner', false], ['editor', true], ['viewer', false], ['viewer', true]] as const) {
    it(`offers Sync to calendar to a ${role} (${sections ? 'phone' : 'desktop'}) and opens the sheet`, async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })))
      await seedItinerary({ ...trip, role }, role, [])
      await renderWithI18n(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <TripOverflowMenu tripId={TRIP_ID} selectedDayId={null} isOwner={role === 'owner'} online onShare={() => {}} sections={sections} />
        </QueryClientProvider>,
        { language: 'en' },
      )
      await userEvent.click(screen.getByRole('button', { name: 'More' }))
      await userEvent.click(screen.getByRole('menuitem', { name: 'Sync to calendar' }))
      expect(await screen.findByRole('dialog', { name: 'Sync to calendar' })).toBeInTheDocument()
      vi.unstubAllGlobals()
    })
  }
})

describe('TripOverflowMenu failed offline map download', () => {
  async function failDownload() {
    vi.stubGlobal('caches', { open: async () => new FakeCache(), delete: async () => true })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) =>
        String(input) === TILEJSON_URL
          ? new Response(JSON.stringify({ tiles: ['https://tiles.example/{z}/{x}/{y}.pbf'] }))
          : new Response('x', { status: 500 }),
      ),
    )
    const plan = planCorridor([[[-9.14, 38.72], [-9.0, 38.8]]], [])
    await expect(downloadTripTiles(TRIP_ID, plan)).rejects.toThrow()
    await waitFor(() => expect(tileDownloadFailed(TRIP_ID)).toBe(true))
  }
  afterEach(async () => {
    vi.unstubAllGlobals()
    await clearTileIndex()
  })

  it.each([false, true])('cues and announces the failure outside the closed menu (sections %s)', async (sections) => {
    await failDownload()
    await renderMenu({ sections })
    expect(await screen.findByRole('alert')).toHaveTextContent('The offline map download failed. Open More to resume it.')
    expect(screen.getByRole('button', { name: 'More, offline map download failed' })).toBeInTheDocument()
  })

  it('shows no cue without a failure', async () => {
    await renderMenu()
    expect(screen.getByRole('button', { name: 'More' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
