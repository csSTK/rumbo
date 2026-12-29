import { useQuery } from '@tanstack/react-query'
import { ImagePlus, Route } from 'lucide-react'
import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { db } from '../../shared/offline/db'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { meQuery } from '../auth/api'
import { useMyId } from '../bookings/mine'
import { useTripMembers } from '../trips/members/storedMembers'
import { memberNameById } from '../trips/members/memberName'
import { JOURNAL_TEXT_MAX } from './api'
import { useDayPhotos, useDayTrack, useJournalEntries } from './hooks'
import { writeSaveMyEntry } from './local'
import { PhotoGrid } from './PhotoGrid'
import { PhotoViewer } from './PhotoViewer'
import { useUploads } from './useUploads'
import './journal.css'

/** Pause after the last keystroke before the note is written to the local store. */
export const AUTOSAVE_MS = 500

interface Props {
  tripId: string
  dayId: string
  role: 'owner' | 'editor' | 'viewer'
}

type SaveState = 'idle' | 'saving' | 'saved' | 'failed'

/**
 * A day's journal: my note (autosaved locally, so it works offline), the notes of others,
 * photos with upload and a full-size viewer, and GPX import. Viewers only read. Mount with
 * `key={dayId}` so a day switch starts with a fresh draft.
 */
