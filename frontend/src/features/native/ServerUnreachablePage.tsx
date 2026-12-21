import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { restartShell } from '../../shared/native/serverUrl'
import { ServerSetupPage } from './ServerSetupPage'
import './native.css'

/**
 * Shown on the bundled origin when the stored server could not be loaded at cold start. Retry relaunches the shell
 * on the stored server; Change server opens the first-run screen (the stored address stays until a new one is saved).
 */
export function ServerUnreachablePage({ host }: { host: string | null }) {
  const { t } = useTranslation('native')
  const [busy, setBusy] = useState(false)
  const [changing, setChanging] = useState(false)

  if (changing) return <ServerSetupPage onCancel={() => setChanging(false)} />

  async function retry() {
    if (busy) return
    setBusy(true)
    try {
      await restartShell()
    } catch {
      setBusy(false)
    }
  }

  return (
    <main className="server-setup">
      <section className="server-setup__card">
        <h1 className="server-setup__title">{t('unreachable.title')}</h1>
        <p className="server-setup__text">{host ? t('unreachable.text', { host }) : t('unreachable.textNoHost')}</p>
        <p className="server-setup__hint">{t('unreachable.hint')}</p>
        <p role="status" className="server-setup__status">
          {busy ? t('unreachable.retrying') : ''}
        </p>
        <button type="button" className="server-setup__button" aria-disabled={busy} onClick={() => void retry()}>
          {busy ? t('unreachable.retrying') : t('unreachable.retry')}
        </button>
        <button type="button" className="server-setup__button server-setup__button--quiet" onClick={() => setChanging(true)}>
          {t('unreachable.change')}
        </button>
      </section>
    </main>
  )
}
