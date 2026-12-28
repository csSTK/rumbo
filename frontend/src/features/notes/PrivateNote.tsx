import { Lock } from 'lucide-react'
import { useEffect, useId, useRef, useState, type ChangeEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { db } from '../../shared/offline/db'
import { usePrivateNote } from './hooks'
import { NOTE_TEXT_MAX, writeSaveNote, type NoteTarget } from './local'
import './notes.css'

/** Pause after the last keystroke before the note is written to the local store. */
export const NOTE_AUTOSAVE_MS = 500

interface Props {
  tripId: string
  target: NoteTarget
}

type SaveState = 'idle' | 'saving' | 'saved' | 'failed'

/**
 * "My note": a private note on the trip, a day or a stop that only its author ever sees (every
 * member, viewers included). Autosaved to the local store through the outbox, so it works
 * offline; clearing the text deletes the note. Mount with a `key` per target so a switch
 * starts with a fresh draft.
 */
export function PrivateNote({ tripId, target }: Props) {
  const { t } = useTranslation('notes')
  const hintId = useId()
  const stored = usePrivateNote(tripId, target)
  // The draft is what the user typed; it wins over the stored text until the field loses focus.
  const [draft, setDraft] = useState<string | null>(null)
  const [saveState, setSaveState] = useState<SaveState>('idle')
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef<string | null>(null)
  const queue = useRef<Promise<unknown>>(Promise.resolve())

  function flush() {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    const text = pending.current
    pending.current = null
    if (text === null) return Promise.resolve(true)
    setSaveState('saving')
    // Saves run one at a time so two quick saves never both create the note.
    const run = queue.current.then(() => writeSaveNote(db, tripId, target, text))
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
    const text = event.target.value.slice(0, NOTE_TEXT_MAX)
    setDraft(text)
    pending.current = text
    setSaveState('idle')
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => void flush(), NOTE_AUTOSAVE_MS)
  }

  return (
    <section className="private-note" aria-label={t('section')}>
      <p className="private-note__hint" id={hintId}>
        <Lock size={16} strokeWidth={2} aria-hidden="true" />
        <span>{t('onlyYou')}</span>
      </p>
      <textarea
        className="private-note__text"
        aria-label={t('label')}
        aria-describedby={hintId}
        placeholder={t('placeholder')}
        maxLength={NOTE_TEXT_MAX}
        rows={3}
        value={draft ?? stored?.text ?? ''}
        onChange={onText}
        onBlur={() => void flush().then((ok) => ok && setDraft(null))}
      />
      <p className="private-note__status" aria-live="polite" role={saveState === 'failed' ? 'alert' : undefined}>
        {saveState === 'saving' ? t('saving') : saveState === 'saved' ? t('saved') : saveState === 'failed' ? t('saveFailed') : ''}
      </p>
    </section>
  )
}
