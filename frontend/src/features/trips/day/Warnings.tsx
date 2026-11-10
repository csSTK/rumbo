import { type ReactNode, useId, useState } from "react";
import type { Issue, IssueCode } from "../api";
import { matchExplained, useExplained } from "./explain";
import { FixSuggestion } from "./FixSuggestion";
import { ErrorIcon, WarningIcon } from "./icons";

const FIX: Record<IssueCode, string> = {
  drive_time_exceeded: "Move a stop to another day or choose a closer place.",
  day_overfull: "Move a stop to another day or shorten the stops.",
  closed: "Pick another time or another day for this stop.",
  no_overnight: "Add a place to sleep and mark it as the overnight stop.",
  ev_range: "Add a charging stop along this drive.",
  budget: "Raise the daily budget or choose cheaper stops.",
  unresolved_place: "Replace this stop with a place from the search.",
  weather: "Check the forecast and move outdoor plans to a better day, or plan for the conditions.",
};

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
            aria-label={`${issue.severity === "error" ? "Error" : "Warning"}: ${issue.message}`}
            aria-expanded={open === n}
            aria-controls={open === n ? detailsId : undefined}
            onClick={() => setOpenKey(open === n ? null : keys[n])}
          >
            {issue.severity === "error" ? <ErrorIcon /> : <WarningIcon />}
            <span className="warnings__text">{issue.message}</span>
          </button>
        ))}
      </div>
      {open >= 0 && (
        <section id={detailsId} className="warnings__details" role="region" aria-label="Warning details" data-severity={issues[open].severity}>
          <p className="warnings__message">{issues[open].message}</p>
          {explained[open]?.ai_message && (
            <p className="warnings__ai">
              <span className="warnings__ai-label">AI wording</span> {explained[open]?.ai_message}
            </p>
          )}
          {explained[open]?.suggestion && (
            <p className="warnings__ai">
              <span className="warnings__ai-label">AI suggestion</span> {explained[open]?.suggestion}
            </p>
          )}
          <p className="warnings__fix">Suggested fix: {FIX[issues[open].code] ?? "Review this part of the plan."}</p>
          {tripId && role !== "viewer" && issues[open].code !== "weather" && (
            <FixSuggestion key={keys[open]} tripId={tripId} issue={issues[open]} />
          )}
          {action?.(issues[open])}
        </section>
      )}
    </div>
  );
}
