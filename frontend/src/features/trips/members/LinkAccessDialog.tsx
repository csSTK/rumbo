import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { anyErrorText } from "../../../shared/api/errorText";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { useDialogFocus } from "../../../shared/ui/useDialogFocus";
import "../create-trip-sheet.css";
import { InviteLinkSheet } from "./InviteLinkSheet";
import {
  inviteLinksQuery,
  revokeInviteLink,
  ROLE_LABEL,
  rotateInviteLink,
  type InviteLink,
  type InviteLinkCreated,
  type LinkRole,
} from "./api";
import "./members.css";

const RANK: Record<string, number> = { viewer: 1, editor: 2, owner: 3 };

/** A link is live while it is not expired and has uses left (the list already leaves out revoked ones). */
export function isLiveLink(link: InviteLink, now = Date.now()): boolean {
  return new Date(link.expires_at).getTime() > now && link.use_count < link.max_uses;
}

/** Live links that would let the person (back) in: any link for a removal, a higher role for a demotion. */
export function linksThatLetIn(links: InviteLink[] | undefined, newRole?: string): InviteLink[] {
  return (links ?? []).filter((l) => isLiveLink(l) && (newRole === undefined || RANK[l.role]! > (RANK[newRole] ?? 0)));
}

interface Props {
  tripId: string;
  title: string;
  /** The usual question, shown above the link warning. */
  message: string;
  confirmLabel: string;
  /** Which of the trip's live links matter for this action. */
  newRole?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * Confirm dialog of removing or demoting a member that names the active invite links which would let
 * the person back in, with Revoke link and New link (rotate) per link. The decision that a removed
 * member may rejoin through a valid link stays; this only makes it visible and easy to stop.
 */
export function LinkAccessDialog({ tripId, title, message, confirmLabel, newRole, onConfirm, onCancel }: Props) {
  const { t } = useTranslation("members");
  const client = useQueryClient();
  const online = useOnlineStatus();
  const links = useQuery({ ...inviteLinksQuery(tripId), enabled: online });
  // Links just replaced here: the new link goes to the owner to share, not to the removed person.
  const [replaced, setReplaced] = useState<string[]>([]);
  const [created, setCreated] = useState<InviteLinkCreated | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef, { onClose: onCancel, initialFocus: cancelRef });

  const refresh = () => client.invalidateQueries({ queryKey: ["trips", tripId, "invite-links"] });
  const revoke = useMutation({
    mutationFn: (linkId: string) => revokeInviteLink(tripId, linkId),
    onSuccess: () => cancelRef.current?.focus(),
    onError: () => cancelRef.current?.focus(),
    onSettled: () => void refresh(),
  });
  const rotate = useMutation({
    mutationFn: (linkId: string) => rotateInviteLink(tripId, linkId),
    gcTime: 0,
    onError: () => cancelRef.current?.focus(),
    onSuccess: (link, oldId) => {
      setReplaced((ids) => [...ids, link.id, oldId]);
      setCreated(link);
      rotate.reset();
      cancelRef.current?.focus();
    },
    onSettled: () => void refresh(),
  });

  const shown = linksThatLetIn(links.data, newRole).filter((l) => !replaced.includes(l.id));
  const busy = !online || revoke.isPending || rotate.isPending;
  const failure = revoke.error ?? rotate.error;

  return createPortal(
    <>
    <div className="sheet-backdrop" onClick={onCancel}>
      <div
        ref={dialogRef}
        className="sheet"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-message"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="confirm-title" className="sheet__title">
          {title}
        </h2>
        <p id="confirm-message" className="sheet__text" aria-live="polite" aria-atomic="true">
          {message}
        </p>
        {shown.length > 0 && (
          <div className="members__linkwarn">
            <p className="sheet__text">{t(newRole === undefined ? "linkAccess.removeText" : "linkAccess.demoteText")}</p>
            <ul className="members__linkwarnlist">
              {shown.map((link) => {
                const role = ROLE_LABEL[link.role as LinkRole];
                return (
                  <li key={link.id} className="members__linkwarnrow">
                    <span className="members__name">{t("inviteLinks.linkFor", { role })}</span>
                    <button
                      type="button"
                      className="members__button"
                      aria-label={t("linkAccess.newLinkLabel", { role })}
                      disabled={busy}
                      onClick={() => rotate.mutate(link.id)}
                    >
                      {t("linkAccess.newLink")}
                    </button>
                    <button
                      type="button"
                      className="members__button members__button--danger"
                      aria-label={t("linkAccess.revokeLabel", { role })}
                      disabled={busy}
                      onClick={() => revoke.mutate(link.id)}
                    >
                      {t("linkAccess.revoke")}
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        {!online ? (
          <p role="status" className="members__hint">
            {t("linkAccess.offline")}
          </p>
        ) : (
          (links.isPending ? (
            <p role="status" className="members__hint">
              {t("linkAccess.checking")}
            </p>
          ) : (
            links.isError && (
              <p role="alert" className="members__notice">
                {t("linkAccess.loadFailed")}
              </p>
            )
          ))
        )}
        {failure && (
          <p role="alert" className="members__notice">
            {anyErrorText(failure)}
          </p>
        )}
        <div className="sheet__actions">
          <button ref={cancelRef} type="button" className="sheet__button sheet__button--quiet" onClick={onCancel}>
            {t("linkAccess.cancel")}
          </button>
          <button
            type="button"
            className="sheet__button sheet__button--danger"
            // A demotion waits until we know whether a live link would let the person back in.
            disabled={newRole !== undefined && online && links.isPending}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
    {created && (
      <InviteLinkSheet tripId={tripId} freeRoles={[]} created={created} onClose={() => {
          setCreated(null);
          cancelRef.current?.focus();
        }}
      />
    )}
    </>,
    document.body,
  );
}
