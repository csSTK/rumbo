import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { db } from '../../shared/offline/db'
import { renderWithI18n } from '../../test/renderWithI18n'
import { ProposalCard } from './ProposalCard'

// The stay list never arrives: the card must keep saying it is checking, never "empty".
vi.mock('../trips/hooks', async (orig) => ({ ...(await orig<typeof import('../trips/hooks')>()), useStays: () => undefined }))

afterEach(async () => {
  cleanup()
  await db.clearAll()
})

describe('ProposalCard stay shrink while the stays load', () => {
  it('says it is checking, not that the days are empty', async () => {
    await renderWithI18n(
      <QueryClientProvider client={new QueryClient()}>
        <ProposalCard
          summary="Shorter Lisbon"
          ops={[{ op: 'set_stay_nights', label: 'Change Lisbon from 3 to 2 nights', code: 'set_stay_nights_shrinks', params: { name: 'Lisbon', old: 3, new: 2 }, stay_id: 's1' }]}
          tripId="trip-1"
          state="pending"
          canConfirm
          busy={false}
          error={null}
          onConfirm={vi.fn()}
          onReject={vi.fn()}
        />
      </QueryClientProvider>,
    )
    await new Promise((r) => setTimeout(r, 100))
    const status = screen.getByRole('status')
    expect(status).toHaveTextContent('Checking for photos and GPX tracks')
    expect(status).not.toHaveTextContent('is empty')
  })
})
