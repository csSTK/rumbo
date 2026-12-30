import type { Ref } from 'react'
import { useTranslation } from 'react-i18next'
import { SparklesIcon } from './icons'

/** The 44 px accent button that opens the assistant. */
export function SparkleButton({ onClick, buttonRef }: { onClick: () => void; buttonRef?: Ref<HTMLButtonElement> }) {
  const { t } = useTranslation('assistant')
  return (
    <button ref={buttonRef} type="button" className="sparkle-button" data-sheet-clear aria-label={t('open')} onClick={onClick}>
      <SparklesIcon />
    </button>
  )
}
