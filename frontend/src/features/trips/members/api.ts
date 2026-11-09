import { queryOptions } from "@tanstack/react-query";
import { apiFetch } from "../../../shared/api/apiFetch";

export type Role = "owner" | "editor" | "viewer";

export interface Member {
  user_id: string;
  email: string;
  display_name: string;
  role: Role;
}

export const ROLES: Role[] = ["owner", "editor", "viewer"];

export const ROLE_LABEL: Record<Role, string> = {
  owner: "Owner",
  editor: "Editor",
  viewer: "Viewer",
};

export function membersQuery(tripId: string) {
  return queryOptions({
    queryKey: ["trips", tripId, "members"],
    queryFn: () => apiFetch<Member[]>(`/trips/${tripId}/members`),
  });
}

export function inviteMember(
  tripId: string,
  email: string,
  role: Role,
): Promise<Member> {
  return apiFetch<Member>(`/trips/${tripId}/members`, {
    method: "POST",
    body: JSON.stringify({ email, role }),
  });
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
