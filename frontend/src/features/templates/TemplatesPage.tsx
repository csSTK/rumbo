import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { BackLink } from '../../app/RouteLinks'
import { anyErrorText } from '../../shared/api/errorText'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { STYLE_LABEL, type TravelStyle } from '../trips/api'
import { RoutePreviewView } from '../trips/RoutePreview'
import { deleteTemplate, templatesKey, templatesQuery, updateTemplate, type TemplateInput, type TripTemplate } from './api'
import { NewTripFromSourceSheet } from './NewTripFromSourceSheet'
import './templates.css'

const MAX_TITLE = 200
const MAX_DESCRIPTION = 2000

type Mode = 'idle' | 'title' | 'description' | 'delete'

/** My templates: the saved plans with a route sketch, rename / description / delete and 'Use template'. */
export function TemplatesPage() {
  const { t } = useTranslation('templates')
  const online = useOnlineStatus()
  const { data, isPending, isError, error } = useQuery(templatesQuery())
  const [using, setUsing] = useState<TripTemplate | null>(null)

  return (
    <section className="templates" aria-busy={isPending}>
      <BackLink to="/" placement="top" />
      <h1 className="templates__title">{t('page.title')}</h1>
      {!online && (
        <p role="status" className="templates__notice templates__notice--info">
          {t('offline.notice')}
        </p>
      )}
      {isPending && (
        <p role="status" className="templates__text">
          {t('page.loading')}
        </p>
      )}
      {isError && (
        <p role="alert" className="templates__notice">
          {anyErrorText(error)}
        </p>
      )}
      {data && data.length === 0 && <p className="templates__text">{t('page.empty')}</p>}
      {data && data.length > 0 && (
        <ul className="templates__list">
          {data.map((template) => (
            <TemplateCard key={template.id} template={template} online={online} onUse={() => setUsing(template)} />
          ))}
        </ul>
      )}
      {using && (
        <NewTripFromSourceSheet
          source={{ kind: 'template', id: using.id, title: using.title }}
          onClose={() => setUsing(null)}
        />
      )}
    </section>
  )
}

function TemplateCard({ template, online, onUse }: { template: TripTemplate; online: boolean; onUse: () => void }) {
  const { t } = useTranslation('templates')
  const headingId = useId()
  const fieldId = useId()
  const client = useQueryClient()
  const confirmTextId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const buttons = useRef<Partial<Record<'use' | 'title' | 'description' | 'delete', HTMLButtonElement | null>>>({})
  /** The action button that opened the current editor; it gets focus back when the editor closes. */
  const returnTo = useRef<'title' | 'description' | 'delete' | null>(null)
  const [mode, setMode] = useState<Mode>('idle')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const style = STYLE_LABEL[template.travel_style as TravelStyle] as string | undefined

  useEffect(() => {
    if (mode === 'idle' && returnTo.current) {
      buttons.current[returnTo.current]?.focus()
      returnTo.current = null
    }
    if (mode === 'delete') cancelRef.current?.focus()
  }, [mode])

  function open(next: Mode) {
    if (next !== 'idle') returnTo.current = next
    setMode(next)
    setError(null)
    if (next === 'title') setValue(template.title)
    if (next === 'description') setValue(template.description ?? '')
  }

  async function run(action: () => Promise<unknown>) {
    setBusy(true)
    setError(null)
    try {
      await action()
      setMode('idle')
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  async function change(body: Partial<TemplateInput>) {
    const updated = await updateTemplate(template.id, body)
    client.setQueryData<TripTemplate[]>(templatesKey, (list) => list?.map((x) => (x.id === updated.id ? updated : x)))
  }

  async function remove() {
    await deleteTemplate(template.id)
    client.setQueryData<TripTemplate[]>(templatesKey, (list) => list?.filter((x) => x.id !== template.id))
  }

  function onSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !online) return
    if (mode === 'title') {
      if (!value.trim()) return
      void run(() => change({ title: value.trim() }))
    } else {
      void run(() => change({ description: value.trim() || null }))
    }
  }

  const editing = mode === 'title' || mode === 'description'
  const max = mode === 'title' ? MAX_TITLE : MAX_DESCRIPTION

  return (
    <li className="templates__card" aria-labelledby={headingId}>
      <RoutePreviewView coordinates={template.preview_points} />
      <h2 id={headingId} className="templates__name">
        {template.title}
      </h2>
      {template.description && <p className="templates__text">{template.description}</p>}
      <p className="templates__chips">
        {style && <span className="templates__chip">{style}</span>}
        <span className="templates__chip">{t('page.days', { count: template.day_count })}</span>
        {template.stay_names.length > 0 && <span className="templates__chip">{template.stay_names.join(', ')}</span>}
      </p>

      {editing && (
        <form className="templates__form" noValidate onSubmit={onSave}>
          <label className="templates__label" htmlFor={fieldId}>
            {t(mode === 'title' ? 'save.titleLabel' : 'save.descriptionLabel')}
          </label>
          {mode === 'title' ? (
            <input
              id={fieldId}
              className="templates__input"
              maxLength={max}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              autoFocus
            />
          ) : (
            <textarea
              id={fieldId}
              className="templates__input templates__input--multiline"
              rows={3}
              maxLength={max}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              autoFocus
            />
          )}
          <p className="templates__hint">{t('page.counter', { count: value.length, max })}</p>
          <div className="templates__actions">
            <button type="button" className="templates__button templates__button--quiet" onClick={() => open('idle')}>
              {t('sheet.cancel')}
            </button>
            <button
              type="submit"
              className="templates__button"
              disabled={!online || busy || (mode === 'title' && !value.trim())}
            >
              {busy ? t('sheet.working') : t('page.save')}
            </button>
          </div>
        </form>
      )}

      {mode === 'delete' && (
        <div className="templates__form" role="group" aria-labelledby={confirmTextId}>
          <p id={confirmTextId} className="templates__text">
            {t('page.deleteConfirm')}
          </p>
          <div className="templates__actions">
            <button ref={cancelRef} type="button" className="templates__button templates__button--quiet" onClick={() => open('idle')}>
              {t('sheet.cancel')}
            </button>
            <button
              type="button"
              className="templates__button templates__button--danger"
              disabled={!online || busy}
              onClick={() => void run(remove)}
            >
              {t('page.delete')}
            </button>
          </div>
        </div>
      )}

      {error !== null && (
        <p role="alert" className="templates__notice">
          {anyErrorText(error)}
        </p>
      )}

      {mode === 'idle' && (
        <div className="templates__actions templates__actions--wrap">
          <button
            type="button"
            ref={(el) => void (buttons.current.use = el)}
            className="templates__button"
            disabled={!online}
            aria-describedby={headingId}
            onClick={onUse}
          >
            {t('page.useTemplate')}
          </button>
          <button
            type="button"
            ref={(el) => void (buttons.current.title = el)}
            className="templates__button templates__button--quiet"
            disabled={!online}
            aria-describedby={headingId}
            onClick={() => open('title')}
          >
            {t('page.rename')}
          </button>
          <button
            type="button"
            ref={(el) => void (buttons.current.description = el)}
            className="templates__button templates__button--quiet"
            disabled={!online}
            aria-describedby={headingId}
            onClick={() => open('description')}
          >
            {t('page.editDescription')}
          </button>
          <button
            type="button"
            ref={(el) => void (buttons.current.delete = el)}
            className="templates__button templates__button--danger"
            disabled={!online}
            aria-describedby={headingId}
            onClick={() => open('delete')}
          >
            {t('page.delete')}
          </button>
        </div>
      )}
    </li>
  )
}
