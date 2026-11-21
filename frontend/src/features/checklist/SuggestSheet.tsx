import { useMutation } from '@tanstack/react-query'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { anyErrorText } from '../../shared/api/errorText'
import { Sheet } from '../../shared/ui/Sheet'
import '../trips/create-trip-sheet.css'
import { categoryLabel, compareNullableCategories } from './categories'
import { fetchSuggestions, type SuggestedItem } from './api'
import './checklist.css'

/**
 * Review sheet for AI packing suggestions: fetches them on open, lists them ticked and grouped by
 * category, and hands only the ticked ones to `onAdd` once the user confirms. Nothing is saved
 * before that.
 */
export function SuggestSheet({
  tripId,
  onClose,
  onAdd,
}: {
  tripId: string
  onClose: () => void
  onAdd: (items: SuggestedItem[]) => void
}) {
  const { t } = useTranslation('checklist')
  const prefix = useId()
  const request = useMutation({ mutationFn: () => fetchSuggestions(tripId) })
  const started = useRef(false)
  const { mutate } = request
  useEffect(() => {
    if (started.current) return
    started.current = true
    mutate()
  }, [mutate])
  // Unticked indices: everything starts ticked.
  const [off, setOff] = useState<Set<number>>(new Set())

  const items = request.data?.items ?? []
  const groups: { category: string | null; entries: { item: SuggestedItem; index: number }[] }[] = []
  items.forEach((item, index) => {
    let group = groups.find((g) => g.category === item.category)
    if (!group) groups.push((group = { category: item.category, entries: [] }))
    group.entries.push({ item, index })
  })
  groups.sort((a, b) => compareNullableCategories(a.category, b.category))
  const chosen = items.filter((_, i) => !off.has(i))

  function toggle(index: number) {
    const next = new Set(off)
    if (!next.delete(index)) next.add(index)
    setOff(next)
  }

  return (
    <Sheet label={t('suggest')} onClose={onClose}>
      <h2 className="sheet__title">{t('suggest')}</h2>
      <p className="checklist__meta">{t('suggestHint')}</p>
      {request.isPending && (
        <p role="status" aria-live="polite" className="checklist__meta">
          {t('suggestLoading')}
        </p>
      )}
      {request.isError && (
        <>
          <p role="alert" className="checklist__notice">
            {anyErrorText(request.error)}
          </p>
          <button type="button" className="checklist__button" onClick={() => request.mutate()}>
            {t('suggestRetry')}
          </button>
        </>
      )}
      {request.isSuccess && items.length === 0 && (
        <p role="status" className="checklist__meta">
          {t('suggestNone')}
        </p>
      )}
      {groups.map((g, n) => {
        // Not the category text: it may contain spaces, which break aria-labelledby.
        const id = `${prefix}-group-${n}`
        return (
          <section key={g.category ?? ''} className="checklist__group" aria-labelledby={id}>
            <h3 id={id} className="checklist__group-title">
              {g.category === null ? t('other') : categoryLabel(t, g.category)}
            </h3>
            <ul className="checklist__list">
              {g.entries.map(({ item, index }) => (
                <li key={index} className="checklist__card">
                  <label className="checklist__check">
                    <input
                      type="checkbox"
                      className="checklist__box"
                      checked={!off.has(index)}
                      onChange={() => toggle(index)}
                    />
                    {item.quantity !== null && <span className="checklist__quantity">{t('quantityValue', { value: item.quantity })}</span>}
                    <span className="checklist__name">{item.title}</span>
                  </label>
                </li>
              ))}
            </ul>
          </section>
        )
      })}
      <div className="checklist__sheet-actions">
        {items.length > 0 && (
          <button
            type="button"
            className="checklist__button"
            disabled={chosen.length === 0}
            onClick={() => onAdd(chosen)}
          >
            {t('suggestAdd', { count: chosen.length })}
          </button>
        )}
        <button type="button" className="checklist__chip checklist__chip--toggle" onClick={onClose}>
          {t('copyClose')}
        </button>
      </div>
    </Sheet>
  )
}
