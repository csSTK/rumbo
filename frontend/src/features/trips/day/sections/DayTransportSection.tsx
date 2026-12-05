import { DayTransport } from "../DayTransport";
import type { TransportRow } from "../../../bookings/transport";

interface Props {
  tripId: string;
  rows: TransportRow[];
  travelDay: boolean;
  /** Opens the "Add transport" sheet; omitted for viewers. */
  onAdd?: () => void;
}

/** Booked transport of the open day (flights, trains, ...), with the add button for editors. */
export function DayTransportSection({ tripId, rows, travelDay, onAdd }: Props) {
  return <DayTransport tripId={tripId} rows={rows} travelDay={travelDay} onAdd={onAdd} />;
}
