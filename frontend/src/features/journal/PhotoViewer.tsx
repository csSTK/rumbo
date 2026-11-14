import { useQueryClient } from '@tanstack/react-query'
import { ChevronLeft, ChevronRight, Trash2, X } from 'lucide-react'
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { useDialogFocus } from '../../shared/ui/useDialogFocus'
import { ConfirmDialog } from '../trips/ConfirmDialog'
import { CAPTION_MAX, deletePhoto, photosKey, photoUrl, setCaption, type JournalPhoto } from './api'

/** Horizontal travel in px that counts as a swipe. */
const SWIPE_DISTANCE = 50

interface Props {
  tripId: string
  dayId: string
  photos: JournalPhoto[]
  /** Id of the shown photo. */
  currentId: string
  onChange: (photoId: string) => void
  onClose: () => void
  /** Caption and delete are offered for photos this returns true for (uploader or owner). */
  canManage: (photo: JournalPhoto) => boolean
}

/** Full-size photo in a modal: arrows, Left/Right keys and swipe to step, Escape closes. Read-only unless `canManage`. */
export function PhotoViewer({ tripId, dayId, photos, currentId, onChange, onClose, canManage }: Props) {
  const { t } = useTranslation('journal')
  const client = useQueryClient()
  const dialogRef = useRef<HTMLDivElement>(null)
  const swipeStart = useRef<{ x: number; y: number } | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState<{ id: string; text: string } | null>(null)
  useDialogFocus(dialogRef, { onClose })

  const index = Math.max(0, photos.findIndex((p) => p.id === currentId))
  const photo = photos[index]
  const manage = photo ? canManage(photo) : false
  const step = (delta: number) => {
    const next = photos[index + delta]
    if (next) onChange(next.id)
  }

  const refresh = () => client.invalidateQueries({ queryKey: photosKey(tripId, dayId) })

  async function saveCaption() {
    if (!photo || draft?.id !== photo.id) return
    const text = draft.text.trim()
    setDraft(null)
    if (text === (photo.caption ?? '')) return
    try {
      await setCaption(tripId, photo.id, text || null)
      setError(null)
      await refresh()
    } catch {
      setError(t('viewer.captionFailed'))
    }
  }

  async function remove() {
    if (!photo) return
    setConfirming(false)
    const neighbour = photos[index + 1] ?? photos[index - 1]
    try {
      await deletePhoto(tripId, photo.id)
      await refresh()
      if (neighbour) onChange(neighbour.id)
      else onClose()
    } catch {
      setError(t('viewer.deleteFailed'))
    }
  }

  function onKey(event: KeyboardEvent) {
    if (event.target instanceof HTMLInputElement) return
    if (event.key === 'ArrowRight') step(1)
    if (event.key === 'ArrowLeft') step(-1)
  }

  function onPointerUp(event: PointerEvent) {
    const start = swipeStart.current
    swipeStart.current = null
    if (!start) return
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    if (Math.abs(dx) >= SWIPE_DISTANCE && Math.abs(dx) > Math.abs(dy) * 2) step(dx < 0 ? 1 : -1)
  }

  if (!photo) return null
  const caption = draft?.id === photo.id ? draft.text : (photo.caption ?? '')

  return createPortal(
    <div className="photo-viewer" role="dialog" aria-modal="true" aria-label={t('viewer.label')} ref={dialogRef} onKeyDown={onKey}>
      <div className="photo-viewer__bar">
        <span className="photo-viewer__position">{t('viewer.position', { n: index + 1, total: photos.length })}</span>
        <button type="button" className="journal__icon-button" aria-label={t('viewer.close')} onClick={onClose}>
          <X size={20} strokeWidth={2} />
        </button>
      </div>
      <div
        className="photo-viewer__stage"
        data-testid="journal-viewer-stage"
        onPointerDown={(e) => (swipeStart.current = { x: e.clientX, y: e.clientY })}
        onPointerUp={onPointerUp}
        onPointerCancel={() => (swipeStart.current = null)}
      >
        <button type="button" className="journal__icon-button photo-viewer__nav" aria-label={t('viewer.previous')} disabled={index === 0} onClick={() => step(-1)}>
          <ChevronLeft size={20} strokeWidth={2} />
        </button>
        <img key={photo.id} className="photo-viewer__image" src={photoUrl(tripId, photo.id)} alt={photo.caption ?? t('photos.alt', { n: index + 1 })} draggable={false} />
        <button type="button" className="journal__icon-button photo-viewer__nav" aria-label={t('viewer.next')} disabled={index === photos.length - 1} onClick={() => step(1)}>
          <ChevronRight size={20} strokeWidth={2} />
        </button>
      </div>
      <div className="photo-viewer__foot">
        {manage ? (
          <>
            <input
              className="journal__input"
              aria-label={t('viewer.caption')}
              placeholder={t('viewer.captionPlaceholder')}
              maxLength={CAPTION_MAX}
              value={caption}
              onChange={(e) => setDraft({ id: photo.id, text: e.target.value })}
              onBlur={() => void saveCaption()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void saveCaption()
              }}
            />
            <button type="button" className="journal__icon-button" aria-label={t('viewer.delete')} onClick={() => setConfirming(true)}>
              <Trash2 size={20} strokeWidth={2} />
            </button>
          </>
        ) : (
          photo.caption && <p className="photo-viewer__caption">{photo.caption}</p>
        )}
      </div>
      {error && (
        <p role="alert" className="journal__error">
          {error}
        </p>
      )}
      {confirming && (
        <ConfirmDialog
          title={t('viewer.deleteTitle')}
          message={t('viewer.deleteMessage')}
          confirmLabel={t('viewer.deleteConfirm')}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void remove()}
        />
      )}
    </div>,
    document.body,
  )
}
