import { queryOptions, type QueryClient } from '@tanstack/react-query'
import { ApiError, apiFetch } from '../../shared/api/apiFetch'
import { db } from '../../shared/offline/db'
import { USER_KEY } from '../../shared/offline/userKey'
import type { Trip } from '../trips/api'

/** A saved copy of a trip's plan (days, stops, stays, lodgings), as the My templates page lists it. */
export interface TripTemplate {
  id: string
  title: string
  description: string | null
  travel_style: string
  day_count: number
  stay_names: string[]
  /** [longitude, latitude] pairs for the small preview map. */
  preview_points: [number, number][]
  created_at: string
  updated_at: string
}

export interface TemplateInput {
  title: string
  description?: string | null
}

export interface TemplateUse {
  title?: string
  /** YYYY-MM-DD; none = an undated trip. */
  start_date?: string | null
}

export const templatesKey = ['templates'] as const
export const templateKey = (id: string) => ['templates', id] as const

/** Dexie meta key of the user's template list; `clearAll` (logout, 401 wipe) removes it with the rest. */
const metaKey = (userId: string) => `templates:${userId}`

const json = (body: unknown) => JSON.stringify(body)

async function userId(client?: QueryClient): Promise<string | undefined> {
  return client?.getQueryData<{ id: string }>(['auth', 'me'])?.id ?? (await db.getMeta<string>(USER_KEY).catch(() => undefined))
}

async function storeList(id: string | undefined, list: TripTemplate[]): Promise<void> {
  if (!id) return
  try {
    await db.setMeta(metaKey(id), list)
  } catch {
    // storage unavailable (quota, private mode): the fresh answer still counts
  }
}

/** Changes the stored list after a successful write; nothing stored means nothing to keep in step. */
async function patchStored(change: (list: TripTemplate[]) => TripTemplate[]): Promise<void> {
  const id = await userId()
  if (!id) return
  const stored = await db.getMeta<TripTemplate[]>(metaKey(id)).catch(() => undefined)
  if (stored) await storeList(id, change(stored))
}

/**
 * The user's templates, newest first. Every successful fetch is kept in the Dexie `meta` table under
 * the user's id; a request that fails without a server answer (offline) is served from that copy. A
 * server answer is never replaced by the copy, and a 401/403 drops it.
 */
export const templatesQuery = () =>
  queryOptions({
    queryKey: templatesKey,
    queryFn: async ({ client }): Promise<TripTemplate[]> => {
      const id = await userId(client)
      try {
        const list = await apiFetch<TripTemplate[]>('/templates')
        await storeList(id, list)
        return list
      } catch (error) {
        if (error instanceof ApiError) {
          if (id && (error.status === 401 || error.status === 403)) await db.meta.delete(metaKey(id)).catch(() => undefined)
          throw error
        }
        const stored = id ? await db.getMeta<TripTemplate[]>(metaKey(id)).catch(() => undefined) : undefined
        if (stored) return stored
        throw error
      }
    },
    networkMode: 'always',
  })

export const templateQuery = (id: string) =>
  queryOptions({
    queryKey: templateKey(id),
    queryFn: () => apiFetch<TripTemplate>(`/templates/${id}`),
    networkMode: 'always',
  })

async function created(request: Promise<TripTemplate>): Promise<TripTemplate> {
  const template = await request
  await patchStored((list) => [template, ...list.filter((t) => t.id !== template.id)])
  return template
}

export const saveTripAsTemplate = (tripId: string, body: TemplateInput) =>
  created(apiFetch<TripTemplate>(`/trips/${tripId}/templates`, { method: 'POST', body: json(body) }))

export const saveSharedAsTemplate = (token: string, body: TemplateInput) =>
  created(apiFetch<TripTemplate>(`/shared/${encodeURIComponent(token)}/templates`, { method: 'POST', body: json(body) }))

/** `description: null` clears it; an omitted field stays as it is. */
export async function updateTemplate(id: string, body: Partial<TemplateInput>): Promise<TripTemplate> {
  const template = await apiFetch<TripTemplate>(`/templates/${id}`, { method: 'PATCH', body: json(body) })
  await patchStored((list) => list.map((t) => (t.id === id ? template : t)))
  return template
}

export const renameTemplate = (id: string, title: string) => updateTemplate(id, { title })

export async function deleteTemplate(id: string): Promise<void> {
  await apiFetch<void>(`/templates/${id}`, { method: 'DELETE' })
  await patchStored((list) => list.filter((t) => t.id !== id))
}

export const createTripFromTemplate = (id: string, body: TemplateUse = {}) =>
  apiFetch<Trip>(`/templates/${id}/trips`, { method: 'POST', body: json(body) })

export const duplicateTrip = (tripId: string, body: TemplateUse = {}) =>
  apiFetch<Trip>(`/trips/${tripId}/duplicate`, { method: 'POST', body: json(body) })
