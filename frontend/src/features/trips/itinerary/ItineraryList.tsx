import { Fragment, type ReactNode, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type Day, type Issue, type Lodging, type OriginLeg, type PlaceBrief, type Stay, type TravelStyle } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import type { TransportRow } from "../../bookings/transport";
import { hasLegBadges, LegBadges } from "../day/DriveLegRow";
import { rowLabel } from "../day/DayTransport";
import { PlusIcon } from "../day/icons";
import type { LodgingPickerMode } from "../day/LodgingPicker";
import { dateOfPosition, gapDefaults, type TransportDefaults } from "../day/transportDefaults";
import type { useDayEdits } from "../day/useDayEdits";
import { computeReadiness, gapBounds, transferRows } from "../plan/readiness";
import { ReadinessLine } from "../plan/ReadinessLine";
import { useActiveStay } from "./activeStay";
import { dateAt, dayMeta } from "./dayMeta";
import { DayRow } from "./DayRow";
import { AddStay, DeleteStayDialog } from "./stayDialogs";
import { StaySection } from "./StaySection";
import { TransferBar, transferItems } from "./TransferBar";
import "./itinerary.css";

interface Props {
  stays: Stay[];
  /** All days of the trip in order: a day's number is its index here. */
  days: Day[];
  startDate: string | null;
  canEdit: boolean;
  edits: ReturnType<typeof useDayEdits>;
  /** Place search is biased to this point (the trip destination). */
  near: [number, number] | null;
  /** City trips search only cities and areas for a stay. */
  travelStyle?: TravelStyle;
  /** The one open day (null: none). */
  selectedId: string | null;
  /** Opens a day, or closes it with null. */
  onSelect: (dayId: string | null) => void;
  issues: Issue[];
  /** The opened day's content; rendered under its row. */
  renderOpenDay?: (day: Day) => ReactNode;
  /** The trip's lodgings; each is listed under the stay of its first day. */
  lodgings?: Lodging[];
  /** Transport rows per day id (see useTransportByDay); days outside a stay that have some are travel days. */
  transport?: Map<string, TransportRow[]>;
  /** Where the trip starts and ends; shown as a first "Start" and a last "Back" row (none: no rows). */
  origin?: PlaceBrief | null;
  /** The synced legs from and back to the origin; their unpaved and ferry badges show on the Start and Back rows. */
  originLegs?: OriginLeg[];
  /** Opens Add transport with these defaults (editors only; viewers get no buttons). */
  onAddTransport?: (defaults: TransportDefaults) => void;
  /** Opens the lodging picker (editors only; viewers get no buttons). */
  onLodging?: (request: { mode: LodgingPickerMode; stay: Stay; lodging?: Lodging }) => void;
  /** The stay whose section is in view changed (null: none); the map highlights it. */
  onStayInView?: (stayId: string | null) => void;
  /** Opens Quick setup (editors only; none: no entry). */
  onQuickSetup?: () => void;
}

/**
 * The whole trip as one list: the readiness line, then each stay as a section with its day rows, travel days,
 * days without a stay and the origin rows. Exactly one day is open; it shows its content in place.
 */
