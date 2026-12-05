import type { ComponentProps } from "react";
import { BudgetIdeas } from "../../../hints/BudgetIdeas";
import { CityExplore } from "../../../pois/CityExplore";
import { PoiSearch } from "../../../pois/PoiSearch";
import { PrivateNote } from "../../../notes/PrivateNote";
import { DayJournal } from "../../../journal/DayJournal";
import { AddStop } from "../AddStop";

/** Search box to add a stop to the open day; editors only (the caller gates it). */
export function AddStopSection(props: ComponentProps<typeof AddStop>) {
  return <AddStop {...props} />;
}

/** Budget ideas for the open day. Mount with `key={`hints-${day.id}`}`. */
export function BudgetIdeasSection(props: ComponentProps<typeof BudgetIdeas>) {
  return <BudgetIdeas {...props} />;
}

type ExploreProps = { walking: boolean } & (
  | ({ walking: true } & ComponentProps<typeof CityExplore>)
  | ({ walking: false } & ComponentProps<typeof PoiSearch>)
);

/** "Explore nearby" for city trips, POI search (campsites, chargers, ...) otherwise. Mount with a per-day `key`. */
export function ExploreSection(props: ExploreProps) {
  if (props.walking) {
    const { walking: _w, ...rest } = props;
    return <CityExplore {...rest} />;
  }
  const { walking: _w, ...rest } = props;
  return <PoiSearch {...rest} />;
}

/** The member's private note on the trip or a day. Mount with a per-target `key`. */
export function PrivateNoteSection({ tripId, dayId }: { tripId: string; dayId: string | null }) {
  return <PrivateNote tripId={tripId} target={dayId ? { kind: "day", id: dayId } : { kind: "trip" }} />;
}

/** The day journal (notes, photos, GPX track import). Mount with a per-day `key`. */
export function JournalSection(props: ComponentProps<typeof DayJournal>) {
  return <DayJournal {...props} />;
}
