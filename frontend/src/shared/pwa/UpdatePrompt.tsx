import { useRegisterSW } from 'virtual:pwa-register/react'
import './update-prompt.css'

/** Offers a reload when a new service worker is waiting. The user decides when to update. */
export function UpdatePrompt() {
  const {
    needRefresh: [needRefresh, setNeedRefresh],
    updateServiceWorker,
  } = useRegisterSW()

  if (!needRefresh) return null

  return (
    <div className="update-prompt" role="status">
      <p className="update-prompt__text">A new version of Rumbo is available.</p>
      <button type="button" className="update-prompt__button" onClick={() => setNeedRefresh(false)}>
        Later
      </button>
      <button
        type="button"
        className="update-prompt__button update-prompt__button--primary"
        onClick={() => void updateServiceWorker(true)}
      >
        Reload
      </button>
    </div>
  )
}
