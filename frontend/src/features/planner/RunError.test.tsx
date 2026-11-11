import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { RunError } from './RunError'

async function renderError(error: string | null, code: string | null) {
  const root = createRootRoute({ component: () => <RunError error={error} code={code} fallback="It failed." /> })
  const router = createRouter({
    routeTree: root.addChildren([createRoute({ getParentRoute: () => root, path: '/settings/ai' })]),
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  render(<RouterProvider router={router} />)
  await screen.findByRole('alert')
}

describe('RunError', () => {
  it.each(['ai_key_removed', 'ai_key_rejected'])('links to the AI settings for %s', async (code) => {
    await renderError('Your key is gone', code)
    expect(screen.getByRole('alert')).toHaveTextContent('Your key is gone')
    expect(screen.getByRole('link', { name: 'Open AI settings' })).toHaveAttribute('href', '/settings/ai')
  })

  it('shows no link for other codes or none', async () => {
    await renderError('Took too long', 'timeout')
    expect(screen.getByRole('alert')).toHaveTextContent('Took too long')
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('falls back to the given text', async () => {
    await renderError(null, null)
    expect(screen.getByRole('alert')).toHaveTextContent('It failed.')
  })
})
