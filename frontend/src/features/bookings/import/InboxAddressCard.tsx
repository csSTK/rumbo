import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../../shared/api/apiFetch'
import { aiSettingsQuery } from '../../settings/ai/api'
import { inboxAddressQuery, rotateInboxAddress } from './api'
import './import.css'

/** The user's forwarding address (settings). Hidden when the server has no inbox. */
export function InboxAddressCard() {
  const { t } = useTranslation('bookingImport')
  const settings = useQuery(aiSettingsQuery)
  const active = settings.data?.providers.find((p) => p.provider === settings.data.active_provider)
  const hasKey = active?.status === 'valid'
  const { data, error } = useQuery({ ...inboxAddressQuery, enabled: hasKey })
  const [copied, setCopied] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const queryClient = useQueryClient()
  const rotate = useMutation({
    mutationFn: rotateInboxAddress,
    onSuccess: (next) => {
      queryClient.setQueryData(inboxAddressQuery.queryKey, next)
      setConfirming(false)
      setCopied(false)
    },
  })

  const noKey = settings.isSuccess && !hasKey
  const needsKey = noKey || (error instanceof ApiError && error.status === 403)
  if (!data && !needsKey) return null // loading, not configured, or any other failure

  async function copy(address: string) {
    try {
      await navigator.clipboard.writeText(address)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="settings__card">
      <h2 className="settings__heading">{t('card.heading')}</h2>
      {data && hasKey ? (
        <>
          <p className="settings__text">{t('card.forward')}</p>
          <p className="settings__text settings__mono">{data.address}</p>
          <button type="button" className="settings__button" onClick={() => void copy(data.address)}>
            {t('card.copy')}
          </button>
          {confirming ? (
            <div className="import__confirm" role="group" aria-label={t('card.replaceGroup')}>
              <p className="settings__text">
                {t('card.replaceWarning')}
              </p>
              {rotate.isError && (
                <p role="alert" className="settings__text">
                  {t('card.rotateError')}
                </p>
              )}
              <div className="import__confirm-actions">
                <button
                  type="button"
                  className="settings__button import__button--quiet"
                  onClick={() => setConfirming(false)}
                >
                  {t('card.cancel')}
                </button>
                <button
                  type="button"
                  className="settings__button"
                  disabled={rotate.isPending}
                  onClick={() => rotate.mutate()}
                >
                  {t('card.replace')}
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="settings__button import__button--quiet"
              onClick={() => {
                rotate.reset()
                setConfirming(true)
              }}
            >
              {t('card.new')}
            </button>
          )}
          {copied && (
            <p role="status" className="settings__text">
              {t('card.copied')}
            </p>
          )}
          <Link to="/inbox" className="settings__row">
            <span>{t('card.review')}</span>
          </Link>
        </>
      ) : (
        <>
          <p className="settings__text">{t('card.needsKey')}</p>
          <Link to="/settings/ai" className="settings__row">
            <span>{t('card.aiSettings')}</span>
          </Link>
        </>
      )}
    </div>
  )
}
