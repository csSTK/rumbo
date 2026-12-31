import { afterEach, describe, expect, it } from 'vitest'
import { i18n, setLanguage } from '../../../shared/i18n'
import { displayName, memberName, memberNameById } from './memberName'

const ada = { user_id: 'u1', email: 'ada.lovelace@example.com', display_name: 'Ada' }
const noName = { user_id: 'u2', email: 'bob@example.com', display_name: '' }

afterEach(async () => {
  await setLanguage('en')
})

describe('displayName', () => {
  it('uses the display name', () => {
    expect(displayName(ada)).toBe('Ada')
  })
  it('falls back to the email local part for a missing or blank name', () => {
    expect(displayName(noName)).toBe('bob')
    expect(displayName({ email: 'carol@example.com', display_name: null })).toBe('carol')
    expect(displayName({ email: 'dan@example.com', display_name: '  ' })).toBe('dan')
  })
})

describe('memberName', () => {
  it('returns You for the current user', () => {
    expect(memberName(ada, 'u1')).toBe('You')
  })
  it('returns the German You', async () => {
    await setLanguage('de')
    expect(memberName(ada, 'u1')).toBe('Du')
  })
  it('returns the name for someone else', () => {
    expect(memberName(ada, 'u9')).toBe('Ada')
    expect(memberName(noName, undefined)).toBe('bob')
  })
})

describe('memberNameById', () => {
  const members = [ada, noName]
  it('looks the member up, with You for the current user', () => {
    expect(memberNameById(members, 'u2', 'u1')).toBe('bob')
    expect(memberNameById(members, 'u1', 'u1')).toBe('You')
  })
  it('says You for the current user even without a member entry', () => {
    expect(memberNameById([], 'u1', 'u1')).toBe('You')
  })
  it('returns null for an unknown id or none', () => {
    expect(memberNameById(members, 'zzz', 'u1')).toBeNull()
    expect(memberNameById(members, null, 'u1')).toBeNull()
    expect(memberNameById(undefined, 'u2', 'u1')).toBeNull()
  })
  it('exposes i18n for the singleton', () => {
    expect(i18n).toBeDefined()
  })
})

describe('memberNameById with former members', () => {
  const former = [{ user_id: 'u9', name: 'Zed' }]
  it('names someone who left with a former member suffix', () => {
    expect(memberNameById([ada], 'u9', 'u1', former)).toBe('Zed (former member)')
  })
  it('prefers the current member entry, and stays null without a former entry', () => {
    expect(memberNameById([ada], 'u1', 'u2', [{ user_id: 'u1', name: 'Old' }])).toBe('Ada')
    expect(memberNameById([ada], 'u8', 'u1', former)).toBeNull()
  })
  it('uses the German suffix', async () => {
    await setLanguage('de')
    expect(memberNameById([], 'u9', 'u1', former)).toBe('Zed (ehemaliges Mitglied)')
  })
})
