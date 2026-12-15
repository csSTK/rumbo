import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Leg, Stop } from "../api";
import { TransitPlanPanel } from "../transit/TransitPlanPanel";
import { useTransitAvailable } from "../transit/api";
import { transitUrl } from "../today/pickToday";
import { CheapTransportLinks } from "./CheapTransportLinks";
import { formatDuration } from "./stats";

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
 * Between two stop rows of a city trip: the walking time (or 'Transfer' for a pair the server does not route), a link to public transport directions and,
 * when the server offers it, an inline public-transport plan with a time picker (read only, also for viewers).
 */
export function LegConnector({ tripId, from, to, leg, date, zone }: Props) {
  const { t } = useTranslation("day");
  const { available } = useTransitAvailable();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const transfer = leg?.status === "not_applicable";
  const known = leg?.status === "computed" && leg.duration_s !== null;
  const url = transitUrl(from.place, to.place);
  const canPlan = available && date !== null;
  return (
    <li className="leg-connector" data-testid="leg-connector">
      <span className="leg-connector__walk">
        {transfer
          ? t("leg.transfer")
          : known
            ? t("leg.walk", { duration: formatDuration(leg.duration_s as number) })
            : t("stats.timeUnknownWalking")}
      </span>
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
      {transfer && (
        <div className="leg-connector__cheap">
          <CheapTransportLinks
            from={{ name: from.place.name, lat: from.place.latitude, lon: from.place.longitude }}
            to={{ name: to.place.name, lat: to.place.latitude, lon: to.place.longitude }}
            date={date}
            omit={["google_maps"]}
          />
        </div>
      )}
      {canPlan && open && (
        <div id={panelId} className="leg-connector__panel">
          <TransitPlanPanel tripId={tripId} from={from} to={to} date={date} zone={zone} />
        </div>
      )}
    </li>
  );
}
