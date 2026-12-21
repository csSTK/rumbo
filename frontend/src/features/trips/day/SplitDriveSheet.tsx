import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError } from "../../../shared/api/apiFetch";
import { anyErrorText } from "../../../shared/api/errorText";
import { db } from "../../../shared/offline/db";
import { useLive } from "../../../shared/offline/useLive";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { Sheet } from "../../../shared/ui/Sheet";
import { fetchOvernightSuggestions } from "../api";
import { formatDistance, formatDuration } from "./stats";
import { lodgingSpansPreviousDay, readSplitUndoState, type SplitRefusal, writeSplitDrive, writeUndoSplitDrive } from "./splitDrive";
import type { OvernightCandidate } from "./splitDriveTypes";
import "../create-trip-sheet.css";
import "./day.css";

const SERVICE_KEYS = ["water", "dump_grey", "dump_black", "power", "toilets", "showers"] as const;
const CATEGORIES = ["hotel", "hostel", "guest_house", "campsite", "overnight_parking"];

interface Props {
  tripId: string;
  dayId: string;
  onClose: () => void;
}

/**
 * Preview of splitting one too-long drive day into several nights. The server proposes cut points and places to
 * sleep (online only); the user picks one place per night and Apply writes the split locally through the outbox,
 * so a loaded preview can still be applied offline. Nothing changes until Apply.
 */
