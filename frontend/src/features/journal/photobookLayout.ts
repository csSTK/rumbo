import type { JournalPhoto } from './api'

/** What the engine needs of a photo (a `JournalPhoto` fits). */
export type PhotoInput = Pick<JournalPhoto, 'id' | 'width' | 'height' | 'taken_at' | 'caption' | 'created_at'>

export type Orientation = 'landscape' | 'portrait' | 'square'
export type LayoutKind = 'text' | 'hero' | 'pair' | 'one-two' | 'grid'

/**
 * What shape of photo a slot takes: `landscape` slots are wide only (never given a portrait),
 * `portrait` slots are tall, `square` slots take any orientation.
 */
export type SlotFit = 'landscape' | 'portrait' | 'square'

export interface Slot {
  photoId: string
  fit: SlotFit
  caption: string | null
}

export interface BookPage {
  layout: LayoutKind
  /** `pair`: slots side by side (`row`) or one above the other (`column`). */
  direction: 'row' | 'column' | null
  /** True on the first page of a day, which carries the day's text block. */
  showText: boolean
  slots: Slot[]
}

export const MAX_PHOTOS_PER_PAGE = 4

export function orientationOf(photo: Pick<PhotoInput, 'width' | 'height'>): Orientation {
  if (photo.width > photo.height) return 'landscape'
  if (photo.height > photo.width) return 'portrait'
  return 'square'
}

const time = (value: string | null): number => {
  if (!value) return Number.POSITIVE_INFINITY
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : Number.POSITIVE_INFINITY
}

/** taken_at (undated last), then upload order (created_at), then input order. */
function sorted(photos: readonly PhotoInput[]): PhotoInput[] {
  return photos
    .map((photo, index) => ({ photo, index }))
    .sort((a, b) => {
      const byTaken = time(a.photo.taken_at) - time(b.photo.taken_at)
      if (byTaken !== 0 && !Number.isNaN(byTaken)) return byTaken
      const byCreated = time(a.photo.created_at) - time(b.photo.created_at)
      if (byCreated !== 0 && !Number.isNaN(byCreated)) return byCreated
      return a.index - b.index
    })
    .map((entry) => entry.photo)
}

/** Split n photos over ceil(n / 4) pages as evenly as possible, larger pages first. */
function pageSizes(n: number): number[] {
  const pages = Math.ceil(n / MAX_PHOTOS_PER_PAGE)
  const base = Math.floor(n / pages)
  const extra = n % pages
  return Array.from({ length: pages }, (_, i) => base + (i < extra ? 1 : 0))
}

function slot(photo: PhotoInput, fit: SlotFit): Slot {
  return { photoId: photo.id, fit, caption: photo.caption }
}

function pageFor(photos: PhotoInput[], showText: boolean): BookPage {
  const o = photos.map(orientationOf)
  switch (photos.length) {
    case 1:
      return { layout: 'hero', direction: null, showText, slots: [slot(photos[0], o[0])] }
    case 2: {
      // Two wide photos stack; anything else sits side by side in tall slots.
      const allWide = o.every((x) => x !== 'portrait')
      return {
        layout: 'pair',
        direction: allWide ? 'column' : 'row',
        showText,
        slots: photos.map((p) => slot(p, allWide ? 'landscape' : 'portrait')),
      }
    }
    case 3:
      return {
        layout: 'one-two',
        direction: null,
        showText,
        slots: [slot(photos[0], o[0] === 'portrait' ? 'portrait' : 'landscape'), slot(photos[1], 'square'), slot(photos[2], 'square')],
      }
    default:
      return { layout: 'grid', direction: null, showText, slots: photos.map((p) => slot(p, 'square')) }
  }
}

/**
 * Lays a day's photos out as photobook pages: chronological, at most four per page, split evenly
 * across pages, with a layout chosen per page from its photos' orientations. The first page
 * carries the day's text; a day without photos is a single text page. Pure and deterministic.
 */
export function layoutDay(photos: readonly PhotoInput[]): BookPage[] {
  if (photos.length === 0) return [{ layout: 'text', direction: null, showText: true, slots: [] }]
  const ordered = sorted(photos)
  const pages: BookPage[] = []
  let at = 0
  for (const size of pageSizes(ordered.length)) {
    pages.push(pageFor(ordered.slice(at, at + size), pages.length === 0))
    at += size
  }
  return pages
}
