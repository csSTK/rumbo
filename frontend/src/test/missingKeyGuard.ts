import type { i18n as I18n } from 'i18next'

/** Makes a `t()` call whose key has no entry in the en catalog throw (a missing de key still falls back to en silently). */
export function installMissingKeyGuard(instance: I18n): void {
  instance.options.saveMissing = true
  instance.options.missingKeyHandler = (languages, namespace, key) => {
    if (languages.includes('en')) throw new Error(`i18n: missing en key "${namespace}:${key}"`)
  }
}
