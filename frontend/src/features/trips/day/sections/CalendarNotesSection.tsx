import type { ComponentProps } from "react";
import { CalendarDayNotes } from "../../../calendarSync/CalendarDayNotes";

/** Calendar changes waiting for the open day (removed stops, undone edits). Mount with `key={day.id}`. */
export function CalendarNotesSection(props: ComponentProps<typeof CalendarDayNotes>) {
  return <CalendarDayNotes {...props} />;
}
