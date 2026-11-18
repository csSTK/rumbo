import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './app/App'
import { initTheme } from './features/settings/theme'
import { restoreCachedLanguageWithin } from './shared/i18n'
import './index.css'

initTheme()

// The cached language applies before first paint, so an offline start is not shown in the wrong language.
// The wait is bounded: if the read hangs, the app mounts in the browser language and LanguageSync corrects it.
void restoreCachedLanguageWithin().finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
})
