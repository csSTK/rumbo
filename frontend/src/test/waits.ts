/**
 * Named timeouts for async waits in tests. Testing Library and vi.waitFor default to 1 s, which is
 * enough alone but not when several vitest workers (plus a backend pytest run) share the CPU.
 * Use these only where the wait has a known slow step; never as a blanket bump.
 */

/** First render of a lazy route chunk: vite must transform and import it, which stalls under CPU load. */
export const LAZY_CHUNK_TIMEOUT = 10_000

/** A Dexie write (fake-indexeddb) followed by a live-query re-render. */
export const LOCAL_WRITE_TIMEOUT = 5_000

/** A mocked network response (react-query fetch) followed by the re-render of the list it fills, e.g. nearby results after a chip click. */
export const FETCH_RESULT_TIMEOUT = 5_000
