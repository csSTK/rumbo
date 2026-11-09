import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from './api'
import { SignOutButton } from './SignOutButton'

afterEach(() => vi.restoreAllMocks())

describe('SignOutButton', () => {
  it('logs out, forgets the session and calls onSignedOut', async () => {
    const logout = vi.spyOn(api, 'logout').mockResolvedValue(undefined)
    const client = new QueryClient()
    client.setQueryData(api.meQuery.queryKey, { id: '1', email: 'a@b.c', display_name: null })
    const onSignedOut = vi.fn()
    render(
      <QueryClientProvider client={client}>
        <SignOutButton onSignedOut={onSignedOut} />
      </QueryClientProvider>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(onSignedOut).toHaveBeenCalled())
    expect(logout).toHaveBeenCalled()
    expect(client.getQueryData(api.meQuery.queryKey)).toBeUndefined()
  })
})
