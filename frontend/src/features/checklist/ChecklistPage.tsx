import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { GripVertical, Minus, Plus, Trash2 } from 'lucide-react'
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { anyErrorText } from '../../shared/api/errorText'
import { db } from '../../shared/offline/db'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { useDesktopLayout } from '../../shared/styles/layout'
import { useLive } from '../../shared/offline/useLive'
import { Sheet } from '../../shared/ui/Sheet'
import '../trips/create-trip-sheet.css'
import { meQuery } from '../auth/api'
import { TabBar } from '../trips/TabBar'
import { aiSettingsQuery } from '../settings/ai/api'
import { membersQuery } from '../trips/members/api'
import { useTrip } from '../trips/hooks'
import { CATEGORY_MAX, groupByCategory, QUANTITY_MAX, TITLE_MAX, type ChecklistItem, type SuggestedItem } from './api'
import { categoryLabel, compareCategories, isPreset, PRESET_CATEGORIES } from './categories'
import { useChecklist } from './hooks'
import { SuggestSheet } from './SuggestSheet'
import {
  readCopySources,
  writeAddItem,
  writeAddItems,
  writeAssignItem,
  writeCheckItem,
  writeCopyItems,
  writeDeleteItem,
  writeMoveItem,
  writeQuantityItem,
} from './local'
import './checklist.css'

