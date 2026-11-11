import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { i18n } from '../shared/i18n'
import { BackLink, SettingsLink } from './RouteLinks'

async function show(language: 'en' | 'de') {
  await i18n.changeLanguage(language)
  const root = createRootRoute({
    component: () => (
      <>
        <SettingsLink />
        <BackLink to="/" />
      </>
    ),
  })
  const router = createRouter({
    routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: '/x' })]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  render(<RouterProvider router={router} />)
}

describe('RouteLinks', () => {
  it('shows German labels', async () => {
    await show('de')
    expect(await screen.findByRole('link', { name: 'Einstellungen' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Zurück' })).toBeInTheDocument()
  })
  it('shows English labels', async () => {
    await show('en')
    expect(await screen.findByRole('link', { name: 'Settings' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back' })).toBeInTheDocument()
  })
})
