import { useTripCheckInvalidation } from "./useTripCheckInvalidation";
import { setPlaceMarkers } from "../assistant/mapChannel";
import { useAutoRecomputeLegs } from "./useAutoRecomputeLegs";
import { useRoutingUnavailable } from "./routingStatus";
import { useRetryLegs } from "./useRetryLegs";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronsLeft, ChevronsRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useDesktopLayout } from "../../shared/styles/layout";
import { useOnlineStatus } from "../../shared/offline/useOnlineStatus";
import type { MapInset, MapMarker } from "../map/TripMap";
import LazyTripMap from "../map/LazyTripMap";
import { useTransportLines } from "../map/useTransportLines";
import {
  formatDailyBudget,
  feasibilityQuery,
  formatDateRange,
  scheduleKeys,
  STYLE_LABEL,
} from "./api";
import { canEditTrip, useDays, useLegs, useOriginLegs, useStays, useSyncablePendingChanges, useTrip } from "./hooks";
import { lodgingMarkers, mergeMarkers, stayMarkers } from "./mergeMarkers";
import { highlightedStay, resolveOpenStay } from "./itinerary/activeStay";
import { usePlanView, type PlanView } from "./itinerary/planView";
import { useWishlist } from "../wishlist/hooks";
import { wishlistMarkers } from "../wishlist/wishlistMarkers";
import { WishlistPinLayer } from "../wishlist/WishlistPinLayer";
import { pickToday } from "./today/pickToday";
import { usePlaceZones, usePlacesSynced } from "./today/usePlaceZones";
import { DaySheet } from "./day/DaySheet";
import type { Snap } from "./day/sheetSnap";
import { TabBar } from "./TabBar";
import { AssistantLauncher } from "../assistant/AssistantLauncher";
import { ImportSheet } from "../planner/ImportSheet";
import { PlannerLauncher } from "../planner/PlannerLauncher";
import { ConfirmDialog } from "./ConfirmDialog";
import { CreateTripSheet } from "./CreateTripSheet";
import { QuickSetupSheet } from "./QuickSetupSheet";
import { readLodgings, writeDeleteTrip } from "./local";
import { db } from "../../shared/offline/db";
import { useLive } from "../../shared/offline/useLive";
import { withPlaceholderLegs } from "./day/stats";
import { TripHeaderMenu } from "./TripHeaderMenu";
import { NotificationBell } from "../notifications/NotificationBell";
import { cityFitBbox, openCityBbox } from "./cityFit";
import { NO_LEGS, markersFor, routesFor } from "./mapData";
import { dayRoutes } from "./dayRoutes";
import { useDayTracks } from "../journal/hooks";
import { useTripMapOwner } from "./TripMapContext";
import { homeMarkers, originRoutes } from "./originRoutes";
import { usePanelExpanded } from "./panelExpand";
import "./trips.css";

const NO_DAY_IDS: string[] = [];

