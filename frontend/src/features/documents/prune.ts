import { db } from '../../shared/offline/db'
import { USER_KEY } from '../../shared/offline/userKey'

interface Snapshot {
  userId: string | undefined
  ids: string[]
}

/**
 * The offline copies on this device before the document list is requested; null when the store
 * cannot be read. Only these may be dropped: a copy saved while the list loads is not in it.
 */
export async function copiesBeforeList(): Promise<Snapshot | null> {
  try {
    const userId = await db.getMeta<string>(USER_KEY)
    return { userId, ids: await db.document_files.toCollection().primaryKeys() }
  } catch {
    return null
  }
}

/**
 * Deletes the copies whose document is not in the server's answer (deleted on another device). An
 * answer that is not a document list, or that arrives after the user changed, deletes nothing.
 */
export async function dropDeletedCopies(before: Snapshot | null, answer: unknown): Promise<void> {
  if (!before || !Array.isArray(answer)) return
  const listed = new Set<string>()
  for (const entry of answer as unknown[]) {
    const id = (entry as { id?: unknown } | null)?.id
    if (typeof id !== 'string') return
    listed.add(id)
  }
  const gone = before.ids.filter((id) => !listed.has(id))
  if (gone.length === 0) return
  await db.transaction('rw', db.meta, db.document_files, async () => {
    if ((await db.getMeta<string>(USER_KEY)) === before.userId) await db.document_files.bulkDelete(gone)
  })
}
