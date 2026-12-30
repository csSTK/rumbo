import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../shared/api/apiFetch";
import { anyErrorText } from "../../shared/api/errorText";
import { useFormatters } from "../../shared/i18n";
import { useOnlineStatus } from "../../shared/offline/useOnlineStatus";
import type { MapMarker } from "../map/TripMap";
import { type Charger, chargingSuggestionsQuery } from "./api";
import "./pois.css";

interface Props {
  tripId: string;
  legId: string;
  /** Result markers for the map; emptied when closed or unmounted. */
  onMarkers: (markers: MapMarker[]) => void;
  onPick: (charger: Charger) => void;
}

/** "Suggest chargers" for an EV range warning: chargers near the points where the car needs one. Online only. */
export function ChargerSuggestions({ tripId, legId, onMarkers, onPick }: Props) {
  const { t } = useTranslation("pois");
  const { formatNumber } = useFormatters();
  const distance = (m: number) =>
    m >= 1000 ? t("chargers.km", { value: formatNumber(Math.round(m / 100) / 10) }) : t("chargers.m", { count: m });
  const online = useOnlineStatus();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const result = useQuery({ ...chargingSuggestionsQuery(tripId, legId), enabled: open && online });
  const targets = open ? result.data?.targets : undefined;
  const failure = (error: unknown) => {
    if (error instanceof ApiError && error.status === 429) return t("chargers.rate");
    if (error instanceof ApiError && error.status === 422) return t("chargers.notApplicable");
    return error instanceof ApiError ? t("chargers.loadFailed") : anyErrorText(error);
  };

  useEffect(() => {
    onMarkers(
      (targets ?? []).flatMap((target) =>
        target.chargers.map((c) => ({
          id: c.id,
          placeId: c.id,
          name: c.name,
          lngLat: [c.longitude, c.latitude] as [number, number],
          destination: false,
          poi: true,
        })),
      ),
    );
  }, [targets, onMarkers]);
  useEffect(() => () => onMarkers([]), [onMarkers]);

  return (
    <div className="charger-suggestions">
      <button
        type="button"
        className="day-sheet__primary"
        disabled={!online || picked !== null}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {t("chargers.suggest")}
      </button>
      {!online && <p className="day-sheet__hint">{t("chargers.needsConnection")}</p>}
      {open && result.isPending && online && <p className="day-sheet__hint">{t("chargers.looking")}</p>}
      {open && result.isError && (
        <p role="alert" className="day-sheet__notice">
          {failure(result.error)}
        </p>
      )}
      {picked && (
        <p role="status" className="day-sheet__hint">
          {t("chargers.added", { name: picked })}
        </p>
      )}
      {targets?.map((target) => (
        <div key={target.distance_km} className="charger-suggestions__target">
          <h3 className="charger-suggestions__title">{t("chargers.after", { km: Math.round(target.distance_km) })}</h3>
          {target.chargers.length === 0 && <p className="day-sheet__hint">{t("chargers.none")}</p>}
          {target.chargers.map((c) => (
            <button
              key={c.id}
              type="button"
              className="add-stop__result"
              onClick={() => {
                onPick(c);
                setPicked(c.name);
                setOpen(false);
              }}
            >
              <span className="stop-row__text">
                <span className="stop-row__name">{c.name}</span>
                <span className="stop-row__meta">{t("chargers.fromRoute", { distance: distance(c.distance_from_route_m) })}</span>
              </span>
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
