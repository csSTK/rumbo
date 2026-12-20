// A `<meta name="referrer" content="no-referrer">` for pages whose URL carries a secret
// (/shared/<token>, /join/<token>). One shared tag: the route sets it before its code chunks load
// (client-side navigation), the page keeps it while mounted, and leaving removes it.
const SELECTOR = 'meta[name="referrer"][data-rumbo-no-referrer]'

/** Idempotent: adds the tag unless it is already there. */
export function applyNoReferrer(): void {
  if (document.head.querySelector(SELECTOR)) return
  const meta = document.createElement('meta')
  meta.name = 'referrer'
  meta.content = 'no-referrer'
  meta.setAttribute('data-rumbo-no-referrer', '')
  document.head.appendChild(meta)
}

const TOKEN_PATH = /^\/+(shared|join)\//i
let currentPathname: () => string = () => window.location.pathname

/** The router tells where it is going, so leaving one token page for another keeps the tag. */
export function setNoReferrerPathSource(source: () => string): void {
  currentPathname = source
}

/** Removes the tag unless the app is on (or heading to) a token page; one owner for routes and pages. */
export function clearNoReferrer(): void {
  if (TOKEN_PATH.test(currentPathname())) return
  document.head.querySelectorAll(SELECTOR).forEach((m) => m.remove())
}
