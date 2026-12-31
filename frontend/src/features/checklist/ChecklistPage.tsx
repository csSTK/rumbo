import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Check, GripVertical, Lock, LockOpen, Minus, Pencil, Plus, Trash2, X } from 'lucide-react'
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { anyErrorText } from '../../shared/api/errorText'
import { db } from '../../shared/offline/db'
import { useOnlineStatus } from '../../shared/offline/useOnlineStatus'
import { useDesktopLayout } from '../../shared/styles/layout'
import { useLive } from '../../shared/offline/useLive'
import { Sheet } from '../../shared/ui/Sheet'
import { UndoNotice } from '../../shared/ui/UndoNotice'
import '../trips/create-trip-sheet.css'
import { meQuery } from '../auth/api'
import { TabBar } from '../trips/TabBar'
import { aiSettingsQuery } from '../settings/ai/api'
import { memberNameById } from '../trips/members/memberName'
import { useTripMembers } from '../trips/members/storedMembers'
import { canEditTrip, useTrip } from '../trips/hooks'
import { CATEGORY_MAX, groupByCategory, QUANTITY_MAX, TITLE_MAX, type ChecklistItem, type SuggestedItem } from './api'
import { categoryLabel, compareCategories, isPreset, normalizeCategory, PRESET_CATEGORIES } from './categories'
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
  writeQuantityStep,
  writeRestoreItem,
  type RemovedItem,
  writeRenameItem,
  writeSetPrivate,
} from './local'
import './checklist.css'
import { TripBackBar } from '../trips/TripBackBar'

