import { i18n } from '../../../shared/i18n'

export interface Nameable {
  email: string
  display_name?: string | null
}

/** A person's name for display: the display name, else the part of the email before the @. */
export function displayName(person: Nameable): string {
  const name = person.display_name?.trim()
  return name || person.email.split('@')[0] || person.email
}

/** Like `displayName`, but 'You' (en) / 'Du' (de) for the current user. Works from the stored member list. */
export function memberName(person: Nameable & { user_id: string }, meId: string | null | undefined): string {
  return meId && person.user_id === meId ? i18n.t('members:you') : displayName(person)
}

/** The name for a user id in a member list; null when the id is unknown or empty (the current user is always known). */
export function memberNameById(
  members: (Nameable & { user_id: string })[] | undefined,
  id: string | null | undefined,
  meId: string | null | undefined,
  former?: { user_id: string; name: string }[],
): string | null {
  if (!id) return null
  if (meId && id === meId) return i18n.t('members:you')
  const member = members?.find((m) => m.user_id === id)
  if (member) return displayName(member)
  return formerMemberName(former, id)
}

/** "Name (former member)" for someone who left but is still named in the budget; null when unknown. */
export function formerMemberName(former: { user_id: string; name: string }[] | undefined, id: string): string | null {
  const found = former?.find((m) => m.user_id === id)
  return found ? i18n.t('members:former', { name: found.name }) : null
}
