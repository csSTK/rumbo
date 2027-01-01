import { createPortal } from 'react-dom'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { i18n } from '../../shared/i18n'
import { isNative } from '../../shared/native/platform'
import { shareFile } from '../../shared/native/shareFile'
import { useDialogFocus } from '../../shared/ui/useDialogFocus'
import { fetchDocumentFile, type VaultDocument } from './api'
import { offlineCopy } from './offline'

type Loaded = { url: string; blob: Blob } | { error: string } | null

const EXTENSION: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/heic': 'heic',
}

/** Browsers cannot show HEIC inline, so it is offered as a download only. */
const INLINE_IMAGES = new Set(['image/jpeg', 'image/png'])

export function DocumentViewer({ doc, onClose }: { doc: VaultDocument; onClose: () => void }) {
  const { t } = useTranslation('documents')
  const [loaded, setLoaded] = useState<Loaded>(null)

  const dialogRef = useRef<HTMLDivElement>(null)
  useDialogFocus(dialogRef, { onClose })

  useEffect(() => {
    let url: string | null = null
    let cancelled = false
    void (async () => {
      try {
        const copy = await offlineCopy(doc.id)
        let data: ArrayBuffer
        if (copy) data = copy.data
        else if (navigator.onLine) data = await fetchDocumentFile(doc.id)
        else throw new Error('offline')
        if (cancelled) return
        const blob = new Blob([data], { type: doc.content_type })
        url = URL.createObjectURL(blob)
        setLoaded({ url, blob })
      } catch {
        if (!cancelled) setLoaded({ error: i18n.t('documents:viewer.openError') })
      }
    })()
    return () => {
      cancelled = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [doc.id, doc.content_type])

  const [shareFailed, setShareFailed] = useState(false)
  const [sharing, setSharing] = useState(false)
  const native = isNative()
  const filename = `${doc.title}.${EXTENSION[doc.content_type] ?? 'bin'}`

  return createPortal(
    <div className="documents-sheet__backdrop">
      <div ref={dialogRef} className="documents-sheet documents-sheet--viewer" role="dialog" aria-modal="true" aria-label={doc.title}>
        <div className="documents__head">
          <h2 className="documents-sheet__title">{doc.title}</h2>
          <button type="button" className="documents__button documents__button--quiet" onClick={onClose}>
            {t('viewer.close')}
          </button>
        </div>
        {loaded === null && <p className="documents__text">{t('viewer.loading')}</p>}
        {loaded && 'error' in loaded && (
          <p role="alert" className="documents__notice">
            {loaded.error}
          </p>
        )}
        {loaded && 'url' in loaded && (
          <>
            {doc.content_type === 'application/pdf' && !native && (
              <iframe className="documents-viewer__frame" title={doc.title} src={loaded.url} />
            )}
            {INLINE_IMAGES.has(doc.content_type) && (
              <img className="documents-viewer__image" alt={doc.title} src={loaded.url} />
            )}
            {!INLINE_IMAGES.has(doc.content_type) && doc.content_type !== 'application/pdf' && (
              <p className="documents__text">{t('viewer.unsupported')}</p>
            )}
            {native ? (
              <>
                <button
                  type="button"
                  className="documents__button"
                  disabled={sharing}
                  aria-busy={sharing}
                  onClick={() => {
                    setShareFailed(false)
                    setSharing(true)
                    shareFile({ name: filename, mimeType: doc.content_type, blob: loaded.blob })
                      .catch(() => setShareFailed(true))
                      .finally(() => setSharing(false))
                  }}
                >
                  {t('viewer.share')}
                </button>
                {shareFailed && (
                  <p role="alert" className="documents__notice">
                    {t('viewer.shareError')}
                  </p>
                )}
              </>
            ) : (
              <a className="documents__button documents__button--link" href={loaded.url} download={filename}>
                {t('viewer.download')}
              </a>
            )}
          </>
        )}
      </div>
    </div>,
    document.body,
  )
}
