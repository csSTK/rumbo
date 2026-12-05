import { useTripCheckInvalidation } from "./useTripCheckInvalidation";
import { useAutoRecomputeLegs } from "./useAutoRecomputeLegs";
import { useRoutingUnavailable } from "./routingStatus";
import { useRetryLegs } from "./useRetryLegs";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronUp } from "lucide-react";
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
import { useDays, useLegs, useOriginLegs, useStays, useSyncablePendingChanges, useTrip } from "./hooks";
import { lodgingMarkers, mergeMarkers, stayMarkers } from "./mergeMarkers";
import { useWishlist } from "../wishlist/hooks";
import { wishlistMarkers } from "../wishlist/wishlistMarkers";
import { WishlistPinLayer } from "../wishlist/WishlistPinLayer";
import { pickToday } from "./today/pickToday";
import { usePlaceZones, usePlacesSynced } from "./today/usePlaceZones";
import { DaySheet } from "./day/DaySheet";
import type { Snap } from "./day/sheetSnap";
import { TabBar } from "./TabBar";
import { AssistantLauncher } from "../assistant/AssistantLauncher";
import { PlannerLauncher } from "../planner/PlannerLauncher";
import { ConfirmDialog } from "./ConfirmDialog";
import { CreateTripSheet } from "./CreateTripSheet";
import { readLodgings, writeDeleteTrip } from "./local";
import { db } from "../../shared/offline/db";
import { useLive } from "../../shared/offline/useLive";
import { OfflineMapControl } from "./OfflineMapControl";
import { ShareDialog } from "../sharing/ShareDialog";
import { withPlaceholderLegs } from "./day/stats";
import { ExportMenu } from "../export/ExportMenu";
import { TripOverflowMenu } from "./TripOverflowMenu";
import { cityFitBbox } from "./cityFit";
import { NO_LEGS, markersFor, routesFor } from "./mapData";
import { useTripMapOwner } from "./TripMapContext";
import { homeMarkers, originRoutes } from "./originRoutes";
import { useHeaderCollapsed } from "./headerCollapse";
import "./trips.css";

