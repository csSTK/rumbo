import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { EssentialsCard } from "../../essentials/EssentialsCard";
import { dayCountry } from "../../essentials/tripCountries";
import { useDays, useStays } from "../hooks";
import type { TodaySectionProps } from "./TodaySections";

/** The essentials of today's country (stay place, else the last stop), from the local store only. */
export function TodayEssentials({ tripId, day }: TodaySectionProps) {
  const { t } = useTranslation("today");
  const days = useDays(tripId);
  const stays = useStays(tripId);
  if (!day || !days || !stays) return null;
  // The local-store readers return live (not soft-deleted) rows only, as dayCountry expects.
  const live = days.find((d) => d.id === day.id);
  if (!live) return null;
  const places = [...stays.map((s) => s.place), ...live.stops.map((s) => s.place)].map((p) => ({
    id: p.id,
    country_code: p.country_code,
  }));
  const stops = live.stops.map((s) => ({ day_id: live.id, place_id: s.place_id, position: s.position }));
  const code = dayCountry(live, stays, stops, places);
  if (!code) return null;
  return (
    <section data-today-section="essentials" className="today__essentials" aria-labelledby="today-essentials-title">
      <h2 id="today-essentials-title" className="today__section-title">
        {t("essentials.title")}
      </h2>
      <EssentialsCard code={code} />
      <Link to="/trips/$tripId/essentials" params={{ tripId }} className="today__button">
        {t("essentials.link")}
      </Link>
    </section>
  );
}
