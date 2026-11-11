import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { ApiError } from '../../shared/api/apiFetch'
import { apiErrorText } from '../../shared/api/errorText'
import { useDialogFocus } from '../../shared/ui/useDialogFocus'
import { documentsQuery, uploadDocument, type DocumentKind, type VaultDocument } from './api'

const KINDS: DocumentKind[] = ['passport', 'visa', 'insurance', 'id_card', 'other']

export function AddDocumentSheet({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('documents')
  const client = useQueryClient()
  const [file, setFile] = useState<File | null>(null)
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState<DocumentKind>('other')
  const [expiresOn, setExpiresOn] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  const dialogRef = useRef<HTMLFormElement>(null)
  useDialogFocus(dialogRef, { onClose, initialFocus: fileRef })

  const upload = useMutation({
    mutationFn: () => uploadDocument({ file: file!, title: title.trim(), kind, expires_on: expiresOn || undefined }),
    onSuccess: (created) => {
      client.setQueryData<VaultDocument[]>(documentsQuery.queryKey, (list) => [...(list ?? []), created])
      onClose()
    },
  })

  function submit(event: FormEvent) {
    event.preventDefault()
    if (file && title.trim()) upload.mutate()
  }

  const message =
    upload.error instanceof ApiError && upload.error.message
      ? apiErrorText(upload.error)
      : t('networkError')

  return createPortal(
    <div className="documents-sheet__backdrop">
      <form
        ref={dialogRef}
        className="documents-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="documents-add-title"
        onSubmit={submit}
      >
        <h2 id="documents-add-title" className="documents-sheet__title">
          {t('sheet.title')}
        </h2>
        <label className="documents__label" htmlFor="documents-file">
          {t('sheet.file')}
        </label>
        <input
          id="documents-file"
          ref={fileRef}
          type="file"
          accept="application/pdf,image/jpeg,image/png,image/heic,.pdf,.jpg,.jpeg,.png,.heic"
          className="documents__input"
          onChange={(e) => {
            const picked = e.target.files?.[0] ?? null
            setFile(picked)
            if (picked && !title) setTitle(picked.name.replace(/\.[^.]+$/, ''))
          }}
        />
        <p className="documents__hint">{t('sheet.hint')}</p>
        <label className="documents__label" htmlFor="documents-name">
          {t('sheet.name')}
        </label>
        <input
          id="documents-name"
          className="documents__input"
          maxLength={200}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <label className="documents__label" htmlFor="documents-kind">
          {t('sheet.type')}
        </label>
        <select
          id="documents-kind"
          className="documents__input"
          value={kind}
          onChange={(e) => setKind(e.target.value as DocumentKind)}
        >
          {KINDS.map((k) => (
            <option key={k} value={k}>
              {t(`kind.${k}`)}
            </option>
          ))}
        </select>
        <label className="documents__label" htmlFor="documents-expires">
          {t('sheet.expires')}
        </label>
        <input
          id="documents-expires"
          type="date"
          className="documents__input"
          value={expiresOn}
          onChange={(e) => setExpiresOn(e.target.value)}
        />
        {upload.isError && (
          <p role="alert" className="documents__notice">
            {message}
          </p>
        )}
        <div className="documents__actions">
          <button type="submit" className="documents__button" disabled={!file || !title.trim() || upload.isPending}>
            {t('sheet.upload')}
          </button>
          <button type="button" className="documents__button documents__button--quiet" onClick={onClose}>
            {t('sheet.cancel')}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  )
}
