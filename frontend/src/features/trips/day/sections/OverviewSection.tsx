import { useQuery } from "@tanstack/react-query";
import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { pollsQuery } from "../../../polls/api";
import { ChevronDownIcon, ChevronUpIcon } from "../icons";

/** The hint under the trip overview: no days yet, or "pick a day". */
export function OverviewHint({ dayCount, canEdit }: { dayCount: number; canEdit: boolean }) {
  const { t } = useTranslation("day");
  return (
    <p className="day-sheet__hint">
      {dayCount === 0 ? (canEdit ? t("sheet.noDaysEdit") : t("sheet.noDaysView")) : t("sheet.pickDay")}
    </p>
  );
}

interface TripSectionProps {
  tripId: string;
  /** Number of trip warnings (all days). */
  warningCount: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Trip warnings, polls and the trip note; rendered only while open. */
  children: ReactNode;
}

/** Trip-level section at the top of the itinerary: a toggle with the warning and open-vote counts, so they stay reachable while a day is open. */
export function TripSection({ tripId, warningCount, open, onOpenChange, children }: TripSectionProps) {
  const { t } = useTranslation("day");
  const panelId = useId();
  const openVotes = (useQuery(pollsQuery(tripId)).data ?? []).filter((p) => p.day_id === null && p.status === "open").length;
  const parts = [
    warningCount > 0 ? t("tripSection.warnings", { count: warningCount }) : null,
    openVotes > 0 ? t("tripSection.votes", { count: openVotes }) : null,
  ].filter(Boolean);
  return (
    <div className={open ? "trip-section" : "trip-section trip-section--folded"}>
      <button
        type="button"
        className="day-sheet__secondary trip-section__trigger"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => onOpenChange(!open)}
      >
        <span className="trip-section__label">{[t("tripSection.label"), ...parts].join(" · ")}</span>
        {open ? <ChevronUpIcon /> : <ChevronDownIcon />}
      </button>
      <div id={panelId} className="trip-section__panel" hidden={!open}>
        {open && children}
      </div>
    </div>
  );
}
