import { useMutation } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { anyErrorText } from '../../shared/api/errorText'
import { Sheet } from '../../shared/ui/Sheet'
import '../trips/create-trip-sheet.css'
import { categoryLabel, compareNullableCategories } from './categories'
import { fetchSuggestions, OCCASION_MAX, PARTIES, type Party, type SuggestedItem } from './api'
import './checklist.css'

/**
 * Review sheet for AI packing suggestions. It first asks optionally who travels and the occasion,
 * fetches on request, then lists the suggestions ticked and grouped by category. Only the ticked
 * ones go to `onAdd` once the user confirms; nothing is saved before that.
 */
export function SuggestSheet({
  tripId,
  forMe,
  onClose,
  onAdd,
}: {
  tripId: string
  /** Opened from the Mine view. */
  forMe: boolean
  onClose: () => void
  onAdd: (items: SuggestedItem[]) => void
}) {
  const { t } = useTranslation('checklist')
  const prefix = useId()
  const [party, setParty] = useState<Party | null>(null)
  const [occasion, setOccasion] = useState('')
  const request = useMutation({
    mutationFn: () => {
      const text = occasion.trim()
      return fetchSuggestions(tripId, {
        ...(party ? { party } : {}),
        ...(text ? { occasion: text } : {}),
        for_me: forMe,
      })
    },
  })
  const asking = request.isIdle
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
      {asking && (
        <>
          <div className="checklist__field checklist__ask">
            <span className="checklist__label" id={`${prefix}-party`}>{t('suggestParty')}</span>
            <div className="checklist__chips" role="group" aria-labelledby={`${prefix}-party`}>
              {PARTIES.map((value) => (
                <button
                  key={value}
                  type="button"
                  className="checklist__chip checklist__chip--toggle"
                  aria-pressed={party === value}
                  onClick={() => setParty(party === value ? null : value)}
                >
                  {t(`party.${value}`)}
                </button>
              ))}
            </div>
          </div>
          <label className="checklist__field checklist__ask">
            <span className="checklist__label">{t('suggestOccasion')}</span>
            <input
              className="checklist__input"
              value={occasion}
              maxLength={OCCASION_MAX}
              placeholder={t('suggestOccasionPlaceholder')}
              onChange={(e) => setOccasion(e.target.value)}
            />
          </label>
        </>
      )}
      {asking && (
        <button type="button" className="checklist__button" onClick={() => request.mutate()}>
          {t('suggestGet')}
        </button>
      )}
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