/** The trip's shared packing list: grouped by category, check off, assign, reorder, delete. */
export function ChecklistPage({ tripId }: { tripId: string }) {
  const { t } = useTranslation('checklist')
  const groupPrefix = useId()
  const desktop = useDesktopLayout()
  const trip = useTrip(tripId)
  const items = useChecklist(tripId)
  const me = useQuery(meQuery).data
  const members = useQuery(membersQuery(tripId)).data
  const [title, setTitle] = useState('')
  // '' = no category; a preset key or custom text otherwise. Kept after an add: the last used one is preselected.
  const [category, setCategory] = useState('')
  const [customMode, setCustomMode] = useState(false)
  // A custom category used for an add: stays a chip until the item shows up in the list.
  const [lastCustom, setLastCustom] = useState('')
  const chipsRef = useRef<HTMLDivElement>(null)
  const pickerName = useId()
  const [mine, setMine] = useState(false)
  const [copying, setCopying] = useState(false)
  const [suggesting, setSuggesting] = useState(false)
  const [copied, setCopied] = useState<number | null>(null)
  const online = useOnlineStatus()
  const ai = useQuery({ ...aiSettingsQuery, enabled: online })
  const activeAi = ai.data?.providers.find((p) => p.provider === ai.data.active_provider)
  const keyOk = activeAi?.status === 'valid'
  const sources = useLive(() => readCopySources(db, tripId), [tripId])
  const [dragging, setDragging] = useState<{ id: string; over: string } | null>(null)

  const canEdit = trip.data !== undefined && trip.data.role !== 'viewer'
  const names = new Map((members ?? []).map((m) => [m.user_id, m.display_name || m.email]))
  if (me && !names.has(me.id)) names.set(me.id, me.display_name || me.email)
  const nameOf = (id: string | null) => (id ? (names.get(id) ?? null) : null)

  const all = items ?? []
  const shown = mine && me ? all.filter((i) => i.assignee_user_id === me.id) : all
  const groups = groupByCategory(shown)
  // The trip's custom categories (and the one just added) as pickable chips.
  const customCategories = [
    ...new Set([...all.map((i) => i.category), lastCustom].filter((c): c is string => !!c && !isPreset(c))),
  ].sort(compareCategories)
  // Reordering means moving within the whole list, which a filtered view would hide.
  const canReorder = canEdit && !mine

  // Keep the selected chip visible in the scrolling row (also the preselected last-used one on mount).
  useEffect(() => {
    chipsRef.current
      ?.querySelector('input:checked + .checklist__option-chip')
      ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [category, customMode, canEdit])

  function add(event: FormEvent) {
    event.preventDefault()
    if (!title.trim()) return
    const chosen = category.trim()
    void writeAddItem(db, tripId, { title, category: chosen || null })
    setTitle('')
    if (customMode && chosen && !isPreset(chosen)) setLastCustom(chosen)
    setCustomMode(false)
    setCategory(chosen)
  }

  async function copyFrom(sourceId: string) {
    setCopying(false)
    setCopied(await writeCopyItems(db, sourceId, tripId, me?.id ?? null))
  }

  async function addSuggested(chosen: SuggestedItem[]) {
    setSuggesting(false)
    setCopied(await writeAddItems(db, tripId, chosen))
  }

  function moveBy(item: ChecklistItem, direction: -1 | 1) {
    const group = all.filter((i) => i.category === item.category)
    const neighbour = group[group.indexOf(item) + direction]
    if (neighbour) void writeMoveItem(db, item.id, all.indexOf(neighbour))
  }

  function onKey(event: KeyboardEvent, item: ChecklistItem) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    moveBy(item, event.key === 'ArrowUp' ? -1 : 1)
  }

  function onDragStart(event: PointerEvent<HTMLButtonElement>, item: ChecklistItem) {
    event.currentTarget.setPointerCapture(event.pointerId)
    setDragging({ id: item.id, over: item.id })
  }

  function onDragMove(event: PointerEvent<HTMLButtonElement>) {
    if (!dragging) return
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-item-id]')
    const over = row?.dataset.itemId
    if (over && over !== dragging.over && sameGroup(dragging.id, over)) setDragging({ id: dragging.id, over })
  }

  // A drop only reorders within the item's own category: another group would silently snap back.
  function sameGroup(a: string, b: string) {
    const first = all.find((i) => i.id === a)
    const second = all.find((i) => i.id === b)
    return first !== undefined && second !== undefined && first.category === second.category
  }

  function onDragEnd() {
    if (!dragging) return
    const { id, over } = dragging
    setDragging(null)
    const target = all.findIndex((i) => i.id === over)
    if (id !== over && target >= 0 && sameGroup(id, over)) void writeMoveItem(db, id, target)
  }

  return (
    <section className="checklist" data-bar={desktop ? undefined : 'true'} data-layout={desktop ? 'desktop' : 'phone'}>
      {!desktop && (
      <Link to="/trips/$tripId" params={{ tripId }} search={{ overview: true }} className="checklist__back">
        {t('back')}
      </Link>
      )}
      <h1 className="checklist__title">{t('title')}</h1>
      {trip.missing && (
        <p role="alert" className="checklist__notice">
          {t('tripLoadError')}
        </p>
      )}
      {canEdit && (
        <form className="checklist__add" onSubmit={add}>
          <label className="checklist__field checklist__field--grow">
            <span className="checklist__label">{t('newItem')}</span>
            <input
              className="checklist__input"
              value={title}
              maxLength={TITLE_MAX}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <fieldset className="checklist__field checklist__field--full checklist__picker">
            <legend className="checklist__label">{t('category')}</legend>
            <div ref={chipsRef} className="checklist__chips" role="radiogroup" aria-label={t('category')}>
              {[
                { value: '', label: t('categoryNone') },
                ...PRESET_CATEGORIES.map((key) => ({ value: key, label: t(`categories.${key}`) })),
                ...customCategories.map((c) => ({ value: c, label: c })),
              ].map((option) => (
                <label key={option.value} className="checklist__option">
                  <input
                    type="radio"
                    name={pickerName}
                    className="checklist__option-input"
                    checked={!customMode && category === option.value}
                    onChange={() => {
                      setCustomMode(false)
                      setCategory(option.value)
                    }}
                  />
                  <span className="checklist__option-chip">{option.label}</span>
                </label>
              ))}
              <label className="checklist__option">
                <input
                  type="radio"
                  name={pickerName}
                  className="checklist__option-input"
                  checked={customMode}
                  onChange={() => {
                    setCustomMode(true)
                    setCategory('')
                  }}
                />
                <span className="checklist__option-chip">{t('categoryCustom')}</span>
              </label>
            </div>
            {customMode && (
              <input
                className="checklist__input"
                aria-label={t('categoryCustomLabel')}
                value={category}
                maxLength={CATEGORY_MAX}
                autoFocus
                onChange={(e) => setCategory(e.target.value)}
              />
            )}
          </fieldset>
          <button type="submit" className="checklist__button" disabled={!title.trim()}>
            {t('add')}
          </button>
        </form>
      )}
      {canEdit && sources !== undefined && sources.length > 0 && (
        <button type="button" className="checklist__chip checklist__chip--toggle" onClick={() => setCopying(true)}>
          {t('copyFrom')}
        </button>
      )}
      {canEdit && (
        <>
          <button
            type="button"
            className="checklist__chip checklist__chip--toggle"
            disabled={!online || !keyOk}
            onClick={() => setSuggesting(true)}
          >
            {t('suggest')}
          </button>
          {!online ? (
            <p className="checklist__meta">{t('suggestOffline')}</p>
          ) : ai.isError ? (
            <p role="alert" className="checklist__meta">
              {anyErrorText(ai.error)}
            </p>
          ) : (
            ai.data &&
            !keyOk && (
              <p className="checklist__meta">
                {t('suggestNoKey')}{' '}
                <Link to="/settings/ai" className="checklist__link">
                  {t('suggestSetup')}
                </Link>
              </p>
            )
          )}
        </>
      )}
      {suggesting && <SuggestSheet tripId={tripId} onClose={() => setSuggesting(false)} onAdd={(c) => void addSuggested(c)} />}
      {copied !== null && (
        <p role="status" className="checklist__meta">
          {copied > 0 ? t('copyAdded', { count: copied }) : t('copyNothing')}
        </p>
      )}
      {copying && sources && (
        <Sheet label={t('copyFrom')} onClose={() => setCopying(false)}>
          <h2 className="sheet__title">{t('copyFrom')}</h2>
          <p className="checklist__meta">{t('copyHint')}</p>
          <ul className="checklist__list">
            {sources.map((s) => (
              <li key={s.id}>
                <button type="button" className="checklist__source" onClick={() => void copyFrom(s.id)}>
                  <span className="checklist__name">{s.title}</span>
                  <span className="checklist__meta">{t('copySourceCount', { count: s.count })}</span>
                </button>
              </li>
            ))}
          </ul>
          <button type="button" className="checklist__button" onClick={() => setCopying(false)}>
            {t('copyClose')}
          </button>
        </Sheet>
      )}
      {me && all.length > 0 && (
        <button
          type="button"
          className="checklist__chip checklist__chip--toggle"
          aria-pressed={mine}
          onClick={() => setMine(!mine)}
        >
          {t('mine')}
        </button>
      )}
      {items === undefined && !trip.missing && <div aria-busy="true" />}
      {items?.length === 0 && <p className="checklist__empty">{t('empty')}</p>}
      {items !== undefined && items.length > 0 && shown.length === 0 && <p className="checklist__empty">{t('emptyMine')}</p>}
      {groups.map((g, n) => {
        const heading = g.category === null ? t('other') : categoryLabel(t, g.category)
        // Not the category text: it may contain spaces, which break aria-labelledby.
        const headingId = `${groupPrefix}-group-${n}`
        return (
          <section key={g.category ?? ''} className="checklist__group" aria-labelledby={headingId}>
            <h2 id={headingId} className="checklist__group-title">
              {heading}
            </h2>
            <ul className="checklist__list">
              {g.items.map((item) => {
                const assignee = nameOf(item.assignee_user_id)
                const checker = nameOf(item.checked_by_user_id)
                return (
                  <li
                    key={item.id}
                    className="checklist__card"
                    data-item-id={item.id}
                    data-dragging={dragging?.id === item.id ? 'true' : undefined}
                    data-over={dragging && dragging.over === item.id && dragging.id !== item.id ? 'true' : undefined}
                  >
                    <label className="checklist__check" data-checked={item.checked_at !== null ? 'true' : undefined}>
                      <input
                        type="checkbox"
                        className="checklist__box"
                        checked={item.checked_at !== null}
                        disabled={!canEdit}
                        onChange={(e) => void writeCheckItem(db, item.id, e.target.checked, me?.id ?? null)}
                      />
                      {item.quantity !== null && <span className="checklist__quantity">{t('quantityValue', { value: item.quantity })}</span>}
                      <span className="checklist__name">{item.title}</span>
                    </label>
                    {item.checked_at !== null && checker && (
                      <span className="checklist__meta">{t('checkedBy', { name: checker })}</span>
                    )}
                    {canEdit ? (
                      <select
                        className="checklist__select"
                        aria-label={t('assignTo', { title: item.title })}
                        value={item.assignee_user_id ?? ''}
                        onChange={(e) => void writeAssignItem(db, item.id, e.target.value || null)}
                      >
                        <option value="">{t('unassigned')}</option>
                        {[...names].map(([id, name]) => (
                          <option key={id} value={id}>
                            {name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      assignee && <span className="checklist__chip">{assignee}</span>
                    )}
                    {canEdit && (
                      <div className="checklist__actions">
                        <div className="checklist__stepper" role="group" aria-label={t('quantityGroup', { title: item.title })}>
                          <button
                            type="button"
                            className="checklist__icon checklist__step"
                            aria-label={t('quantityDecrease', { title: item.title })}
                            disabled={item.quantity === null}
                            onClick={() => void writeQuantityItem(db, item.id, item.quantity === 1 ? null : (item.quantity ?? 1) - 1)}
                          >
                            <Minus size={16} strokeWidth={2} />
                          </button>
                          <span className="checklist__step-value" aria-hidden="true">
                            {item.quantity ?? t('quantityUnset')}
                          </span>
                          <button
                            type="button"
                            className="checklist__icon checklist__step"
                            aria-label={t('quantityIncrease', { title: item.title })}
                            disabled={item.quantity === QUANTITY_MAX}
                            onClick={() => void writeQuantityItem(db, item.id, (item.quantity ?? 0) + 1)}
                          >
                            <Plus size={16} strokeWidth={2} />
                          </button>
                        </div>
                        {canReorder && (
                          <button
                            type="button"
                            className="checklist__icon checklist__handle"
                            aria-label={t('reorder', { title: item.title })}
                            title={t('reorderHint')}
                            onKeyDown={(e) => onKey(e, item)}
                            onPointerDown={(e) => onDragStart(e, item)}
                            onPointerMove={onDragMove}
                            onPointerUp={onDragEnd}
                            onPointerCancel={() => setDragging(null)}
                          >
                            <GripVertical size={20} strokeWidth={2} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="checklist__icon"
                          aria-label={t('deleteLabel', { title: item.title })}
                          onClick={() => void writeDeleteItem(db, item.id)}
                        >
                          <Trash2 size={20} strokeWidth={2} />
                        </button>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          </section>
        )
      })}
      <TabBar tripId={tripId} active={null} />
    </section>
  )
}
