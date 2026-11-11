import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { runErrorText } from '../../shared/api/errorText'

/** Failure codes after which the user has to fix their AI key before trying again. */
const KEY_ERROR_CODES = ['ai_key_removed', 'ai_key_rejected']

/** A failed run's message, with a way to the AI settings when the cause is the key. */
export function RunError({ error, code, fallback }: { error: string | null; code: string | null; fallback: string }) {
  const { t } = useTranslation('planner')
  const keyProblem = code !== null && KEY_ERROR_CODES.includes(code)
  return (
    <div role="alert" className="planner__error">
      <span>{runErrorText(code, error) ?? fallback}</span>
      {keyProblem && (
        <>
          {' '}
          <Link to="/settings/ai" className="planner__error-link">
            {t('error.openSettings')}
          </Link>
        </>
      )}
    </div>
  )
}
