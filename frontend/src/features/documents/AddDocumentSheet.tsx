import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { ApiError } from '../../shared/api/apiFetch'
import { documentsQuery, uploadDocument, type DocumentKind, type VaultDocument } from './api'

const KINDS: { value: DocumentKind; label: string }[] = [
  { value: 'passport', label: 'Passport' },
  { value: 'visa', label: 'Visa' },
  { value: 'insurance', label: 'Insurance' },
  { value: 'id_card', label: 'ID card' },
  { value: 'other', label: 'Other' },
]

export function AddDocumentSheet({ onClose }: { onClose: () => void }) {
  const client = useQueryClient()
  const [file, setFile] = useState<File | null>(null)
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState<DocumentKind>('other')
  const [expiresOn, setExpiresOn] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    fileRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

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
      ? upload.error.message
      : 'Could not reach the server. Try again.'

  return createPortal(
    <div className="documents-sheet__backdrop">
      <form
        className="documents-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="documents-add-title"
        onSubmit={submit}
      >
        <h2 id="documents-add-title" className="documents-sheet__title">
          Add document
        </h2>
        <label className="documents__label" htmlFor="documents-file">
          File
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
        <p className="documents__hint">PDF, JPEG, PNG or HEIC, up to 10 MB.</p>
        <label className="documents__label" htmlFor="documents-name">
          Title
        </label>
        <input
          id="documents-name"
          className="documents__input"
          maxLength={200}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <label className="documents__label" htmlFor="documents-kind">
          Type
        </label>
        <select
          id="documents-kind"
          className="documents__input"
          value={kind}
          onChange={(e) => setKind(e.target.value as DocumentKind)}
        >
          {KINDS.map((k) => (
            <option key={k.value} value={k.value}>
              {k.label}
            </option>
          ))}
        </select>
        <label className="documents__label" htmlFor="documents-expires">
          Expires on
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
            Upload
          </button>
          <button type="button" className="documents__button documents__button--quiet" onClick={onClose}>
            Cancel
          </button>
        </div>
      </form>
    </div>,
    document.body,
  )
}
