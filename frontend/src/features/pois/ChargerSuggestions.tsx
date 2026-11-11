import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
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

const distance = (m: number) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${m} m`);

/** "Suggest chargers" for an EV range warning: chargers near the points where the car needs one. Online only. */
export function ChargerSuggestions({ tripId, legId, onMarkers, onPick }: Props) {
  const online = useOnlineStatus();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const result = useQuery({ ...chargingSuggestionsQuery(tripId, legId), enabled: open && online });
  const targets = open ? result.data?.targets : undefined;

  useEffect(() => {
    onMarkers(
      (targets ?? []).flatMap((t) =>
        t.chargers.map((c) => ({
          id: c.id,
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
        Suggest chargers
      </button>
      {!online && <p className="day-sheet__hint">Suggestions need a connection.</p>}
      {open && result.isPending && online && <p className="day-sheet__hint">Looking for chargers...</p>}
      {open && result.isError && (
        <p role="alert" className="day-sheet__notice">
          Could not load charger suggestions. Try again later.
        </p>
      )}
      {picked && (
        <p role="status" className="day-sheet__hint">
          Added {picked} to the day.
        </p>
      )}
      {targets?.map((t) => (
        <div key={t.distance_km} className="charger-suggestions__target">
          <h3 className="charger-suggestions__title">Charge after {Math.round(t.distance_km)} km</h3>
          {t.chargers.length === 0 && <p className="day-sheet__hint">No chargers found here.</p>}
          {t.chargers.map((c) => (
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
                <span className="stop-row__meta">{distance(c.distance_from_route_m)} from the route</span>
              </span>
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
