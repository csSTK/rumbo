import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { anyErrorText } from "../../../shared/api/errorText";
import { useFormatters } from "../../../shared/i18n";
import { db } from "../../../shared/offline/db";
import { useLive } from "../../../shared/offline/useLive";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { ConfirmDialog } from "../ConfirmDialog";
import { InviteLinkSheet } from "./InviteLinkSheet";
import {
  inviteLinksKey,
  inviteLinksQuery,
  revokeInviteLink,
  rotateInviteLink,
  ROLE_LABEL,
  type InviteLink,
  type InviteLinkCreated,
  type LinkRole,
} from "./api";
import { displayName } from "./memberName";

const LINK_ROLES: LinkRole[] = ["editor", "viewer"];
const DAY_MS = 86_400_000;

/** Only these fields reach the device; anything else a response carries (a token, a hash) is dropped. */
function pickLink(l: InviteLink): InviteLink {
  return {
    id: l.id,
    role: l.role,
    expires_at: l.expires_at,
    max_uses: l.max_uses,
    use_count: l.use_count,
    created_at: l.created_at,
    members: (l.members ?? []).map((m) => ({ user_id: m.user_id, email: m.email, display_name: m.display_name })),
  };
}

type Sheet = { kind: "create" } | { kind: "result"; link: InviteLinkCreated } | null;
type Confirm = { kind: "rotate" | "revoke"; link: InviteLink } | null;

/**
 * Owner-only 'Invite link' section of the Members page: one row per active link with its joined
 * members, Rotate and Revoke (both confirmed) and the create sheet. Writes need a connection; the
 * list is kept in Dexie meta (never a token) so it reads offline.
 */
export function InviteLinksSection({ tripId }: { tripId: string }) {
  const { t } = useTranslation("members");
  const { formatDate } = useFormatters();
  const client = useQueryClient();
  const online = useOnlineStatus();
  const fetched = useQuery({ ...inviteLinksQuery(tripId), enabled: online });
  const stored = useLive(() => db.getMeta<InviteLink[]>(inviteLinksKey(tripId)), [tripId]);
  const links = fetched.data ?? stored;
  const [sheet, setSheet] = useState<Sheet>(null);
  const [confirming, setConfirming] = useState<Confirm>(null);

  // Keep the last list on the device while the trip is there (a response landing after sync dropped the trip or a wipe is ignored).
  const data = fetched.data;
  useEffect(() => {
    if (!data) return;
    db.transaction("rw", db.memberships, db.meta, async () => {
      if (await db.memberships.get(tripId)) await db.setMeta(inviteLinksKey(tripId), data.map(pickLink));
    }).catch((error: unknown) => {
      if (!(error instanceof Error && error.name === "DatabaseClosedError")) throw error;
    });
  }, [data, tripId]);

  const refresh = () => client.invalidateQueries({ queryKey: ["trips", tripId, "invite-links"] });
  // gcTime 0 and reset(): the token of a rotate is handed to the sheet state and not kept in the mutation cache.
  const rotate = useMutation({
    mutationFn: (linkId: string) => rotateInviteLink(tripId, linkId),
    gcTime: 0,
    onSuccess: (link) => {
      setSheet({ kind: "result", link });
      rotate.reset();
    },
    onSettled: () => void refresh(),
  });
  const revoke = useMutation({
    mutationFn: (linkId: string) => revokeInviteLink(tripId, linkId),
    onSettled: () => void refresh(),
  });

  const freeRoles = LINK_ROLES.filter((r) => !(links ?? []).some((l) => l.role === r));
  const failure = rotate.error ?? revoke.error;
  const busy = !online || rotate.isPending || revoke.isPending;

  function expiry(link: InviteLink): string {
    const left = new Date(link.expires_at).getTime() - Date.now();
    if (left <= 0) return t("inviteLinks.expired");
    const days = Math.ceil(left / DAY_MS);
    return t("inviteLinks.expiresIn", { count: days });
  }

  function row(link: InviteLink) {
    const role = ROLE_LABEL[link.role];
    return (
      <li key={link.id} className="members__row members__linkcard" aria-label={t("inviteLinks.linkFor", { role })}>
        <div className="members__who">
          <span className="members__name">{t("inviteLinks.linkFor", { role })}</span>
          <span className="members__email" title={formatDate(link.expires_at.slice(0, 10))}>
            {expiry(link)}
          </span>
          <span className="members__email">{t("inviteLinks.uses", { used: link.use_count, max: link.max_uses })}</span>
        </div>
        <button
          type="button"
          className="members__button"
          aria-label={t("inviteLinks.rotateLabel", { role })}
          disabled={busy}
          onClick={() => {
            rotate.reset();
            revoke.reset();
            setConfirming({ kind: "rotate", link });
          }}
        >
          {t("inviteLinks.rotate")}
        </button>
        <button
          type="button"
          className="members__button members__button--danger"
          aria-label={t("inviteLinks.revokeLabel", { role })}
          disabled={busy}
          onClick={() => {
            rotate.reset();
            revoke.reset();
            setConfirming({ kind: "revoke", link });
          }}
        >
          {t("inviteLinks.revoke")}
        </button>
        <div className="members__joined">
          <span className="members__hint">
            {link.members.length > 0 ? t("inviteLinks.joinedTitle") : t("inviteLinks.nobody")}
          </span>
          {link.members.length > 0 && (
            <ul className="members__joinedlist">
              {link.members.map((m) => (
                <li key={m.user_id}>{displayName(m)}</li>
              ))}
            </ul>
          )}
        </div>
      </li>
    );
  }

  return (
    <section className="members__invitelinks" aria-labelledby="invite-links-title">
      <h2 id="invite-links-title" className="members__subtitle">
        {t("inviteLinks.title")}
      </h2>
      <p className="members__hint">{t("inviteLinks.text")}</p>
      {online && fetched.isError && !links && (
        <p role="alert" className="members__notice">
          {t("inviteLinks.loadFailed")}
        </p>
      )}
      {links && links.length > 0 && <ul className="members__list">{links.map(row)}</ul>}
      {(freeRoles.length > 0 || !links) && (
        <button
          type="button"
          className="members__button"
          disabled={busy}
          onClick={() => {
            rotate.reset();
            revoke.reset();
            setSheet({ kind: "create" });
          }}
        >
          {t("inviteLinks.create")}
        </button>
      )}
      {failure && (
        <p role="alert" className="members__notice">
          {anyErrorText(failure)}
        </p>
      )}
      {sheet && (
        <InviteLinkSheet
          tripId={tripId}
          freeRoles={freeRoles}
          created={sheet.kind === "result" ? sheet.link : undefined}
          onClose={() => setSheet(null)}
        />
      )}
      {confirming && (
        <ConfirmDialog
          title={t(confirming.kind === "rotate" ? "inviteLinks.confirmRotateTitle" : "inviteLinks.confirmRevokeTitle")}
          message={t(confirming.kind === "rotate" ? "inviteLinks.confirmRotateText" : "inviteLinks.confirmRevokeText")}
          confirmLabel={t(confirming.kind === "rotate" ? "inviteLinks.rotate" : "inviteLinks.revoke")}
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            const { kind, link } = confirming;
            setConfirming(null);
            if (kind === "rotate") rotate.mutate(link.id);
            else revoke.mutate(link.id);
          }}
        />
      )}
    </section>
  );
}
