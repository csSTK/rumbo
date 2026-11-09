import { liveQuery } from 'dexie'
import { useEffect, useState } from 'react'

/**
 * Subscribes to a Dexie query and re-renders whenever the tables it reads change.
 * `undefined` until the first result. `query` must only read from Dexie; `deps` are its inputs.
 */
export function useLive<T>(query: () => Promise<T>, deps: readonly unknown[]): T | undefined {
  const [value, setValue] = useState<{ deps: readonly unknown[]; data: T } | undefined>()
  useEffect(() => {
    const subscription = liveQuery(query).subscribe({
      next: (data) => setValue({ deps, data }),
      error: () => undefined, // a failed read keeps the last result
    })
    return () => subscription.unsubscribe()
  }, deps)
  // A result for other inputs (e.g. another trip) counts as not loaded yet.
  return value && value.deps.length === deps.length && value.deps.every((d, i) => Object.is(d, deps[i]))
    ? value.data
    : undefined
}
