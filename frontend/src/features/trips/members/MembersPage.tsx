import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useState, type FormEvent } from "react";
import { meQuery } from "../../auth/api";
import { ApiError } from "../../../shared/api/apiFetch";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { useTrip } from "../hooks";
import {
  changeRole,
  inviteMember,
  membersQuery,
  tripInvitesQuery,
  removeMember,
  revokeInvite,
  ROLE_LABEL,
  ROLES,
  type Member,
  type Role,
  type TripInvite,
} from "./api";
import "./members.css";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong.";
}

function RoleOptions() {
  return ROLES.map((r) => (
    <option key={r} value={r}>
      {ROLE_LABEL[r]}
    </option>
  ));
}

/** Members of a trip: owners manage them, everyone else sees a read-only list and can leave. */
export function MembersPage({ tripId }: { tripId: string }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const trip = useTrip(tripId);
  const online = useOnlineStatus();
  const me = useQuery(meQuery);
  const members = useQuery(membersQuery(tripId));
  const isOwner = trip.data?.role === "owner";
  const invites = useQuery({ ...tripInvitesQuery(tripId), enabled: isOwner });
  const [email, setEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<Role>("editor");
  const [invited, setInvited] = useState<string | null>(null);

  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ["trips", tripId] });

  const invite = useMutation({
    mutationFn: () => inviteMember(tripId, email.trim(), inviteRole),
    onSuccess: (member) => {
      setInvited(member.email);
      setEmail("");
      void refresh();
    },
  });
  const revoke = useMutation({
    mutationFn: (inviteId: string) => revokeInvite(tripId, inviteId),
    onSettled: () => void refresh(),
  });
  const setRole = useMutation({
    mutationFn: (v: { userId: string; role: Role }) =>
      changeRole(tripId, v.userId, v.role),
    onSettled: () => void refresh(),
  });
  const remove = useMutation({
    mutationFn: (userId: string) => removeMember(tripId, userId),
    onSuccess: (_data, userId) => {
      if (userId === me.data?.id) {
        void queryClient.invalidateQueries({ queryKey: ["trips"] });
        void navigate({ to: "/" });
      } else {
        void refresh();
      }
    },
  });

  const failure =
    invite.error ?? setRole.error ?? remove.error ?? revoke.error;

  /** Each new action starts from a clean slate: an earlier failure must not outlive it. */
  function startAction() {
    invite.reset();
    revoke.reset();
    setRole.reset();
    remove.reset();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    startAction();
    setInvited(null);
    if (email.trim()) invite.mutate();
  }

  function pendingRow(item: TripInvite) {
    return (
      <li
        key={item.id}
        className="members__row"
        aria-label={`Invitation for ${item.email}`}
      >
        <div className="members__who">
          <span className="members__name">{item.email}</span>
          <span className="members__email">Invitation pending</span>
        </div>
        <span className="members__role">{ROLE_LABEL[item.role]}</span>
        <button
          type="button"
          className="members__button members__button--danger"
          aria-label={`Revoke invitation for ${item.email}`}
          disabled={!online || revoke.isPending}
          onClick={() => {
            startAction();
            revoke.mutate(item.id);
          }}
        >
          Revoke
        </button>
      </li>
    );
  }

  function row(member: Member) {
    const name = member.display_name || member.email;
    const self = member.user_id === me.data?.id;
    return (
      <li key={member.user_id} className="members__row" aria-label={name}>
        <div className="members__who">
          <span className="members__name">{name}</span>
          <span className="members__email">{member.email}</span>
        </div>
        {isOwner ? (
          <select
            className="members__select"
            aria-label={`Role for ${name}`}
            value={member.role}
            disabled={!online || setRole.isPending}
            onChange={(e) => {
              startAction();
              setRole.mutate({
                userId: member.user_id,
                role: e.target.value as Role,
              });
            }}
          >
            <RoleOptions />
          </select>
        ) : (
          <span className="members__role">{ROLE_LABEL[member.role]}</span>
        )}
        {self ? (
          <button
            type="button"
            className="members__button members__button--danger"
            disabled={!online || remove.isPending}
            onClick={() => {
              startAction();
              remove.mutate(member.user_id);
            }}
          >
            Leave trip
          </button>
        ) : (
          isOwner && (
            <button
              type="button"
              className="members__button members__button--danger"
              aria-label={`Remove ${name}`}
              disabled={!online || remove.isPending}
              onClick={() => {
                startAction();
                remove.mutate(member.user_id);
              }}
            >
              Remove
            </button>
          )
        )}
      </li>
    );
  }

  return (
    <section className="members">
      <Link to="/trips/$tripId" params={{ tripId }} search={{ overview: true }} className="members__back">
        Back to trip
      </Link>
      <h1 className="members__title">Members</h1>
      {!online && (
        <p role="status" className="members__notice">
          Members can only be managed online.
        </p>
      )}
      {online && (trip.missing || members.isError) && (
        <p role="alert" className="members__notice">
          Could not load the members of this trip.
        </p>
      )}
      {(trip.isPending || members.isPending) &&
        online &&
        !trip.missing &&
        !members.isError && <div aria-busy="true" />}
      {trip.data && members.data && (
        <>
          <ul className="members__list">{members.data.map(row)}</ul>
          {isOwner && invites.data && invites.data.length > 0 && (
            <>
              <h2 className="members__subtitle">Pending invitations</h2>
              <ul className="members__list">
                {invites.data.map(pendingRow)}
              </ul>
            </>
          )}
          {isOwner && (
            <form className="members__invite" onSubmit={submit}>
              <h2 className="members__subtitle">Invite someone</h2>
              <label className="members__label" htmlFor="invite-email">
                Email
              </label>
              <input
                id="invite-email"
                type="email"
                required
                autoComplete="off"
                className="members__input"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <label className="members__label" htmlFor="invite-role">
                Invite role
              </label>
              <select
                id="invite-role"
                className="members__select"
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as Role)}
              >
                <RoleOptions />
              </select>
              <button
                type="submit"
                className="members__button"
                disabled={!online || invite.isPending}
              >
                Invite
              </button>
            </form>
          )}
          {invited && (
            <p role="status" className="members__success">
              Invited {invited}. They can accept it from their trip list.
            </p>
          )}
        </>
      )}
      {failure && (
        <p role="alert" className="members__notice">
          {failure instanceof ApiError &&
          failure.code === "member_has_budget_entries" ? (
            <>
              {failure === remove.error && remove.variables === me.data?.id
                ? "You still have expenses, shares or settlements in this trip."
                : "This person still has expenses, shares or settlements in this trip."}{" "}
              Settle or reassign them first on the{" "}
              <Link
                to="/trips/$tripId/budget"
                params={{ tripId }}
                className="members__link"
              >
                budget screen
              </Link>
              .
            </>
          ) : (
            errorText(failure)
          )}
        </p>
      )}
    </section>
  );
}
