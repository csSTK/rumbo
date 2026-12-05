import type { ComponentProps } from "react";
import { DayParticipants } from "../DayParticipants";

/** Who joins the open day. Mount with `key={day.id}`. */
export function DayParticipantsSection(props: ComponentProps<typeof DayParticipants>) {
  return <DayParticipants {...props} />;
}
