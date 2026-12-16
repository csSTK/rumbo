import { useTranslation } from 'react-i18next'
import type { Starter } from './starterPrompts'

/** Suggested first messages for an empty chat; a tap sends the text. */
export function Starters({ starters, disabled, onPick }: { starters: Starter[]; disabled: boolean; onPick: (text: string) => void }) {
  const { t } = useTranslation('assistant')
  if (starters.length === 0) return null
  return (
    <div role="group" aria-label={t('startersLabel')} className="chat__starters">
      {starters.map((s) => {
        const label = t(`starters.${s.key}`, s.params ?? {})
        return (
          <button key={s.id} type="button" className="chat__starter" disabled={disabled} onClick={() => onPick(label)}>
            {label}
          </button>
        )
      })}
    </div>
  )
}