export function ItineraryList({ stays, days, startDate, canEdit, edits, near, travelStyle, selectedId, onSelect, issues, renderOpenDay, lodgings = [], transport, onLodging, onAddTransport, origin = null, originLegs, onStayInView, onQuickSetup }: Props) {
  const { t } = useTranslation("day");
  const { t: tTrips } = useTranslation("trips");
  const [lowering, setLowering] = useState<Stay | null>(null);
  const [deleting, setDeleting] = useState<Stay | null>(null);
  // The day Add day created: its row scrolls into view once, whenever it first shows.
  const [created, setCreated] = useState<string | null>(null);
  const city = travelStyle === "city_trip";
  const root = useRef<HTMLDivElement>(null);
  useActiveStay(root, stays.map((s) => s.id), onStayInView);
  const readiness = computeReadiness({ days, stays, transport: transport ?? new Map(), origin, startDate });
  const shown = new Set(stays.flatMap((s) => s.days.map((d) => d.id)));
  // With stays, days of no stay (or of a stay whose place is not on this device) stay reachable here.
  const unplaced = days.filter((d) => !shown.has(d.id));
  // A day outside any stay with transport is a travel day: listed in trip order between the stays.
  const travel = stays.length > 0 ? unplaced.filter((d) => !d.stay_id && (transport?.get(d.id)?.length ?? 0) > 0) : [];
  const loose = unplaced.filter((d) => !travel.includes(d));
  const firstPosition = (stay: Stay) => Math.min(...stay.days.map((d) => d.position), Number.POSITIVE_INFINITY);
  const travelBefore = (stay: Stay | null) =>
    travel.filter((d) => {
      const next = stays.filter((s) => s.days.length > 0 && firstPosition(s) > d.position).sort((a, b) => firstPosition(a) - firstPosition(b))[0];
      return (next ?? null) === stay;
    });

  const row = (d: Day, noStay = false) => {
    // Without any stay a day is just "Day N"; "no stay" only tells days apart from the stays' days.
    noStay = noStay && stays.length > 0;
    const index = days.findIndex((x) => x.id === d.id);
    const open = d.id === selectedId;
    return (
      <DayRow
        key={d.id}
        day={d}
        number={index + 1}
        date={startDate ? dateAt(startDate, index) : null}
        meta={dayMeta(d, issues, canEdit)}
        noStay={noStay}
        open={open}
        scrollRequest={d.id === created}
        onScrolled={() => setCreated(null)}
        onToggle={() => onSelect(open ? null : d.id)}
      >
        {open ? renderOpenDay?.(d) : null}
      </DayRow>
    );
  };

  const travelSection = (stay: Stay | null) => {
    const list = travelBefore(stay);
    return list.length === 0 ? null : (
      <section key={`travel-${stay?.id ?? "end"}`} className="stay stay--travel" role="group" aria-label={t("transport.travelDays")}>
        <h3 className="stay__name">{t("transport.travelDays")}</h3>
        <ul className="itinerary__days">
          {list.map((d) => (
            <Fragment key={d.id}>
              {row(d, true)}
              <li className="day-row__transport stay__meta">
                {(transport?.get(d.id) ?? []).map((r) => (
                  <span key={`${r.booking.id}-${r.role}`}>{rowLabel(t, r)}{r.role !== "overnight" && r.number ? ` · ${r.number}` : ""}</span>
                ))}
              </li>
            </Fragment>
          ))}
        </ul>
      </section>
    );
  };

  function lower(stay: Stay) {
    const last = stay.days[stay.days.length - 1];
    if (last && last.stops.length > 0) setLowering(stay);
    else void edits.setNights(stay.id, stay.nights - 1);
  }

  // The transfer before `next` (null: after the last stay): booked transport, or a warning with Add for editors.
  const transfer = (next: Stay | null) => {
    const { from, to } = gapBounds(stays, next);
    // Without an origin there is no transfer before the first stay or after the last one (as computeReadiness has no gap).
    if (!origin && (from === null || to === null)) return null;
    // City and backpacking trips offer cheap-transport links between two stays (not to or from the origin), dated on the next stay's first day.
    const betweenStays = from !== null && to !== null && (travelStyle === "city_trip" || travelStyle === "backpacking");
    return (
      <TransferBar
        cheapTransport={betweenStays ? { date: dateOfPosition(startDate, to) } : undefined}
        items={transferItems(transferRows(days, transport ?? new Map(), stays, next), days, startDate)}
        defaults={gapDefaults(stays, next, origin, startDate)}
        canEdit={canEdit}
        onAdd={onAddTransport}
      />
    );
  };

  const originRow = (kind: "start" | "end") => {
    const leg = originLegs?.find((l) => l.origin_end === kind);
    return origin && (
      <section className="stay stay--origin" role="group" aria-label={t(`origin.${kind}`, { place: origin.name })}>
        <h3 className="stay__name">{t(`origin.${kind}`, { place: origin.name })}</h3>
        {hasLegBadges(leg) && (
          <p className="stay__legbadges">
            <LegBadges unpavedM={leg?.unpaved_m} hasFerry={leg?.has_ferry} />
          </p>
        )}
        {stays.some((s) => s.days.length > 0) && transfer(kind === "start" ? (stays.find((s) => s.days.length > 0) ?? null) : null)}
      </section>
    );
  };

  const stayOfDay = (id: string) => stays.find((s) => s.days.some((d) => d.id === id));

  return (
    <div className="itinerary" ref={root}>
      <ReadinessLine
        readiness={readiness}
        canEdit={canEdit}
        onAddLodging={onLodging ? (nights) => {
          const stay = stayOfDay(nights.first);
          if (stay) onLodging({ mode: "add", stay });
        } : undefined}
        onAddTransport={onAddTransport}
        onSetUp={canEdit ? onQuickSetup : undefined}
      />
      {originRow("start")}
      {stays.map((stay, i) => (
        <Fragment key={stay.id}>
          {stay.days.length > 0 && gapBounds(stays, stay).from !== null && transfer(stay)}
          {travelSection(stay)}
          <StaySection
            stay={stay}
            number={i + 1}
            days={days}
            startDate={startDate}
            isFirst={i === 0}
            isLast={i === stays.length - 1}
            canEdit={canEdit}
            city={city}
            lodgings={lodgings.filter((l) => l.days[0]?.stay_id === stay.id)}
            onFewer={() => lower(stay)}
            onMore={() => void edits.setNights(stay.id, stay.nights + 1)}
            onMove={(to) => void edits.moveStay(stay.id, to === "up" ? i - 1 : i + 1)}
            onDelete={() => setDeleting(stay)}
            onLodging={onLodging}
            onRemoveLodging={(id) => void edits.removeLodging(id)}
          >
            {stay.days.map((d) => row(d))}
          </StaySection>
        </Fragment>
      ))}

      {travelSection(null)}

      {loose.length > 0 && (
        <section className="stay" role="group" aria-label={t("stay.other")}>
          <h3 className="stay__name">{t("stay.other")}</h3>
          <ul className="itinerary__days">{loose.map((d) => row(d, true))}</ul>
        </section>
      )}

      {originRow("end")}

      {canEdit && (
        <button type="button" className="lodging-list__add" onClick={() => void edits.newDay().then((id) => {
          if (!id) return;
          setCreated(id);
          onSelect(id);
        })}>
          <PlusIcon />
          {t("sheet.addDay")}
        </button>
      )}

      {canEdit && onQuickSetup && stays.length > 0 && loose.length > 0 && (
        <button type="button" className="lodging-list__add" onClick={onQuickSetup}>
          {tTrips("page.quickSetup")}
        </button>
      )}

      {canEdit && <AddStay near={near} onAdd={(place, nights) => void edits.addStay(place, nights)} />}

      {lowering && (
        <ConfirmDialog
          title={t("stay.fewerTitle", { place: lowering.place.name })}
          message={t("stay.fewerMessage", { count: lowering.days[lowering.days.length - 1]?.stops.length ?? 0 })}
          confirmLabel={t("stay.removeNight")}
          onCancel={() => setLowering(null)}
          onConfirm={() => {
            void edits.setNights(lowering.id, lowering.nights - 1);
            setLowering(null);
          }}
        />
      )}

      {deleting && (
        <DeleteStayDialog
          stay={deleting}
          onCancel={() => setDeleting(null)}
          onDelete={(deleteDays) => {
            void edits.removeStay(deleting.id, deleteDays);
            setDeleting(null);
          }}
        />
      )}
    </div>
  );
}
