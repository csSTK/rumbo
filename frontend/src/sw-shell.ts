// App-shell navigation handler of the service worker (side-effect-free, unit-tested in
// sw-shell.test.ts; sw.ts registers the route). The cached index response carries no Referrer-Policy,
// so for the secret-bearing pages /shared/<token> and /join/<token> (which nginx maps to no-referrer on
// a direct load) the worker adds the header itself: every asset fetched before the page mounts would
// otherwise send the token path as Referer.
// Case-insensitive and tolerant of leading slashes: the client router serves /Shared/<token> and //shared/<token> too.
const NO_REFERRER_PATH = /^\/+(shared|join)\//i

export function needsNoReferrer(url: URL): boolean {
  return NO_REFERRER_PATH.test(url.pathname)
}

export function withNoReferrer(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('Referrer-Policy', 'no-referrer')
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

export function shellHandler<O extends { url: URL }>(shell: (options: O) => Promise<Response>) {
  return async (options: O): Promise<Response> => {
    const response = await shell(options)
    return needsNoReferrer(options.url) ? withNoReferrer(response) : response
  }
}