/** Trip page: full-bleed map with the trip header floating above; day view in the glass sheet. */
export function TripPage({
  tripId,
  onOpenToday,
  overview = false,
  view,
}: {
  tripId: string;
  /** Called once when today falls within the trip dates (the router opens Today). */
  onOpenToday?: () => void;
  /** Set when the user came back from Today: stay on the overview. */
  overview?: boolean;
  /** Set when arriving from another tab-bar screen's Map tab: start with the sheet at its peek. */
  view?: "map";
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
    if (overview || !onOpenToday) return;
    if (pickToday(data, dayList, new Date(), zones).status === "today") onOpenToday();
  }, [tripId, data, dayList, zones, placesSynced, overview, onOpenToday]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = dayList?.find((d) => d.id === selectedId) ?? null;
  // Flights, trains, buses and ferries between known places: the selected day's, or all in the overview.
  const transport = useTransportLines(tripId, data, selected);
  const online = useOnlineStatus();
  const desktop = useDesktopLayout();
  // Phone only: the header can shrink to its title bar so the map shows (one choice for every trip).
  const [headerCollapsed, setHeaderCollapsed] = useHeaderCollapsed();
  // Only once the trip has loaded: the toggle (and "All trips") must stay reachable while it is pending or failed.
  const collapsed = !desktop && headerCollapsed && !!data;
  const navId = useId();
  const detailsId = useId();
  // Tab bar: Plan = sheet expanded over the map, Map = sheet at its peek (the map full-screen).
  const [sheetSnap, setSheetSnap] = useState<Snap>(view === "map" ? "peek" : "half");
  const [chatOpen, setChatOpen] = useState(false);
  // The stop detail open in the day sheet (the sheet unmounts while the chat is open, so the page keeps it for the chat view).
  const [openStopId, setOpenStopId] = useState<string | null>(null);
  const [stopRequest, setStopRequest] = useState<{ stopId: string; nonce: number } | null>(null);
  const clearStopRequest = useCallback(() => setStopRequest(null), []);
  const [plannerOpen, setPlannerOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const navigate = useNavigate();
  const [inset, setInset] = useState<MapInset>({ bottom: 0, left: 0 });
  const [proposed, setProposed] = useState<MapMarker[]>([]);
  const [poiMarkers, setPoiMarkers] = useState<MapMarker[]>([]);
  const [pollMarkers, setPollMarkers] = useState<MapMarker[]>([]);
  const [chargerMarkers, setChargerMarkers] = useState<MapMarker[]>([]);
  const wishlist = useWishlist(tripId);
  const [wishId, setWishId] = useState<string | null>(null);
  // Warnings are computed by the server, so they are fetched online only (offline: last result).
  const issuesResult = useQuery({ ...feasibilityQuery(tripId), enabled: online });
  const syncedLegs = useLegs(tripId);
  const originLegs = useOriginLegs(tripId);
  const legs = useMemo(
    () =>
      dayList && syncedLegs
        ? withPlaceholderLegs(dayList, syncedLegs, data?.vehicle_profile != null || data?.travel_style === "city_trip")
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
  const routes = useMemo(
    () =>
      dayList
        ? [...routesFor(dayList, selected, legs), ...originRoutes(dayList, selected, originLegs ?? [], origin)]
        : [],
    [dayList, selected, legs, originLegs, origin],
  );
  const homePins = useMemo(
    // eslint-disable-next-line react-hooks/exhaustive-deps -- marker names follow the active language
    () => (dayList ? homeMarkers(origin, selected, originLegs ?? []) : []),
    [dayList, selected, originLegs, origin, i18n.language],
  );
  const itineraryMarkers = useMemo(
    () => (dayList ? markersFor(dayList, selected) : []),
    [dayList, selected],
  );
  const stayPins = useMemo(
    () => (stayList ? stayMarkers(stayList) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- marker names follow the active language
    [stayList, i18n.language],
  );
  const fitBbox = useMemo(
    () => (data ? cityFitBbox(data.travel_style, stayList ?? [], selectedId, data.destination) : null),
    [data, stayList, selectedId],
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
  // The offline corridor covers the whole trip, whichever day is selected.
  const tripRoutes = useMemo(
    () => (dayList ? routesFor(dayList, null, legs) : []),
    [dayList, legs],
  );
  const tripPoints = useMemo(
    () => (dayList ? markersFor(dayList, null).map((m) => m.lngLat) : []),
    [dayList],
  );
  // On desktop the shell owns the one map (it stays mounted across sections): hand it this screen's data.
  const mapOwner = useTripMapOwner();
  const publishMap = mapOwner?.publish;
  useEffect(() => {
    publishMap?.({ markers, routes, transport, inset, fitBbox });
  }, [publishMap, markers, routes, transport, inset, fitBbox]);
  useEffect(() => () => publishMap?.(null), [publishMap]);
  const dates = data && formatDateRange(data.start_date, data.end_date);
  const budget =
    data &&
    formatDailyBudget(data.daily_budget_minor, data.daily_budget_currency);

  const offlineMap = (
    <OfflineMapControl
      tripId={tripId}
      routes={tripRoutes}
      points={tripPoints}
      ready={dayList !== undefined && syncedLegs !== undefined}
    />
  )

  return (
    <section className="trip-page" data-layout={desktop ? "desktop" : "phone"}>
      {!mapOwner && <LazyTripMap markers={markers} routes={routes} transport={transport} inset={inset} fitBbox={fitBbox} />}
      <div className="trip-page__header" data-collapsed={collapsed ? "" : undefined}>
        {!desktop && (
        <div className="trip-page__nav" id={navId} hidden={collapsed}>
          <Link to="/" className="trip-page__back">
            {t("page.allTrips")}
          </Link>
          <Link to="/trips/$tripId/today" params={{ tripId }} className="trip-page__back">
            {t("page.today")}
          </Link>
          <Link
            to="/trips/$tripId/members"
            params={{ tripId }}
            className="trip-page__back"
          >
            {t("page.members")}
          </Link>
          {data?.role === "owner" && (
            <button
              type="button"
              className="trip-page__back trip-page__action"
              disabled={!online}
              title={online ? undefined : t("page.shareOffline")}
              onClick={() => setShareOpen(true)}
            >
              {t("page.share")}
            </button>
          )}
          <Link
            to="/trips/$tripId/checklist"
            params={{ tripId }}
            className="trip-page__back"
          >
            {t("page.checklist")}
          </Link>
          <Link
            to="/trips/$tripId/wishlist"
            params={{ tripId }}
            className="trip-page__back"
          >
            {t("page.wishlist")}
          </Link>
          <Link
            to="/trips/$tripId/story"
            params={{ tripId }}
            className="trip-page__back"
          >
            {t("page.story")}
          </Link>
        </div>
        )}
        {isPending && <div aria-busy="true" />}
        {missing && (
          <p role="alert" className="trips__notice">
            {t("page.loadFailed")}
          </p>
        )}
        {data && (
          <>
            <div className="trip-page__titlebar">
              <h1 className="trip-page__title">{data.title}</h1>
              {desktop ? (
                <TripOverflowMenu
                  tripId={tripId}
                  selectedDayId={selectedId}
                  isOwner={data.role === "owner"}
                  online={online}
                  onShare={() => setShareOpen(true)}
                >
                  {offlineMap}
                </TripOverflowMenu>
              ) : (
                <>
                  {!collapsed && <ExportMenu tripId={tripId} selectedDayId={selectedId} compact />}
                  <button
                    type="button"
                    className="trip-page__collapse"
                    aria-expanded={!collapsed}
                    aria-controls={`${navId} ${detailsId}`}
                    aria-label={t(collapsed ? "page.expandHeader" : "page.collapseHeader")}
                    onClick={() => setHeaderCollapsed(!collapsed)}
                  >
                    <ChevronUp size={20} strokeWidth={2} aria-hidden="true" />
                  </button>
                </>
              )}
            </div>
            <div className="trip-page__details" id={detailsId} hidden={collapsed}>
            <p className="trip-page__meta">
              {[data.destination?.name, dates, STYLE_LABEL[data.travel_style], budget]
                .filter(Boolean)
                .join(" · ")}
            </p>
            {!online && pending !== undefined && pending > 0 && (
              <p className="trip-page__hint">
                {t("page.warningsStale")}
              </p>
            )}
            {data.role !== "viewer" && (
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
            {!desktop && offlineMap}
            </div>
          </>
        )}
      </div>
      {editOpen && data && <CreateTripSheet trip={data} onClose={() => setEditOpen(false)} />}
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
      {shareOpen && <ShareDialog tripId={tripId} hasOrigin={data?.origin_place_id != null} onClose={() => setShareOpen(false)} />}
      {data && (
        <AssistantLauncher
          tripId={tripId}
          role={data.role}
          selectedDayId={selectedId}
          selectedStopId={openStopId}
          onOpenChange={setChatOpen}
          onOpenDay={(dayId, stopId) => {
            setSelectedId(dayId);
            setSheetSnap("half");
            setStopRequest(stopId ? { stopId, nonce: Date.now() } : null);
          }}
        />
      )}
      {data && (
        <PlannerLauncher
          tripId={tripId}
          role={data.role}
          hidden={chatOpen}
          onOpenChange={setPlannerOpen}
          onPreview={setProposed}
        />
      )}
      {data && !chatOpen && !plannerOpen && (
        <WishlistPinLayer
          itemId={wishId}
          items={wishlist ?? []}
          days={dayList ?? []}
          stays={stayList ?? []}
          startDate={data.start_date}
          canEdit={data.role !== "viewer"}
          onClose={() => setWishId(null)}
        />
      )}
      {dayList && data && !chatOpen && !plannerOpen && (
        <DaySheet
          tripId={tripId}
          days={dayList}
          selectedId={selectedId}
          onSelect={setSelectedId}
          canEdit={data?.role !== "viewer" && data !== undefined}
          role={data.role}
          legs={legs}
          travelStyle={data.travel_style}
          issues={issuesResult.data ?? []}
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
          onOpenStopChange={setOpenStopId}
          aboveBar
        />
      )}
      {!chatOpen && !plannerOpen && (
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
