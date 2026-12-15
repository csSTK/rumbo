import { type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Issue, IssueCode } from "../api";
import { matchExplained, useExplained } from "./explain";
import { useEmissionStickers } from "../../tolls/api";
import { useIssueText } from "./issueText";
import { FixSuggestion } from "./FixSuggestion";
import { ErrorIcon, WarningIcon } from "./icons";

const FIX_CODES: IssueCode[] = [
  "drive_time_exceeded",
  "day_overfull",
  "closed",
  "closes_during_visit",
  "closed_all_day",
  "no_overnight",
  "ev_range",
  "budget",
  "unresolved_place",
  "weather",
];

/** One-line warning chips; tapping a chip opens its details and a suggested fix. */
export function Warnings({
  issues,
  action,
  tripId,
  role,
}: {
  issues: Issue[];
  /** With a trip, the opened warning also shows AI wording when the user has a valid key and is online. */
  tripId?: string;
  /** Viewers get no "Suggest a fix" (it needs the editor role); omitted = offered, the server decides. */
  role?: "owner" | "editor" | "viewer";
  /** Extra controls for an opened warning (e.g. "Suggest chargers"). */
  action?: (issue: Issue) => ReactNode;
}) {
  const { t } = useTranslation("day");
  const issueText = useIssueText();
  useEmissionStickers(issues.some((i) => i.code === "low_emission_zone")); // the warning names the sticker per country
  const detailsId = useId();
  const [openKey, setOpenKey] = useState<string | null>(null);
  const explained = matchExplained(issues, useExplained(tripId, issues.length > 0));
  if (issues.length === 0) return null;
  const keyOf = (i: Issue, n: number) => `${i.code}:${i.stop_id ?? i.day_id ?? ""}:${n}`;
  const keys = issues.map(keyOf);
  const open = keys.indexOf(openKey ?? "");
  return (
    <div className="warnings">
      <div className="warnings__chips">
        {issues.map((issue, n) => (
          <button
            key={keys[n]}
            type="button"
            className="warnings__chip"
            data-severity={issue.severity}
            aria-label={t("warnings.chip", { severity: t(issue.severity === "error" ? "warnings.error" : "warnings.warning"), message: issueText(issue) })}
            aria-expanded={open === n}
            aria-controls={open === n ? detailsId : undefined}
            onClick={() => setOpenKey(open === n ? null : keys[n])}
          >
            {issue.severity === "error" ? <ErrorIcon /> : <WarningIcon />}
            <span className="warnings__text">{issueText(issue)}</span>
          </button>
        ))}
      </div>
      {open >= 0 && (
        <section id={detailsId} className="warnings__details" role="region" aria-label={t("warnings.details")} data-severity={issues[open].severity}>
          <p className="warnings__message">{issueText(issues[open])}</p>
          {explained[open]?.ai_message && (
            <p className="warnings__ai">
              <span className="warnings__ai-label">{t("warnings.aiWording")}</span> {explained[open]?.ai_message}
            </p>
          )}
          {explained[open]?.suggestion && (
            <p className="warnings__ai">
              <span className="warnings__ai-label">{t("warnings.aiSuggestion")}</span> {explained[open]?.suggestion}
            </p>
          )}
          <p className="warnings__fix">
            {t("warnings.suggestedFix", {
              fix: FIX_CODES.includes(issues[open].code) ? t(`warnings.fix.${issues[open].code}`) : t("warnings.fixFallback"),
            })}
          </p>
          {tripId && role !== "viewer" && issues[open].code !== "weather" && (
            <FixSuggestion key={keys[open]} tripId={tripId} issue={issues[open]} />
          )}
          {action?.(issues[open])}
        </section>
      )}
    </div>
  );
}
