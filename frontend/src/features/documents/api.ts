import { queryOptions } from '@tanstack/react-query'
import { ApiError, apiFetch } from '../../shared/api/apiFetch'
import { reportUnauthorized } from '../../shared/api/unauthorized'

export type DocumentKind = 'passport' | 'visa' | 'insurance' | 'id_card' | 'other'

export interface VaultDocument {
  id: string
  kind: DocumentKind
  title: string
  expires_on: string | null
  trip_id: string | null
  content_type: string
  size: number
  created_at: string
}

export interface UploadInput {
  file: File
  title: string
  kind: DocumentKind
  expires_on?: string
}

export const documentsQuery = queryOptions({
  queryKey: ['documents'],
  queryFn: () => apiFetch<VaultDocument[]>('/documents'),
})

async function failure(response: Response): Promise<ApiError> {
  if (response.status === 401) reportUnauthorized('/documents')
  const body: unknown = await response.json().catch(() => null)
  const b = body as { code?: unknown; message?: unknown } | null
  return new ApiError(
    response.status,
    typeof b?.code === 'string' && typeof b.message === 'string'
      ? { code: b.code, message: b.message }
      : { code: 'unknown_error', message: response.statusText || 'Request failed' },
  )
}

/** Multipart upload. apiFetch leaves the multipart Content-Type to the browser for FormData. */
export function uploadDocument(input: UploadInput): Promise<VaultDocument> {
  const form = new FormData()
  form.append('file', input.file)
  form.append('title', input.title)
  form.append('kind', input.kind)
  if (input.expires_on) form.append('expires_on', input.expires_on)
  return apiFetch<VaultDocument>('/documents', { method: 'POST', body: form })
}

export function deleteDocument(id: string): Promise<void> {
  return apiFetch<void>(`/documents/${id}`, { method: 'DELETE' })
}

/** The decrypted file bytes (needs a connection). */
export async function fetchDocumentFile(id: string): Promise<ArrayBuffer> {
  const response = await fetch(`/api/documents/${id}/file`, { credentials: 'include' })
  if (!response.ok) throw await failure(response)
  return response.arrayBuffer()
}
