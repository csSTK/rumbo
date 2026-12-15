import { type Ref, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Day, StopKind } from "../api";
import type { Poi } from "../../pois/api";
import type { TransportRow } from "../../bookings/transport";
import type { MapMarker } from "../../map/TripMap";
import { downloadDayGpx } from "../../export/ExportMenu";
import { FixDay } from "../../planner/FixDay";
import { PollsSection } from "../../polls/PollsSection";
import type { VoteTray } from "../../polls/useVoteTray";
import { ChevronDownIcon, ChevronUpIcon } from "../day/icons";
import { BudgetIdeasSection, DayActionsSection, DayParticipantsSection, DayTransportSection, JournalSection, PrivateNoteSection } from "../day/sections";

interface Props {
  tripId: string;
  day: Day;
  /** Zero-based position of the day in the trip. */
  index: number;
  dayCount: number;
  dayLabel: string;
  role: "owner" | "editor" | "viewer";
  canEdit: boolean;
  transportRows: TransportRow[];
  travelDay: boolean;
  /** Opens "Add transport"; omitted for viewers. */
  onAddTransport?: () => void;
  /** Opens Optimise order; omitted when the day has fewer than two movable stops or for viewers. */
  onOptimise?: () => void;
  /** Opens Split this drive; omitted unless an editor opens a too-long drive day of a road trip. */
  onSplitDrive?: () => void;
  onMoveDay: (dayId: string, position: number) => void;
  /** Called after the user confirmed the delete. */
  onRemoveDay: (dayId: string) => void;
  onAddIdea: (poi: Poi, kind: StopKind) => void;
  tray: VoteTray;
  onPollMarkers: (markers: MapMarker[]) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Lands on the budget ideas, so the timeline's Ideas button can bring them into view. */
  ideasRef?: Ref<HTMLDivElement>;
}

/**
 * 'More for this day': the tools that are not part of the timeline (participants, transport, Optimise
 * order, move and delete, Fix this day, budget ideas, votes, private note, journal with photos and GPX
 * import). The panel stays mounted while closed so the votes keep their map markers and the sections
 * keep their state; closed, it is hidden from view and from assistive tech.
 */
export function DayMoreMenu({
  tripId,
  day,
  index,
  dayCount,
  dayLabel,
  role,
  canEdit,
  transportRows,
  travelDay,
  onAddTransport,
  onOptimise,
  onSplitDrive,
  onMoveDay,
  onRemoveDay,
  onAddIdea,
  tray,
  onPollMarkers,
  open,
  onOpenChange,
  ideasRef,
}: Props) {
  const { t } = useTranslation("day");
  const panelId = useId();
  const [startingVote, setStartingVote] = useState(false);
  return (
    <div className="day-more">
      <button
        type="button"
        className="day-sheet__secondary day-more__trigger"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => onOpenChange(!open)}
      >
        {t("more.label")}
        {open ? <ChevronUpIcon /> : <ChevronDownIcon />}
      </button>
      <div id={panelId} className="day-more__panel" hidden={!open}>
        <div className="day-sheet__manage">
          <button type="button" className="day-sheet__secondary" onClick={() => void downloadDayGpx(tripId, day.id)}>
            {t("more.exportGpx")}
          </button>
        </div>
        {canEdit && (
          <div className="day-sheet__manage">
            <button type="button" className="day-sheet__secondary" onClick={() => setStartingVote(true)}>
              {t("more.startVote")}
            </button>
          </div>
        )}
        {onSplitDrive && (
          <div className="day-sheet__manage">
            <button type="button" className="day-sheet__secondary" onClick={onSplitDrive}>
              {t("splitDrive.action")}
            </button>
          </div>
        )}
        {onOptimise && (
          <div className="day-sheet__manage">
            <button type="button" className="day-sheet__secondary" onClick={onOptimise}>
              {t("optimise.action")}
            </button>
          </div>
        )}
        <DayParticipantsSection key={`participants-${day.id}`} tripId={tripId} dayId={day.id} role={role} />
        <DayTransportSection key={`transport-${day.id}`} tripId={tripId} rows={transportRows} travelDay={travelDay} onAdd={onAddTransport} />
        {canEdit && <DayActionsSection day={day} index={index} dayCount={dayCount} onMove={onMoveDay} onRemove={onRemoveDay} />}
        <FixDay key={`fix-${day.id}`} tripId={tripId} dayId={day.id} role={role} />
        <div ref={ideasRef}>
          <BudgetIdeasSection key={`hints-${day.id}`} tripId={tripId} dayId={day.id} canEdit={canEdit} onAdd={onAddIdea} />
        </div>
        <PollsSection key={`polls-${day.id}`} tripId={tripId} dayId={day.id} dayLabel={dayLabel} canEdit={canEdit} tray={tray} starting={startingVote} onStarted={() => setStartingVote(false)} onMarkers={onPollMarkers} />
        <PrivateNoteSection key={`note-${day.id}`} tripId={tripId} dayId={day.id} />
        <JournalSection key={`journal-${day.id}`} tripId={tripId} dayId={day.id} role={role} />
      </div>
    </div>
  );
}
