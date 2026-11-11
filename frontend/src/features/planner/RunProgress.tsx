import { useTranslation } from 'react-i18next'

/** A draft in progress: announced to screen readers, with a bar that holds still under reduced motion. */
export function RunProgress({ prompt, label }: { prompt: string; label?: string }) {
  const { t } = useTranslation('planner')
  const text = label ?? t('progress.drafting')
  return (
    <div className="planner__card" role="status" aria-label={text}>
      {prompt && <p className="planner__prompt">{prompt}</p>}
      <p className="planner__state">{t('progress.wait', { label: text })}</p>
      <div className="planner__bar" aria-hidden="true">
        <span className="planner__bar-fill" />
      </div>
    </div>
  )
}