/** The trip's shared packing list: grouped by category, check off, assign, reorder, delete. */
export function ChecklistPage({ tripId }: { tripId: string }) {
  const { t } = useTranslation('checklist')
  const groupPrefix = useId()
  const desktop = useDesktopLayout()
  const trip = useTrip(tripId)
  const items = useChecklist(tripId)
  const me = useQuery(meQuery).data
  const members = useTripMembers(tripId)
  const [title, setTitle] = useState('')
  // '' = no category; a preset key or custom text otherwise. Kept after an add: the last used one is preselected.
  const [category, setCategory] = useState('')
  const [customMode, setCustomMode] = useState(false)
  // A custom category used for an add: stays a chip until the item shows up in the list.
  const [lastCustom, setLastCustom] = useState('')
  const chipsRef = useRef<HTMLDivElement>(null)
  const pickerName = useId()
  const hintId = useId()
  const reorderHintId = useId()
  const [mine, setMine] = useState(false)
  // The Private switch of the quick add; null = its default (on in Mine, off in Everyone).
  const [privateChoice, setPrivateChoice] = useState<boolean | null>(null)
  const [copying, setCopying] = useState(false)
  const [suggesting, setSuggesting] = useState(false)
  const [copied, setCopied] = useState<number | null>(null)
  const online = useOnlineStatus()
  const ai = useQuery({ ...aiSettingsQuery, enabled: online })
  const activeAi = ai.data?.providers.find((p) => p.provider === ai.data.active_provider)
  const keyOk = activeAi?.status === 'valid'
  const sources = useLive(() => readCopySources(db, tripId), [tripId])
  // The item being renamed inline and its draft title.
  // The last removed item, kept for the Undo notice.
  const [removed, setRemoved] = useState<RemovedItem | null>(null)
  const [renaming, setRenaming] = useState<{ id: string; draft: string } | null>(null)
  // The item whose Rename button gets focus back after the inline form closes.
  const [refocus, setRefocus] = useState<string | null>(null)
  const [dragging, setDragging] = useState<{ id: string; over: string } | null>(null)

  const canEdit = canEditTrip(trip.data)
  // Who an item can be assigned to: the members, plus me while the list has not loaded (offline start).
  const assignable = [
    ...(members ?? []).map((m) => [m.user_id, memberNameById(members, m.user_id, me?.id) ?? ''] as const),
    ...(me && !(members ?? []).some((m) => m.user_id === me.id) ? [[me.id, memberNameById(members, me.id, me.id) ?? ''] as const] : []),
  ]
  const nameOf = (id: string | null) => memberNameById(members, id, me?.id)

  const all = items ?? []
  const shown = mine && me ? all.filter((i) => i.assignee_user_id === me.id) : all
  const groups = groupByCategory(shown)
  // The trip's custom categories (and the one just added) as pickable chips.
  const customCategories = [
    ...new Set([...all.map((i) => i.category), lastCustom].filter((c): c is string => !!c && !isPreset(c))),
  ].sort(compareCategories)
  // Reordering means moving within the whole list, which a filtered view would hide.
  const canReorder = canEdit && !mine
  // Viewers only manage their own private items; the Mine view is where they add them.
  const canAdd = canEdit || (mine && me !== undefined)
  const addPrivate = !canEdit || (privateChoice ?? mine)
  const mayEdit = (item: ChecklistItem) => canEdit || (me !== undefined && item.private_user_id === me.id)

  // Keep the selected chip visible in the scrolling row (also the preselected last-used one on mount).
  useEffect(() => {
    // Scroll the row itself, never the page: scrollIntoView can nudge the window vertically.
    const row = chipsRef.current
    const chip = row?.querySelector('input:checked + .checklist__option-chip')
    if (!row || !chip) return
    const rowBox = row.getBoundingClientRect()
    const chipBox = chip.getBoundingClientRect()
    if (chipBox.left < rowBox.left) row.scrollLeft += chipBox.left - rowBox.left
    else if (chipBox.right > rowBox.right) row.scrollLeft += chipBox.right - rowBox.right
  }, [category, customMode, canAdd])

  function add(event: FormEvent) {
    event.preventDefault()
    if (!title.trim()) return
    const chosen = normalizeCategory(category.trim()) ?? ''
    void writeAddItem(
      db,
      tripId,
      { title, category: chosen || null, private: addPrivate, assignToMe: mine },
      me?.id ?? null,
    )
    setTitle('')
    setPrivateChoice(null)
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
    setCopied(await writeAddItems(db, tripId, chosen.map((c) => ({ ...c, private: mine, assignToMe: mine })), me?.id ?? null))
  }

  useEffect(() => {
    if (!refocus || renaming) return
    document.querySelector<HTMLElement>(`[data-rename-for="${CSS.escape(refocus)}"]`)?.focus()
    setRefocus(null)
  }, [refocus, renaming])

  function closeRename(id: string) {
    setRenaming(null)
    setRefocus(id)
  }

  function saveRename(event: FormEvent) {
    event.preventDefault()
    if (!renaming || !renaming.draft.trim()) return
    const current = all.find((i) => i.id === renaming.id)
    if (current && current.title !== renaming.draft.trim()) void writeRenameItem(db, renaming.id, renaming.draft)
    closeRename(renaming.id)
  }

  // Rows can trade places only within a category and within the same position space (shared
  // items, or my private ones): the server orders those two lists separately.
  function sameSpaceGroup(a: ChecklistItem, b: ChecklistItem) {
    return a.category === b.category && (a.private_user_id !== null) === (b.private_user_id !== null)
  }

  // Announced after a keyboard move. The live region stays mounted; each announcement is a new
  // keyed node inside it, so a repeated text (a second press at an edge) is still a DOM change.
  const [announcement, setAnnouncement] = useState<{ text: string; round: number } | null>(null)

  function moveBy(item: ChecklistItem, direction: -1 | 1) {
    // Position and total count the item's own category and space, the order the user sees.
    const group = all.filter((i) => sameSpaceGroup(i, item))
    const neighbour = group[group.indexOf(item) + direction]
    const total = group.length
    const category = item.category === null ? t('other') : categoryLabel(t, item.category)
    const announce = (text: string) => setAnnouncement((prev) => ({ text, round: (prev?.round ?? 0) + 1 }))
    // A move onto the edge of its category moves nothing; the announcement still says where the item is.
    if (!neighbour) {
      const key = direction < 0 ? 'reorderAtTop' : 'reorderAtBottom'
      announce(t(key, { title: item.title, position: group.indexOf(item) + 1, total, category }))
      return
    }
    // The item takes the neighbour's place in its group (the merged-list move is writeMoveItem's job).
    void writeMoveItem(db, item.id, all.indexOf(neighbour))
    announce(t('reorderMoved', { title: item.title, position: group.indexOf(neighbour) + 1, total, category }))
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
    return first !== undefined && second !== undefined && sameSpaceGroup(first, second)
  }

  function onDragEnd() {
    if (!dragging) return
    const { id, over } = dragging
    setDragging(null)
    const target = all.findIndex((i) => i.id === over)
    if (id !== over && target >= 0 && sameGroup(id, over)) void writeMoveItem(db, id, target)
  }

  async function removeItem(id: string) {
    const gone = await writeDeleteItem(db, id)
    if (gone) setRemoved(gone)
  }

  return (
    <section className="checklist" data-bar={desktop ? undefined : 'true'} data-layout={desktop ? 'desktop' : 'phone'}>
      {!desktop && (
      <TripBackBar>
        <Link to="/trips/$tripId" params={{ tripId }} search={{ overview: true }} className="checklist__back">
          {t('back')}
        </Link>
      </TripBackBar>
      )}
      <h1 className="checklist__title">{t('title')}</h1>
      <span id={reorderHintId} className="visually-hidden">
        {t('reorderHint')}
      </span>
      <p aria-live="polite" className="visually-hidden">
        {announcement && <span key={announcement.round}>{announcement.text}</span>}
      </p>
      {trip.missing && (
        <p role="alert" className="checklist__notice">
          {t('tripLoadError')}
        </p>
      )}
      {canAdd && (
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
          {canEdit ? (
            <label className="checklist__private">
              <input
                type="checkbox"
                role="switch"
                aria-describedby={hintId}
                className="checklist__private-box"
                checked={addPrivate}
                onChange={(e) => setPrivateChoice(e.target.checked)}
              />
              <Lock size={16} strokeWidth={2} aria-hidden="true" />
              <span>{t('private')}</span>
            </label>
          ) : null}
          {addPrivate && <p id={hintId} className="checklist__meta checklist__private-hint">{t('privateHint')}</p>}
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
      {suggesting && <SuggestSheet tripId={tripId} forMe={mine} onClose={() => setSuggesting(false)} onAdd={(c) => void addSuggested(c)} />}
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
      {me && (
        <button
          type="button"
          className="checklist__chip checklist__chip--toggle"
          aria-pressed={mine}
          onClick={() => {
            setMine(!mine)
            setPrivateChoice(null)
          }}
        >
          {t('mine')}
        </button>
      )}
      {items === undefined && !trip.missing && <div aria-busy="true" />}
      {items?.length === 0 && !mine && <p className="checklist__empty">{t('empty')}</p>}
      {items !== undefined && shown.length === 0 && mine && <p className="checklist__empty">{t('emptyMine')}</p>}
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
                    {renaming?.id === item.id ? (
                      <form className="checklist__rename" onSubmit={saveRename}>
                        <input
                          className="checklist__input"
                          aria-label={t('renameInput')}
                          value={renaming.draft}
                          maxLength={TITLE_MAX}
                          autoFocus
                          onChange={(e) => setRenaming({ id: item.id, draft: e.target.value })}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') closeRename(item.id)
                          }}
                        />
                        <button
                          type="submit"
                          className="checklist__icon"
                          aria-label={t('renameSave')}
                          disabled={!renaming.draft.trim()}
                        >
                          <Check size={20} strokeWidth={2} />
                        </button>
                        <button
                          type="button"
                          className="checklist__icon"
                          aria-label={t('renameCancel')}
                          onClick={() => closeRename(item.id)}
                        >
                          <X size={20} strokeWidth={2} />
                        </button>
                      </form>
                    ) : (
                      <label className="checklist__check" data-checked={item.checked_at !== null ? 'true' : undefined}>
                        <input
                          type="checkbox"
                          className="checklist__box"
                          checked={item.checked_at !== null}
                          disabled={!mayEdit(item)}
                          onChange={(e) => void writeCheckItem(db, item.id, e.target.checked, me?.id ?? null)}
                        />
                        {item.quantity !== null && <span className="checklist__quantity">{t('quantityValue', { value: item.quantity })}</span>}
                        <span className="checklist__name">{item.title}</span>
                      </label>
                    )}
                    {item.private_user_id !== null && (
                      <Lock
                        className="checklist__lock"
                        size={14}
                        strokeWidth={2}
                        role="img"
                        aria-label={t('privateItem', { title: item.title })}
                      />
                    )}
                    {item.checked_at !== null && checker && (
                      <span className="checklist__meta">{t('checkedBy', { name: checker })}</span>
                    )}
                    {item.private_user_id !== null ? null : canEdit ? (
                      <select
                        className="checklist__select"
                        aria-label={t('assignTo', { title: item.title })}
                        value={item.assignee_user_id ?? ''}
                        onChange={(e) => void writeAssignItem(db, item.id, e.target.value || null)}
                      >
                        <option value="">{t('unassigned')}</option>
                        {assignable.map(([id, name]) => (
                          <option key={id} value={id}>
                            {name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      assignee && <span className="checklist__chip">{assignee}</span>
                    )}
                    {mayEdit(item) && (
                      <div className="checklist__actions">
                        <div className="checklist__stepper" role="group" aria-label={t('quantityGroup', { title: item.title })}>
                          <button
                            type="button"
                            className="checklist__icon checklist__step"
                            aria-label={t('quantityDecrease', { title: item.title })}
                            disabled={item.quantity === null}
                            onClick={() => void writeQuantityStep(db, item.id, -1)}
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
                            onClick={() => void writeQuantityStep(db, item.id, 1)}
                          >
                            <Plus size={16} strokeWidth={2} />
                          </button>
                        </div>
                        <button
                          type="button"
                          className="checklist__icon"
                          data-rename-for={item.id}
                          aria-label={t('renameLabel', { title: item.title })}
                          onClick={() => setRenaming({ id: item.id, draft: item.title })}
                        >
                          <Pencil size={20} strokeWidth={2} />
                        </button>
                        {/* Making an item private reassigns it to me, so it is not offered on items assigned to someone else. */}
                        {canEdit && (item.private_user_id !== null || item.assignee_user_id === null || item.assignee_user_id === me?.id) && (
                          <button
                            type="button"
                            className="checklist__icon"
                            aria-label={
                              item.private_user_id !== null
                                ? t('shareItem', { title: item.title })
                                : t('makePrivate', { title: item.title })
                            }
                            onClick={() => void writeSetPrivate(db, item.id, item.private_user_id === null, me?.id ?? null)}
                          >
                            {item.private_user_id !== null ? (
                              <LockOpen size={20} strokeWidth={2} />
                            ) : (
                              <Lock size={20} strokeWidth={2} />
                            )}
                          </button>
                        )}
                        {canReorder && (
                          <button
                            type="button"
                            className="checklist__icon checklist__handle"
                            aria-label={t('reorder', { title: item.title })}
                            title={t('reorderHint')}
                            aria-describedby={reorderHintId}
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
                          onClick={() => void removeItem(item.id)}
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
      {removed && (
        <UndoNotice
          message={t('itemRemoved', { title: removed.item.title })}
          onDismiss={() => setRemoved(null)}
          onUndo={() => {
            const gone = removed
            setRemoved(null)
            void writeRestoreItem(db, gone, me?.id ?? null)
          }}
        />
      )}
      <TabBar tripId={tripId} active={null} />
    </section>
  )
}
