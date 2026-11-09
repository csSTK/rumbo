import { db } from './db'
import { createSyncEngine } from './sync'

/** The app's sync engine, bound to the app's Dexie database. */
export const syncEngine = createSyncEngine(db)