export function SplitDriveSheet({ tripId, dayId, onClose }: Props) {
  const { t } = useTranslation(["day", "pois"]);
  const online = useOnlineStatus();
  const suggestions = useQuery({
    queryKey: ["trips", tripId, "days", dayId, "overnight-suggestions"],
    queryFn: () => fetchOvernightSuggestions(tripId, dayId),
    // The preview must not change under the user's picks, and it stays usable when the device goes offline.
    enabled: online,
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const data = suggestions.data;
  const [picks, setPicks] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<SplitRefusal | "failed" | null>(null);
  // Checked up front from the local store, with the same rule the writer refuses by.
  const spansPrevious = useLive(async () => lodgingSpansPreviousDay(await db.days.where("trip_id").equals(tripId).toArray(), dayId), [tripId, dayId]);
  const blocked = !data || data.nights.some((n) => n.candidates.length === 0) || !!spansPrevious;
  const titleRef = useRef<HTMLHeadingElement>(null);
  // A failed fetch that a repeat can fix: a rate limit, a provider error or a dropped connection. Not a 422, which a retry cannot change.
  const failure = suggestions.isError && !data && !suggestions.isFetching ? suggestions.error : null;
  const retryable = online && failure !== null && (!(failure instanceof ApiError) || failure.status === 429 || failure.status === 502);

  function retry() {
    if (suggestions.isFetching) return;
    // The button and the error text leave the DOM with this press; move focus to the sheet title first so it stays in the sheet.
    titleRef.current?.focus();
    void suggestions.refetch();
  }

  async function apply() {
    if (!data || busy) return;
    setBusy(true);
    setRefusal(null);
    try {
      const result = await writeSplitDrive(db, tripId, dayId, data, picks);
      if (result.status === "applied") onClose();
      else setRefusal(result.reason);
    } catch (error) {
      console.error("Split drive could not be written to the local store", { tripId, dayId }, error);
      setRefusal("failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet label={t("splitDrive.title")} onClose={onClose}>
      <h2 ref={titleRef} tabIndex={-1} className="sheet__title">
        {t("splitDrive.title")}
      </h2>
      {!data && !online && (
        <p className="sheet__text" role="status">
          {t("splitDrive.needsConnection")}
        </p>
      )}
      {!data && online && (suggestions.isPending || suggestions.isFetching) && (
        <p className="sheet__text" role="status">
          {t("splitDrive.loading")}
        </p>
      )}
      {failure !== null && (
        <p className="sheet__text" role="alert">
          {errorText(failure, t)}
        </p>
      )}
      {data && (
        <>
          <p className="sheet__text">
            {t("splitDrive.intro", { total: formatDuration(data.total_minutes * 60), limit: formatDuration(data.limit_minutes * 60) })}
          </p>
          <p className="sheet__text">{t("splitDrive.approximate")}</p>
          {data.nights.map((night, i) => (
            <fieldset key={night.index} className="split-drive__night">
              <legend className="split-drive__legend">{t("splitDrive.night", { n: night.index })}</legend>
              <p className="split-drive__drive">{t("splitDrive.drive", { time: formatDuration(night.drive_minutes * 60) })}</p>
              {night.candidates.length === 0 ? (
                <div className="split-drive__empty" role="status">
                  <p>{t("splitDrive.noCandidates")}</p>
                  <p>{t("splitDrive.noCandidatesHint")}</p>
                </div>
              ) : (
                night.candidates.map((c, k) => (
                  <label key={c.place.id} className="split-drive__candidate">
                    <input
                      type="radio"
                      className="split-drive__radio"
                      name={`night-${night.index}`}
                      checked={(picks[i] ?? 0) === k}
                      onChange={() => setPicks((p) => fillPicks(p, data.nights.length).map((v, n) => (n === i ? k : v)))}
                    />
                    <span className="split-drive__body">
                      <span className="split-drive__name">{c.place.name}</span>
                      <span className="split-drive__meta">
                        {t(`splitDrive.category.${CATEGORIES.includes(c.category) ? c.category : "other"}`)} · {t("splitDrive.distance", { distance: formatDistance(c.distance_m) })}
                      </span>
                      <Extras candidate={c} />
                    </span>
                  </label>
                ))
              )}
            </fieldset>
          ))}
        </>
      )}
      {data && spansPrevious && !refusal && (
        <p className="sheet__text" role="alert">
          {t("splitDrive.refused.lodging_spans_previous_day")}
        </p>
      )}
      {refusal && (
        <p className="sheet__text" role="alert">
          {t(`splitDrive.refused.${refusal}`)}
        </p>
      )}
      <div className="sheet__row">
        <button type="button" className="sheet__button sheet__button--quiet" onClick={onClose}>
          {t("splitDrive.cancel")}
        </button>
        {retryable && (
          <button type="button" className="sheet__button" onClick={retry}>
            {t("splitDrive.retry")}
          </button>
        )}
        {data && (
          <button type="button" className="sheet__button" disabled={blocked || busy} onClick={() => void apply()}>
            {t("splitDrive.apply")}
          </button>
        )}
      </div>
    </Sheet>
  );
}

const fillPicks = (picks: number[], count: number) => Array.from({ length: count }, (_, i) => picks[i] ?? 0);

/** Known camper services (yes or no) and the EV hint of one candidate; unknown services are left out. */
function Extras({ candidate }: { candidate: OvernightCandidate }) {
  const { t } = useTranslation(["day", "pois"]);
  const services = candidate.services;
  const known = services ? SERVICE_KEYS.filter((k) => services[k] !== null && services[k] !== undefined) : [];
  if (known.length === 0 && !candidate.has_charger_nearby) return null;
  return (
    <span className="split-drive__tags">
      {known.map((k) => (
        <span key={k} className="split-drive__tag" data-state={services?.[k] ? "yes" : "no"}>
          {t(services?.[k] ? "pois:services.yes" : "pois:services.no", { name: t(`pois:services.${k}`) })}
        </span>
      ))}
      {candidate.has_charger_nearby && <span className="split-drive__tag" data-state="yes">{t("splitDrive.charger")}</span>}
    </span>
  );
}

function errorText(error: unknown, t: (key: string) => string): string {
  if (error instanceof ApiError) {
    if (error.status === 429) return t("splitDrive.error.rate");
    if (error.status === 502) return t("splitDrive.error.provider");
    if (["within_limit", "no_route", "too_many_nights", "not_road_trip"].includes(error.code)) return t(`splitDrive.error.${error.code}`);
  }
  return anyErrorText(error);
}

/** 'Undo' for the last split of the day, shown for as long as the writer says it can still be undone. */
export function SplitUndoNotice({ dayId }: { dayId: string }) {
  const { t } = useTranslation("day");
  const state = useLive(() => readSplitUndoState(db, dayId), [dayId]);
  const [busy, setBusy] = useState(false);
  if (state !== "available") return null;
  return (
    <div className="split-drive__undo" role="status">
      <span>{t("splitDrive.done")}</span>
      <button
        type="button"
        className="day-sheet__secondary split-drive__undo-button"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await writeUndoSplitDrive(db, dayId);
          } catch (error) {
            console.error("Split drive could not be undone", { dayId }, error);
          } finally {
            setBusy(false);
          }
        }}
      >
        {t("splitDrive.undo")}
      </button>
    </div>
  );
}
