import { useTranslation } from "react-i18next";
import type { Leg, Stop } from "../api";
import { transitUrl } from "../today/pickToday";
import { formatDuration } from "./stats";

interface Props {
  from: Stop;
  to: Stop;
  /** The stored leg between the two stops, if there is one. */
  leg: Leg | undefined;
}

/** Between two stop rows of a city trip: the walking time and a link to public transport directions. */
export function LegConnector({ from, to, leg }: Props) {
  const { t } = useTranslation("day");
  const known = leg?.status === "computed" && leg.duration_s !== null;
  const url = transitUrl(from.place, to.place);
  return (
    <li className="leg-connector" data-testid="leg-connector">
      <span className="leg-connector__walk">
        {known ? t("leg.walk", { duration: formatDuration(leg.duration_s as number) }) : t("stats.timeUnknownWalking")}
      </span>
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
    </li>
  );
}
