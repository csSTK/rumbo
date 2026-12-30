import type { ComponentProps } from "react";
import { DaySheet } from "../day/DaySheet";
import { useStays } from "../hooks";
import { ItineraryList } from "./ItineraryList";
import { usePlanView } from "./planView";
import { useOpenStay } from "./useOpenStay";

type Owned = "planView" | "onPlanViewChange" | "openStayId" | "onOpenStay";

/** Test wrapper: owns the plan view and the unfolded city like TripPage, so tests render the sheet without a page. */
export function StatefulDaySheet(props: Omit<ComponentProps<typeof DaySheet>, Owned>) {
  const [view, setView] = usePlanView(props.tripId);
  const stays = useStays(props.tripId);
  const { openStayId, onOpenStay } = useOpenStay(props.tripId, stays, props.selectedId);
  return <DaySheet {...props} planView={view ?? "cities"} onPlanViewChange={setView} openStayId={openStayId} onOpenStay={onOpenStay} />;
}

/** Test wrapper for the list alone: the same state ownership as TripPage. */
export function StatefulItineraryList(props: Omit<ComponentProps<typeof ItineraryList>, Owned>) {
  const tripId = props.stays[0]?.trip_id ?? props.days[0]?.trip_id ?? "";
  const [view, setView] = usePlanView(tripId);
  const { openStayId, onOpenStay } = useOpenStay(tripId, props.stays, props.selectedId);
  return <ItineraryList {...props} planView={view ?? "cities"} onPlanViewChange={setView} openStayId={openStayId} onOpenStay={onOpenStay} />;
}
