import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { renderWithI18n } from '../../test/renderWithI18n'
import { EssentialsCard } from './EssentialsCard'

describe('EssentialsCard', () => {
  it('shows the basics of a known country', async () => {
    await renderWithI18n(<EssentialsCard code="TH" />)
    expect(screen.getByRole('heading', { name: 'Thailand' })).toBeInTheDocument()
    expect(screen.getByText('A, B, C, O')).toBeInTheDocument()
    expect(screen.getByText('230 V')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /1669/ })).toHaveAttribute('href', 'tel:1669')
    expect(screen.getByText('Left')).toBeInTheDocument()
    expect(screen.getByText(/Thai Baht/)).toBeInTheDocument()
    expect(screen.getByText('Round up the bill')).toBeInTheDocument()
    expect(screen.getByText(/As of/)).toBeInTheDocument()
    expect(screen.getByLabelText(/Price level/)).toBeInTheDocument()
  })

  it('shows no call link for a country with no published number', async () => {
    await renderWithI18n(<EssentialsCard code="SS" />)
    expect(screen.getByText('230 V')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: /Call/ })).not.toBeInTheDocument()
  })

  it('says a country has no central emergency number instead of hiding the row', async () => {
    await renderWithI18n(<EssentialsCard code="SS" />)
    expect(screen.getByText('Emergency')).toBeInTheDocument()
    expect(screen.getByText('No central emergency number published')).toBeInTheDocument()
  })

  it('marks only the Wikipedia-only numbers of a mixed row and ties the note to them', async () => {
    await renderWithI18n(<EssentialsCard code="BE" />)
    const note = screen.getByText('Not confirmed by an official source. Check locally.')
    const confirmed = screen.getByRole('link', { name: /Call General 112/ })
    const marked = screen.getByRole('link', { name: /Call Police 101/ })
    expect(confirmed).not.toHaveAttribute('aria-describedby')
    expect(marked).toHaveAttribute('aria-describedby', note.id)
    expect(note.id).not.toBe('')
    expect(confirmed.compareDocumentPosition(marked) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(marked.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps one note for a row with only unconfirmed numbers', async () => {
    await renderWithI18n(<EssentialsCard code="CX" />)
    const note = screen.getByText('Not confirmed by an official source. Check locally.')
    const links = screen.getAllByRole('link', { name: /Call/ })
    expect(links.length).toBeGreaterThan(0)
    for (const link of links) expect(link).toHaveAttribute('aria-describedby', note.id)
  })

  it('shows no unconfirmed note for officially sourced numbers', async () => {
    await renderWithI18n(<EssentialsCard code="TH" />)
    expect(screen.queryByText(/Not confirmed/)).not.toBeInTheDocument()
  })

  it.each([['de', 'Nicht durch eine offizielle Quelle bestätigt. Vor Ort prüfen.', 'Keine zentrale Notrufnummer veröffentlicht'],
    ['es', 'No confirmado por una fuente oficial. Compruébalo allí.', 'No hay un número de emergencias central publicado'],
    ['fr', 'Non confirmé par une source officielle. Vérifie sur place.', 'Aucun numéro d’urgence central publié']] as const)(
    'has the notes in %s',
    async (language, note, none) => {
      const { unmount } = await renderWithI18n(<EssentialsCard code="CZ" />, { language })
      expect(screen.getByText(note)).toBeInTheDocument()
      unmount()
      await renderWithI18n(<EssentialsCard code="SS" />, { language })
      expect(screen.getByText(none)).toBeInTheDocument()
    },
  )

  it('shows an international emergency number readably and dials it', async () => {
    await renderWithI18n(<EssentialsCard code="LR" />)
    const link = screen.getByRole('link', { name: /Call Police \+231 770 800 911/ })
    expect(link).toHaveAttribute('href', 'tel:+231770800911')
    expect(link).toHaveTextContent('Police +231 770 800 911')
  })

  it('links the official travel advice in a new tab', async () => {
    await renderWithI18n(<EssentialsCard code="TH" />)
    const link = screen.getByRole('link', { name: 'Official travel advice (opens in a new tab)' })
    expect(link).toHaveAttribute('href', 'https://www.gov.uk/foreign-travel-advice/thailand')
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'))
  })

  it('shows No data yet for an unknown country without an error', async () => {
    await renderWithI18n(<EssentialsCard code="QQ" />)
    expect(screen.getByText('No data yet')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByText('230 V')).not.toBeInTheDocument()
  })

  it('renders in German with the German advice link', async () => {
    await renderWithI18n(<EssentialsCard code="ES" />, { language: 'de' })
    expect(screen.getByRole('heading', { name: 'Spanien' })).toBeInTheDocument()
    expect(screen.getByText('Rechtsverkehr')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Offizielle Reisehinweise (öffnet in neuem Tab)' })).toHaveAttribute(
      'href',
      'https://www.auswaertiges-amt.de/de/service/laender/spanien-node',
    )
  })
})
