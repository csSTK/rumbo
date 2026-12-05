import { useQuery } from "@tanstack/react-query";
import type { MapInset, MapMarker } from "../../map/TripMap";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type Bbox, type Day, type Issue, type Leg, type Lodging, type PlaceBrief, type Stay, scheduleQuery, type TravelStyle } from "../api";
import { useBookings } from "../../bookings/hooks";
import { isTravelDay } from "../../bookings/transport";
import { useTransportByDay } from "./useTransport";
import { useLodgings, usePendingChanges, useStays, useTrip } from "../hooks";
import { db } from "../../../shared/offline/db";
import { writeAddItem } from "../../wishlist/local";
import { ChargerSuggestions } from "../../pois/ChargerSuggestions";
import { FixDay } from "../../planner/FixDay";
import { PollsSection } from "../../polls/PollsSection";
import { useVoteTray } from "../../polls/useVoteTray";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { POI_STOP_KIND } from "../../pois/api";
import { chargerTarget } from "./chargerTarget";
import { GlassSheet } from "./GlassSheet";
import type { Snap } from "./sheetSnap";
import { PlusIcon } from "./icons";
import { StopDetail } from "./StopDetail";
import { LodgingPicker, type LodgingPickerMode } from "./LodgingPicker";
import { AddTransportSheet } from "./AddTransportSheet";
import { dayDefaults, type TransportDefaults } from "./transportDefaults";
import { usePlaceZones } from "../today/usePlaceZones";
import { OptimiseOrderSheet } from "./OptimiseOrderSheet";
import { dayStartPoint } from "./optimiseOrder";
import { useDayEdits } from "./useDayEdits";
import "./day.css";
import { stopKindFromPlace } from "./stopKindFromPlace";
import { DayHeaderSection, DayParticipantsSection, DayTransportSection, PlaceToSleepSection, DayActionsSection, DayWarningsSection, OverviewHint, OverviewStaysSection, PrivateNoteSection, DayStopsSection, AddStopSection, BudgetIdeasSection, ExploreSection, JournalSection } from "./sections";

interface Props {
  tripId: string;
  days: Day[];
  selectedId: string | null;
  onSelect: (dayId: string | null) => void;
  canEdit: boolean;
  role: "owner" | "editor" | "viewer";
  legs: Leg[];
  /** City trips walk: "walking" wording, no toll card. */
  travelStyle?: TravelStyle;
  issues: Issue[];
  dailyBudget: { minor: number; currency: string } | null;
  onRetryLegs: () => void;
  retryingLegs: boolean;
  /** The last leg recompute failed on the routing provider. */
  routingUnavailable?: boolean;
  /** POI search results to draw on the map. */
  onPoiMarkers: (markers: MapMarker[]) => void;
  /** Charger suggestions to draw on the map. */
  onChargerMarkers: (markers: MapMarker[]) => void;
  /** Options of the open votes to draw on the map. */
  onPollMarkers: (markers: MapMarker[]) => void;
  /** Map area covered by the sheet, so the map can fit its markers clear of it. */
  onInsetChange?: (inset: MapInset) => void;
  /** Snap point requested by the tab bar, and the sheet's resting snap point reported back. */
  snap?: Snap;
  onSnapChange?: (snap: Snap) => void;
  /** The phone tab bar is shown below the sheet. */
  aboveBar?: boolean;
  /** Opens one stop's detail (e.g. from a chat reply); `nonce` makes the same stop requestable again. */
  openStopRequest?: { stopId: string; nonce: number } | null;
  /** Called once the request was applied, so a remount does not apply it again. */
  onOpenStopHandled?: () => void;
  /** The open stop detail changed (null when closed or its day is no longer selected). */
  onOpenStopChange?: (stopId: string | null) => void;
}

interface Anchor {
  near: [number, number] | null;
  /** The stay place's box, else the destination's (never a stop's; city trips only). */
  bbox: Bbox | null;
}

