import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { syncEngine } from "../../../shared/offline/instance";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import {
  acceptInvitation,
  declineInvitation,
  invitationsQuery,
  ROLE_LABEL,
  type Invitation,
} from "./api";
import "./invitations.css";

/** Trip invitations addressed to the signed-in user, with accept and decline. Online only; it
 * renders nothing when there are none or they cannot be loaded. */
export function InvitationsSection() {
  const queryClient = useQueryClient();
  const online = useOnlineStatus();
  const invitations = useQuery({ ...invitationsQuery, enabled: online });

  const answer = useMutation({
    mutationFn: (v: { id: string; accept: boolean }) =>
      v.accept ? acceptInvitation(v.id) : declineInvitation(v.id),
    onSuccess: async (_data, v) => {
      await queryClient.invalidateQueries({ queryKey: invitationsQuery.queryKey });
      // The trip joins the local store through the next pull.
      if (v.accept) await syncEngine.syncNow().catch(() => undefined);
    },
    // An invite that was revoked in the meantime disappears from the list.
    onError: () =>
      void queryClient.invalidateQueries({ queryKey: invitationsQuery.queryKey }),
  });

  // Stays visible after a failed answer, so the reason is not lost when the list refreshes.
  if (!online || !invitations.data) return null;
  if (invitations.data.length === 0 && !answer.isError) return null;

  function card(item: Invitation) {
    const from = item.invited_by_name ? `${item.invited_by_name} invited you as` : "Invited as";
    return (
      <li
        key={item.id}
        className="invitations__card"
        aria-label={`Invitation to ${item.trip_title}`}
      >
        <div className="invitations__who">
          <span className="invitations__trip">{item.trip_title}</span>
          <span className="invitations__meta">
            {from} {ROLE_LABEL[item.role].toLowerCase()}
          </span>
        </div>
        <div className="invitations__actions">
          <button
            type="button"
            className="invitations__button invitations__button--quiet"
            aria-label={`Decline invitation to ${item.trip_title}`}
            disabled={answer.isPending}
            onClick={() => answer.mutate({ id: item.id, accept: false })}
          >
            Decline
          </button>
          <button
            type="button"
            className="invitations__button"
            aria-label={`Accept invitation to ${item.trip_title}`}
            disabled={answer.isPending}
            onClick={() => answer.mutate({ id: item.id, accept: true })}
          >
            Accept
          </button>
        </div>
      </li>
    );
  }

  return (
    <section className="invitations" aria-labelledby="invitations-title">
      <h2 id="invitations-title" className="invitations__title">
        Invitations
      </h2>
      <ul className="invitations__list">{invitations.data.map(card)}</ul>
      {answer.isError && (
        <p role="alert" className="invitations__notice">
          {answer.error instanceof Error
            ? answer.error.message
            : "Something went wrong."}
        </p>
      )}
    </section>
  );
}
