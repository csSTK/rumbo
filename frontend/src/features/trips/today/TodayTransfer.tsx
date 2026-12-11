import { useTranslation } from "react-i18next";
import { useTransportByDay } from "../day/useTransport";
import { CheapTransportLinks } from "../day/CheapTransportLinks";
import { useDays, useStays, useTrip } from "../hooks";
import { gapBounds, gapRows } from "../plan/readiness";
import type { TodaySectionProps } from "./TodaySections";

/**
 * 'Getting to <stay>' on the first day of a stay whose previous day belongs to another stay (city and backpacking trips):
 * cheap-transport search links for the transfer, hidden when a booked transport covers it. Local store only; the links open online.
 */
export function TodayTransfer({ tripId, day, date }: TodaySectionProps) {
  const { t } = useTranslation("today");
  const { data: trip } = useTrip(tripId);
  const days = useDays(tripId);
  const stays = useStays(tripId);
  const transport = useTransportByDay(tripId, trip, days ?? []);
  if (!day || !trip || !days || !stays) return null;
  if (trip.travel_style !== "city_trip" && trip.travel_style !== "backpacking") return null;
  const stay = stays.find((s) => s.days.length > 0 && Math.min(...s.days.map((d) => d.position)) === day.position && s.days.some((d) => d.id === day.id));
  if (!stay) return null;
  const { from, to } = gapBounds(stays, stay);
  if (from === null || to === null || from !== day.position - 1) return null;
  const prev = stays.find((s) => s.days.some((d) => d.position === from));
  if (!prev || prev.id === stay.id || gapRows(days, transport, from, to).length > 0) return null;
  const heading = t("transfer.title", { stay: stay.place.name });
  return (
    <section className="today__transfer" aria-label={heading}>
      <h2 className="today__section-title">{heading}</h2>
      <CheapTransportLinks
        from={{ name: prev.place.name, lat: prev.place.latitude, lon: prev.place.longitude }}
        to={{ name: stay.place.name, lat: stay.place.latitude, lon: stay.place.longitude }}
        date={date}
      />
    </section>
  );
}
