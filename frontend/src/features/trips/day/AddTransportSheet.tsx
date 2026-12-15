import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { db } from "../../../shared/offline/db";
import { Sheet } from "../../../shared/ui/Sheet";
import type { BookingType } from "../../bookings/api";
import { writeCreateBooking } from "../../bookings/local";
import { fromBrief, TransportPlaces, type PlaceValue } from "../../bookings/TransportPlaces";
import { useTrip } from "../hooks";
import { guardedTransaction } from "../local";
import { isValidZone, zonedToUtc } from "./localTime";
import type { TransportDefaults } from "./transportDefaults";
import "../create-trip-sheet.css";

const TYPES = ["flight", "train", "bus", "ferry"] as const;
type TransportType = (typeof TYPES)[number];

/** The `details` key of each type's number. */
const NUMBER_KEY: Record<TransportType, string> = { flight: "flight_number", train: "train_number", bus: "line", ferry: "route_number" };
const NUMBER_MAX: Record<TransportType, number> = { flight: 20, train: 100, bus: 100, ferry: 100 };

type FormError = "places" | "number" | "times" | "order" | "save" | null;

/**
 * Add a flight, train, bus or ferry: type, number, from and to (place search), departure and arrival as
 * local date and time in each place's time zone, converted to UTC for the booking. Travellers stay
 * everyone. The booking is written to the local store and queued like any offline-first write.
 */
export function AddTransportSheet({ tripId, defaults, onClose }: { tripId: string; defaults: TransportDefaults; onClose: () => void }) {
  const { t } = useTranslation("day");
  const typeRef = useRef<HTMLSelectElement>(null);
  const [type, setType] = useState<TransportType>("flight");
  const [number, setNumber] = useState("");
  // An end without a default falls back to the trip origin, which may arrive from the local store after the
  // sheet opened; it is adopted until the user picks or clears that end themselves.
  const origin = useTrip(tripId).data?.origin ?? null;
  const [pickedFrom, setPickedFrom] = useState<{ value: PlaceValue | null } | null>(null);
  const [pickedTo, setPickedTo] = useState<{ value: PlaceValue | null } | null>(null);
  const from = pickedFrom ? pickedFrom.value : fromBrief(defaults.from ?? origin);
  const to = pickedTo ? pickedTo.value : fromBrief(defaults.to ?? origin);
  const setFrom = (value: PlaceValue | null) => setPickedFrom({ value });
  const setTo = (value: PlaceValue | null) => setPickedTo({ value });
  const [departDate, setDepartDate] = useState(defaults.date ?? "");
  const [departTime, setDepartTime] = useState("");
  const [arriveDate, setArriveDate] = useState(defaults.date ?? "");
  const [arriveTime, setArriveTime] = useState("");
  const [error, setError] = useState<FormError>(null);
  const [saving, setSaving] = useState(false);
  const ids = { type: useId(), number: useId(), dd: useId(), dt: useId(), ad: useId(), at: useId() };

  const fromZone = isValidZone(from?.timezone) ? from.timezone : null;
  const toZone = isValidZone(to?.timezone) ? to.timezone : null;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    const trimmed = number.trim();
    if (!from || !to) return setError("places");
    if (type === "flight" && !trimmed) return setError("number");
    const startsAt = zonedToUtc(departDate, departTime, fromZone);
    const endsAt = zonedToUtc(arriveDate, arriveTime, toZone);
    if (!startsAt || !endsAt) return setError("times");
    if (endsAt <= startsAt) return setError("order");
    setError(null);
    setSaving(true);
    try {
      await guardedTransaction(db, tripId, "editor", async (tx) => {
        for (const end of [from, to]) if (end.result) await tx.cachePlace(end.result);
        await writeCreateBooking(db, tripId, {
          type: type as BookingType,
          stop_id: null,
          provider: null,
          confirmation_code: null,
          starts_at: startsAt,
          ends_at: endsAt,
          price_minor: null,
          currency: null,
          details: trimmed ? { [NUMBER_KEY[type]]: trimmed } : {},
          start_place_id: from.id,
          end_place_id: to.id,
        });
      });
      onClose();
    } catch {
      setError("save");
      setSaving(false);
    }
  }

  const zoneHint = (name: string | undefined, zone: string | null) => (zone ? t("addTransport.zone", { place: name ?? "", zone }) : t("addTransport.zoneDevice"));

  return (
    <Sheet label={t("addTransport.title")} onClose={onClose} initialFocus={typeRef}>
      <form className="sheet__form" noValidate onSubmit={(e) => void submit(e)}>
        <h2 className="sheet__title">{t("addTransport.title")}</h2>

        <div className="sheet__row">
          <div className="sheet__field">
            <label className="sheet__label" htmlFor={ids.type}>
              {t("addTransport.type")}
            </label>
            <select ref={typeRef} id={ids.type} className="sheet__input" value={type} onChange={(e) => setType(e.target.value as TransportType)}>
              {TYPES.map((k) => (
                <option key={k} value={k}>
                  {t(`addTransport.types.${k}`)}
                </option>
              ))}
            </select>
          </div>
          <div className="sheet__field">
            <label className="sheet__label" htmlFor={ids.number}>
              {t(`addTransport.number.${type}`)}
            </label>
            <input id={ids.number} className="sheet__input" maxLength={NUMBER_MAX[type]} autoComplete="off" value={number} onChange={(e) => setNumber(e.target.value)} />
          </div>
        </div>

        <TransportPlaces from={from} to={to} onFrom={setFrom} onTo={setTo} />

        <div className="sheet__row">
          <div className="sheet__field">
            <label className="sheet__label" htmlFor={ids.dd}>
              {t("addTransport.departureDate")}
            </label>
            <input id={ids.dd} type="date" className="sheet__input" value={departDate} onChange={(e) => setDepartDate(e.target.value)} />
          </div>
          <div className="sheet__field">
            <label className="sheet__label" htmlFor={ids.dt}>
              {t("addTransport.departureTime")}
            </label>
            <input id={ids.dt} type="time" className="sheet__input" value={departTime} onChange={(e) => setDepartTime(e.target.value)} />
          </div>
        </div>
        <p className="sheet__text">{zoneHint(from?.name, fromZone)}</p>

        <div className="sheet__row">
          <div className="sheet__field">
            <label className="sheet__label" htmlFor={ids.ad}>
              {t("addTransport.arrivalDate")}
            </label>
            <input id={ids.ad} type="date" className="sheet__input" value={arriveDate} onChange={(e) => setArriveDate(e.target.value)} />
          </div>
          <div className="sheet__field">
            <label className="sheet__label" htmlFor={ids.at}>
              {t("addTransport.arrivalTime")}
            </label>
            <input id={ids.at} type="time" className="sheet__input" value={arriveTime} onChange={(e) => setArriveTime(e.target.value)} />
          </div>
        </div>
        <p className="sheet__text">{zoneHint(to?.name, toZone)}</p>

        <p className="sheet__text">{t("addTransport.everyone")}</p>

        {error && (
          <p role="alert" className="sheet__notice">
            {t(`addTransport.errors.${error}`)}
          </p>
        )}

        <div className="sheet__actions">
          <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
            {t("addTransport.cancel")}
          </button>
          <button type="submit" className="sheet__button" disabled={saving}>
            {t("addTransport.save")}
          </button>
        </div>
      </form>
    </Sheet>
  );
}
