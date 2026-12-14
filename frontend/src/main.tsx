import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app/App'
import { initTheme } from './features/settings/theme'
import { restoreCachedLanguageWithin } from './shared/i18n'
import { startAppLinks } from './shared/native/appLinks'
import { requestPersistentStorage } from './shared/native/storage'
import './index.css'

initTheme()
void startAppLinks().catch(() => undefined) // native app only: magic links open in the app
void requestPersistentStorage() // native app only, once per install: keep offline data from being evicted

// The cached language applies before first paint, so an offline start is not shown in the wrong language.
// The wait is bounded: if the read hangs, the app mounts in the browser language and LanguageSync corrects it.
void restoreCachedLanguageWithin().finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
})
