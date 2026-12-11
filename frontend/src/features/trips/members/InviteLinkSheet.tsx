import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { anyErrorText } from "../../../shared/api/errorText";
import { useDialogFocus } from "../../../shared/ui/useDialogFocus";
import "../create-trip-sheet.css";
import {
  createInviteLink,
  DEFAULT_LINK_INPUT,
  EXPIRY_DAYS,
  ROLE_LABEL,
  type InviteLinkCreated,
  type InviteLinkInput,
  type LinkRole,
} from "./api";
import "./members.css";

const MAX_USES = 100;

interface Props {
  tripId: string;
  /** Roles without an active link; the create form offers only these. */
  freeRoles: LinkRole[];
  /** A link just rotated: the sheet opens on the result instead of the form. */
  created?: InviteLinkCreated;
  onClose: () => void;
}

/**
 * Creates an invite link and shows the full link once, with Copy and (where the browser has it)
 * Share. The token lives only in this component's state: the mutation result is dropped at once, so
 * neither the query cache nor Dexie ever holds it.
 */
export function InviteLinkSheet({ tripId, freeRoles, created, onClose }: Props) {
  const { t } = useTranslation("members");
  const client = useQueryClient();
  const [input, setInput] = useState<InviteLinkInput>({
    ...DEFAULT_LINK_INPUT,
    role: freeRoles.includes(DEFAULT_LINK_INPUT.role) ? DEFAULT_LINK_INPUT.role : (freeRoles[0] ?? "viewer"),
  });
  const [result, setResult] = useState<InviteLinkCreated | null>(created ?? null);
  const online = useOnlineStatus();
  const [copied, setCopied] = useState(false);
  const fieldRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(dialogRef, { onClose });

  const create = useMutation({
    mutationFn: () => createInviteLink(tripId, input),
    gcTime: 0,
    onSuccess: (link) => {
      setResult(link);
      create.reset();
      void client.invalidateQueries({ queryKey: ["trips", tripId, "invite-links"] });
    },
  });

  async function copy() {
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.url);
      setCopied(true);
    } catch {
      // Clipboard blocked: select the text so it can be copied by hand.
      fieldRef.current?.select();
    }
  }

  async function share() {
    if (!result) return;
    try {
      await navigator.share({ title: t("inviteLinks.sheet.shareTitle"), url: result.url });
    } catch {
      // Cancelled or refused: nothing to do, the link stays visible.
    }
  }

  const canShare = typeof navigator.share === "function";

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="invite-link-title"
        onClick={(e) => e.stopPropagation()}
      >
        {result ? (
          <>
            <h2 id="invite-link-title" className="sheet__title">
              {t("inviteLinks.sheet.resultTitle")}
            </h2>
            <label className="sheet__label" htmlFor="invite-link-url">
              {t("inviteLinks.sheet.link")}
            </label>
            <div className="members__linkrow">
              <input
                id="invite-link-url"
                ref={fieldRef}
                className="sheet__input"
                readOnly
                value={result.url}
                onFocus={(e) => e.currentTarget.select()}
              />
              <button type="button" className="sheet__button members__linkbutton" onClick={() => void copy()}>
                {copied ? t("inviteLinks.sheet.copied") : t("inviteLinks.sheet.copy")}
              </button>
              {canShare && (
                <button
                  type="button"
                  className="sheet__button members__linkbutton"
                  onClick={() => void share()}
                >
                  {t("inviteLinks.sheet.share")}
                </button>
              )}
            </div>
            <p className="sheet__text">{t("inviteLinks.sheet.onlyOnce")}</p>
            <div className="sheet__actions">
              <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
                {t("inviteLinks.sheet.done")}
              </button>
            </div>
          </>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              create.mutate();
            }}
          >
            <h2 id="invite-link-title" className="sheet__title">
              {t("inviteLinks.sheet.title")}
            </h2>
            <label className="sheet__label" htmlFor="invite-link-role">
              {t("inviteLinks.sheet.role")}
            </label>
            <select
              id="invite-link-role"
              className="sheet__input"
              value={input.role}
              onChange={(e) => setInput({ ...input, role: e.target.value as LinkRole })}
            >
              {freeRoles.map((r) => (
                <option key={r} value={r}>
                  {ROLE_LABEL[r]}
                </option>
              ))}
            </select>
            <label className="sheet__label" htmlFor="invite-link-expiry">
              {t("inviteLinks.sheet.expiry")}
            </label>
            <select
              id="invite-link-expiry"
              className="sheet__input"
              value={input.expires_in_days}
              onChange={(e) =>
                setInput({ ...input, expires_in_days: Number(e.target.value) as InviteLinkInput["expires_in_days"] })
              }
            >
              {EXPIRY_DAYS.map((d) => (
                <option key={d} value={d}>
                  {t("inviteLinks.sheet.days", { count: d })}
                </option>
              ))}
            </select>
            <span className="sheet__label" id="invite-link-uses">
              {t("inviteLinks.sheet.maxUses")}
            </span>
            <div className="members__stepper" role="group" aria-labelledby="invite-link-uses">
              <button
                type="button"
                className="sheet__button sheet__button--quiet members__stepbutton"
                aria-label={t("inviteLinks.sheet.fewer")}
                disabled={input.max_uses <= 1}
                onClick={() => setInput({ ...input, max_uses: Math.max(1, input.max_uses - 1) })}
              >
                −
              </button>
              <output className="members__stepvalue" aria-live="polite">
                {input.max_uses}
              </output>
              <button
                type="button"
                className="sheet__button sheet__button--quiet members__stepbutton"
                aria-label={t("inviteLinks.sheet.more")}
                disabled={input.max_uses >= MAX_USES}
                onClick={() => setInput({ ...input, max_uses: Math.min(MAX_USES, input.max_uses + 1) })}
              >
                +
              </button>
            </div>
            {create.error && (
              <p role="alert" className="sheet__notice">
                {anyErrorText(create.error)}
              </p>
            )}
            <div className="sheet__actions">
              <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
                {t("inviteLinks.sheet.cancel")}
              </button>
              <button type="submit" className="sheet__button" disabled={!online || create.isPending}>
                {t("inviteLinks.sheet.create")}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
