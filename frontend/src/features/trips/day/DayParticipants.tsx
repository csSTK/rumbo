import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { db } from "../../../shared/offline/db";
import { useLive } from "../../../shared/offline/useLive";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { useAbsences } from "../hooks";
import { writeSetAbsent } from "../local";
import { type Member, membersQuery } from "../members/api";

const membersKey = (tripId: string) => `members:${tripId}`;

export interface Participant {
  userId: string;
  name: string;
  joining: boolean;
}

/**
 * The members of a group trip and whether each joins the day. `null` while unknown and for a
 * single-member trip (there is nobody to coordinate with). Absences come from the local store;
 * the member list from the server (cached for the session).
 */
export function useParticipants(tripId: string, dayId: string): Participant[] | null {
  const online = useOnlineStatus();
  // Offline there is nothing to fetch; a list loaded earlier in the session stays in the cache.
  const fetched = useQuery({ ...membersQuery(tripId), enabled: online }).data;
  // Keep the last known list on the device so the row also shows after an offline start.
  useEffect(() => {
    if (fetched) void db.setMeta(membersKey(tripId), fetched);
  }, [fetched, tripId]);
  const stored = useLive(() => db.getMeta<Member[]>(membersKey(tripId)), [tripId]);
  const members = fetched ?? stored;
  const absences = useAbsences(tripId);
  if (!members || members.length < 2 || !absences) return null;
  const absent = new Set(absences.filter((a) => a.day_id === dayId).map((a) => a.user_id));
  return members.map((m) => ({ userId: m.user_id, name: m.display_name || m.email, joining: !absent.has(m.user_id) }));
}

interface Props {
  tripId: string;
  dayId: string;
  role: "owner" | "editor" | "viewer";
}

/** Who joins this day: tap a member to toggle (owners and editors; viewers only read). Hidden for one member. */
export function DayParticipants({ tripId, dayId, role }: Props) {
  const { t } = useTranslation("day");
  const participants = useParticipants(tripId, dayId);
  if (!participants) return null;
  const canEdit = role !== "viewer";

  return (
    <div className="participants" role="group" aria-label={t("participants.title")}>
      <p className="participants__title" aria-hidden="true">
        {t("participants.title")}
      </p>
      <ul className="participants__list">
        {participants.map((p) => {
          const avatar = (
            <span className="participants__avatar" aria-hidden="true">
              {Array.from(p.name)[0]?.toUpperCase()}
            </span>
          );
          return (
            <li
              key={p.userId}
              className="participants__item"
              data-joining={p.joining ? "" : undefined}
              aria-label={canEdit ? undefined : t(p.joining ? "participants.joining" : "participants.notJoining", { name: p.name })}
            >
              {canEdit ? (
                <button
                  type="button"
                  className="participants__chip"
                  aria-pressed={p.joining}
                  aria-label={p.name}
                  onClick={() => void writeSetAbsent(db, dayId, p.userId, p.joining)}
                >
                  {avatar}
                  <span className="participants__name">{p.name}</span>
                </button>
              ) : (
                <span className="participants__chip">
                  {avatar}
                  <span className="participants__name">{p.name}</span>
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
