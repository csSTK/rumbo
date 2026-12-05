import { useTranslation } from 'react-i18next'
import { CloseIcon } from './icons'

/** The day or stop the chat is looking at; the x sends the next message without it. */
export function ContextChip({ name, onRemove }: { name: string; onRemove: () => void }) {
  const { t } = useTranslation('assistant')
  return (
    <div className="chat__chip" role="group" aria-label={t('chip.label', { name })}>
      <span className="chat__chip-name">{name}</span>
      <button type="button" className="chat__chip-remove" aria-label={t('chip.remove', { name })} onClick={onRemove}>
        <CloseIcon />
      </button>
    </div>
  )
}
