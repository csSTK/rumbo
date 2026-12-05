import { useTranslation } from "react-i18next";
import type { ComponentProps } from "react";
import { StayList } from "../StayList";

/** The hint under the trip overview: no days yet, or "pick a day". */
export function OverviewHint({ dayCount, canEdit }: { dayCount: number; canEdit: boolean }) {
  const { t } = useTranslation("day");
  return (
    <p className="day-sheet__hint">
      {dayCount === 0 ? (canEdit ? t("sheet.noDaysEdit") : t("sheet.noDaysView")) : t("sheet.pickDay")}
    </p>
  );
}

/** Stays with their days, origin rows and transport (trip overview). */
export function OverviewStaysSection(props: ComponentProps<typeof StayList>) {
  return <StayList {...props} />;
}
