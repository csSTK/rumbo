import { useTranslation } from "react-i18next";
import type { Leg } from "../api";
import { useFormatters } from "../../../shared/i18n";
import { formatDistance, formatDuration } from "./stats";

/** Unpaved stretches of this length or shorter are not worth a badge. */
const UNPAVED_BADGE_MIN_M = 1000;

/** The unpaved-km and Ferry badges of a driving leg (nothing for null, short or false facts). Shared by stop-to-stop and origin legs. */
export function LegBadges({ unpavedM, hasFerry }: { unpavedM: number | null | undefined; hasFerry: boolean | null | undefined }) {
  const { t } = useTranslation("day");
  const { formatNumber } = useFormatters();
  const unpavedKm = unpavedM != null && unpavedM > UNPAVED_BADGE_MIN_M ? formatNumber(Math.round(unpavedM / 100) / 10) : null;
  return (
    <>
      {unpavedKm !== null && (
        <span className="drive-leg__badge" data-testid="leg-badge" role="img" aria-label={t("leg.unpavedLabel", { km: unpavedKm })}>
          {t("leg.unpaved", { km: unpavedKm })}
        </span>
      )}
      {hasFerry === true && (
        <span className="drive-leg__badge" data-testid="leg-badge" role="img" aria-label={t("leg.ferryLabel")}>
          {t("leg.ferry")}
        </span>
      )}
    </>
  );
}

/** Whether a leg has any badge to show. */
export function hasLegBadges(leg: { unpaved_m?: number | null; has_ferry?: boolean | null } | undefined): boolean {
  return !!leg && ((leg.unpaved_m != null && leg.unpaved_m > UNPAVED_BADGE_MIN_M) || leg.has_ferry === true);
}

interface Props {
  /** The stored leg between two consecutive stops; without one nothing is shown. */
  leg: Leg | undefined;
  /** False on a trip without a vehicle profile: nothing is routed there, so an uncomputed leg shows no row. */
  hasVehicle: boolean;
}

/**
 * Between two stop rows of a road-trip day: drive time and distance plus small badges for
 * unpaved road and ferries (read only, also for viewers). The `li` has `role="presentation"` so the stop list exposes only stops as list items; the text and badges stay readable. Null road facts are unknown and show nothing.
 */
export function DriveLegRow({ leg, hasVehicle }: Props) {
  const { t } = useTranslation("day");
  if (!leg || leg.status === "not_applicable") return null;
  const known = leg.status === "computed" && leg.duration_s !== null;
  if (!known && !hasVehicle) return null;
  if (!known && !hasLegBadges(leg)) return null;
  return (
    <li className="drive-leg" data-testid="drive-leg" role="presentation">
      <span className="drive-leg__time">
        {known
          ? leg.distance_m !== null
            ? t("leg.drive", { duration: formatDuration(leg.duration_s as number), distance: formatDistance(leg.distance_m) })
            : t("leg.driveTime", { duration: formatDuration(leg.duration_s as number) })
          : t("stats.timeUnknownDriving")}
      </span>
      <LegBadges unpavedM={leg.unpaved_m} hasFerry={leg.has_ferry} />
    </li>
  );
}
