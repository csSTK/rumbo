import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Trans, useTranslation } from "react-i18next";
import { meQuery } from "../../auth/api";
import { displayName, memberName } from "./memberName";
import { ApiError } from "../../../shared/api/apiFetch";
import { anyErrorText } from "../../../shared/api/errorText";
import { syncEngine } from "../../../shared/offline/instance";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { useTrip } from "../hooks";
import { ConfirmDialog } from "../ConfirmDialog";
import { InviteLinksSection } from "./InviteLinksSection";
import { LinkAccessDialog, linksThatLetIn } from "./LinkAccessDialog";
import {
  changeRole,
  inviteMember,
  membersQuery,
  myMembershipKey,
  myMembershipQuery,
  setCountInVisited,
  tripInvitesQuery,
  inviteLinksQuery,
  removeMember,
  revokeInvite,
  ROLE_LABEL,
  ROLES,
  type Member,
  type Role,
  type TripInvite,
} from "./api";
import { visitedQueryKey } from "../../visited/useVisited";
import { useDesktopLayout } from "../../../shared/styles/layout";
import "./members.css";
import "../../../shared/ui/switch.css";
import { TripBackBar } from "../TripBackBar";

function errorText(error: unknown): string {
  return anyErrorText(error);
}

/** "Count in Where I've been": my own per-trip switch, for every role. Online only. */
function VisitedSwitch({ tripId }: { tripId: string }) {
  const { t } = useTranslation("members");
  const online = useOnlineStatus();
  const queryClient = useQueryClient();
  const mine = useQuery(myMembershipQuery(tripId));
  const switchRef = useRef<HTMLInputElement>(null);
  const retried = useRef(false);
  // A retry resets the query to pending, so the block stays up while it runs.
  const [retrying, setRetrying] = useState(false);
  const loadFailed = !mine.data && (mine.isError || retrying);
  // The retry button unmounts on success; hand its focus to the switch.
  // Only when focus was on the button or lost to the page: never away from something else.
  useEffect(() => {
    if (mine.isFetching) return;
    setRetrying(false);
    if (!retried.current) return;
    retried.current = false;
    const active = document.activeElement;
    if (mine.data && (!active || active === document.body)) switchRef.current?.focus();
  }, [mine.data, mine.isFetching]);
  useEffect(() => {
    if (!online) retried.current = false;
  }, [online]);
  const save = useMutation({
    mutationFn: (value: boolean) => setCountInVisited(tripId, value),
    onSuccess: (data) => {
      queryClient.setQueryData(myMembershipKey(tripId), data);
      void queryClient.invalidateQueries({ queryKey: visitedQueryKey });
    },
  });
  // Shown optimistically while saving; a failure falls back to the stored value.
  const checked = save.isPending ? save.variables : (mine.data?.count_in_visited ?? true);
  return (
    <section className="members__mine" aria-labelledby="members-mine-title">
      <h2 id="members-mine-title" className="members__subtitle">
        {t("mineTitle")}
      </h2>
      <label className="members__switch-row">
        <span className="members__switch-text">
          <span id="members-visited-label" className="members__name">
            {t("visitedLabel")}
          </span>
          <span id="members-visited-hint" className="members__email">
            {t("visitedHint")}
          </span>
        </span>
        <input
          ref={switchRef}
          type="checkbox"
          role="switch"
          className="switch"
          aria-labelledby="members-visited-label"
          aria-describedby="members-visited-hint"
          checked={checked}
          disabled={!online || !mine.data || save.isPending}
          onChange={(e) => {
            save.reset();
            save.mutate(e.target.checked);
          }}
        />
      </label>
      {!online && <p className="members__hint">{t("visitedOffline")}</p>}
      {online && loadFailed && (
        <div className="members__loaderror">
          {retrying ? (
            <p aria-hidden="true" className="members__notice members__notice--pending">
              {t("visitedLoadFailed")}
            </p>
          ) : (
            <p key={mine.errorUpdatedAt} role="alert" className="members__notice">
              {t("visitedLoadFailed")}
            </p>
          )}
          <button
            type="button"
            className="members__button"
            aria-busy={mine.isFetching}
            onClick={() => {
              if (mine.isFetching) return;
              retried.current = true;
              setRetrying(true);
              void mine.refetch();
            }}
          >
            {t("visitedRetry")}
          </button>
        </div>
      )}
      {save.isError && (
        <p role="alert" className="members__notice">
          {t("visitedFailed")}
        </p>
      )}
    </section>
  );
}