export function DayJournal({ tripId, dayId, role }: Props) {
  const { t } = useTranslation('journal')
  const online = useOnlineStatus()
  const meData = useQuery(meQuery).data
  // Offline cold start: /auth/me may not be cached, the stored user id still lets local writes work.
  const storedId = useMyId()
  const myId = meData?.id ?? storedId
  const entries = useJournalEntries(dayId)
  const photos = useDayPhotos(tripId, dayId)
  const track = useDayTrack(tripId, dayId).data
  const uploads = useUploads(tripId, dayId)
  const photoInput = useRef<HTMLInputElement>(null)
  const trackInput = useRef<HTMLInputElement>(null)
  const [viewing, setViewing] = useState<string | null>(null)

  const canEdit = role !== 'viewer'
  const mine = myId ? entries?.find((e) => e.author_user_id === myId) : undefined
  // Editors write mine in the text box; a viewer has no box, so their own note is listed read-only.
  const listed = (entries ?? []).filter((e) => !canEdit || e !== mine)
  // Names come from the members list, fetched only when there is a note to list.
  const members = useTripMembers(tripId, listed.length > 0)

  // The draft is what the user typed; it wins over the stored text until the field loses focus.
  const [draft, setDraft] = useState<string | null>(null)
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef<string | null>(null)
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const userId = myId

  function flush() {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    const text = pending.current
    pending.current = null
    if (text === null || !userId) return Promise.resolve(true)
    setSaveState('saving')
    // Saves run one at a time so two quick saves never both create the entry.
    const run = queue.current.then(() => writeSaveMyEntry(db, dayId, text, userId))
    queue.current = run.catch(() => undefined)
    return run.then(
      () => {
        setSaveState(pending.current === null ? 'saved' : 'saving')
        return true
      },
      () => {
        // The store refused the write (full device): keep the typed text and say so.
        setSaveState('failed')
        return false
      },
    )
  }
  const flushRef = useRef(flush)
  flushRef.current = flush
  useEffect(() => () => void flushRef.current(), [])

  function onText(event: ChangeEvent<HTMLTextAreaElement>) {
    const text = event.target.value.slice(0, JOURNAL_TEXT_MAX)
    setDraft(text)
    pending.current = text
    setSaveState('idle')
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => void flush(), AUTOSAVE_MS)
  }

  const nameOf = (userIdOf: string | null) =>
    memberNameById(members, userIdOf, myId) ?? t('note.authorUnknown')

  const photoList = photos.data ?? []
  const canManage = (photo: { uploader_user_id: string | null }) =>
    canEdit && (role === 'owner' || (myId !== undefined && photo.uploader_user_id === myId))

  function pick(event: ChangeEvent<HTMLInputElement>, kind: 'photo' | 'track') {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (files.length === 0) return
    if (kind === 'photo') uploads.addPhotos(files)
    else uploads.addTrack(files[0])
  }

  return (
    <section className="journal" aria-labelledby={`journal-title-${dayId}`}>
      <h2 className="journal__title" id={`journal-title-${dayId}`}>
        {t('title')}
      </h2>

      {canEdit && myId && (
        <div className="journal__note">
          <textarea
            className="journal__text"
            aria-label={t('note.label')}
            placeholder={t('note.placeholder')}
            maxLength={JOURNAL_TEXT_MAX}
            rows={4}
            value={draft ?? mine?.text ?? ''}
            onChange={onText}
            onBlur={() => void flush().then((ok) => ok && setDraft(null))}
          />
          <p className="journal__status" role={saveState === 'failed' ? 'alert' : undefined}>
            {saveState === 'saving' ? t('note.saving') : saveState === 'saved' ? t('note.saved') : saveState === 'failed' ? t('note.saveFailed') : ''}
          </p>
        </div>
      )}

      {listed.length > 0 && (
        <ul className="journal__notes" aria-label={t('note.othersLabel')}>
          {listed.map((entry) => (
            <li key={entry.id} className="journal__entry">
              <span className="journal__author">{nameOf(entry.author_user_id)}</span>
              <p className="journal__entry-text">{entry.text}</p>
            </li>
          ))}
        </ul>
      )}
      {!canEdit && listed.length === 0 && entries && <p className="journal__hint">{t('note.empty')}</p>}

      <h3 className="journal__subtitle">{t('photos.title')}</h3>
      {photoList.length > 0 ? (
        <PhotoGrid tripId={tripId} photos={photoList} onOpen={setViewing} />
      ) : (
        online && !photos.isError && photos.isSuccess && <p className="journal__hint">{t('photos.empty')}</p>
      )}
      {photos.isError && online && <p className="journal__hint">{t('photos.loadFailed')}</p>}

      <ul className="journal__uploads">
        {uploads.items.map((item) => (
          <li key={item.key} className="journal__upload">
            {item.error ? (
              <>
                <p role="alert" className="journal__error">
                  {item.error}
                </p>
                {item.canRetry && (
                  <button type="button" className="journal__button" onClick={() => uploads.retry(item.key)}>
                    {t('photos.retry')}
                  </button>
                )}
                <button type="button" className="journal__button" onClick={() => uploads.dismiss(item.key)}>
                  {t('photos.dismiss')}
                </button>
              </>
            ) : (
              <>
                <span className="journal__upload-name">{item.name}</span>
                {/* Always mounted, so screen readers announce the text when it appears. */}
                <span role="status" className="journal__hint">
                  {item.waiting ? t('upload.waiting', { name: item.name }) : ''}
                </span>
                <progress className="journal__progress" max={100} value={Math.round(item.progress * 100)} aria-label={t('photos.uploading', { name: item.name })} />
                {item.waiting && (
                  <button type="button" className="journal__button" onClick={() => uploads.dismiss(item.key)}>
                    {t('photos.dismiss')}
                  </button>
                )}
              </>
            )}
          </li>
        ))}
      </ul>

      {canEdit && (
        <div className="journal__actions">
          <button type="button" className="journal__button" disabled={!online} onClick={() => photoInput.current?.click()}>
            <ImagePlus size={20} strokeWidth={2} />
            {t('photos.add')}
          </button>
          <button type="button" className="journal__button" disabled={!online} onClick={() => trackInput.current?.click()}>
            <Route size={20} strokeWidth={2} />
            {track ? t('track.replace') : t('track.import')}
          </button>
          <input ref={photoInput} data-testid="journal-photo-input" className="journal__file" type="file" accept="image/jpeg,image/png,image/webp" multiple tabIndex={-1} aria-hidden="true" onChange={(e) => pick(e, 'photo')} />
          <input ref={trackInput} data-testid="journal-track-input" className="journal__file" type="file" accept=".gpx,application/gpx+xml,application/xml,text/xml" tabIndex={-1} aria-hidden="true" onChange={(e) => pick(e, 'track')} />
        </div>
      )}
      {canEdit && !online && <p className="journal__hint">{t('photos.needsConnection')}</p>}

      {track && <p className="journal__hint">{t('track.imported', { count: track.point_count })}</p>}

      {viewing && photoList.length > 0 && (
        <PhotoViewer
          tripId={tripId}
          dayId={dayId}
          photos={photoList}
          currentId={viewing}
          onChange={setViewing}
          onClose={() => setViewing(null)}
          canManage={canManage}
        />
      )}
    </section>
  )
}
