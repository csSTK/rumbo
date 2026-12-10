import { queryOptions } from "@tanstack/react-query";
import { apiFetch } from "../../../shared/api/apiFetch";
import { i18n } from "../../../shared/i18n";

export type Role = "owner" | "editor" | "viewer";

export interface Member {
  user_id: string;
  email: string;
  display_name: string;
  role: Role;
}

export const ROLES: Role[] = ["owner", "editor", "viewer"];

/** Locale-aware role names: enumerable getters over the members catalog. */
export const ROLE_LABEL = {} as Record<Role, string>;
for (const role of ROLES) {
  Object.defineProperty(ROLE_LABEL, role, { enumerable: true, get: () => i18n.t(`members:role.${role}`) });
}

/** Role as a mid-sentence word ("invited you as editor"); German keeps its noun capital. */
export const roleInSentence = (role: Role): string => i18n.t(`members:roleLower.${role}`);

export function membersQuery(tripId: string) {
  return queryOptions({
    queryKey: ["trips", tripId, "members"],
    queryFn: () => apiFetch<Member[]>(`/trips/${tripId}/members`),
  });
}

/** A pending invite as the owner sees it. No user fields: the server does not say whether the
 * address has an account. */
export interface TripInvite {
  id: string;
  email: string;
  role: Role;
  status: "pending" | "accepted" | "declined" | "revoked";
  created_at: string;
}

/** A pending invite as the invitee sees it. */
export interface Invitation {
  id: string;
  trip_id: string;
  trip_title: string;
  role: Role;
  invited_by_name: string | null;
  created_at: string;
}

export function inviteMember(
  tripId: string,
  email: string,
  role: Role,
): Promise<TripInvite> {
  return apiFetch<TripInvite>(`/trips/${tripId}/members`, {
    method: "POST",
    body: JSON.stringify({ email, role }),
  });
}

export function tripInvitesQuery(tripId: string) {
  return queryOptions({
    queryKey: ["trips", tripId, "invites"],
    queryFn: () => apiFetch<TripInvite[]>(`/trips/${tripId}/invites`),
  });
}

export function revokeInvite(tripId: string, inviteId: string): Promise<void> {
  return apiFetch<void>(`/trips/${tripId}/invites/${inviteId}`, {
    method: "DELETE",
  });
}

export const invitationsQuery = queryOptions({
  queryKey: ["invitations"],
  queryFn: () => apiFetch<Invitation[]>("/invites"),
});

export function acceptInvitation(inviteId: string): Promise<unknown> {
  return apiFetch<unknown>(`/invites/${inviteId}/accept`, { method: "POST" });
}

export function declineInvitation(inviteId: string): Promise<void> {
  return apiFetch<void>(`/invites/${inviteId}/decline`, { method: "POST" });
}

export function changeRole(
  tripId: string,
  userId: string,
  role: Role,
): Promise<Member> {
  return apiFetch<Member>(`/trips/${tripId}/members/${userId}`, {
    method: "PATCH",
    body: JSON.stringify({ role }),
  });
}

/** Owner removing a member, or a member leaving (userId = own id). */
export function removeMember(tripId: string, userId: string): Promise<void> {
  return apiFetch<void>(`/trips/${tripId}/members/${userId}`, {
    method: "DELETE",
  });
}

/** My own membership: role plus the per-trip 'Count in Where I've been' switch. */
export interface MyMembership {
  role: Role;
  count_in_visited: boolean;
}

export const myMembershipKey = (tripId: string) => ["trips", tripId, "members", "me"] as const;

export function myMembershipQuery(tripId: string) {
  return queryOptions({
    queryKey: myMembershipKey(tripId),
    queryFn: () => apiFetch<MyMembership>(`/trips/${tripId}/members/me`),
  });
}

export function setCountInVisited(tripId: string, countInVisited: boolean): Promise<MyMembership> {
  return apiFetch<MyMembership>(`/trips/${tripId}/members/me`, {
    method: "PATCH",
    body: JSON.stringify({ count_in_visited: countInVisited }),
  });
}
