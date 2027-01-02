import { useQuery } from "@tanstack/react-query";
import type { MapInset, MapMarker } from "../../map/TripMap";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type Bbox, type Day, type Issue, type Leg, type Lodging, type PlaceBrief, type Stay, scheduleQuery, type TravelStyle } from "../api";
import { useBookings } from "../../bookings/hooks";
import { isTravelDay } from "../../bookings/transport";
import { useTransportByDay } from "./useTransport";
import { useLodgings, useOriginLegs, usePendingChanges, useStays, useTrip } from "../hooks";
import { db } from "../../../shared/offline/db";
import { useLive } from "../../../shared/offline/useLive";
import { writeAddItemOutcome } from "../../wishlist/local";
import { DayMoreMenu } from "../itinerary/DayMoreMenu";
import { ChargerSuggestions } from "../../pois/ChargerSuggestions";
import { PollsSection } from "../../polls/PollsSection";
import { useVoteTray } from "../../polls/useVoteTray";
import { useOnlineStatus } from "../../../shared/offline/useOnlineStatus";
import { POI_STOP_KIND } from "../../pois/api";
import { chargerTarget } from "./chargerTarget";
import { GlassSheet } from "./GlassSheet";
import type { Snap } from "./sheetSnap";
import { StopDetail } from "./StopDetail";
import { OpensLaterHint } from "../hours/OpensLaterHint";
import { withoutConfirmedHours } from "../hours/confirmed";
import { useOpeningHoursFill } from "../hours/useOpeningHoursFill";
import { LodgingPicker, type LodgingPickerMode } from "./LodgingPicker";
import { AddTransportSheet } from "./AddTransportSheet";
import { dateOfPosition, dayDefaults, type TransportDefaults } from "./transportDefaults";
import { usePlaceZones } from "../today/usePlaceZones";
import { OptimiseOrderSheet } from "./OptimiseOrderSheet";
import { dayStartPoint, isPinned } from "./optimiseOrder";
import { SplitDriveSheet, SplitUndoNotice } from "./SplitDriveSheet";
import { markSplitSynced, readSplitHold, type SplitHoldState } from "./splitDrive";
import { useDayEdits } from "./useDayEdits";
import { UndoNotice } from "../../../shared/ui/UndoNotice";
import type { RemovedStop } from "../local";
import "./day.css";
import { stopKindFromPlace } from "./stopKindFromPlace";
import { dayName } from "./dayName";
import { DayTimeline } from "../itinerary/DayTimeline";
import { ItineraryList } from "../itinerary/ItineraryList";
import { type PlanView } from "../itinerary/planView";
import { ItinerarySkeleton } from "../itinerary/ItinerarySkeleton";
import { inBbox, searchArea } from "./searchArea";
import { CalendarNotesSection, DayHeaderSection, DayWarningsSection, OverviewHint, TripSection, PrivateNoteSection, ExploreSection } from "./sections";
import { AddStop } from "./AddStop";

const ignoreMarkers = () => {};

interface Props {
  tripId: string;
  /** Opens Quick setup from the Plan tab (editors only; none: no entry). */
  onQuickSetup?: () => void;
  days: Day[];
  selectedId: string | null;
  onSelect: (dayId: string | null) => void;
  canEdit: boolean;
  role: "owner" | "editor" | "viewer";
  legs: Leg[];
  /** City trips walk: "walking" wording, no toll card. */
  travelStyle?: TravelStyle;
  issues: Issue[];
  /** When the request of `issues` started (not when it finished): only a request started after the split synced lifts the hold. */
  issuesFetchedAt?: number;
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
  /** Where focus goes once the opened day or stop is on screen (after the assistant opened it); `onFocusHandled` follows. */
  focusRequest?: "day" | "stop" | null;
  onFocusHandled?: () => void;
  /** The open stop detail changed (null when closed or its day is no longer selected). */
  onOpenStopChange?: (stopId: string | null) => void;
  /** The stay whose section is in view changed (null: none), for the map highlight. */
  onStayInView?: (stayId: string | null) => void;
  /** The plan view and the resolved unfolded city (null: all folded); the page owns both (the map needs them). */
  planView: PlanView;
  onPlanViewChange: (view: PlanView) => void;
  openStayId: string | null;
  onOpenStay: (stayId: string | null) => void;
  /** A city asked for from a map pin: unfolded and scrolled into view. */
  revealStay?: { stayId: string; nonce: number } | null;
  onRevealHandled?: () => void;
  /** Desktop expanded panel: the opened day (or the trip overview tools) moves to a second column beside the list. */
  expanded?: boolean;
}

