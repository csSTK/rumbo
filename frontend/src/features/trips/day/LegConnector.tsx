import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Leg, Stop } from "../api";
import { TransitPlanPanel } from "../transit/TransitPlanPanel";
import { useTransitAvailable } from "../transit/api";
import { transitUrl } from "../today/pickToday";
import { useFormatters } from "../../../shared/i18n";
import { formatDuration } from "./stats";

/** Unpaved stretches shorter than this are not worth a badge. */
const UNPAVED_BADGE_MIN_M = 1000;

interface Props {
  tripId: string;
  from: Stop;
  to: Stop;
  /** The stored leg between the two stops, if there is one. */
  leg: Leg | undefined;
  /** The day's date (YYYY-MM-DD); without one there is no plan to ask for. */
  date: string | null;
  /** IANA zone of the start place, for the picked time and the plan's times. */
  zone: string | null;
}

/**
 * Between two stop rows of a city trip: the walking time, a link to public transport directions and,
 * when the server offers it, an inline public-transport plan with a time picker (read only, also for viewers).
 */
export function LegConnector({ tripId, from, to, leg, date, zone }: Props) {
  const { t } = useTranslation("day");
  const { formatNumber } = useFormatters();
  const { available } = useTransitAvailable();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const known = leg?.status === "computed" && leg.duration_s !== null;
  const url = transitUrl(from.place, to.place);
  // Road facts only mean something off the walking profile; null is unknown and shows nothing.
  const walking = leg?.mode === "walk" || leg?.mode?.startsWith("foot") === true;
  const unpavedKm = !walking && leg?.unpaved_m != null && leg.unpaved_m > UNPAVED_BADGE_MIN_M ? formatNumber(Math.round(leg.unpaved_m / 100) / 10) : null;
  const ferry = !walking && leg?.has_ferry === true;
  const canPlan = available && date !== null;
  return (
    <li className="leg-connector" data-testid="leg-connector">
      <span className="leg-connector__walk">
        {known ? t("leg.walk", { duration: formatDuration(leg.duration_s as number) }) : t("stats.timeUnknownWalking")}
      </span>
      {(unpavedKm !== null || ferry) && (
        <span className="leg-connector__badges">
          {unpavedKm !== null && (
            <span className="leg-connector__badge" data-testid="leg-badge" aria-label={t("leg.unpavedLabel", { km: unpavedKm })}>
              {t("leg.unpaved", { km: unpavedKm })}
            </span>
          )}
          {ferry && (
            <span className="leg-connector__badge" data-testid="leg-badge" aria-label={t("leg.ferryLabel")}>
              {t("leg.ferry")}
            </span>
          )}
        </span>
      )}
      <span className="leg-connector__actions">
        {canPlan && (
          <button
            type="button"
            className="leg-connector__transit"
            aria-expanded={open}
            aria-controls={panelId}
            aria-label={t("transit.planTo", { place: to.place.name })}
            onClick={() => setOpen((o) => !o)}
          >
            {t("transit.plan")}
          </button>
        )}
        {url && (
          <a
            className="leg-connector__transit"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t("leg.takeTransitTo", { place: to.place.name })}
          >
            {t("leg.takeTransit")}
          </a>
        )}
      </span>
      {canPlan && open && (
        <div id={panelId} className="leg-connector__panel">
          <TransitPlanPanel tripId={tripId} from={from} to={to} date={date} zone={zone} />
        </div>
      )}
    </li>
  );
}
