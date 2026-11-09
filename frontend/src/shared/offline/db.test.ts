import { describe, expect, it } from 'vitest'
import { RumboDb } from './db'

describe('RumboDb', () => {
  it('clearAll removes offline document files too', async () => {
    const db = new RumboDb('test-db-clearall')
    await db.document_files.put({
      id: 'a',
      meta: {
        id: 'a',
        kind: 'passport',
        title: 'P',
        expires_on: null,
        trip_id: null,
        content_type: 'application/pdf',
        size: 1,
        created_at: '2026-11-01T00:00:00Z',
      },
      data: new Uint8Array([1]).buffer,
    })
    await db.clearAll()
    expect(await db.document_files.count()).toBe(0)
    await db.delete()
  })
})