interface Anchor {
  near: [number, number] | null;
  /** The area of the stay, else of the destination (`searchArea`; never a stop's; city trips only). */
  bbox: Bbox | null;
}

/**
 * Search anchor: the point is the day's last stop, else the day's stay place, else the trip
 * destination. The area box comes from the stay or the destination (`searchArea`), never from the last
 * stop: a stop box is a tiny area, so search and Explore stay in the city.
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
    bbox: walking ? searchArea(stay?.place, destination) : null,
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

/** The day view: the itinerary list with the opened day's stops, add stop and stop detail in place. */
export function DaySheet({
  tripId,
  days,
  selectedId,
  onSelect,
  canEdit,
  role,
  legs,
  travelStyle,
  issues: serverIssues,
  issuesFetchedAt,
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
  focusRequest,
  onFocusHandled,
  onOpenStopChange,
  onStayInView,
  planView,
  onPlanViewChange,
  openStayId,
  onOpenStay,
  revealStay,
  onRevealHandled,
  onQuickSetup,
  expanded = false,
}: Props) {
  const { t } = useTranslation("day");
  const walking = travelStyle === "city_trip";
  const edits = useDayEdits(tripId);
  const online = useOnlineStatus();
  const tray = useVoteTray();
  const [openStopId, setOpenStopId] = useState<string | null>(null);
  // The last removed stop, kept for the Undo notice (it outlives the row and the detail view).
  const [removedStop, setRemovedStop] = useState<RemovedStop | null>(null);
  async function removeStop(stopId: string) {
    const removed = await edits.remove(stopId);
    if (removed) setRemovedStop(removed);
  }
  // The stop whose row gets focus again after Back.
  const [returnToStop, setReturnToStop] = useState<string | null>(null);
  useEffect(() => {
    if (!returnToStop || openStopId) return;
    const row = document.querySelector<HTMLElement>(`[data-stop-open="${CSS.escape(returnToStop)}"]`);
    row?.focus({ preventScroll: true });
    if (row && typeof row.scrollIntoView === "function") {
      const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      row.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
    }
    setReturnToStop(null);
  }, [returnToStop, openStopId]);
  // A request for a stop that is not there is dropped; focus then goes to the day instead.
  const [stopMissing, setStopMissing] = useState(false);
  useEffect(() => {
    if (!openStopRequest) return;
    if (days.some((d) => d.stops.some((s) => s.id === openStopRequest.stopId))) {
      setOpenStopId(openStopRequest.stopId);
      setStopMissing(false);
    } else {
      setStopMissing(true);
    }
    onOpenStopHandled?.();
  }, [openStopRequest, days, onOpenStopHandled]);
  // A stay pin opens its city right away: an open stop detail goes.
  useEffect(() => {
    if (revealStay) setOpenStopId(null);
  }, [revealStay]);
  const selected = days.find((d) => d.id === selectedId) ?? null;
  const selectedIndex = days.findIndex((d) => d.id === selectedId);
  const openStop = selected?.stops.find((s) => s.id === openStopId) ?? null;
  const openStopKey = openStop?.id ?? null;
  const focusDay = Boolean(focusRequest) && !openStop && (focusRequest === "day" || stopMissing) && selected !== null;
  const focusStop = focusRequest === "stop" && openStop !== null;
  const noTarget = Boolean(focusRequest) && selected === null;
  useEffect(() => {
    if (noTarget) onFocusHandled?.();
  }, [noTarget, onFocusHandled]);
  useOpeningHoursFill(tripId, selected, canEdit, online);
  useEffect(() => onOpenStopChange?.(openStopKey), [openStopKey, onOpenStopChange]);
  const tripData = useTrip(tripId).data;
  const issues = withoutConfirmedHours(serverIssues, days, tripData?.start_date ?? null);
  const originLegs = useOriginLegs(tripId);
  const destination = tripData?.destination ?? null;
  const zones = usePlaceZones(days);
  const stays = useStays(tripId);
  const lodgingsLoaded = useLodgings(tripId);
  const lodgings = lodgingsLoaded ?? [];
  const bookings = useBookings(tripId);
  const transport = useTransportByDay(tripId, tripData, days);
  // The day whose 'More for this day' menu is open; the Ideas button opens it and scrolls to the budget ideas.
  const [moreFor, setMoreFor] = useState<string | null>(null);
  // Trip section (warnings, votes, trip note): open on the overview, collapsed while a day is open until the user
  // opens it, and collapsed on the overview too while the plan shows its cities, so the cities come first. The
  // user's own open or fold wins until the selection changes; the default is derived, not set in an effect.
  const [tripChoice, setTripChoice] = useState<boolean | null>(null);
  // Reset during render (not in an effect) so the trip content never lingers for a frame next to the opened day.
  const [tripChoiceFor, setTripChoiceFor] = useState(selectedId);
  if (tripChoiceFor !== selectedId) {
    setTripChoiceFor(selectedId);
    setTripChoice(null);
  }
  const citiesFirst = stays !== undefined && stays.length > 0 && planView === "cities";
  const tripOpen = tripChoice ?? (selectedId === null && !citiesFirst);
  const setTripOpen = (open: boolean) => setTripChoice(open);
  const saveToWishlist = async (poi: Parameters<typeof writeAddItemOutcome>[2]) =>
    (await writeAddItemOutcome(db, tripId, poi)).already ? ("already" as const) : ("saved" as const);

  /** 'Add to vote' collects the candidate in the tray, which lives in the menu: open it so the tray shows. */
  const addToVote = (poi: Parameters<typeof tray.add>[0]) => {
    tray.add(poi);
    if (selected) setMoreFor(selected.id);
  };
  const [ideasRequest, setIdeasRequest] = useState(0);
  const ideasRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = ideasRef.current;
    if (ideasRequest > 0 && typeof target?.scrollIntoView === "function") target.scrollIntoView({ block: "start", behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, [ideasRequest]);
  const [picker, setPicker] = useState<PickerRequest | null>(null);
  const [optimising, setOptimising] = useState(false);
  // The day whose Split this drive preview is open.
  const [splittingDay, setSplittingDay] = useState<string | null>(null);
  // After a split the old warning stays until the outbox synced and fresh feasibility data arrives: hold the offer back meanwhile.
  const dayIds = days.map((d) => d.id).join(",");
  const liveHolds = useLive(async () => {
    const holds = new Map<string, SplitHoldState>();
    for (const d of days) {
      // An unreadable marker counts as none, so a storage failure cannot hide the offer for good.
      const h = await readSplitHold(db, d.id).catch(() => null);
      if (h) holds.set(d.id, h);
    }
    return holds;
  }, [dayIds]);
  // useLive reports undefined while its inputs change (a day added by a sync pull): keep the last read result meanwhile.
  const lastHolds = useRef<Map<string, SplitHoldState> | undefined>(undefined);
  if (liveHolds) lastHolds.current = liveHolds;
  const splitHolds = liveHolds ?? lastHolds.current;
  const drainedHolds = [...(splitHolds ?? [])].filter(([, h]) => h.drained && h.syncedAt === null).map(([id]) => id).join(",");
  useEffect(() => {
    for (const id of drainedHolds.split(",").filter(Boolean)) void markSplitSynced(db, id);
  }, [drainedHolds]);
  // The server routes the split days' new pairs after the sync, so feasibility fetched before that is computed from missing legs:
  // the hold also waits until no leg is left to compute and only data fetched after that moment lifts it.
  // Only the legs of the split day and the days it created count: an unrouted pair elsewhere (no route, routing down) never settles.
  const heldDayIds = new Set<string>();
  let holdsWithoutDays = false;
  for (const [id, h] of splitHolds ?? []) {
    if (h.dayIds) h.dayIds.forEach((d) => heldDayIds.add(d));
    else {
      holdsWithoutDays = true; // stored before the days were recorded: wait for every leg as before
      heldDayIds.add(id);
    }
  }
  const heldStopIds = new Set(days.filter((d) => heldDayIds.has(d.id)).flatMap((d) => (d.stops ?? []).map((s) => s.id)));
  const uncomputedLegs = legs.filter((l) => l.status === "uncomputed" && (holdsWithoutDays || heldStopIds.has(l.from_stop_id) || heldStopIds.has(l.to_stop_id))).length;
  const [legsSettledAt, setLegsSettledAt] = useState<number | null>(null);
  const prevUncomputed = useRef(uncomputedLegs);
  useEffect(() => {
    if (prevUncomputed.current > 0 && uncomputedLegs === 0) setLegsSettledAt(Date.now());
    prevUncomputed.current = uncomputedLegs;
  }, [uncomputedLegs]);
  const splitHeld = (dayId: string) => {
    if (!splitHolds) return true; // the stored markers are not read yet (cold mount): no offer until they are
    const h = splitHolds.get(dayId);
    if (!h) return false;
    if (uncomputedLegs > 0 || h.syncedAt === null || issuesFetchedAt === undefined) return true;
    return !(issuesFetchedAt > Math.max(h.syncedAt, legsSettledAt ?? 0));
  };
  const canSplit = (dayId: string | null | undefined) =>
    canEdit && travelStyle === "road_trip" && !!dayId && !splitHeld(dayId) && issues.some((i) => i.code === "drive_time_exceeded" && i.day_id === dayId);
  const [addingTransport, setAddingTransport] = useState<TransportDefaults | null>(null);
  const { near, bbox } = anchorOf(selected, stays?.find((s) => s.id === selected?.stay_id), destination, walking);

  // ETAs come from the server; offline or with unsynced edits they may not match what is shown.
  const pending = usePendingChanges();
  const schedule = useQuery({ ...scheduleQuery(tripId, selected?.id ?? ""), enabled: selected !== null });
  const etas = new Map(schedule.data?.stops.map((e) => [e.stop_id, e]));
  const etaOutdated = !online || (pending ?? 0) > 0 || schedule.data?.fromCache === true;


  /** "Suggest chargers" for an EV range warning on a routed leg; editors, online (the control disables itself offline). */
  function chargerAction(issue: Issue) {
    if (issue.code === "drive_time_exceeded" && canSplit(issue.day_id)) {
      return (
        <button type="button" className="day-sheet__secondary" onClick={() => setSplittingDay(issue.day_id)}>
          {t("splitDrive.action")}
        </button>
      );
    }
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

  /** The opened day under its row: header, warnings, the timeline, then the tools that are not part of it. */
  function openDay(selected: Day) {
    const dayRows = transport.get(selected.id) ?? [];
    return (
      <div className="day-row__body">
      {!openStop && (
        <DayHeaderSection
          key={`title-${selected.id}`}
          number={selectedIndex + 1}
          title={selected.title}
          canEdit={canEdit}
          onRename={(title) => void edits.renameDay(selected.id, title)}
          focus={focusDay}
          onFocused={onFocusHandled}
        />
      )}

      {days.length > 0 && !openStop && (
        <>
          <DayWarningsSection
            tripId={tripId}
            days={days}
            selected={selected}
            legs={legs}
            issues={issues}
            dailyBudget={dailyBudget}
            role={role}
            canEdit={canEdit}
            walking={walking}
            onRetryLegs={onRetryLegs}
            retryingLegs={retryingLegs}
            routingUnavailable={routingUnavailable}
            action={chargerAction}
            startDate={tripData?.start_date ?? null}
            onConfirmOpen={(stopId, date) => void edits.patch(stopId, { hours_confirmed_for: date })}
          />
          <OpensLaterHint tripId={tripId} stops={selected.stops} date={dateOfPosition(tripData?.start_date ?? null, selected.position)} />
          {canEdit && <SplitUndoNotice key={`split-undo-${selected.id}`} dayId={selected.id} />}
          <CalendarNotesSection key={`calendar-notes-${selected.id}`} tripId={tripId} day={selected} canEdit={canEdit} />
        </>
      )}

      {openStop && (
        <StopDetail
          key={openStop.id}
          tripId={tripId}
          date={dateOfPosition(tripData?.start_date ?? null, selected?.position ?? 0)}
          stop={openStop}
          canEdit={canEdit}
          focus={focusStop}
          onFocused={onFocusHandled}
          onBack={() => {
            setReturnToStop(openStop.id);
            setOpenStopId(null);
          }}
          onSave={(body) => void edits.patch(openStop.id, body)}
          onRemove={() => {
            void removeStop(openStop.id);
            setOpenStopId(null);
          }}
        />
      )}

      {!openStop && (
        <>
          <DayTimeline
            tripId={tripId}
            day={selected}
            days={days}
            legs={legs}
            walking={walking}
            hasVehicle={tripData?.vehicle_profile != null}
            canEdit={canEdit}
            startDate={tripData?.start_date ?? null}
            etas={etas}
            etaOutdated={etaOutdated}
            zones={zones}
            lodgings={lodgings}
            transport={transport}
            trip={tripData}
            stays={stays}
            slot={
              <>
                {canEdit && (
                  <AddStop
                    key={`add-${selected.id}`}
                    near={near}
                    bbox={bbox}
                    failedText={t("sheet.saveFailed")}
                    addedIds={new Set(selected.stops.map((s) => s.place.id))}
                    onPick={async (place) => (await edits.add(selected.id, place, stopKindFromPlace(place))) !== undefined}
                    onAddToVote={addToVote}
                    onSaveToWishlist={saveToWishlist}
                  />
                )}
                {walking ? (
                  <ExploreSection
                    walking
                    // A last stop outside the area (a day trip) is explored around itself.
                    bbox={bbox && near && inBbox(bbox, near) ? bbox : null}
                    key={`explore-${selected.id}`}
                    near={near}
                    canEdit={canEdit}
                    onAdd={(poi, category) => void edits.add(selected.id, poi, POI_STOP_KIND[category])}
                    onAddToVote={addToVote}
                    onSaveToWishlist={saveToWishlist}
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
                    onAddToVote={addToVote}
                    onSaveToWishlist={saveToWishlist}
                    onMarkers={onPoiMarkers}
                  />
                )}
              </>
            }
            onMove={(s, to) => void edits.patch(s.id, { position: to })}
            onRemove={(s) => void removeStop(s.id)}
            onOpen={(s) => setOpenStopId(s.id)}
            onPickLodging={setPicker}
            onIdeas={() => {
              setMoreFor(selected.id);
              setIdeasRequest((n) => n + 1);
            }}
          />

          <DayMoreMenu
            tripId={tripId}
            day={selected}
            index={selectedIndex}
            dayCount={days.length}
            dayLabel={dayName(t, selected.title, selectedIndex + 1)}
            role={role}
            canEdit={canEdit}
            transportRows={dayRows}
            travelDay={isTravelDay(selected, dayRows)}
            onAddTransport={canEdit ? () => setAddingTransport(dayDefaults(stays ?? [], selected, tripData?.origin ?? null, tripData?.start_date ?? null)) : undefined}
            onOptimise={canEdit && selected.stops.filter((s) => !isPinned(s)).length >= 2 ? () => setOptimising(true) : undefined}
            onSplitDrive={canSplit(selected.id) ? () => setSplittingDay(selected.id) : undefined}
            onMoveDay={(id, position) => void edits.moveDay(id, position)}
            onRemoveDay={(id) => {
              void edits.removeDay(id);
              select(null);
            }}
            onAddIdea={(poi, kind) => void edits.add(selected.id, poi, kind)}
            tray={tray}
            onPollMarkers={onPollMarkers}
            open={moreFor === selected.id}
            onOpenChange={(open) => setMoreFor(open ? selected.id : null)}
            ideasRef={ideasRef}
          />
        </>
      )}
      </div>
    );
  }

  const itinerary = (
    <>
      {stays === undefined && <ItinerarySkeleton />}
      {stays !== undefined && (
        <ItineraryList
          stays={stays}
          days={days}
          startDate={tripData?.start_date ?? null}
          origin={tripData?.origin ?? null}
          originLegs={originLegs}
          canEdit={canEdit}
          edits={edits}
          near={destination ? [destination.longitude, destination.latitude] : null}
          travelStyle={travelStyle}
          selectedId={selectedId}
          onSelect={select}
          planView={planView}
          onPlanViewChange={onPlanViewChange}
          openStayId={openStayId}
          onOpenStay={onOpenStay}
          revealStay={revealStay}
          onRevealHandled={onRevealHandled}
          issues={issues}
          lodgings={lodgings}
          transport={transport}
          onLodging={canEdit ? (request) => setPicker(request) : undefined}
          onAddTransport={canEdit ? setAddingTransport : undefined}
          renderOpenDay={expanded ? undefined : (day) => (day.id === selected?.id ? openDay(day) : null)}
          onStayInView={onStayInView}
          onQuickSetup={canEdit ? onQuickSetup : undefined}
        />
      )}
    </>
  );

  const tripContent = (
    <>
      {days.length > 0 && (
        <DayWarningsSection
          tripId={tripId}
          days={days}
          selected={null}
          legs={legs}
          issues={issues}
          dailyBudget={dailyBudget}
          role={role}
          canEdit={canEdit}
          walking={walking}
          onRetryLegs={onRetryLegs}
          retryingLegs={retryingLegs}
          routingUnavailable={routingUnavailable}
          action={chargerAction}
          startDate={tripData?.start_date ?? null}
          onConfirmOpen={(stopId, date) => void edits.patch(stopId, { hours_confirmed_for: date })}
        />
      )}

      {!selected && <OverviewHint dayCount={days.length} canEdit={canEdit} />}

      <PollsSection
        key="polls-trip"
        tripId={tripId}
        dayId={null}
        dayLabel=""
        canEdit={canEdit}
        tray={tray}
        // While a day is open the day's own polls own the map markers.
        onMarkers={selected ? ignoreMarkers : onPollMarkers}
      />

      <PrivateNoteSection key="note-trip" tripId={tripId} dayId={null} />
    </>
  );

  // Not shown until the stays are known, so it never renders open and then folds.
  const tripSection = stays === undefined ? null : (
    <TripSection tripId={tripId} warningCount={issues.length} open={tripOpen} onOpenChange={setTripOpen}>
      {tripContent}
    </TripSection>
  );

  return (
    <GlassSheet
      label={t("sheet.label")}
      onInsetChange={onInsetChange}
      snap={snap}
      onSnapChange={onSnapChange}
      aboveBar={aboveBar}
      widthKey={expanded}
    >
      {edits.failed && (
        <p role="alert" className="day-sheet__notice">
          {t("sheet.saveFailed")}
        </p>
      )}

      {expanded ? (
        <div className="day-sheet__columns">
          <div className="day-sheet__list" data-scroll-root>
            {selected && tripSection}
            {itinerary}
          </div>
          <section className="day-sheet__detail" aria-label={t("sheet.detail")}>
            {selected ? openDay(selected) : tripContent}
          </section>
        </div>
      ) : (
        <>
          {tripSection}
          {itinerary}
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
      {splittingDay && canEdit && travelStyle === "road_trip" && <SplitDriveSheet tripId={tripId} dayId={splittingDay} onClose={() => setSplittingDay(null)} />}
      {addingTransport && canEdit && <AddTransportSheet tripId={tripId} defaults={addingTransport} onClose={() => setAddingTransport(null)} />}

      {picker && canEdit && (() => {
        const pickerStay = picker.stay ?? stays?.find((s) => s.id === picker.day?.stay_id) ?? picker.lodging?.days.map((d) => stays?.find((s) => s.id === d.stay_id)).find(Boolean);
        // The opened day, else the stay's first free day, else its first day, else the trip's first day.
        const anchor = picker.day ?? pickerStay?.days.find((d) => !d.lodging_id) ?? pickerStay?.days[0] ?? days[0];
        const lastStop = picker.day?.stops[picker.day.stops.length - 1]?.place;
        const point = pickerStay?.place ?? lastStop ?? destination;
        return (
          <LodgingPicker
            mode={picker.mode}
            days={days}
            lodgings={lodgings}
            lodging={picker.lodging}
            anchorDayId={anchor.id}
            near={point ? [point.longitude, point.latitude] : null}
            bbox={walking && pickerStay?.place.bbox ? searchArea(pickerStay.place, destination) : null}
            bookings={bookings}
            onAdd={(place, dayIds, bookingId) => void edits.addLodging(place, dayIds, bookingId ? { bookingId } : undefined)}
            onUpdate={(id, edit) => void edits.updateLodging(id, edit)}
            onClose={() => setPicker(null)}
          />
        );
      })()}
      {removedStop && canEdit && (
        <UndoNotice
          message={t("stop.removed", { name: removedStop.name })}
          onDismiss={() => setRemovedStop(null)}
          onUndo={() => {
            const removed = removedStop;
            setRemovedStop(null);
            void edits.restore(removed);
          }}
        />
      )}
    </GlassSheet>
  );
}
