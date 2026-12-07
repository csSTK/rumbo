import type { Page } from '@playwright/test'

/**
 * Name of the app's Dexie database. Mirrors the default of `new RumboDb()` in
 * frontend/src/shared/offline/db.ts. The Playwright runner must not import that module (it pulls
 * the app into the test process), so `dexie.spec.ts` reads the source and checks the two match.
 */
export const OFFLINE_DB_NAME = 'rumbo'

/**
 * Rows in one object store of the app's offline DB, counted inside the page (`attachments`,
 * `trips`, ...). Resolves -1 while the database does not exist yet, so a poll keeps waiting.
 * Rejects when the database exists but has no such store: the name is out of sync with the app.
 */
export function countDexieRows(page: Page, store: string, dbName: string = OFFLINE_DB_NAME): Promise<number> {
  return page.evaluate(
    ([name, storeName]) =>
      new Promise<number>((resolve, reject) => {
        void indexedDB.databases().then((list) => {
          if (!list.some((info) => info.name === name)) return resolve(-1)
          const open = indexedDB.open(name)
          open.onerror = () => reject(open.error)
          open.onsuccess = () => {
            const db = open.result
            if (!db.objectStoreNames.contains(storeName)) {
              db.close()
              reject(new Error(`IndexedDB "${name}" has no "${storeName}" store: OFFLINE_DB_NAME is out of sync`))
              return
            }
            const req = db.transaction(storeName).objectStore(storeName).count()
            req.onerror = () => {
              db.close()
              reject(req.error)
            }
            req.onsuccess = () => {
              db.close()
              resolve(req.result)
            }
          }
        }, reject)
      }),
    [dbName, store] as const,
  )
}
