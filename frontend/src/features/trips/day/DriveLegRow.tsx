import { useTranslation } from "react-i18next";
import type { Leg } from "../api";
import { useFormatters } from "../../../shared/i18n";
import { formatDistance, formatDuration } from "./stats";

/** Unpaved stretches of this length or shorter are not worth a badge. */
const UNPAVED_BADGE_MIN_M = 1000;

interface Props {
  /** The stored leg between two consecutive stops; without one nothing is shown. */
  leg: Leg | undefined;
}

/**
 * Between two stop rows of a road-trip day: drive time and distance plus small badges for
 * unpaved road and ferries (read only, also for viewers). The `li` has `role="presentation"` so the stop list exposes only stops as list items; the text and badges stay readable. Null road facts are unknown and show nothing.
 */
export function DriveLegRow({ leg }: Props) {
  const { t } = useTranslation("day");
  const { formatNumber } = useFormatters();
  if (!leg || leg.status === "not_applicable") return null;
  const known = leg.status === "computed" && leg.duration_s !== null;
  const unpavedKm = leg.unpaved_m != null && leg.unpaved_m > UNPAVED_BADGE_MIN_M ? formatNumber(Math.round(leg.unpaved_m / 100) / 10) : null;
  const ferry = leg.has_ferry === true;
  if (!known && unpavedKm === null && !ferry) return null;
  return (
    <li className="drive-leg" data-testid="drive-leg" role="presentation">
      <span className="drive-leg__time">
        {known
          ? leg.distance_m !== null
            ? t("leg.drive", { duration: formatDuration(leg.duration_s as number), distance: formatDistance(leg.distance_m) })
            : t("leg.driveTime", { duration: formatDuration(leg.duration_s as number) })
          : t("stats.timeUnknownDriving")}
      </span>
      {unpavedKm !== null && (
        <span className="drive-leg__badge" data-testid="leg-badge" role="img" aria-label={t("leg.unpavedLabel", { km: unpavedKm })}>
          {t("leg.unpaved", { km: unpavedKm })}
        </span>
      )}
      {ferry && (
        <span className="drive-leg__badge" data-testid="leg-badge" role="img" aria-label={t("leg.ferryLabel")}>
          {t("leg.ferry")}
        </span>
      )}
    </li>
  );
}
