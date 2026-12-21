import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { RowMenu, type RowMenuItem } from "../../shared/ui/RowMenu";
import { Sheet } from "../../shared/ui/Sheet";
import { type Stay, formatDateRange } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { MinusIcon, PlusIcon } from "./day/icons";
import { useDayEdits } from "./day/useDayEdits";
import { useCanEdit, useDays, useStays, useTrip } from "./hooks";
import { AddStay, DeleteStayDialog } from "./itinerary/stayDialogs";
import { MAX_STAY_NIGHTS } from "./local";
import { stayRanges } from "./quickSetup";
import "./day/day.css";
import "./quick-setup.css";

interface Props {
  tripId: string;
  /** Closes the sheet (Done, Escape, backdrop or swipe down). */
  onClose: () => void;
  /** Called when the user taps Done, before `onClose`. */
  onDone?: () => void;
}

/**
 * Quick setup: which places, how many nights each, in order. Only stays are edited, through the same
 * local-first writers as the stay list (`useDayEdits`, so online and offline alike and with the same
 * day-fill and trip end-date rules). Lodgings, stops, transport and budget are not touched here.
 * Viewers get nothing.
 */
export function QuickSetupSheet({ tripId, onClose, onDone }: Props) {
  const { t } = useTranslation("trips");
  const canEdit = useCanEdit(tripId);
  const trip = useTrip(tripId).data;
  const stays = useStays(tripId);
  const days = useDays(tripId);
  const edits = useDayEdits(tripId);
  const [lowering, setLowering] = useState<Stay | null>(null);
  const [deleting, setDeleting] = useState<Stay | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const moreRefs = useRef(new Map<string, HTMLButtonElement>());
  const fewerRefs = useRef(new Map<string, HTMLButtonElement>());
  // A stepper button that disables itself at the limit hands focus to its partner once the new count shows.
  const handoff = useRef<{ id: string; from: "fewer" | "more" } | null>(null);
  useEffect(() => {
    const h = handoff.current;
    if (!h) return;
    const stay = stays?.find((s) => s.id === h.id);
    if (!stay) {
      handoff.current = null;
      return;
    }
    const own = (h.from === "fewer" ? fewerRefs : moreRefs).current.get(h.id);
    if (!own?.disabled) return; // the write has not landed (or failed): nothing to hand over
    handoff.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active !== own) return; // the user moved on meanwhile
    (h.from === "fewer" ? moreRefs : fewerRefs).current.get(h.id)?.focus();
  }, [stays]);

  // The place whose removal was confirmed and the menu buttons around it, so focus can land next to the gap once it is gone.
  const triggerRefs = useRef(new Map<string, HTMLButtonElement>());
  const removed = useRef<{ id: string; around: string[] } | null>(null);
  useEffect(() => {
    const gone = removed.current;
    if (!gone || stays?.some((s) => s.id === gone.id)) return;
    removed.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    const target = gone.around.map((id) => triggerRefs.current.get(id)).find(Boolean) ?? searchRef.current;
    target?.focus();
  }, [stays]);

  if (!canEdit || !trip || !stays || !days) return null;

  const ranges = stayRanges(stays, days, trip.start_date);
  const anchor = stays.at(-1)?.place ?? trip.destination;
  const near: [number, number] | null = anchor ? [anchor.longitude, anchor.latitude] : null;
  const placedNights = stays.reduce((n, s) => n + s.days.length, 0);
  const open = Math.max(days.length - placedNights, 0);

  function lower(stay: Stay) {
    const last = stay.days[stay.days.length - 1];
    if (last && last.stops.length > 0) {
      setLowering(stay);
      return;
    }
    if (stay.nights - 1 <= 1) handoff.current = { id: stay.id, from: "fewer" };
    void edits.setNights(stay.id, stay.nights - 1);
  }

  function raise(stay: Stay) {
    if (stay.nights + 1 >= MAX_STAY_NIGHTS) handoff.current = { id: stay.id, from: "more" };
    void edits.setNights(stay.id, stay.nights + 1);
  }

  function menu(stay: Stay, i: number, count: number): RowMenuItem[] {
    const items: RowMenuItem[] = [];
    if (i > 0) items.push({ key: "up", label: t("quickSetup.moveUp"), onSelect: () => void edits.moveStay(stay.id, i - 1) });
    if (i < count - 1) items.push({ key: "down", label: t("quickSetup.moveDown"), onSelect: () => void edits.moveStay(stay.id, i + 1) });
    items.push({ key: "remove", label: t("quickSetup.remove"), onSelect: () => setDeleting(stay) });
    return items;
  }

  function done() {
    onDone?.();
    onClose();
  }

  return (
    <Sheet label={t("quickSetup.title")} onClose={onClose} initialFocus={stays.length === 0 ? searchRef : undefined}>
      <div className="quick-setup">
        <header className="quick-setup__head">
          <h2 className="sheet__title">{t("quickSetup.title")}</h2>
          <p className="sheet__text">{t("quickSetup.intro")}</p>
        </header>

        {stays.length === 0 ? (
          <p className="quick-setup__empty">{t("quickSetup.empty")}</p>
        ) : (
          <ol className="quick-setup__list">
            {stays.map((stay, i) => {
              const range = ranges.get(stay.id);
              const dates = range?.start && range.end ? formatDateRange(range.start, range.end) : null;
              return (
                <li key={stay.id} className="quick-setup__row">
                  <span className="quick-setup__number" aria-hidden="true">
                    {i + 1}
                  </span>
                  <div className="quick-setup__text">
                    <span className="quick-setup__name">{stay.place.name}</span>
                    <span className="quick-setup__meta">{dates ?? t("quickSetup.nights", { count: stay.nights })}</span>
                  </div>
                  <div className="quick-setup__stepper" role="group" aria-label={t("quickSetup.stepper", { place: stay.place.name })}>
                    <button
                      type="button"
                      className="quick-setup__icon"
                      ref={(el) => void (el ? fewerRefs.current.set(stay.id, el) : fewerRefs.current.delete(stay.id))}
                      aria-label={t("quickSetup.fewer", { place: stay.place.name })}
                      disabled={stay.nights <= 1}
                      onClick={() => lower(stay)}
                    >
                      <MinusIcon />
                    </button>
                    <span className="quick-setup__count">{stay.nights}</span>
                    <button
                      type="button"
                      className="quick-setup__icon"
                      ref={(el) => void (el ? moreRefs.current.set(stay.id, el) : moreRefs.current.delete(stay.id))}
                      aria-label={t("quickSetup.more", { place: stay.place.name })}
                      disabled={stay.nights >= MAX_STAY_NIGHTS}
                      onClick={() => raise(stay)}
                    >
                      <PlusIcon />
                    </button>
                  </div>
                  <RowMenu label={t("quickSetup.moreActions", { place: stay.place.name })} items={menu(stay, i, stays.length)} triggerRef={(el) => void (el ? triggerRefs.current.set(stay.id, el) : triggerRefs.current.delete(stay.id))} />
                </li>
              );
            })}
          </ol>
        )}

        <AddStay inputRef={searchRef} near={near} onAdd={(place, nights) => void edits.addStay(place, nights)} />

        {edits.failed && (
          <p role="alert" className="day-sheet__notice">
            {t("quickSetup.failed")}
          </p>
        )}

        <footer className="quick-setup__footer">
          <p className="quick-setup__total" aria-live="polite">
            {days.length === 0 ? "" : open === 0 ? t("quickSetup.allPlaced", { count: days.length }) : t("quickSetup.status", { count: days.length, placed: placedNights, open })}
          </p>
          <button type="button" className="sheet__button" onClick={done}>
            {t("quickSetup.done")}
          </button>
        </footer>
      </div>

      {lowering && (
        <ConfirmDialog
          title={t("day:stay.fewerTitle", { place: lowering.place.name })}
          message={t("day:stay.fewerMessage", { count: lowering.days[lowering.days.length - 1]?.stops.length ?? 0 })}
          confirmLabel={t("day:stay.removeNight")}
          onCancel={() => setLowering(null)}
          onConfirm={() => {
            if (lowering.nights - 1 <= 1) handoff.current = { id: lowering.id, from: "fewer" };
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
            const at = stays.findIndex((s) => s.id === deleting.id);
            removed.current = { id: deleting.id, around: [stays[at + 1]?.id, stays[at - 1]?.id].filter((id): id is string => !!id) };
            void edits.removeStay(deleting.id, deleteDays);
            setDeleting(null);
          }}
        />
      )}
    </Sheet>
  );
}
