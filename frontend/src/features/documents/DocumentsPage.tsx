import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { apiErrorText } from '../../shared/api/errorText'
import { i18n } from '../../shared/i18n'
import { db } from '../../shared/offline/db'
import { useLive } from '../../shared/offline/useLive'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { BackLink } from '../../app/RouteLinks'
import { deleteDocument, documentsQuery, type DocumentKind, type VaultDocument } from './api'
import { AddDocumentSheet } from './AddDocumentSheet'
import { expiryBadge } from './expiry'
import { removeOffline, saveOffline } from './offline'
import { DocumentViewer } from './DocumentViewer'
import './documents.css'

export const KIND_ORDER: DocumentKind[] = ['passport', 'visa', 'insurance', 'id_card', 'other']

function errorMessage(error: unknown): string {
  if (error instanceof ApiError && error.message) return apiErrorText(error)
  return i18n.t('documents:networkError')
}

export function DocumentsPage() {
  const { t } = useTranslation('documents')
  const online = useOnlineStatus()
  const { data, isPending, isError } = useQuery(documentsQuery)
  const stored = useLive(() => db.document_files.toArray(), [])
  const offlineIds = new Set((stored ?? []).map((f) => f.id))
  const [adding, setAdding] = useState(false)
  const [viewing, setViewing] = useState<VaultDocument | null>(null)

  const usingStored = !online || (isError && data === undefined)
  const docs: VaultDocument[] | undefined = usingStored ? (stored ?? []).map((f) => f.meta) : data

  return (
    <section className="documents" aria-busy={!usingStored && isPending}>
      <BackLink to="/settings" placement="top" />
      <div className="documents__head">
        <h1 className="documents__title">{t('title')}</h1>
        <button type="button" className="documents__button" disabled={!online} onClick={() => setAdding(true)}>
          {t('add')}
        </button>
      </div>
      <p className="documents__text">
        {t('intro')}
      </p>
      {!online && (
        <p role="status" className="documents__notice documents__notice--info">
          {t('offline')}
        </p>
      )}
      {online && isError && (
        <p role="alert" className="documents__notice">
          {t('loadError')}
        </p>
      )}
      {docs !== undefined && docs.length === 0 && !isError && (
        <p className="documents__text">{online ? t('empty') : t('emptyOffline')}</p>
      )}
      {docs !== undefined &&
        KIND_ORDER.map((kind) => {
          const items = docs.filter((d) => d.kind === kind)
          if (items.length === 0) return null
          return (
            <section key={kind} role="group" aria-labelledby={`documents-${kind}`} className="documents__group">
              <h2 id={`documents-${kind}`} className="documents__heading">
                {t(`group.${kind}`)}
              </h2>
              <ul className="documents__list">
                {items.map((d) => (
                  <DocumentRow
                    key={d.id}
                    doc={d}
                    offline={offlineIds.has(d.id)}
                    online={online}
                    onOpen={() => setViewing(d)}
                  />
                ))}
              </ul>
            </section>
          )
        })}
      {adding && <AddDocumentSheet onClose={() => setAdding(false)} />}
      {viewing && <DocumentViewer doc={viewing} onClose={() => setViewing(null)} />}
    </section>
  )
}

function DocumentRow({
  doc,
  offline,
  online,
  onOpen,
}: {
  doc: VaultDocument
  offline: boolean
  online: boolean
  onOpen: () => void
}) {
  const { t } = useTranslation('documents')
  const client = useQueryClient()
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState('')
  const expiry = expiryBadge(doc.expires_on)

  useEffect(() => {
    if (!confirming) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setConfirming(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirming])

  const toggle = useMutation({
    mutationFn: (on: boolean) => (on ? saveOffline(doc) : removeOffline(doc.id)),
    onMutate: () => setError(''),
    onError: (e) => setError(errorMessage(e)),
  })
  const remove = useMutation({
    mutationFn: async () => {
      await deleteDocument(doc.id)
      await removeOffline(doc.id)
    },
    onSuccess: () => client.setQueryData<VaultDocument[]>(documentsQuery.queryKey, (list) => list?.filter((d) => d.id !== doc.id)),
    onError: (e) => {
      setConfirming(false)
      setError(errorMessage(e))
    },
  })

  return (
    <li className="documents__row">
      <div className="documents__main">
        <span className="documents__name">{doc.title}</span>
        {expiry && <span className={`documents__badge documents__badge--${expiry.tone}`}>{expiry.label}</span>}
      </div>
      <label className="documents__switch">
        <input
          type="checkbox"
          checked={offline}
          disabled={toggle.isPending || (!offline && !online)}
          onChange={(e) => toggle.mutate(e.target.checked)}
        />
        <span>{t('availableOffline')}</span>
      </label>
      <div className="documents__actions">
        <button type="button" className="documents__button documents__button--quiet" onClick={onOpen}>
          {t('open')}
        </button>
        {confirming ? (
          <>
            <button
              type="button"
              className="documents__button documents__button--danger"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              {t('confirmDelete')}
            </button>
            <button type="button" className="documents__button documents__button--quiet" onClick={() => setConfirming(false)}>
              {t('cancel')}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="documents__button documents__button--quiet"
            disabled={!online}
            onClick={() => setConfirming(true)}
          >
            {t('delete')}
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="documents__notice">
          {error}
        </p>
      )}
    </li>
  )
}
