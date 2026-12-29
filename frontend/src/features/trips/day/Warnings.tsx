import { type ReactNode, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Issue, IssueCode } from "../api";
import { matchExplained, useExplained } from "./explain";
import { useEmissionStickers } from "../../tolls/api";
import { useIssueText } from "./issueText";
import { FixSuggestion } from "./FixSuggestion";
import { ChevronDownIcon, ChevronUpIcon, ErrorIcon, WarningIcon } from "./icons";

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

const VISIBLE_ENTRIES = 3;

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
  const chipsId = useId();
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [openGroup, setOpenGroup] = useState<IssueCode | null>(null);
  const explained = matchExplained(issues, useExplained(tripId, issues.length > 0));
  if (issues.length === 0) return null;
  const keyOf = (i: Issue, n: number) => `${i.code}:${i.stop_id ?? i.day_id ?? ""}:${n}`;
  const keys = issues.map(keyOf);
  const open = keys.indexOf(openKey ?? "");
  // Issues of one kind that repeat collapse into one expandable line with a count.
  const byCode = new Map<IssueCode, number[]>();
  issues.forEach((i, n) => byCode.set(i.code, [...(byCode.get(i.code) ?? []), n]));
  const entries: ({ group: IssueCode; members: number[] } | { single: number })[] = [];
  const seen = new Set<IssueCode>();
  issues.forEach((i, n) => {
    const members = byCode.get(i.code) ?? [];
    if (members.length < 2) entries.push({ single: n });
    else if (!seen.has(i.code)) {
      seen.add(i.code);
      entries.push({ group: i.code, members });
    }
  });
  // Errors come first (the sort is stable), so the cap below never hides the most serious problem.
  const rank = (e: (typeof entries)[number]) =>
    ("single" in e ? [e.single] : e.members).some((n) => issues[n].severity === "error") ? 0 : 1;
  entries.sort((a, b) => rank(a) - rank(b));
  // A long list of kinds shows its first few lines; the rest waits behind one button so the itinerary stays in reach.
  const collapsed = entries.length > VISIBLE_ENTRIES + 1 && !showAll;
  const chip = (n: number) => (
    <button
      type="button"
      className="warnings__chip"
      data-severity={issues[n].severity}
      data-code={issues[n].code}
      data-stops={issues[n].stop_id ?? undefined}
      aria-label={t("warnings.chip", { severity: t(issues[n].severity === "error" ? "warnings.error" : "warnings.warning"), message: issueText(issues[n]) })}
      aria-expanded={open === n}
      aria-controls={open === n ? detailsId : undefined}
      onClick={() => setOpenKey(open === n ? null : keys[n])}
    >
      {issues[n].severity === "error" ? <ErrorIcon /> : <WarningIcon />}
      <span className="warnings__text">{issueText(issues[n])}</span>
    </button>
  );
  const details = (n: number) => (
    <section id={detailsId} className="warnings__details" role="region" aria-label={t("warnings.details")} data-severity={issues[n].severity}>
      <p className="warnings__message">{issueText(issues[n])}</p>
      {explained[n]?.ai_message && (
        <p className="warnings__ai">
          <span className="warnings__ai-label">{t("warnings.aiWording")}</span> {explained[n]?.ai_message}
        </p>
      )}
      {explained[n]?.suggestion && (
        <p className="warnings__ai">
          <span className="warnings__ai-label">{t("warnings.aiSuggestion")}</span> {explained[n]?.suggestion}
        </p>
      )}
      <p className="warnings__fix">
        {t("warnings.suggestedFix", {
          fix: FIX_CODES.includes(issues[n].code) ? t(`warnings.fix.${issues[n].code}`) : t("warnings.fixFallback"),
        })}
      </p>
      {tripId && role !== "viewer" && issues[n].code !== "weather" && <FixSuggestion key={keys[n]} tripId={tripId} issue={issues[n]} />}
      {action?.(issues[n])}
    </section>
  );
  const item = (n: number) => (
    <div key={keys[n]} className="warnings__item">
      {chip(n)}
      {open === n && details(n)}
    </div>
  );
  return (
    <div className="warnings">
      <div id={chipsId} className="warnings__chips">
        {(collapsed ? entries.slice(0, VISIBLE_ENTRIES) : entries).map((e) => {
          if ("single" in e) return item(e.single);
          const expanded = openGroup === e.group || e.members.includes(open);
          const severity = e.members.some((n) => issues[n].severity === "error") ? "error" : "warning";
          const listId = `${detailsId}-${e.group}`;
          return (
            <div key={e.group} className="warnings__group">
              <button
                type="button"
                className="warnings__chip"
                data-severity={severity}
                data-code={e.group}
                data-stops={e.members.map((n) => issues[n].stop_id).join(" ")}
                aria-expanded={expanded}
                aria-controls={expanded ? listId : undefined}
                onClick={() => {
                  if (expanded) setOpenKey(null);
                  setOpenGroup(expanded ? null : e.group);
                }}
              >
                {severity === "error" ? <ErrorIcon /> : <WarningIcon />}
                <span className="warnings__text">{t("warnings.group", { count: e.members.length, kind: t(`warnings.kind.${e.group}`) })}</span>
                {expanded ? <ChevronUpIcon /> : <ChevronDownIcon />}
              </button>
              {expanded && (
                <div id={listId} className="warnings__members">
                  {e.members.map(item)}
                </div>
              )}
            </div>
          );
        })}
        {entries.length > VISIBLE_ENTRIES + 1 && (
          <button type="button" className="warnings__more" aria-expanded={!collapsed} aria-controls={chipsId} onClick={() => setShowAll(!showAll)}>
            {collapsed ? t("warnings.showMore", { count: entries.length - VISIBLE_ENTRIES }) : t("warnings.showLess")}
          </button>
        )}
      </div>
    </div>
  );
}