const ROLE_RANK: Record<Role, number> = { viewer: 1, editor: 2, owner: 3 };

function RoleOptions() {
  useTranslation("members");
  return ROLES.map((r) => (
    <option key={r} value={r}>
      {ROLE_LABEL[r]}
    </option>
  ));
}

/** Members of a trip: owners manage them, everyone else sees a read-only list and can leave. */
export function MembersPage({ tripId }: { tripId: string }) {
  const { t } = useTranslation("members");
  const desktop = useDesktopLayout();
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
  const [confirming, setConfirming] = useState<Member | null>(null);
  /** A role change that waits for confirmation; the select keeps showing the saved role meanwhile. */
  const [confirmingRole, setConfirmingRole] = useState<{ member: Member; role: Role } | null>(
    null,
  );
  const [demoting, setDemoting] = useState<{ member: Member; role: Role } | null>(null);
  const linkList = useQuery({ ...inviteLinksQuery(tripId), enabled: isOwner && online });
  const ownerCount = (members.data ?? []).filter(
    (m) => m.role === "owner",
  ).length;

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
    onSettled: async (_data, _error, v) => {
      // The page reads my role from the local store, so my own change needs a pull.
      if (v.userId === me.data?.id)
        await syncEngine.syncNow().catch(() => undefined);
      void refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (userId: string) => removeMember(tripId, userId),
    onSuccess: async (_data, userId) => {
      if (userId === me.data?.id) {
        // Drop the trip from the local store before Home reads it.
        await syncEngine.syncNow().catch(() => undefined);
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
        aria-label={t("invitationFor", { email: item.email })}
      >
        <div className="members__who">
          <span className="members__name">{item.email}</span>
          <span className="members__email">{t("pending")}</span>
        </div>
        <span className="members__role">{ROLE_LABEL[item.role]}</span>
        <button
          type="button"
          className="members__button members__button--danger"
          aria-label={t("revokeLabel", { email: item.email })}
          disabled={!online || revoke.isPending}
          onClick={() => {
            startAction();
            revoke.mutate(item.id);
          }}
        >
          {t("revoke")}
        </button>
      </li>
    );
  }

  function row(member: Member) {
    const name = displayName(member);
    const self = member.user_id === me.data?.id;
    return (
      <li key={member.user_id} className="members__row" aria-label={name}>
        <div className="members__who">
          <span className="members__name">
            {name}
            {self && <span className="members__you">{memberName(member, me.data?.id)}</span>}
          </span>
          <span className="members__email">{member.email}</span>
        </div>
        {isOwner ? (
          <select
            className="members__select"
            aria-label={t("roleFor", { name })}
            value={member.role}
            disabled={!online || setRole.isPending}
            onChange={(e) => {
              const role = e.target.value as Role;
              if (role === member.role) return;
              // Making someone an owner, or lowering my own role, is hard to take back.
              const lowersSelf = self && ROLES.indexOf(role) > ROLES.indexOf(member.role);
              if (role === "owner" || lowersSelf) {
                setConfirmingRole({ member, role });
                return;
              }
              startAction();
              // A live invite link granting more than the new role lets them back in: ask first.
              if (
                ROLE_RANK[role] < ROLE_RANK[member.role] &&
                // While the list is still loading we cannot know: the dialog waits for it.
                (linkList.isPending || linksThatLetIn(linkList.data, role).length > 0)
              ) {
                setDemoting({ member, role });
                return;
              }
              setRole.mutate({ userId: member.user_id, role });
            }}
          >
            <RoleOptions />
          </select>
        ) : (
          <span className="members__role">{ROLE_LABEL[member.role]}</span>
        )}
        {self ? (
          member.role === "owner" && ownerCount <= 1 ? (
            <span className="members__hint">{t("leaveNeedsOwner")}</span>
          ) : (
            <button
              type="button"
              className="members__button members__button--danger"
              disabled={!online || remove.isPending}
              onClick={() => setConfirming(member)}
            >
              {t("leave")}
            </button>
          )
        ) : (
          isOwner && (
            <button
              type="button"
              className="members__button members__button--danger"
              aria-label={t("removeLabel", { name })}
              disabled={!online || remove.isPending}
              onClick={() => setConfirming(member)}
            >
              {t("remove")}
            </button>
          )
        )}
      </li>
    );
  }

  return (
    <section className="members" data-layout={desktop ? "desktop" : "phone"}>
      {!desktop && (
        <TripBackBar>
          <Link to="/trips/$tripId" params={{ tripId }} search={{ overview: true }} className="members__back">
            {t("back")}
          </Link>
        </TripBackBar>
      )}
      <h1 className="members__title">{t("title")}</h1>
      {!online && (
        <p role="status" className="members__notice">
          {t("onlineOnly")}
        </p>
      )}
      {online && (trip.missing || members.isError) && (
        <p role="alert" className="members__notice">
          {t("loadFailed")}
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
              <h2 className="members__subtitle">{t("pendingTitle")}</h2>
              <ul className="members__list">
                {invites.data.map(pendingRow)}
              </ul>
            </>
          )}
          {isOwner && (
            <form className="members__invite" onSubmit={submit}>
              <h2 className="members__subtitle">{t("inviteTitle")}</h2>
              <label className="members__label" htmlFor="invite-email">
                {t("email")}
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
                {t("inviteRole")}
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
                {t("invite")}
              </button>
            </form>
          )}
          {isOwner && <InviteLinksSection tripId={tripId} />}
          {invited && (
            <p role="status" className="members__success">
              {t("invited", { email: invited })}
            </p>
          )}
        </>
      )}
      {trip.data && <VisitedSwitch tripId={tripId} />}
      {confirming && confirming.user_id === me.data?.id && (
        <ConfirmDialog
          title={t("confirmLeaveTitle")}
          message={t("confirmLeaveText")}
          confirmLabel={t("leave")}
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            const userId = confirming.user_id;
            setConfirming(null);
            startAction();
            remove.mutate(userId);
          }}
        />
      )}
      {confirmingRole && (
        <ConfirmDialog
          title={
            confirmingRole.role === "owner"
              ? t("confirmOwnerTitle", { name: displayName(confirmingRole.member) })
              : t("confirmDemoteTitle", { role: ROLE_LABEL[confirmingRole.role] })
          }
          message={
            confirmingRole.role === "owner" ? t("confirmOwnerText") : t("confirmDemoteText")
          }
          confirmLabel={
            confirmingRole.role === "owner" ? t("confirmOwnerAction") : t("confirmDemoteAction")
          }
          onCancel={() => setConfirmingRole(null)}
          onConfirm={() => {
            const { member, role } = confirmingRole;
            setConfirmingRole(null);
            startAction();
            setRole.mutate({ userId: member.user_id, role });
          }}
        />
      )}
      {confirming && confirming.user_id !== me.data?.id && (
        <LinkAccessDialog
          tripId={tripId}
          title={t("confirmRemoveTitle", { name: displayName(confirming) })}
          message={t("confirmRemoveText")}
          confirmLabel={t("remove")}
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            const userId = confirming.user_id;
            setConfirming(null);
            startAction();
            remove.mutate(userId);
          }}
        />
      )}
      {demoting && (
        <LinkAccessDialog
          tripId={tripId}
          newRole={demoting.role}
          title={t("confirmLowerRoleTitle", { name: displayName(demoting.member), role: ROLE_LABEL[demoting.role] })}
          message={t("confirmLowerRoleText")}
          confirmLabel={t("confirmLowerRole")}
          onCancel={() => setDemoting(null)}
          onConfirm={() => {
            const { member, role } = demoting;
            setDemoting(null);
            startAction();
            setRole.mutate({ userId: member.user_id, role });
          }}
        />
      )}
      {failure && (
        <p role="alert" className="members__notice">
          {failure instanceof ApiError &&
          failure.code === "member_has_budget_entries" ? (
            <>
              {failure === remove.error && remove.variables === me.data?.id
                ? t("budgetEntriesSelf")
                : t("budgetEntriesOther")}{" "}
              <Trans
                i18nKey="budgetEntriesHint"
                ns="members"
                components={{
                  budgetLink: (
                    <Link
                      to="/trips/$tripId/budget"
                      params={{ tripId }}
                      className="members__link"
                    />
                  ),
                }}
              />
            </>
          ) : (
            errorText(failure)
          )}
        </p>
      )}
    </section>
  );
}
