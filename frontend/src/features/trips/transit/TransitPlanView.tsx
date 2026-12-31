import { Bus, Footprints, Route, Ship, TrainFront, TrainFrontTunnel, TramFront } from "lucide-react";
import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { NewTabHint } from "../../../shared/ui/NewTabHint";
import { currentFormatters } from "../../../shared/i18n";
import { timeOfDay } from "../../bookings/dates";
import { formatDistance, formatDuration } from "../day/stats";
import type { CachedTransitPlan, TransitPart } from "./api";
import "./transit.css";

export const OSM_COPYRIGHT_URL = "https://www.openstreetmap.org/copyright";

const ICON = 16;
const MODE_ICONS: Record<string, ReactElement> = {
  bus: <Bus size={ICON} strokeWidth={2} />,
  tram: <TramFront size={ICON} strokeWidth={2} />,
  subway: <TrainFrontTunnel size={ICON} strokeWidth={2} />,
  rail: <TrainFront size={ICON} strokeWidth={2} />,
  ferry: <Ship size={ICON} strokeWidth={2} />,
  other: <Route size={ICON} strokeWidth={2} />,
};

const isWebUrl = (url: string) => /^https?:\/\//i.test(url);

/** "Transit data: Transitous" and the OpenStreetMap copyright, shown with every plan. */
export function TransitAttribution({ sourcesUrl }: { sourcesUrl: string }) {
  const { t } = useTranslation("day");
  return (
    <p className="transit-plan__attribution">
      {isWebUrl(sourcesUrl) ? (
        <a href={sourcesUrl} target="_blank" rel="noopener noreferrer">
          {t("transit.dataSource")}
          <NewTabHint />
        </a>
      ) : (
        <span>{t("transit.dataSource")}</span>
      )}
      <a href={OSM_COPYRIGHT_URL} target="_blank" rel="noopener noreferrer">
        {t("transit.osm")}
        <NewTabHint />
      </a>
    </p>
  );
}

/** Short walks round to 10 m, like the plan's own precision; the unit comes from the shared formatter. */
function distanceText(meters: number): string {
  return formatDistance(meters < 1000 ? Math.max(10, Math.round(meters / 10) * 10) : meters);
}

function Part({ part, zone }: { part: TransitPart; zone: string | null }) {
  const { t } = useTranslation("day");
  const times = `${timeOfDay(part.departure, zone)} – ${timeOfDay(part.arrival, zone)}`;
  if (part.mode === "walk") {
    return (
      <li className="transit-plan__part" data-testid="transit-part">
        <span className="transit-plan__icon" aria-hidden="true">
          <Footprints size={ICON} strokeWidth={2} />
        </span>
        <span className="transit-plan__main">
          <span className="transit-plan__title">
            {t("leg.walk", { duration: formatDuration(part.duration_s) })}
            {part.distance_m != null && ` · ${distanceText(part.distance_m)}`}
          </span>
          <span className="transit-plan__detail">{times}</span>
        </span>
      </li>
    );
  }
  const mode = part.transit_mode && part.transit_mode in MODE_ICONS ? part.transit_mode : "other";
  const line = [part.line_short_name, part.line_name].filter((x, i, a) => x && a.indexOf(x) === i).join(" ");
  return (
    <li className="transit-plan__part" data-testid="transit-part">
      <span className="transit-plan__icon" aria-hidden="true">
        {MODE_ICONS[mode]}
      </span>
      <span className="transit-plan__main">
        <span className="transit-plan__title">
          {t(`transit.modes.${mode}`)}
          {line && ` ${line}`}
          {part.headsign && ` · ${t("transit.headsign", { headsign: part.headsign })}`}
        </span>
        <span className="transit-plan__detail">
          {[part.from_name, part.to_name].filter(Boolean).join(" → ")}
        </span>
        <span className="transit-plan__detail">
          {times} · {formatDuration(part.duration_s)}
        </span>
      </span>
    </li>
  );
}

interface Props {
  plan: CachedTransitPlan;
  /** IANA zone of the start place; times show in it (the device zone when null). */
  zone: string | null;
  /** Attribution link from the server config; the plan's own `sources_url` is the fallback. */
  sourcesUrl: string;
}

/**
 * One plan: departure to arrival, duration, transfers, then the walking and transit parts in order,
 * with the data attribution. A plan read from the device is labelled with its own time as possibly outdated.
 */
export function TransitPlanView({ plan, zone, sourcesUrl }: Props) {
  const { t } = useTranslation("day");
  const attribution = <TransitAttribution sourcesUrl={sourcesUrl || plan.sources_url} />;
  const saved = plan.fromCache && (
    <p className="transit-plan__saved" data-testid="transit-saved">
      {t("transit.saved")} {t("transit.savedFor", {
        date: currentFormatters().formatDate(plan.at.slice(0, 10)),
        time: timeOfDay(plan.at, zone),
      })}
    </p>
  );
  if (plan.status !== "ok" || !plan.departure || !plan.arrival) {
    return (
      <div className="transit-plan">
        {saved}
        <p className="transit-plan__empty">{t("transit.noPlan")}</p>
        {attribution}
      </div>
    );
  }
  return (
    <div className="transit-plan">
      {saved}
      <p className="transit-plan__summary" data-testid="transit-summary">
        <span className="transit-plan__times">
          {timeOfDay(plan.departure, zone)} → {timeOfDay(plan.arrival, zone)}
        </span>
        <span>
          {plan.duration_s != null && formatDuration(plan.duration_s)}
          {plan.transfers != null && ` · ${plan.transfers === 0 ? t("transit.transfersNone") : t("transit.transfers", { count: plan.transfers })}`}
        </span>
      </p>
      <ol className="transit-plan__parts">
        {(plan.parts ?? []).map((part, i) => (
          <Part key={i} part={part} zone={zone} />
        ))}
      </ol>
      {attribution}
    </div>
  );
}
