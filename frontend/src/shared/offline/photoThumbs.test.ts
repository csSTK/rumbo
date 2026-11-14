import { describe, expect, it } from 'vitest'
import { PHOTO_THUMB_PATH } from './photoThumbs'

describe('photo thumbnail route', () => {
  it('matches only thumbnail paths', () => {
    expect(PHOTO_THUMB_PATH.test('/api/trips/t1/photos/p1/thumb')).toBe(true)
    expect(PHOTO_THUMB_PATH.test('/api/trips/t1/photos/p1/file')).toBe(false)
    expect(PHOTO_THUMB_PATH.test('/api/trips/t1/days/d1/photos')).toBe(false)
    expect(PHOTO_THUMB_PATH.test('/api/trips/t1/photos/p1/thumb/x')).toBe(false)
  })
})
