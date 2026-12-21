import { useTranslation } from "react-i18next";
import { db } from "../../../shared/offline/db";
import type { DayAbsence } from "../local";
import { useAbsences } from "../hooks";
import { writeSetAbsent } from "../local";
import type { Member } from "../members/api";
import { displayName, memberName } from "../members/memberName";
import { useMeId, useStoredMembers, useStoreMembers } from "../members/storedMembers";

export interface Participant {
  userId: string;
  /** 'You' for the current user. */
  name: string;
  /** Letter for the avatar: from the real name, not 'You'. */
  initial: string;
  joining: boolean;
}

/**
 * The members of a group trip and whether each joins the day. `null` while unknown and for a
 * single-member trip (there is nobody to coordinate with). Absences come from the local store;
 * the member list from the server (cached for the session).
 */
export function useParticipants(tripId: string, dayId: string): Participant[] | null {
  // Also stored when the trip loads (TripShell); this keeps the list fresh where no shell is mounted.
  const fetched = useStoreMembers(tripId);
  const stored = useStoredMembers(tripId);
  const members = fetched ?? stored;
  const absences = useAbsences(tripId);
  const meId = useMeId();
  if (!members || members.length < 2 || !absences) return null;
  return participantsOf(members, absences, dayId, meId);
}

/** Every member with whether they join the day (absences of other days ignored); the one rule behind the day view and the budget headcount. */
export function participantsOf(members: Member[], absences: DayAbsence[], dayId: string, meId: string | undefined): Participant[] {
  const absent = new Set(absences.filter((a) => a.day_id === dayId).map((a) => a.user_id));
  return members.map((m) => ({ userId: m.user_id, name: memberName(m, meId), initial: displayName(m), joining: !absent.has(m.user_id) }));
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
              {Array.from(p.initial)[0]?.toUpperCase()}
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
