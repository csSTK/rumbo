import { useTranslation } from "react-i18next";
import { SegmentedToggle } from "../../../shared/ui/SegmentedToggle";
import type { PlanView } from "./planView";

/** Cities / Day by day: how the plan lists the stays. */
export function PlanViewSwitch({ view, onChange }: { view: PlanView; onChange: (view: PlanView) => void }) {
  const { t } = useTranslation("day");
  return (
    <div className="itinerary__switch">
      <SegmentedToggle
        label={t("itinerary.viewLabel")}
        value={view}
        options={[
          { value: "cities", label: t("itinerary.viewCities") },
          { value: "days", label: t("itinerary.viewDays") },
        ]}
        onChange={onChange}
      />
    </div>
  );
}