/** Trip page: full-bleed map with the trip header floating above; day view in the glass sheet. */
export function TripPage({
  tripId,
  onOpenToday,
  overview = false,
  view,
  setup = false,
  importPlan = false,
  onSetupSeen,
  openDayId,
}: {
  tripId: string;
  /** Called once when today falls within the trip dates (the router opens Today). */
  onOpenToday?: () => void;
  /** Set when the user came back from Today: stay on the overview. */
  overview?: boolean;
  /** Set when arriving from another tab-bar screen's Map tab: start with the sheet at its peek. */
  view?: "map";
  /** Set right after the trip was created: open Quick setup. */
  setup?: boolean;
  /** Set right after "Import a plan" on Where to? created the trip: open the import sheet. */
  importPlan?: boolean;
  /** Called once when `setup` was taken over, so the caller can drop it from the address. */
  onSetupSeen?: () => void;
  /** Id of a day to open, from a link with `?day=` (Where I've been, a notification, Today); no auto-open of Today. Unknown ids open nothing. */
  openDayId?: string;
}) {
  const { t, i18n } = useTranslation("trips");
  const { data, isPending, missing } = useTrip(tripId);
  const dayList = useDays(tripId);
  const stayList = useStays(tripId);
  const lodgingList = useLive(() => readLodgings(db, tripId), [tripId]);
  const zones = usePlaceZones(dayList);
  const placesSynced = usePlacesSynced(dayList);
  // Open Today once per visit, as soon as the local store has the trip and the places of its stops (their
  // time zones pick the day); never when the user asked for the overview. Decides again for another trip.
  const decidedFor = useRef<string | null>(null);
  useEffect(() => {
    if (decidedFor.current === tripId || data?.id !== tripId || !dayList || !zones || !placesSynced) return;
    decidedFor.current = tripId;
    if (overview || openDayId || !onOpenToday) return;
    if (pickToday(data, dayList, new Date(), zones).status === "today") onOpenToday();
  }, [tripId, data, dayList, zones, placesSynced, overview, openDayId, onOpenToday]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Open the requested day once the local store has it (the half-height sheet shows it).
  const openedDay = useRef<string | null>(null);
  // The day an idea marker arrived with (Today's 'Show on map' link): another day or a closed sheet leaves its view.
  const arrivalDay = useRef<string | null>(null);
  useEffect(() => {
    // Without the param the next link may ask for the same day again.
    if (!openDayId) openedDay.current = null;
    if (!openDayId || openedDay.current === openDayId || !dayList?.some((d) => d.id === openDayId)) return;
    openedDay.current = openDayId;
    arrivalDay.current = openDayId;
    setSelectedId(openDayId);
    setSheetSnap("half");
  }, [openDayId, dayList]);
  useEffect(() => {
    if (selectedId !== arrivalDay.current) setPlaceMarkers(null);
  }, [selectedId]);
  const selected = dayList?.find((d) => d.id === selectedId) ?? null;
  // Flights, trains, buses and ferries between known places: the selected day's, or all in the overview.
  const transport = useTransportLines(tripId, data, selected);
  const online = useOnlineStatus();
  const desktop = useDesktopLayout();
  // Desktop only: the plan panel can widen to two columns (list and opened day); one choice per device.
  const [panelExpandedChoice, setPanelExpanded] = usePanelExpanded();
  const panelExpanded = desktop && panelExpandedChoice;
  // The stay whose section is in view in the itinerary, highlighted on the map.
  const [activeStayId, setActiveStayId] = useState<string | null>(null);
  // How the plan lists the stays and which city is unfolded in the Cities view: the map highlights and frames that city.
  const [storedView, setPlanView] = usePlanView(tripId);
  const planView: PlanView = storedView ?? "cities";
  // Untouched (undefined) is not "all folded" (null): a trip's only city starts unfolded. It belongs to one trip.
  const [openChoice, setOpenChoice] = useState<{ tripId: string; open: string | null } | null>(null);
  const chosenOpen = openChoice && openChoice.tripId === tripId ? openChoice.open : undefined;
  const openStayId = resolveOpenStay(chosenOpen, stayList ?? [], selectedId);
  const onOpenStay = useCallback((id: string | null) => setOpenChoice({ tripId, open: id }), [tripId]);
  // The only city is unfolded because nothing was chosen; make that a choice so a second city does not fold it (also while the list is not mounted).
  const onlyStayId = stayList?.length === 1 ? stayList[0].id : null;
  useEffect(() => {
    if (chosenOpen === undefined && onlyStayId) onOpenStay(onlyStayId);
  }, [chosenOpen, onlyStayId, onOpenStay]);
  // A stay pin asks the plan to open that city; `nonce` lets the same pin be tapped again.
  const [revealStay, setRevealStay] = useState<{ stayId: string; nonce: number } | null>(null);
  const clearRevealStay = useCallback(() => setRevealStay(null), []);
  const panelId = useId();
  // Tab bar: Plan = sheet expanded over the map, Map = sheet at its peek (the map full-screen).
  const [sheetSnap, setSheetSnap] = useState<Snap>(view === "map" ? "peek" : "half");
  const [chatOpenRaw, setChatOpen] = useState(false);
  // The assistant needs the trip: when it goes away its launcher unmounts without a close event, so the chat counts as closed.
  const chatOpen = chatOpenRaw && data !== undefined;
  useEffect(() => {
    if (chatOpenRaw && data === undefined) setChatOpen(false);
  }, [chatOpenRaw, data]);
  // The stop detail open in the day sheet (the sheet unmounts while the chat is open, so the page keeps it for the chat view).
  const [openStopId, setOpenStopId] = useState<string | null>(null);
  const [stopRequest, setStopRequest] = useState<{ stopId: string; nonce: number } | null>(null);
  const clearStopRequest = useCallback(() => setStopRequest(null), []);
  // Where focus lands once the assistant opened a day or stop (the chat sheet unmounts the day sheet meanwhile).
  const [focusRequest, setFocusRequest] = useState<"day" | "stop" | null>(null);
  const clearFocusRequest = useCallback(() => setFocusRequest(null), []);
  // The day it was meant for is gone (or never loads): drop the request so it cannot fire on a later day.
  const focusDayGone = focusRequest !== null && dayList !== undefined && !dayList.some((d) => d.id === selectedId);
  useEffect(() => {
    if (focusDayGone) setFocusRequest(null);
  }, [focusDayGone]);
  const [plannerOpen, setPlannerOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [quickOpen, setQuickOpen] = useState(setup);
  const seenSetup = useRef(false);
  useEffect(() => {
    if (!setup || seenSetup.current) return;
    seenSetup.current = true;
    setQuickOpen(true);
    onSetupSeen?.();
  }, [setup, onSetupSeen]);
  const [importOpen, setImportOpen] = useState(importPlan);
  const fromMenu = useRef(false);
  // The chat covers the screen: the import sheet closes instead of reappearing behind it.
  useEffect(() => {
    if (!chatOpen) return;
    setImportOpen(false);
    fromMenu.current = false; // focus must not jump to More behind the chat
  }, [chatOpen]);
  const seenImport = useRef(false);
  useEffect(() => {
    if (!importPlan || seenImport.current) return;
    seenImport.current = true;
    setImportOpen(true);
    onSetupSeen?.();
  }, [importPlan, onSetupSeen]);
  const [deleteOpen, setDeleteOpen] = useState(false);
  // A sheet opened from the More menu returns focus to its button on close: the menu item that
  // opened it is gone by then, so the dialog's own opener is lost (focus would fall to BODY).
  const viaMenu = (open: () => void) => () => {
    fromMenu.current = true;
    open();
  };
  const menuSheetOpen = editOpen || quickOpen || importOpen || deleteOpen;
  useEffect(() => {
    if (menuSheetOpen || !fromMenu.current) return;
    fromMenu.current = false;
    document.querySelector<HTMLElement>(".trip-page .trip-overflow__trigger")?.focus();
  }, [menuSheetOpen]);
  // The route hint's button goes with the first added place: Quick setup then has no opener to return focus to.
  const hintOpener = useRef<Element | null>(null);
  useEffect(() => {
    if (quickOpen) return;
    const opener = hintOpener.current;
    hintOpener.current = null;
    if (!opener || opener.isConnected) return;
    document.querySelector<HTMLElement>('.trip-page .itinerary__switch [aria-pressed="true"]')?.focus();
  }, [quickOpen]);
  const navigate = useNavigate();
  const [inset, setInset] = useState<MapInset>({ bottom: 0, left: 0 });
  const [proposed, setProposed] = useState<MapMarker[]>([]);
  const [poiMarkers, setPoiMarkers] = useState<MapMarker[]>([]);
  const [pollMarkers, setPollMarkers] = useState<MapMarker[]>([]);
  const [chargerMarkers, setChargerMarkers] = useState<MapMarker[]>([]);
  const wishlist = useWishlist(tripId);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [wishId, setWishId] = useState<string | null>(null);
  // Warnings are computed by the server; offline the query answers with the last stored result.
  const issuesResult = useQuery(feasibilityQuery(tripId));
  const syncedLegs = useLegs(tripId);
  const originLegs = useOriginLegs(tripId);
  const legs = useMemo(
    () =>
      dayList && syncedLegs
        ? withPlaceholderLegs(dayList, syncedLegs, data?.vehicle_profile != null || data?.travel_style === "city_trip", data?.travel_style === "city_trip")
        : NO_LEGS,
    [dayList, syncedLegs, data?.vehicle_profile, data?.travel_style],
  );
  const client = useQueryClient();
  // A bulk write leaves pairs unrouted (the server routes 10 per call): fill them without user action.
  useAutoRecomputeLegs(
    tripId,
    legs.filter((l) => l.status === "uncomputed").length,
    online && data?.id === tripId && data.role !== "viewer",
  );
  useTripCheckInvalidation(tripId, data);
  // Local edits reach the server through sync; once the syncable outbox drains (quarantined and
  // conflicting entries do not count), the warnings are stale, so refetch them once.
  const pending = useSyncablePendingChanges();
  // The warnings may lag behind: edits wait offline for sync, or the list is the stored copy.
  const editsPending = !online && pending !== undefined && pending > 0;
  const warningsStale = editsPending || issuesResult.data?.fromCache === true;
  // The assistant takes the desktop panel and hides the header; its alerts then render in their own row.
  const headerHidden = desktop && chatOpen;
  const warningsHint = t(editsPending ? "page.warningsStale" : "page.warningsCached");
  const lastPending = useRef(pending);
  useEffect(() => {
    if (lastPending.current !== undefined && lastPending.current > 0 && pending === 0) {
      void client.invalidateQueries({ queryKey: feasibilityQuery(tripId).queryKey });
      void client.invalidateQueries({ queryKey: scheduleKeys(tripId) });
    }
    lastPending.current = pending;
  }, [pending, client, tripId]);
  const routingUnavailable = useRoutingUnavailable(tripId);
  const retry = useRetryLegs(tripId);
  const origin = data?.origin ?? null;
  // An imported GPX track replaces the opened day's planned legs on the map (online only; the plan stays while it loads).
  const selectedTrack = useDayTracks(tripId, selectedId && selected ? [selected.id] : NO_DAY_IDS).data[0];
  const routes = useMemo(
    () =>
      dayList
        ? dayRoutes({
            dayId: selected?.id ?? null,
            planned: routesFor(dayList, selected, legs),
            origin: originRoutes(dayList, selected, originLegs ?? [], origin),
            track: selectedTrack,
          })
        : [],
    [dayList, selected, legs, originLegs, origin, selectedTrack],
  );
  const homePins = useMemo(
    // eslint-disable-next-line react-hooks/exhaustive-deps -- marker names follow the active language
    () => (dayList ? homeMarkers(origin, selected, originLegs ?? [], transport) : []),
    [dayList, selected, originLegs, origin, transport, i18n.language],
  );
  const itineraryMarkers = useMemo(
    () => (dayList ? markersFor(dayList, selected) : []),
    [dayList, selected],
  );
  // Tapping a pin opens its city in the plan; from the peek the sheet rises to half so the card shows.
  const selectStay = useCallback((stayId: string) => {
    setSheetSnap((snap) => (snap === "peek" ? "half" : snap));
    setRevealStay({ stayId, nonce: Date.now() });
  }, []);
  // The day sheet is not mounted while a sheet covers it: its pins are display-only and no pin request waits for a later mount.
  const sheetMounted = Boolean(dayList && data) && !chatOpen && !plannerOpen && !importOpen;
  useEffect(() => {
    if (!sheetMounted) setRevealStay(null);
  }, [sheetMounted]);
  const stayPins = useMemo(
    () => (stayList ? stayMarkers(stayList, highlightedStay(planView, openStayId, activeStayId), sheetMounted ? selectStay : undefined) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- marker names follow the active language
    [stayList, planView, openStayId, activeStayId, selectStay, sheetMounted, i18n.language],
  );
  const fitBbox = useMemo(
    () => (data ? cityFitBbox(data.travel_style, stayList ?? [], selectedId, data.destination) : null),
    [data, stayList, selectedId],
  );
  // While a city is unfolded and no day is open the map frames that city; folding it frames the whole trip again.
  const focusBbox = useMemo(
    // A draft or import preview is framed instead (its markers are part of the usual fit), then the city again.
    () => (planView === "cities" && proposed.length === 0 ? openCityBbox(openStayId, selectedId, stayList ?? [], lodgingList ?? []) : null),
    [planView, openStayId, selectedId, stayList, lodgingList, proposed],
  );
  // The day view shows the lodging of the selected day; the overview shows every lodging.
  const lodgingPins = useMemo(
    () =>
      lodgingList
        ? lodgingMarkers(
            selected ? lodgingList.filter((l) => l.days.some((d) => d.id === selected.id)) : lodgingList,
          )
        : [],
    [lodgingList, selected],
  );
  const wishPins = useMemo(
    () => wishlistMarkers(wishlist ?? [], setWishId),
    [wishlist],
  );
  const markers = useMemo(
    () => mergeMarkers(wishPins, stayPins, lodgingPins, homePins, itineraryMarkers, proposed, poiMarkers, pollMarkers, chargerMarkers),
    [wishPins, stayPins, lodgingPins, homePins, itineraryMarkers, proposed, poiMarkers, pollMarkers, chargerMarkers],
  );
  // On desktop the shell owns the one map (it stays mounted across sections): hand it this screen's data.
  const mapOwner = useTripMapOwner();
  const publishMap = mapOwner?.publish;
  useEffect(() => {
    publishMap?.({ markers, routes, transport, inset, fitBbox, focusBbox });
  }, [publishMap, markers, routes, transport, inset, fitBbox, focusBbox]);
  useEffect(() => () => publishMap?.(null), [publishMap]);
  const dates = data && formatDateRange(data.start_date, data.end_date);
  const budget =
    data &&
    formatDailyBudget(data.daily_budget_minor, data.daily_budget_currency);

  return (
    <section className="trip-page" id={panelId} data-layout={desktop ? "desktop" : "phone"} data-expanded={panelExpanded ? "" : undefined}>
      {!mapOwner && <LazyTripMap markers={markers} routes={routes} transport={transport} inset={inset} fitBbox={fitBbox} focusBbox={focusBbox} />}
      {headerHidden && warningsStale && (
        <div className="trip-page__alerts">
          <p className="trip-page__hint">{warningsHint}</p>
        </div>
      )}
      <div className="trip-page__header" hidden={headerHidden}>
        {isPending && <div aria-busy="true" />}
        {missing && (
          <p role="alert" className="trips__notice">
            {t("page.loadFailed")}
          </p>
        )}
        {/* Phone: back, title and one overflow menu; the map stays visible. */}
        {!desktop && (
          <div className="trip-page__titlebar">
            <Link to="/" className="trip-page__up" aria-label={t("page.allTrips")} title={t("page.allTrips")}>
              <ChevronLeft size={22} strokeWidth={2} aria-hidden="true" />
            </Link>
            {data && (
              <>
                <h1 ref={titleRef} tabIndex={-1} className="trip-page__title trip-page__title--compact">{data.title}</h1>
                <TripHeaderMenu
                  tripId={tripId}
                  selectedDayId={selectedId}
                  sections
                  notifications
                  onEdit={viaMenu(() => setEditOpen(true))}
                  onQuickSetup={viaMenu(() => setQuickOpen(true))}
                  onImportPlan={viaMenu(() => setImportOpen(true))}
                  onDelete={viaMenu(() => setDeleteOpen(true))}
                />
              </>
            )}
          </div>
        )}
        {data && !canEditTrip(data) && (
          <p className="trip-page__viewonly">{t("page.viewOnly")}</p>
        )}
        {!desktop && data && warningsStale && (
          <p className="trip-page__hint">{warningsHint}</p>
        )}
        {desktop && data && (
          <>
            <div className="trip-page__titlebar">
              <h1 ref={titleRef} tabIndex={-1} className="trip-page__title">{data.title}</h1>
              <button
                type="button"
                className="trip-page__expand"
                aria-expanded={panelExpanded}
                aria-controls={panelId}
                aria-label={t(panelExpanded ? "page.collapsePanel" : "page.expandPanel")}
                onClick={() => setPanelExpanded(!panelExpanded)}
              >
                {panelExpanded ? <ChevronsLeft size={20} strokeWidth={2} aria-hidden="true" /> : <ChevronsRight size={20} strokeWidth={2} aria-hidden="true" />}
              </button>
              <NotificationBell inline />
              <TripHeaderMenu
                tripId={tripId}
                selectedDayId={selectedId}
                onQuickSetup={viaMenu(() => setQuickOpen(true))}
                onImportPlan={viaMenu(() => setImportOpen(true))}
              />
            </div>
            <div className="trip-page__details">
              <p className="trip-page__meta">
                {[data.destination?.name, dates, STYLE_LABEL[data.travel_style], budget]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              {warningsStale && !headerHidden && (
                <p className="trip-page__hint">{warningsHint}</p>
              )}
              {canEditTrip(data) && (
                <div className="trip-page__tools">
                  <button
                    type="button"
                    className="trip-page__back trip-page__action"
                    onClick={() => setEditOpen(true)}
                  >
                    {t("page.edit")}
                  </button>
                  {data.role === "owner" && (
                    <button
                      type="button"
                      className="trip-page__back trip-page__action trip-page__action--danger"
                      onClick={() => setDeleteOpen(true)}
                    >
                      {t("page.delete")}
                    </button>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
      {editOpen && data && <CreateTripSheet trip={data} onClose={() => setEditOpen(false)} />}
      {quickOpen && data && canEditTrip(data) && (
        <QuickSetupSheet
          tripId={tripId}
          onClose={() => setQuickOpen(false)}
          onDone={() => {
            // Back on the Plan tab with the first day open.
            setSheetSnap("half");
            setSelectedId(dayList?.[0]?.id ?? null);
          }}
        />
      )}
      {deleteOpen && (
        <ConfirmDialog
          title={t("page.deleteTitle")}
          message={t("page.deleteMessage")}
          confirmLabel={t("page.deleteConfirm")}
          onCancel={() => setDeleteOpen(false)}
          onConfirm={() => {
            setDeleteOpen(false);
            void writeDeleteTrip(db, tripId).then(() => navigate({ to: "/" }), () => undefined);
          }}
        />
      )}
      {data && (
        <AssistantLauncher
          tripId={tripId}
          role={data.role}
          selectedDayId={selectedId}
          selectedStopId={openStopId}
          backTo={desktop ? "trip" : sheetSnap === "peek" ? "map" : "plan"}
          onOpenChange={setChatOpen}
          onOpenDay={(dayId, stopId) => {
            setSelectedId(dayId);
            setSheetSnap("half");
            setStopRequest(stopId ? { stopId, nonce: Date.now() } : null);
            setFocusRequest(stopId ? "stop" : "day");
          }}
        />
      )}
      {data && (
        <PlannerLauncher
          tripId={tripId}
          role={data.role}
          hidden={chatOpen || importOpen}
          onOpenChange={setPlannerOpen}
          onPreview={setProposed}
        />
      )}
      {data && importOpen && !chatOpen && (
        <ImportSheet
          tripId={tripId}
          canEdit={canEditTrip(data)}
          onClose={() => setImportOpen(false)}
          onPreview={setProposed}
        />
      )}
      {data && !chatOpen && !plannerOpen && !importOpen && (
        <WishlistPinLayer
          itemId={wishId}
          items={wishlist ?? []}
          days={dayList ?? []}
          stays={stayList ?? []}
          startDate={data.start_date}
          canEdit={canEditTrip(data)}
          onClose={() => setWishId(null)}
          onItemGone={() => titleRef.current?.focus({ preventScroll: true })}
        />
      )}
      {sheetMounted && dayList && data && (
        <DaySheet
          tripId={tripId}
          days={dayList}
          selectedId={selectedId}
          onSelect={setSelectedId}
          canEdit={canEditTrip(data)}
          role={data.role}
          legs={legs}
          travelStyle={data.travel_style}
          issues={issuesResult.data ?? []}
          issuesFetchedAt={issuesResult.data?.fromCache ? undefined : issuesResult.data?.requestedAt}
          dailyBudget={
            data && data.daily_budget_minor !== null && data.daily_budget_currency
              ? { minor: data.daily_budget_minor, currency: data.daily_budget_currency }
              : null
          }
          onRetryLegs={() => retry.mutate()}
          retryingLegs={retry.isPending}
          routingUnavailable={routingUnavailable}
          onPoiMarkers={setPoiMarkers}
          onChargerMarkers={setChargerMarkers}
          onPollMarkers={setPollMarkers}
          onInsetChange={setInset}
          snap={sheetSnap}
          onSnapChange={setSheetSnap}
          openStopRequest={stopRequest}
          onOpenStopHandled={clearStopRequest}
          focusRequest={focusRequest}
          onFocusHandled={clearFocusRequest}
          onOpenStopChange={setOpenStopId}
          onStayInView={setActiveStayId}
          planView={planView}
          onPlanViewChange={setPlanView}
          openStayId={openChoice && openChoice.tripId === tripId ? openChoice.open : undefined}
          onOpenStay={onOpenStay}
          revealStay={revealStay}
          onRevealHandled={clearRevealStay}
          onQuickSetup={canEditTrip(data) ? () => {
            hintOpener.current = document.activeElement?.closest(".route-hint") ? document.activeElement : null;
            setQuickOpen(true);
          } : undefined}
          expanded={panelExpanded}
          aboveBar
        />
      )}
      {!chatOpen && !plannerOpen && !importOpen && (
        <TabBar
          tripId={tripId}
          active={sheetSnap === "peek" ? "map" : "plan"}
          onSheetTab={(tab) => {
            // Plan keeps a sheet the user already opened further; it only expands from the peek.
            if (tab === "map") setSheetSnap("peek");
            else if (sheetSnap === "peek") setSheetSnap("half");
          }}
        />
      )}
    </section>
  );
}
