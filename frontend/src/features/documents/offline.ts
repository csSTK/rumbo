import { db, type DocumentFile } from '../../shared/offline/db'
import { fetchDocumentFile, type VaultDocument } from './api'

/** Download the decrypted file and keep it on this device (opt-in per document). */
export async function saveOffline(meta: VaultDocument): Promise<void> {
  const data = await fetchDocumentFile(meta.id)
  await db.document_files.put({ id: meta.id, meta, data })
}

export async function removeOffline(id: string): Promise<void> {
  await db.document_files.delete(id)
}

export function offlineCopy(id: string): Promise<DocumentFile | undefined> {
  return db.document_files.get(id)
}