/**
 * Search anchor: the point is the day's last stop, else the day's stay place, else the trip
 * destination. The area box is the stay place's, else the destination's, never the last stop's: a stop
 * box is a tiny area, so search and Explore stay in the city.
 */
function anchorOf(
  day: Day | null | undefined,
  stay: Stay | undefined,
  destination: PlaceBrief | null,
  walking: boolean,
): Anchor {
  const last = day?.stops[day.stops.length - 1]?.place;
  const point = last ?? stay?.place ?? destination;
  return {
    near: point ? [point.longitude, point.latitude] : null,
    // Only city trips are bound to an area; a road trip's stops may lie in other towns.
    bbox: walking ? (stay?.place.bbox ?? destination?.bbox ?? null) : null,
  };
}

/** An open lodging picker: what it does, for which stay or day, and which lodging it changes. */
interface PickerRequest {
  mode: LodgingPickerMode;
  stay?: Stay;
  /** The day the picker was opened from (day view, warning). */
  day?: Day;
  lodging?: Lodging;
}

/** The day view: day pills, the selected day's stops, add stop, stop detail. */
function reducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

export function DaySheet({
  tripId,
  days,
  selectedId,
  onSelect,
  canEdit,
  role,
  legs,
  travelStyle,
  issues,
  dailyBudget,
  onRetryLegs,
  retryingLegs,
  routingUnavailable,
  onPoiMarkers,
  onChargerMarkers,
  onPollMarkers,
  onInsetChange,
  snap,
  onSnapChange,
  aboveBar,
  openStopRequest,
  onOpenStopHandled,
  onOpenStopChange,
}: Props) {
  const { t } = useTranslation("day");
  const walking = travelStyle === "city_trip";
  const edits = useDayEdits(tripId);
  const online = useOnlineStatus();
  const tray = useVoteTray();
  const [openStopId, setOpenStopId] = useState<string | null>(null);
  useEffect(() => {
    if (!openStopRequest) return;
    if (days.some((d) => d.stops.some((s) => s.id === openStopRequest.stopId))) {
      setOpenStopId(openStopRequest.stopId);
      onOpenStopHandled?.();
    }
  }, [openStopRequest, days, onOpenStopHandled]);
  const rows = useRef<HTMLElement[]>([]);
  const [announcement, setAnnouncement] = useState("");
  const selected = days.find((d) => d.id === selectedId) ?? null;
  const selectedIndex = days.findIndex((d) => d.id === selectedId);
  const openStop = selected?.stops.find((s) => s.id === openStopId) ?? null;
  const openStopKey = openStop?.id ?? null;
  useEffect(() => onOpenStopChange?.(openStopKey), [openStopKey, onOpenStopChange]);
  const tripData = useTrip(tripId).data;
  const destination = tripData?.destination ?? null;
  const zones = usePlaceZones(days);
  const stays = useStays(tripId);
  const lodgingsLoaded = useLodgings(tripId);
  const lodgings = lodgingsLoaded ?? [];
  const bookings = useBookings(tripId);
  const transport = useTransportByDay(tripId, tripData, days);
  const [picker, setPicker] = useState<PickerRequest | null>(null);
  const [optimising, setOptimising] = useState(false);
  const [addingTransport, setAddingTransport] = useState<TransportDefaults | null>(null);
  const { near, bbox } = anchorOf(selected, stays?.find((s) => s.id === selected?.stay_id), destination, walking);
  // With stays the overview lists the days under their stays (StayList), so the day pills are hidden there.
  const overviewByStay = selected === null && (stays?.length ?? 0) > 0;

  // Another day starts at its stops, not at the scroll position of the previous one. The sheet body
  // (GlassSheet) is the scroller and holds the pills, so it is found from the first child.
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const body = top.current?.closest<HTMLElement>(".glass-sheet__body");
    if (!body) return;
    if (reducedMotion() || typeof body.scrollTo !== "function") body.scrollTop = 0;
    else body.scrollTo({ top: 0, behavior: "smooth" });
  }, [selectedId]);

  // ETAs come from the server; offline or with unsynced edits they may not match what is shown.
  const pending = usePendingChanges();
  const schedule = useQuery({ ...scheduleQuery(tripId, selected?.id ?? ""), enabled: selected !== null });
  const etas = new Map(schedule.data?.stops.map((e) => [e.stop_id, e]));
  const etaOutdated = !online || (pending ?? 0) > 0 || schedule.data?.fromCache === true;


  /** "Suggest chargers" for an EV range warning on a routed leg; editors, online (the control disables itself offline). */
  function chargerAction(issue: Issue) {
    if (canEdit && issue.code === "no_overnight") {
      const target = days.find((d) => d.id === issue.day_id);
      if (!target) return null;
      return (
        <button type="button" className="day-sheet__secondary" onClick={() => setPicker({ mode: "add", day: target })}>
          {t(walking ? "lodging.addHotel" : "lodging.addPlace")}
        </button>
      );
    }
    if (!canEdit || issue.code !== "ev_range") return null;
    const leg = legs.find((l) => l.id !== undefined && l.to_stop_id === issue.stop_id);
    const from = days.flatMap((d) => d.stops).find((s) => s.id === leg?.from_stop_id);
    if (!leg?.id || !from) return null;
    return (
      <ChargerSuggestions
        tripId={tripId}
        legId={leg.id}
        onMarkers={onChargerMarkers}
        onPick={(charger) => {
          const target = chargerTarget(issue, from);
          void edits.addAt(target.dayId, charger, POI_STOP_KIND.charging, target.position);
        }}
      />
    );
  }

  function select(id: string | null) {
    setOpenStopId(null);
    onSelect(id);
  }

  return (
    <GlassSheet
      label={t("sheet.label")}
      onInsetChange={onInsetChange}
      snap={snap}
      onSnapChange={onSnapChange}
      aboveBar={aboveBar}
    >
      {(!overviewByStay || canEdit) && (
      <div ref={top} className="day-sheet__pills" role="group" aria-label={t("sheet.days")}>
        {!overviewByStay && (
          <>
            <button
              type="button"
              className="day-sheet__pill"
              aria-pressed={selected === null}
              onClick={() => select(null)}
            >
              {t("sheet.trip")}
            </button>
            {days.map((d, i) => (
              <button
                key={d.id}
                type="button"
                className="day-sheet__pill"
                aria-pressed={selected?.id === d.id}
                onClick={() => select(d.id)}
              >
                {t("sheet.day", { n: i + 1 })}
              </button>
            ))}
          </>
        )}
        {canEdit && (
          <button
            type="button"
            className="day-sheet__pill day-sheet__pill--add"
            aria-label={t("sheet.addDay")}
            onClick={() => void edits.newDay().then((id) => id && select(id))}
          >
            <PlusIcon />
          </button>
        )}
      </div>
      )}

      {edits.failed && (
        <p role="alert" className="day-sheet__notice">
          {t("sheet.saveFailed")}
        </p>
      )}

      {selected && !openStop && (
        <DayHeaderSection
          key={`title-${selected.id}`}
          number={selectedIndex + 1}
          title={selected.title}
          canEdit={canEdit}
          onRename={(title) => void edits.renameDay(selected.id, title)}
        />
      )}

      {selected && !openStop && <DayParticipantsSection key={selected.id} tripId={tripId} dayId={selected.id} role={role} />}

      {selected && !openStop && (
        <DayTransportSection
          key={`transport-${selected.id}`}
          tripId={tripId}
          rows={transport.get(selected.id) ?? []}
          travelDay={isTravelDay(selected, transport.get(selected.id) ?? [])}
          onAdd={canEdit ? () => setAddingTransport(dayDefaults(stays ?? [], selected, tripData?.origin ?? null, tripData?.start_date ?? null)) : undefined}
        />
      )}

      {selected && !openStop && (
        <PlaceToSleepSection
          tripId={tripId}
          day={selected}
          lodgings={lodgings}
          rows={transport.get(selected.id) ?? []}
          canEdit={canEdit}
          walking={walking}
          onPick={setPicker}
        />
      )}

      {canEdit && selected && !openStop && (
        <DayActionsSection
          day={selected}
          index={selectedIndex}
          dayCount={days.length}
          onMove={(id, position) => void edits.moveDay(id, position)}
          onRemove={(id) => {
            void edits.removeDay(id);
            select(null);
          }}
        />
      )}

      {days.length > 0 && !openStop && (
        <DayWarningsSection
          tripId={tripId}
          trip={tripData}
          days={days}
          selected={selected}
          legs={legs}
          stays={stays}
          issues={issues}
          dailyBudget={dailyBudget}
          role={role}
          canEdit={canEdit}
          walking={walking}
          onRetryLegs={onRetryLegs}
          retryingLegs={retryingLegs}
          routingUnavailable={routingUnavailable}
          action={chargerAction}
        />
      )}

      {!selected && <OverviewHint dayCount={days.length} canEdit={canEdit} />}

      {!selected && stays && (stays.length > 0 || canEdit) && (
        <OverviewStaysSection
          stays={stays}
          days={days}
          startDate={tripData?.start_date ?? null}
          origin={tripData?.origin ?? null}
          canEdit={canEdit}
          edits={edits}
          near={destination ? [destination.longitude, destination.latitude] : null}
          travelStyle={travelStyle}
          onSelectDay={select}
          lodgings={lodgings}
          transport={transport}
          onLodging={(request) => setPicker(request)}
          onAddTransport={canEdit ? setAddingTransport : undefined}
        />
      )}

      {!selected && (
        <PollsSection
          key="polls-trip"
          tripId={tripId}
          dayId={null}
          dayLabel=""
          canEdit={canEdit}
          tray={tray}
          onMarkers={onPollMarkers}
        />
      )}

      {!selected && <PrivateNoteSection key="note-trip" tripId={tripId} dayId={null} />}

      {selected && openStop && (
        <StopDetail
          key={openStop.id}
          tripId={tripId}
          stop={openStop}
          canEdit={canEdit}
          onBack={() => setOpenStopId(null)}
          onSave={(body) => void edits.patch(openStop.id, body)}
          onRemove={() => {
            void edits.remove(openStop.id);
            setOpenStopId(null);
          }}
        />
      )}

      {selected && !openStop && (
        <>
          <DayStopsSection
            tripId={tripId}
            day={selected}
            legs={legs}
            walking={walking}
            canEdit={canEdit}
            startDate={tripData?.start_date ?? null}
            etas={etas}
            etaOutdated={etaOutdated}
            zones={zones}
            rows={rows}
            announcement={announcement}
            onAnnounce={(m) => setAnnouncement((prev) => (prev === m ? `${m}\u00a0` : m))}
            onMove={(s, to) => void edits.patch(s.id, { position: to })}
            onRemove={(s) => void edits.remove(s.id)}
            onOpen={(s) => setOpenStopId(s.id)}
            onOptimise={() => setOptimising(true)}
          />
          <FixDay key={selected.id} tripId={tripId} dayId={selected.id} role={role} />
          {canEdit && (
            <AddStopSection
              near={near}
              bbox={bbox}
              onPick={(place) => void edits.add(selected.id, place, stopKindFromPlace(place))}
              onAddToVote={tray.add}
              onSaveToWishlist={(poi) => void writeAddItem(db, tripId, poi)}
            />
          )}
          <BudgetIdeasSection
            key={`hints-${selected.id}`}
            tripId={tripId}
            dayId={selected.id}
            canEdit={canEdit}
            onAdd={(poi, kind) => void edits.add(selected.id, poi, kind)}
          />
          {walking ? (
            <ExploreSection
              walking
              bbox={bbox}
              key={`explore-${selected.id}`}
              near={near}
              canEdit={canEdit}
              onAdd={(poi, category) => void edits.add(selected.id, poi, POI_STOP_KIND[category])}
              onAddToVote={tray.add}
              onSaveToWishlist={(poi) => void writeAddItem(db, tripId, poi)}
              onMarkers={onPoiMarkers}
            />
          ) : (
            <ExploreSection
              walking={false}
              key={`poi-${selected.id}`}
              tripId={tripId}
              days={days}
              selected={selected}
              legs={legs}
              canEdit={canEdit}
              vehicleProfile={tripData?.vehicle_profile ?? null}
              lodgings={lodgings}
              onUseAsLodging={async (dayId, poi) => (await edits.addLodging(poi, [dayId])) !== undefined}
              onAdd={(dayId, poi, category) => void edits.add(dayId, poi, POI_STOP_KIND[category])}
              onAddToVote={tray.add}
              onSaveToWishlist={(poi) => void writeAddItem(db, tripId, poi)}
              onMarkers={onPoiMarkers}
            />
          )}
          <PollsSection
            key={`polls-${selected.id}`}
            tripId={tripId}
            dayId={selected.id}
            dayLabel={t("sheet.day", { n: days.findIndex((d) => d.id === selected.id) + 1 })}
            canEdit={canEdit}
            tray={tray}
            onMarkers={onPollMarkers}
          />
          <PrivateNoteSection key={`note-${selected.id}`} tripId={tripId} dayId={selected.id} />
          <JournalSection key={`journal-${selected.id}`} tripId={tripId} dayId={selected.id} role={role} />
        </>
      )}
      {/* Wait for the local store: a start that settles late would fire a matrix request per intermediate start. */}
      {optimising && canEdit && selected && stays !== undefined && lodgingsLoaded !== undefined && tripData !== undefined && (
        <OptimiseOrderSheet
          tripId={tripId}
          dayId={selected.id}
          stops={selected.stops}
          start={dayStartPoint(selected, days, lodgings, stays ?? [], tripData?.origin)}
          onApply={(order) => void edits.reorder(order)}
          onClose={() => setOptimising(false)}
        />
      )}
      {addingTransport && canEdit && <AddTransportSheet tripId={tripId} defaults={addingTransport} onClose={() => setAddingTransport(null)} />}

      {picker && canEdit && (() => {
        const pickerStay = picker.stay ?? stays?.find((s) => s.id === picker.day?.stay_id) ?? picker.lodging?.days.map((d) => stays?.find((s) => s.id === d.stay_id)).find(Boolean);
        const free = pickerStay?.days.filter((d) => !d.lodging_id) ?? [];
        const span = free.length > 0 ? free : (pickerStay?.days ?? []);
        const only = picker.day ?? span[0] ?? days[0];
        const lastStop = picker.day?.stops[picker.day.stops.length - 1]?.place;
        const point = pickerStay?.place ?? lastStop ?? destination;
        return (
          <LodgingPicker
            mode={picker.mode}
            days={days}
            lodgings={lodgings}
            lodging={picker.lodging}
            defaults={picker.day ? { first: only.id, last: only.id } : { first: span[0]?.id ?? only.id, last: span[span.length - 1]?.id ?? only.id }}
            near={point ? [point.longitude, point.latitude] : null}
            bbox={walking ? (pickerStay?.place.bbox ?? null) : null}
            bookings={bookings}
            onAdd={(place, dayIds, bookingId) => void edits.addLodging(place, dayIds, bookingId ? { bookingId } : undefined)}
            onUpdate={(id, edit) => void edits.updateLodging(id, edit)}
            onClose={() => setPicker(null)}
          />
        );
      })()}
    </GlassSheet>
  );
}
