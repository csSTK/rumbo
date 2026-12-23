import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useFormatters } from "../../../../shared/i18n";
import type { Day } from "../../api";
import { ConfirmDialog } from "../../ConfirmDialog";
import { describeLoss, useDayContent } from "../dayContent";
import { dayName } from "../dayName";
import { TrashIcon } from "../icons";

interface Props {
  day: Day;
  /** Zero-based position of the day in the trip. */
  index: number;
  dayCount: number;
  onMove: (dayId: string, position: number) => void;
  /** Called after the user confirmed the delete. */
  onRemove: (dayId: string) => void;
}

/** Move earlier / later and delete (with confirmation) for the open day; editors only (the caller gates it). */
export function DayActionsSection({ day, index, dayCount, onMove, onRemove }: Props) {
  const { t } = useTranslation("day");
  const [confirmDelete, setConfirmDelete] = useState(false);
  return (
    <>
      <div className="day-sheet__manage" role="group" aria-label={t("sheet.manage")}>
        <button type="button" className="day-sheet__secondary" disabled={index === 0} onClick={() => onMove(day.id, index - 1)}>
          {t("sheet.moveEarlier")}
        </button>
        <button
          type="button"
          className="day-sheet__secondary"
          disabled={index === dayCount - 1}
          onClick={() => onMove(day.id, index + 1)}
        >
          {t("sheet.moveLater")}
        </button>
        <button type="button" className="day-sheet__danger" onClick={() => setConfirmDelete(true)}>
          <TrashIcon />
          {t("sheet.delete")}
        </button>
      </div>
      {confirmDelete && (
        <DeleteDayDialog
          day={day}
          index={index}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => {
            setConfirmDelete(false);
            onRemove(day.id);
          }}
        />
      )}
    </>
  );
}

/** Asks before deleting a day, naming everything that goes with it. */
function DeleteDayDialog({ day, index, onCancel, onConfirm }: { day: Day; index: number; onCancel: () => void; onConfirm: () => void }) {
  const { t } = useTranslation("day");
  const formatters = useFormatters();
  const content = useDayContent(day.trip_id, [day.id]);
  return (
    <ConfirmDialog
      title={day.title ? t("sheet.deleteTitled", { name: dayName(t, day.title, index + 1) }) : t("sheet.deleteTitle", { n: index + 1 })}
      message={content ? describeLoss(t, formatters.formatList, content, 1) : t("lost.checking", { count: 1 })}
      confirmLabel={t("sheet.deleteConfirm")}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
