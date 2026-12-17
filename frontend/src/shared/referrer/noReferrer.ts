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

export function clearNoReferrer(): void {
  document.head.querySelectorAll(SELECTOR).forEach((m) => m.remove())
}
