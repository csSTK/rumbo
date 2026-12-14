import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const addListener = vi.fn()
const getLaunchUrl = vi.fn()
const getServerUrl = vi.fn()
const remove = vi.fn()
let native = true
let shell = false

vi.mock('@capacitor/app', () => ({ App: { addListener, getLaunchUrl } }))
vi.mock('./serverUrl', () => ({ getServerUrl }))
vi.mock('./platform', () => ({ isNative: () => native, isShellOrigin: () => shell }))

const { startAppLinks, acceptableAppLink, HANDLED_LAUNCH_KEY } = await import('./appLinks')

const SERVER = 'https://trips.example.com'
let emit: (event: { url: string }) => Promise<void>

beforeEach(() => {
  sessionStorage.clear()
  native = true
  shell = false
  getServerUrl.mockResolvedValue(SERVER)
  getLaunchUrl.mockResolvedValue(undefined)
  remove.mockResolvedValue(undefined)
  addListener.mockImplementation(async (_name: string, cb: typeof emit) => {
    emit = cb
    return { remove }
  })
})
afterEach(() => vi.clearAllMocks())

async function open(url: string) {
  await emit({ url })
}

describe('startAppLinks', () => {
  it('forwards the magic link to the WebView with the fragment unchanged', async () => {
    const navigate = vi.fn()
    await startAppLinks({ navigate })
    await open(`${SERVER}/login/confirm#token=abc`)
    expect(navigate).toHaveBeenCalledWith(`${SERVER}/login/confirm#token=abc`)
  })

  // Rejected: the parsed link is not exactly https + the stored origin + /login/confirm without credentials.
  it.each([
    ['another host', 'https://evil.example.com/login/confirm#token=abc'],
    ['a look-alike host', 'https://trips.example.com.evil.io/login/confirm#token=abc'],
    ['a trailing-dot host', 'https://trips.example.com./login/confirm#token=abc'],
    ['an IDN/punycode look-alike', 'https://xn--trps-example-9fb.com/login/confirm#token=abc'],
    ['another port', 'https://trips.example.com:8443/login/confirm#token=abc'],
    ['userinfo', 'https://user:pw@trips.example.com/login/confirm#token=abc'],
    ['a user without password', 'https://user@trips.example.com/login/confirm#token=abc'],
    ['http', 'http://trips.example.com/login/confirm#token=abc'],
    ['another path', `${SERVER}/trips#token=abc`],
    ['a nested path', `${SERVER}/login/confirm/x#token=abc`],
    ['a trailing slash', `${SERVER}/login/confirm/#token=abc`],
    ['a percent-encoded path', `${SERVER}/login/%63onfirm#token=abc`],
    ['a malformed url', 'not a url'],
    ['a custom scheme', 'rumbo://login/confirm#token=abc'],
    ['javascript:', 'javascript:alert(1)//login/confirm#token=abc'],
    ['data:', 'data:text/html,<script>1</script>'],
  ])('ignores %s', async (_label, url) => {
    const navigate = vi.fn()
    await startAppLinks({ navigate })
    await open(url)
    expect(navigate).not.toHaveBeenCalled()
  })

  it('ignores every link when no server is stored', async () => {
    getServerUrl.mockResolvedValue(null)
    const navigate = vi.fn()
    await startAppLinks({ navigate })
    await open(`${SERVER}/login/confirm#token=abc`)
    expect(navigate).not.toHaveBeenCalled()
  })

  it('opens the link that started the app', async () => {
    getLaunchUrl.mockResolvedValue({ url: `${SERVER}/login/confirm#token=cold` })
    const navigate = vi.fn()
    await startAppLinks({ navigate })
    expect(navigate).toHaveBeenCalledWith(`${SERVER}/login/confirm#token=cold`)
  })

  it('navigates once when the launch link is also reported as appUrlOpen', async () => {
    const url = `${SERVER}/login/confirm#token=cold`
    getLaunchUrl.mockResolvedValue({ url })
    const navigate = vi.fn()
    await startAppLinks({ navigate })
    await open(url)
    expect(navigate).toHaveBeenCalledTimes(1)
  })

  it('does not navigate again for the same launch link after a reload', async () => {
    const url = `${SERVER}/login/confirm#token=cold`
    getLaunchUrl.mockResolvedValue({ url })
    const first = vi.fn()
    await startAppLinks({ navigate: first, currentUrl: () => 'https://trips.example.com/' })
    expect(first).toHaveBeenCalledTimes(1)
    const reloaded = vi.fn() // main.tsx runs again, getLaunchUrl still returns the same link
    await startAppLinks({ navigate: reloaded, currentUrl: () => 'https://trips.example.com/' })
    expect(reloaded).not.toHaveBeenCalled()
  })

  it('stores only a hash of the launch link, never the token', async () => {
    getLaunchUrl.mockResolvedValue({ url: `${SERVER}/login/confirm#token=secret` })
    await startAppLinks({ navigate: vi.fn(), currentUrl: () => 'https://trips.example.com/' })
    const stored = sessionStorage.getItem(HANDLED_LAUNCH_KEY)
    expect(stored).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain('secret')
  })

  it('does not navigate when the WebView is already on the launch link', async () => {
    const url = `${SERVER}/login/confirm#token=cold`
    getLaunchUrl.mockResolvedValue({ url })
    const navigate = vi.fn()
    await startAppLinks({ navigate, currentUrl: () => url })
    expect(navigate).not.toHaveBeenCalled()
  })

  it('still opens a new appUrlOpen link after a handled launch link', async () => {
    getLaunchUrl.mockResolvedValue({ url: `${SERVER}/login/confirm#token=cold` })
    const navigate = vi.fn()
    await startAppLinks({ navigate, currentUrl: () => 'https://trips.example.com/' })
    await open(`${SERVER}/login/confirm#token=new`)
    expect(navigate).toHaveBeenLastCalledWith(`${SERVER}/login/confirm#token=new`)
  })

  it('still opens the launch link once when sessionStorage is blocked', async () => {
    getLaunchUrl.mockResolvedValue({ url: `${SERVER}/login/confirm#token=cold` })
    const spy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    const navigate = vi.fn()
    await startAppLinks({ navigate, currentUrl: () => 'https://trips.example.com/' })
    spy.mockRestore()
    expect(navigate).toHaveBeenCalledTimes(1)
  })

  it('does nothing when not native', async () => {
    native = false
    await startAppLinks({ navigate: vi.fn() })
    expect(addListener).not.toHaveBeenCalled()
    expect(getLaunchUrl).not.toHaveBeenCalled()
  })

  it('does nothing on the bundled shell origin', async () => {
    shell = true
    await startAppLinks({ navigate: vi.fn() })
    expect(addListener).not.toHaveBeenCalled()
  })

  it('stops listening when the returned function is called', async () => {
    const stop = await startAppLinks({ navigate: vi.fn() })
    await stop()
    expect(remove).toHaveBeenCalled()
  })
})

describe('acceptableAppLink', () => {
  // Accepted after URL normalisation: an uppercase scheme or host and the default port :443 parse to the stored origin.
  it.each([
    ['an uppercase scheme and host', 'HTTPS://TRIPS.EXAMPLE.COM/login/confirm#token=abc'],
    ['the explicit default port', 'https://trips.example.com:443/login/confirm#token=abc'],
  ])('accepts %s as the rebuilt link', (_label, url) => {
    expect(acceptableAppLink(url, SERVER)).toBe(`${SERVER}/login/confirm#token=abc`)
  })

  it('compares the stored origin exactly', () => {
    expect(acceptableAppLink(`${SERVER}/login/confirm#t=1`, 'https://trips.example.com:8443')).toBeNull()
    expect(acceptableAppLink(`${SERVER}/login/confirm#t=1`, 'https://trips.example.com.')).toBeNull()
  })

  it('keeps the fragment of an accepted link and drops the query', () => {
    expect(acceptableAppLink(`${SERVER}/login/confirm?x=1#token=a%20b`, SERVER)).toBe(
      `${SERVER}/login/confirm#token=a%20b`,
    )
  })
})
