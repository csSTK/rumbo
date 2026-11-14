import { useTranslation } from 'react-i18next'
import { thumbUrl, type JournalPhoto } from './api'

/** Square thumbnails of a day's photos; a tap opens the viewer. */
export function PhotoGrid({ tripId, photos, onOpen }: { tripId: string; photos: JournalPhoto[]; onOpen: (photoId: string) => void }) {
  const { t } = useTranslation('journal')
  return (
    <ul className="photo-grid">
      {photos.map((photo, i) => (
        <li key={photo.id}>
          <button type="button" className="photo-grid__item" aria-label={t('photos.open', { n: i + 1 })} onClick={() => onOpen(photo.id)}>
            <img src={thumbUrl(tripId, photo.id)} alt="" loading="lazy" width={photo.width} height={photo.height} />
          </button>
        </li>
      ))}
    </ul>
  )
}
