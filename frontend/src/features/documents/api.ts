import { queryOptions } from '@tanstack/react-query'
import { apiFetch, apiFetchBytes } from '../../shared/api/apiFetch'
import { copiesBeforeList, dropDeletedCopies } from './prune'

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

/**
 * The vault list. Every successful answer also drops the offline copies of documents it no longer
 * names (deleted on another device). `no-store`: a cached answer must never delete a copy.
 */
async function listDocuments(): Promise<VaultDocument[]> {
  const copies = await copiesBeforeList()
  const docs = await apiFetch<VaultDocument[]>('/documents', { cache: 'no-store' })
  // A failed clean-up must not hide the list; the next load tries again.
  await dropDeletedCopies(copies, docs).catch(() => console.error('Removing deleted document copies failed'))
  return docs
}

export const documentsQuery = queryOptions({
  queryKey: ['documents'],
  queryFn: listDocuments,
})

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
export function fetchDocumentFile(id: string): Promise<ArrayBuffer> {
  return apiFetchBytes(`/documents/${id}/file`)
}
