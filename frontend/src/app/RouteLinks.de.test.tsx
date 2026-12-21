import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { i18n } from '../shared/i18n'
import { LAZY_CHUNK_TIMEOUT } from '../test/waits'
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
  // Load the route before the first render, so the render and the role queries below are the only work left.
  await router.load()
  render(<RouterProvider router={router} />)
}

describe('RouteLinks', () => {
  // Only the first test of this file pays the cold start (first router render, first jsdom role query), which can
  // exceed the 5 s cap under load (6.8 s in the failing run); the English sibling has no budget for that reason.
  it('shows German labels', async () => {
    await show('de')
    expect(await screen.findByRole('link', { name: 'Einstellungen' }, { timeout: LAZY_CHUNK_TIMEOUT })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Zurück' })).toBeInTheDocument()
  }, LAZY_CHUNK_TIMEOUT * 2)
  it('shows English labels', async () => {
    await show('en')
    expect(await screen.findByRole('link', { name: 'Settings' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back' })).toBeInTheDocument()
  })
})

describe('BackLink markup', () => {
  it('uses the shared back-control class', async () => {
    await show('en')
    const link = await screen.findByRole('link', { name: 'Back' })
    expect(link).toHaveClass('back-control')
    expect(link.className).not.toMatch(/settings__back/)
  })
})
