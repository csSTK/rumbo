import { useMutation, useQueryClient } from '@tanstack/react-query'
import { logout, meQuery } from './api'
import './sign-out.css'

export function SignOutButton({ onSignedOut }: { onSignedOut: () => void }) {
  const client = useQueryClient()
  const signOut = useMutation({
    mutationFn: () => logout(),
    onSuccess: () => {
      client.removeQueries({ queryKey: meQuery.queryKey })
      onSignedOut()
    },
  })

  return (
    <button
      type="button"
      className="sign-out"
      disabled={signOut.isPending}
      onClick={() => signOut.mutate()}
    >
      Sign out
    </button>
  )
}
