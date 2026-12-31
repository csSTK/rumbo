import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { CalendarPlus, GripVertical, Pencil, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { db } from '../../shared/offline/db'
import { useDesktopLayout } from '../../shared/styles/layout'
import { Sheet } from '../../shared/ui/Sheet'
import { meQuery } from '../auth/api'
import { searchArea } from '../trips/day/searchArea'
import { ConfirmDialog } from '../trips/ConfirmDialog'
import { TabBar } from '../trips/TabBar'
import { memberNameById } from '../trips/members/memberName'
import { useTripMembers } from '../trips/members/storedMembers'
import { AddStop } from '../trips/day/AddStop'
import { canEditTrip, useDays, useStays, useTrip } from '../trips/hooks'
import type { PlaceResult } from '../trips/api'
import '../trips/create-trip-sheet.css'
import '../trips/day/day.css'
import { placeCity } from './city'
import { CATEGORY_MAX, NOTE_MAX, type WishlistItem } from './api'
import { AddToDaySheet } from './AddToDaySheet'
import { ImportButton } from './ImportSheet'
import { useWishlist } from './hooks'
import { wishlistSaveStatus, type SaveStatus } from './saveStatus'
import { writeAddItemOutcome, writeDeleteItem, writeMoveItem, writePatchItem } from './local'
import { wishlistDayNumbers } from './wishlistMarkers'
import './wishlist.css'
import { TripBackBar } from '../trips/TripBackBar'

/** The trip's saved places: search to add, edit note and category, remove, reorder. Viewers read only. */
export function WishlistPage({ tripId }: { tripId: string }) {
  const { t, i18n } = useTranslation('wishlist')
  const desktop = useDesktopLayout()
  const trip = useTrip(tripId)
  const stays = useStays(tripId)
  const days = useDays(tripId)
  const items = useWishlist(tripId)
  const me = useQuery(meQuery).data
  const members = useTripMembers(tripId)
  const [editing, setEditing] = useState<{ item: WishlistItem; note: string; category: string } | null>(null)
  const [removing, setRemoving] = useState<WishlistItem | null>(null)
  const [dragging, setDragging] = useState<{ id: string; over: string } | null>(null)
  const [planning, setPlanning] = useState<WishlistItem | null>(null)
  const pending = useRef(new Set<string>())
  const [notice, setNotice] = useState<SaveStatus | null>(null)

  const canEdit = canEditTrip(trip.data)

  const all = items ?? []
  const dayNumbers = wishlistDayNumbers(all, days ?? [])
  // Search is biased like the add-stop search: the trip destination, else the first stay; city trips also to its area.
  const anchor = trip.data?.destination ?? stays?.[0]?.place ?? null
  const near: [number, number] | null = anchor ? [anchor.longitude, anchor.latitude] : null
  const bbox = trip.data?.travel_style === 'city_trip' ? searchArea(anchor ?? undefined, trip.data.destination ?? null) : null
  // The 'already on the wishlist' notice belongs to the list it was shown for: any change clears it.
  const listKey = all.map((i) => i.id).join(',')
  useEffect(() => setNotice((n) => (n?.outcome === 'already' ? null : n)), [listKey])
  const noDays = days !== undefined && days.length === 0
  const placeName = (item: WishlistItem) => item.place?.name ?? t('unknownPlace')
  const city = (item: WishlistItem) =>
    item.place ? placeCity(item.place.name, item.address, item.place.country_code, i18n.language) : null

  async function add(place: PlaceResult) {
    if (pending.current.has(place.id)) return
    pending.current.add(place.id)
    setNotice(null)
    try {
      const status = await wishlistSaveStatus(
        async () => ((await writeAddItemOutcome(db, tripId, place)).already ? 'already' : 'saved'),
        place.name,
        t,
      )
      // A fresh save shows in the list itself; only a duplicate or a failure needs words.
      if (status.outcome !== 'saved') setNotice(status)
    } finally {
      pending.current.delete(place.id)
    }
  }

  function openEdit(item: WishlistItem) {
    setEditing({ item, note: item.note ?? '', category: item.category ?? '' })
  }

  function save(event: FormEvent) {
    event.preventDefault()
    if (!editing) return
    const { item, note, category } = editing
    const patch: { note?: string; category?: string } = {}
    if (note.trim() !== (item.note ?? '')) patch.note = note
    if (category.trim() !== (item.category ?? '')) patch.category = category
    if (Object.keys(patch).length > 0) void writePatchItem(db, item.id, patch)
    setEditing(null)
  }

  function moveBy(item: WishlistItem, direction: -1 | 1) {
    const target = all.indexOf(item) + direction
    if (target >= 0 && target < all.length) void writeMoveItem(db, item.id, target)
  }

  function onKey(event: KeyboardEvent, item: WishlistItem) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    moveBy(item, event.key === 'ArrowUp' ? -1 : 1)
  }

  function onDragStart(event: PointerEvent<HTMLButtonElement>, item: WishlistItem) {
    event.currentTarget.setPointerCapture(event.pointerId)
    setDragging({ id: item.id, over: item.id })
  }

  function onDragMove(event: PointerEvent<HTMLButtonElement>) {
    if (!dragging) return
    const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-item-id]')
    const over = row?.dataset.itemId
    if (over && over !== dragging.over) setDragging({ id: dragging.id, over })
  }

  function onDragEnd() {
    if (!dragging) return
    const { id, over } = dragging
    setDragging(null)
    const target = all.findIndex((i) => i.id === over)
    if (id !== over && target >= 0) void writeMoveItem(db, id, target)
  }

  return (
    <section className="wishlist" data-bar={desktop ? undefined : 'true'} data-layout={desktop ? 'desktop' : 'phone'}>
      {!desktop && (
        <TripBackBar>
          <Link to="/trips/$tripId" params={{ tripId }} search={{ overview: true }} className="wishlist__back">
            {t('back')}
          </Link>
        </TripBackBar>
      )}
      <h1 className="wishlist__title">{t('title')}</h1>
      {trip.missing && (
        <p role="alert" className="wishlist__notice">
          {t('tripLoadError')}
        </p>
      )}
      {canEdit && <AddStop near={near} bbox={bbox} onPick={(place) => void add(place)} label={t('addLabel')} resultLabel={(name) => t('addResult', { name })} />}
      {canEdit && <ImportButton tripId={tripId} near={near} bbox={bbox} />}
      {notice && (
        <p role={notice.error ? 'alert' : 'status'} className={notice.error ? 'wishlist__notice' : 'wishlist__meta'}>
          {notice.text}
        </p>
      )}
      {canEdit && noDays && all.length > 0 && (
        <p id="wishlist-nodays" className="wishlist__meta">
          {t('addToDay.noDays')}
        </p>
      )}
      {items === undefined && !trip.missing && <div aria-busy="true" />}
      {items?.length === 0 && <p className="wishlist__empty">{canEdit ? t('empty') : t('emptyViewer')}</p>}
      {all.length > 0 && (
        <ul className="wishlist__list">
          {all.map((item) => {
            const name = placeName(item)
            const adder = memberNameById(members, item.added_by_user_id, me?.id) ?? undefined
            return (
              <li
                key={item.id}
                className="wishlist__card"
                data-item-id={item.id}
                data-dragging={dragging?.id === item.id ? 'true' : undefined}
                data-over={dragging && dragging.over === item.id && dragging.id !== item.id ? 'true' : undefined}
              >
                <div className="wishlist__body">
                  <span className="wishlist__name">{name}</span>
                  {city(item) && <span className="wishlist__meta wishlist__city">{city(item)}</span>}
                  <div className="wishlist__meta-row">
                    {dayNumbers.has(item.id) && (
                      <span className="wishlist__chip wishlist__chip--day">{t('onDay', { n: dayNumbers.get(item.id) })}</span>
                    )}
                    {item.category && <span className="wishlist__chip">{item.category}</span>}
                    {adder && <span className="wishlist__meta">{t('addedBy', { name: adder })}</span>}
                  </div>
                  {item.note && <p className="wishlist__note">{item.note}</p>}
                </div>
                {canEdit && (
                  <div className="wishlist__actions">
                    <button
                      type="button"
                      className="wishlist__icon"
                      aria-label={t('addToDay.action', { name })}
                      disabled={noDays}
                      aria-describedby={noDays ? 'wishlist-nodays' : undefined}
                      onClick={() => setPlanning(item)}
                    >
                      <CalendarPlus size={20} strokeWidth={2} />
                    </button>
                    <button
                      type="button"
                      className="wishlist__icon"
                      aria-label={t('edit', { name })}
                      onClick={() => openEdit(item)}
                    >
                      <Pencil size={20} strokeWidth={2} />
                    </button>
                    <button
                      type="button"
                      className="wishlist__icon wishlist__handle"
                      aria-label={t('reorder', { name })}
                      title={t('reorderHint')}
                      onKeyDown={(e) => onKey(e, item)}
                      onPointerDown={(e) => onDragStart(e, item)}
                      onPointerMove={onDragMove}
                      onPointerUp={onDragEnd}
                      onPointerCancel={() => setDragging(null)}
                    >
                      <GripVertical size={20} strokeWidth={2} />
                    </button>
                    <button
                      type="button"
                      className="wishlist__icon"
                      aria-label={t('remove', { name })}
                      onClick={() => setRemoving(item)}
                    >
                      <Trash2 size={20} strokeWidth={2} />
                    </button>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {editing && (
        <Sheet label={t('editTitle', { name: placeName(editing.item) })} onClose={() => setEditing(null)}>
          <form className="sheet__form" onSubmit={save}>
            <h2 className="sheet__title">{t('editTitle', { name: placeName(editing.item) })}</h2>
            <label className="sheet__label" htmlFor="wishlist-note">
              {t('note')}
            </label>
            <textarea
              id="wishlist-note"
              className="wishlist__textarea"
              value={editing.note}
              maxLength={NOTE_MAX}
              rows={4}
              onChange={(e) => setEditing({ ...editing, note: e.target.value })}
            />
            <label className="sheet__label" htmlFor="wishlist-category">
              {t('category')}
            </label>
            <input
              id="wishlist-category"
              className="sheet__input"
              value={editing.category}
              maxLength={CATEGORY_MAX}
              aria-describedby="wishlist-category-hint"
              onChange={(e) => setEditing({ ...editing, category: e.target.value })}
            />
            <p id="wishlist-category-hint" className="wishlist__meta">
              {t('categoryHint')}
            </p>
            <div className="sheet__actions">
              <button type="button" className="sheet__button sheet__button--quiet" onClick={() => setEditing(null)}>
                {t('cancel')}
              </button>
              <button type="submit" className="sheet__button">
                {t('save')}
              </button>
            </div>
          </form>
        </Sheet>
      )}
      {planning && (
        <AddToDaySheet
          item={planning}
          days={days ?? []}
          stays={stays ?? []}
          startDate={trip.data?.start_date ?? null}
          onClose={() => setPlanning(null)}
        />
      )}
      {removing && (
        <ConfirmDialog
          title={t('removeTitle')}
          message={t('removeMessage', { name: placeName(removing) })}
          confirmLabel={t('removeConfirm')}
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            void writeDeleteItem(db, removing.id)
            setRemoving(null)
          }}
        />
      )}
      <TabBar tripId={tripId} active={null} />
    </section>
  )
}
