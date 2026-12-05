import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import type { Day, Lodging } from "../../api";
import { coversNight, type TransportRow } from "../../../bookings/transport";
import { overnightLabel } from "../DayTransport";

interface Props {
  tripId: string;
  day: Day;
  lodgings: Lodging[];
  /** The day's transport rows (an overnight booking covers the night). */
  rows: TransportRow[];
  canEdit: boolean;
  walking: boolean;
  /** Open the lodging picker to add a place or change tonight's. */
  onPick: (request: { mode: "add" | "place"; day: Day; lodging?: Lodging }) => void;
}

/** Tonight's place to sleep: the lodging, the overnight transport booking, or the add button. */
export function PlaceToSleepSection({ tripId, day, lodgings, rows, canEdit, walking, onPick }: Props) {
  const { t } = useTranslation("day");
  if (!(canEdit || day.lodging_id || coversNight(rows))) return null;
  const tonight = lodgings.find((l) => l.id === day.lodging_id);
  const overnight = rows.find((r) => r.role === "overnight");
  return (
    <div className="lodging-row" role="group" aria-label={t("lodging.rowLabel")}>
      {!tonight && overnight ? (
        <Link to="/trips/$tripId/bookings/$bookingId" params={{ tripId, bookingId: overnight.booking.id }} className="lodging-row__name transport__overnight">
          {overnightLabel(t, overnight)}
        </Link>
      ) : tonight ? (
        <>
          <span className="lodging-row__name">{tonight.place.name}</span>
          {canEdit && (
            <button type="button" className="lodging-list__button" onClick={() => onPick({ mode: "place", day, lodging: tonight })}>
              {t("lodging.changePlace")}
            </button>
          )}
        </>
      ) : canEdit ? (
        <>
          <span className="lodging-row__label">{t("lodging.rowLabel")}</span>
          <button type="button" className="lodging-list__button" onClick={() => onPick({ mode: "add", day })}>
            {t(walking ? "lodging.addHotel" : "lodging.addPlace")}
          </button>
        </>
      ) : null}
    </div>
  );
}
