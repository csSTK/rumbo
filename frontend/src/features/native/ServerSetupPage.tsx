import { useEffect, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { setServerUrl } from '../../shared/native/serverUrl'
import { getShellInfo } from '../../shared/native/shellInfo'
import { validateServer, type ServerError } from './validateServer'
import './native.css'

/**
 * First-run screen of the app shell, shown on the bundled origin instead of the router: asks for the address of
 * the Rumbo server, checks it and only then stores it and restarts the WebView on it.
 */
export function ServerSetupPage({ onCancel }: { onCancel?: () => void } = {}) {
  const { t } = useTranslation('native')
  const [value, setValue] = useState('')
  const [error, setError] = useState<ServerError | 'save' | null>(null)
  const [busy, setBusy] = useState(false)
  const [domains, setDomains] = useState<string[]>([])
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let alive = true
    void getShellInfo().then((info) => alive && setDomains(info.allowedDomains))
    return () => {
      alive = false
    }
  }, [])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const check = await validateServer(value)
      if (!check.ok) {
        setError(check.error)
        inputRef.current?.focus()
        return
      }
      await setServerUrl(check.origin) // restarts the WebView on the server
    } catch {
      setError('save')
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="server-setup">
      <form className="server-setup__card" onSubmit={(event) => void submit(event)} noValidate>
        <h1 className="server-setup__title">{t('setup.title')}</h1>
        <p className="server-setup__text">{t('setup.text')}</p>
        <label className="server-setup__label" htmlFor="server-url">
          {t('setup.label')}
        </label>
        <input
          id="server-url"
          ref={inputRef}
          className="server-setup__input"
          type="url"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="url"
          placeholder={t('setup.placeholder')}
          value={value}
          aria-invalid={error !== null}
          aria-describedby={error ? 'server-url-error' : undefined}
          onChange={(event) => setValue(event.target.value)}
        />
        {domains.length > 0 && <p className="server-setup__hint">{t('setup.allowedDomains', { domains: domains.join(', ') })}</p>}
        {error && (
          <p id="server-url-error" role="alert" className="server-setup__notice">
            {t(`errors.${error}`)}
          </p>
        )}
        <p role="status" className="server-setup__status">
          {busy ? t('setup.checking') : ''}
        </p>
        <button type="submit" className="server-setup__button" aria-disabled={busy}>
          {busy ? t('setup.checking') : t('setup.connect')}
        </button>
        {onCancel && (
          <button type="button" className="server-setup__button server-setup__button--quiet" disabled={busy} onClick={onCancel}>
            {t('setup.back')}
          </button>
        )}
      </form>
    </main>
  )
}
