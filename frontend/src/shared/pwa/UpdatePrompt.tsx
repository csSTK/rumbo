import { useRegisterSW } from 'virtual:pwa-register/react'
import { useTranslation } from 'react-i18next'
import { isShellOrigin } from '../native/platform'
import { useDesktopLayout } from '../styles/layout'
import './update-prompt.css'

/** Offers a reload when a new service worker is waiting. The user decides when to update. */
export function UpdatePrompt() {
  // The app shell serves the bundled files itself: no service worker is registered on its origin.
  if (isShellOrigin()) return null
  return <UpdatePromptBar />
}

function UpdatePromptBar() {
  const { t } = useTranslation('ui')
  const {
    needRefresh: [needRefresh, setNeedRefresh],
    updateServiceWorker,
  } = useRegisterSW()
  const desktop = useDesktopLayout()

  if (!needRefresh) return null

  return (
    <div className="update-prompt" role="status" data-layout={desktop ? 'desktop' : 'phone'}>
      <p className="update-prompt__text">{t('updateAvailable')}</p>
      <button type="button" className="update-prompt__button" onClick={() => setNeedRefresh(false)}>
        {t('updateLater')}
      </button>
      <button
        type="button"
        className="update-prompt__button update-prompt__button--primary"
        onClick={() => void updateServiceWorker(true)}
      >
        {t('updateReload')}
      </button>
    </div>
  )
}
